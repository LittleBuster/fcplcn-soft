/**
 * @file microsd.cpp
 * @brief Explicit SDSPI or native SDMMC and FatFs lifecycle for the fitted socket.
 */
#include "microsd.h"
#include "board_profile.h"

#include <array>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <limits>
#include <mutex>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

#include "diskio_impl.h"
#include "diskio_sdmmc.h"
#include "driver/gpio.h"
#include "driver/sdmmc_host.h"
#include "driver/sdspi_host.h"
#include "driver/spi_master.h"
#include "esp_vfs_fat.h"
#include "sdmmc_cmd.h"

namespace fcplcn::microsd {
namespace {
constexpr std::size_t kMaxOpenFiles = 5;
constexpr sdspi_dev_handle_t kNoDevice = -1;
constexpr char kStartupPath[] = "/sdcard/startup-config.json";
constexpr char kStartupStagingPath[] = "/sdcard/.fcplcn-startup.tmp";
constexpr char kStartupRollbackPath[] = "/sdcard/.fcplcn-startup.old";

struct CardState {
    spi_host_device_t host = SPI_HOST_MAX;
    gpio_num_t select = GPIO_NUM_NC;
    sdspi_dev_handle_t device = kNoDevice;
    bool sdmmcInitialized = false;
    sdmmc_card_t card{};
    BYTE drive = FF_DRV_NOT_USED;
    bool vfsRegistered = false;
    std::atomic_bool mounted{false};
};

std::mutex cardMutex;
CardState state;

/**
 * @brief Constrain logger filenames to a date or the unsynchronized-time marker.
 * @param[in] day Filename stem supplied by the logger.
 * @return True for an allowed stem.
 */
bool log_day_valid(std::string_view day)
{
    if (day == "unsynced")
        return true;
    if (day.size() != 10)
        return false;
    for (std::size_t index = 0; index < day.size(); ++index) {
        const char character = day[index];
        if (index == 4 || index == 7) {
            if (character != '-')
                return false;
        } else if (character < '0' || character > '9') {
            return false;
        }
    }
    return true;
}

/**
 * @brief Map a file operation failure while reserving mount or busy codes for untouched I/O.
 * @param[in] code POSIX errno captured after the failed operation.
 * @return ESP_ERR_NO_MEM for allocation failure or ESP_FAIL for other filesystem errors.
 */
esp_err_t file_error(int code)
{
    return code == ENOMEM ? ESP_ERR_NO_MEM : ESP_FAIL;
}

/**
 * @brief Remove a private transaction file if it exists.
 * @param[in] path Null-terminated path reserved for startup configuration transactions.
 * @return ESP_OK when the path is absent, or a filesystem error.
 */
esp_err_t remove_if_present(const char* path)
{
    struct stat status{};
    if (stat(path, &status) != 0)
        return errno == ENOENT ? ESP_OK : file_error(errno);
    if (!S_ISREG(status.st_mode))
        return ESP_ERR_INVALID_RESPONSE;
    return unlink(path) == 0 || errno == ENOENT ? ESP_OK : file_error(errno);
}

/**
 * @brief Locate the active startup file, repairing an interrupted replacement if needed.
 * @param[out] present Set to the startup file's presence on success.
 * @return ESP_OK or an error. A directory cannot serve as a startup file.
 * @pre Hold the card lock for a mounted volume.
 */
esp_err_t locate_startup_file(bool& present)
{
    struct stat status{};
    if (stat(kStartupPath, &status) == 0) {
        present = true;
        return S_ISREG(status.st_mode) ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
    }
    if (errno != ENOENT)
        return file_error(errno);
    if (stat(kStartupRollbackPath, &status) != 0) {
        present = false;
        return errno == ENOENT ? ESP_OK : file_error(errno);
    }
    if (!S_ISREG(status.st_mode))
        return ESP_ERR_INVALID_RESPONSE;

    present = true;
    return std::rename(kStartupRollbackPath, kStartupPath) == 0 ? ESP_OK : file_error(errno);
}

/**
 * @brief Write, synchronize and close a private staging file before touching the startup file.
 * @param[in] json Borrowed nonempty document bytes.
 * @return ESP_OK or a file error. An interrupted or failed write never modifies the startup file.
 * @pre Hold the card lock for a mounted volume with no staging file.
 */
esp_err_t write_startup_staging_file(std::string_view json)
{
    const int file = open(kStartupStagingPath, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (file < 0)
        return file_error(errno);
    const auto written = write(file, json.data(), json.size());
    esp_err_t error = ESP_OK;
    if (written < 0)
        error = file_error(errno);
    else if (static_cast<std::size_t>(written) != json.size())
        error = ESP_FAIL;
    else if (fsync(file) < 0)
        error = file_error(errno);
    const int closed = close(file);
    return closed < 0 && error == ESP_OK ? file_error(errno) : error;
}

/**
 * @brief Build the numeric FatFs path for a registered physical drive.
 * @param drive FatFs drive number from zero to nine.
 * @return Null-terminated path suitable for f_mount().
 */
std::array<char, 3> drive_path(BYTE drive)
{
    return {static_cast<char>('0' + drive), ':', '\0'};
}

/**
 * @brief Keep the active-low card select inactive once the card driver releases it.
 * @param select GPIO assigned to the card select by the board profile.
 * @return ESP_OK or the first GPIO failure.
 */
esp_err_t deselect(gpio_num_t select)
{
    const auto error = gpio_set_level(select, 1);
    return error == ESP_OK ? gpio_set_direction(select, GPIO_MODE_OUTPUT) : error;
}

/**
 * @brief Unwind completed lifecycle stages under the card lock.
 * @details Release the FatFs volume before freeing its VFS object and detach
 * the card by its SDSPI handle, which is distinct from the SPI controller ID.
 * Keep ownership on a failed bus release so a later call can retry.
 * @return ESP_OK or the first error during cleanup.
 */
esp_err_t release_card()
{
    esp_err_t error = ESP_OK;
    if (state.vfsRegistered) {
        const auto drive = drive_path(state.drive);
        if (f_mount(nullptr, drive.data(), 0) != FR_OK)
            return ESP_FAIL;
        error = esp_vfs_fat_unregister_path(kMountPath);
        state.vfsRegistered = false;
        state.mounted = false;
    }
    if (state.drive != FF_DRV_NOT_USED) {
        ff_diskio_unregister(state.drive);
        state.drive = FF_DRV_NOT_USED;
    }
    if (state.device != kNoDevice) {
        const auto detached = sdspi_host_remove_device(state.device);
        if (detached != ESP_OK)
            return error == ESP_OK ? detached : error;
        state.device = kNoDevice;
    }
    if (state.host != SPI_HOST_MAX) {
        const auto deselected = deselect(state.select);
        const auto released = spi_bus_free(state.host);
        if (released == ESP_OK) {
            state.host = SPI_HOST_MAX;
            state.select = GPIO_NUM_NC;
        }
        if (error == ESP_OK)
            error = released == ESP_OK ? deselected : released;
    }
    if (state.sdmmcInitialized) {
        const auto released = sdmmc_host_deinit();
        if (released == ESP_OK)
            state.sdmmcInitialized = false;
        if (error == ESP_OK)
            error = released;
    }
    return error;
}

/**
 * @brief Initialize the registered socket and attach an SDSPI device.
 * @param wiring Dedicated SPI socket wiring from the active board profile.
 * @return ESP_OK or the first SPI, GPIO or card error.
 */
esp_err_t attach_card(const BoardSdSpi& wiring)
{
    const auto host = wiring.spiBus == BoardSpiBus::Spi2 ? SPI2_HOST : SPI3_HOST;
    spi_bus_config_t bus{};
    bus.mosi_io_num = wiring.mosiGpio;
    bus.miso_io_num = wiring.misoGpio;
    bus.sclk_io_num = wiring.clockGpio;
    bus.quadwp_io_num = -1;
    bus.quadhd_io_num = -1;
    bus.data4_io_num = -1;
    bus.data5_io_num = -1;
    bus.data6_io_num = -1;
    bus.data7_io_num = -1;
    auto error = spi_bus_initialize(host, &bus, SPI_DMA_CH_AUTO);
    if (error != ESP_OK)
        return error;
    state.host = host;
    state.select = static_cast<gpio_num_t>(wiring.csGpio);

    error = deselect(state.select);
    if (error == ESP_OK)
        error = sdspi_host_init();
    if (error != ESP_OK)
        return error;
    sdspi_device_config_t slot = SDSPI_DEVICE_CONFIG_DEFAULT();
    slot.host_id = host;
    slot.gpio_cs = state.select;
    error = sdspi_host_init_device(&slot, &state.device);
    if (error != ESP_OK)
        return error;

    sdmmc_host_t config = SDSPI_HOST_DEFAULT();
    config.slot = state.device;
    state.card = {};
    return sdmmc_card_init(&config, &state.card);
}

/**
 * @brief Attach a native 1-bit socket after any shared LCD command pins are released.
 * @param[in] wiring GPIOs for the native SDMMC interface.
 * @return ESP_OK or the first host, slot or card initialization error.
 * @pre Hold the card lock with no active transport.
 * @details DAT3 stays pulled high by the board. The fitted socket has no detect switch.
 */
esp_err_t attach_card(const BoardSdMmc& wiring)
{
    auto error = sdmmc_host_init();
    if (error != ESP_OK)
        return error;
    state.sdmmcInitialized = true;

    sdmmc_host_t host = SDMMC_HOST_DEFAULT();
    host.flags &= ~(SDMMC_HOST_FLAG_4BIT | SDMMC_HOST_FLAG_8BIT | SDMMC_HOST_FLAG_DDR);
    sdmmc_slot_config_t slot{};
    slot.clk = static_cast<gpio_num_t>(wiring.clockGpio);
    slot.cmd = static_cast<gpio_num_t>(wiring.commandGpio);
    slot.d0 = static_cast<gpio_num_t>(wiring.dataGpio);
    slot.d1 = GPIO_NUM_NC;
    slot.d2 = GPIO_NUM_NC;
    slot.d3 = GPIO_NUM_NC;
    slot.d4 = GPIO_NUM_NC;
    slot.d5 = GPIO_NUM_NC;
    slot.d6 = GPIO_NUM_NC;
    slot.d7 = GPIO_NUM_NC;
    slot.cd = SDMMC_SLOT_NO_CD;
    slot.wp = SDMMC_SLOT_NO_WP;
    slot.width = 1;
    error = sdmmc_host_init_slot(host.slot, &slot);
    if (error != ESP_OK)
        return error;
    state.card = {};
    return sdmmc_card_init(&host, &state.card);
}

/**
 * @brief Register the already initialized card and verify its existing FAT file system.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED without a FAT volume, or a mount error.
 */
esp_err_t mount_fat()
{
    auto error = ff_diskio_get_drive(&state.drive);
    if (error != ESP_OK)
        return error;
    ff_diskio_register_sdmmc(state.drive, &state.card);
    const auto drive = drive_path(state.drive);
    const esp_vfs_fat_conf_t config{kMountPath, drive.data(), kMaxOpenFiles};
    FATFS* filesystem = nullptr;
    error = esp_vfs_fat_register(&config, &filesystem);
    if (error != ESP_OK)
        return error;
    state.vfsRegistered = true;
    const auto mounted = f_mount(filesystem, drive.data(), 1);
    if (mounted == FR_NO_FILESYSTEM)
        return ESP_ERR_NOT_SUPPORTED;
    if (mounted != FR_OK)
        return ESP_FAIL;
    state.mounted = true;
    return ESP_OK;
}
}  // namespace

/**
 * @brief Configure the fitted card-detect input with its inactive pull direction.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED when absent, or a GPIO error.
 */
esp_err_t init_card_detect()
{
    const auto& wiring = board_profile_active().sdSpi;
    if (!wiring || wiring->detectGpio < 0)
        return ESP_ERR_NOT_SUPPORTED;
    if (!GPIO_IS_VALID_GPIO(wiring->detectGpio))
        return ESP_ERR_INVALID_ARG;

    gpio_config_t config{};
    config.pin_bit_mask = std::uint64_t{1} << wiring->detectGpio;
    config.mode = GPIO_MODE_INPUT;
    config.pull_up_en = wiring->detectActiveLow ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
    config.pull_down_en = wiring->detectActiveLow ? GPIO_PULLDOWN_DISABLE : GPIO_PULLDOWN_ENABLE;
    config.intr_type = GPIO_INTR_DISABLE;
    return gpio_config(&config);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the card-detect switch using the profile's signal polarity.
 * @param[out] present Set to the detected insertion state on success.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED when absent, or ESP_ERR_INVALID_ARG.
 * @pre Configure the card-detect input first.
 * @endcond
 */
esp_err_t card_present(bool& present)
{
    const auto& wiring = board_profile_active().sdSpi;
    if (!wiring || wiring->detectGpio < 0)
        return ESP_ERR_NOT_SUPPORTED;
    if (!GPIO_IS_VALID_GPIO(wiring->detectGpio))
        return ESP_ERR_INVALID_ARG;

    const auto low = gpio_get_level(static_cast<gpio_num_t>(wiring->detectGpio)) == 0;
    present = low == wiring->detectActiveLow;
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Mount the fitted card on demand under exclusive ownership of its transport.
 * @param[out] cardResponded Optional card initialization result, regardless of FAT mount success.
 * @return ESP_OK on success, or a profile, concurrency or driver error.
 * @endcond
 */
esp_err_t mount(bool* cardResponded)
{
    if (cardResponded)
        *cardResponded = false;
    const auto& board = board_profile_active();
    if (!board.sdMmc
        && (!board.sdSpi || (board.w5500.present && board.w5500.spiBus == board.sdSpi->spiBus)))
        return ESP_ERR_NOT_SUPPORTED;

    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_NOT_FINISHED;
    if (state.mounted) {
        if (cardResponded)
            *cardResponded = true;
        return ESP_OK;
    }
    auto error = release_card();
    if (error != ESP_OK)
        return error;
    error = board.sdMmc ? attach_card(*board.sdMmc) : attach_card(*board.sdSpi);
    if (error == ESP_OK) {
        if (cardResponded)
            *cardResponded = true;
        error = mount_fat();
    }
    if (error != ESP_OK)
        release_card();
    return error;
}

/**
 * @brief Detach the filesystem and relinquish the owned hardware.
 * @return ESP_OK on success, INVALID_STATE during concurrent use, or a cleanup error.
 */
esp_err_t unmount()
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    return lock.owns_lock() ? release_card() : ESP_ERR_NOT_FINISHED;
}

/**
 * @brief Read the current mount state without holding up a task during a mount.
 * @return True when mounted and without a concurrent lifecycle operation.
 */
bool is_mounted()
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    return lock.owns_lock() && state.mounted;
}

/**
 * @brief Inspect mounted-volume availability without contending with the journal.
 * @return True until the driver detaches the successful mount.
 */
bool mounted_volume_available()
{
    return state.mounted.load(std::memory_order_relaxed);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the exact startup file contents within the caller's size limit.
 * @param[out] out Document assigned only after a complete read and successful close.
 * @param[in] maxBytes Maximum permitted file length.
 * @return ESP_OK, a mount, contention or missing-file error, or a file error.
 * @endcond
 */
esp_err_t read_startup_config(std::string& out, std::size_t maxBytes)
{
    if (maxBytes == 0)
        return ESP_ERR_INVALID_ARG;
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_NOT_FINISHED;
    if (!state.mounted)
        return ESP_ERR_INVALID_STATE;

    bool present = false;
    const auto located = locate_startup_file(present);
    if (located != ESP_OK)
        return located;
    if (!present)
        return ESP_ERR_NOT_FOUND;

    const int file = open(kStartupPath, O_RDONLY);
    if (file < 0)
        return errno == ENOENT ? ESP_ERR_NOT_FOUND : file_error(errno);
    struct stat status{};
    esp_err_t error = ESP_OK;
    std::string observed;
    if (fstat(file, &status) < 0) {
        error = file_error(errno);
    } else if (status.st_size <= 0 || static_cast<std::uintmax_t>(status.st_size) > maxBytes
               || status.st_size > std::numeric_limits<ssize_t>::max()) {
        error = ESP_ERR_INVALID_SIZE;
    } else {
        observed.resize(static_cast<std::size_t>(status.st_size));
        const auto received = read(file, observed.data(), observed.size());
        if (received < 0)
            error = file_error(errno);
        else if (static_cast<std::size_t>(received) != observed.size())
            error = ESP_FAIL;
    }
    if (close(file) < 0 && error == ESP_OK)
        error = file_error(errno);
    if (error == ESP_OK)
        out = std::move(observed);
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Publish a fully synchronized replacement, retaining the previous startup on failure.
 * @param[in] json Borrowed startup configuration document.
 * @return ESP_OK after the final rename, or a mount, input or filesystem error.
 * @note FatFs rejects a rename over an existing entry. An interrupted replacement can leave
 * the previous file under the private rollback name until the next read or write.
 * @endcond
 */
esp_err_t write_startup_config(std::string_view json)
{
    if (json.empty() || json.size() > static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()))
        return ESP_ERR_INVALID_ARG;
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_NOT_FINISHED;
    if (!state.mounted)
        return ESP_ERR_INVALID_STATE;

    bool had_previous = false;
    auto error = locate_startup_file(had_previous);
    if (error == ESP_OK)
        error = remove_if_present(kStartupStagingPath);
    if (error == ESP_OK)
        error = remove_if_present(kStartupRollbackPath);
    if (error != ESP_OK)
        return error;

    error = write_startup_staging_file(json);
    if (error != ESP_OK) {
        unlink(kStartupStagingPath);
        return error;
    }
    if (had_previous && std::rename(kStartupPath, kStartupRollbackPath) != 0) {
        error = file_error(errno);
        unlink(kStartupStagingPath);
        return error;
    }
    if (std::rename(kStartupStagingPath, kStartupPath) == 0) {
        if (had_previous)
            unlink(kStartupRollbackPath);
        return ESP_OK;
    }

    error = file_error(errno);
    if (had_previous)
        std::rename(kStartupRollbackPath, kStartupPath);
    unlink(kStartupStagingPath);
    return error;
}

/**
 * @brief Query the mounted card to detect removal without a dedicated switch.
 * @return ESP_OK for a responding card, ESP_ERR_NOT_FINISHED if busy, ESP_ERR_INVALID_STATE
 * if unmounted, or a transport error.
 */
esp_err_t probe_mounted_card()
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_NOT_FINISHED;
    if (!state.mounted)
        return ESP_ERR_INVALID_STATE;
    return sdmmc_get_status(&state.card);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read FatFs capacity while serializing against unmount.
 * @param[out] result Filled on success only.
 * @return ESP_OK, ESP_ERR_NOT_FINISHED if busy, ESP_ERR_INVALID_STATE if unmounted, or a FAT error.
 * @endcond
 */
esp_err_t info(FileSystemInfo& result)
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_NOT_FINISHED;
    if (!state.mounted)
        return ESP_ERR_INVALID_STATE;
    FileSystemInfo observed;
    const auto error = esp_vfs_fat_info(kMountPath, &observed.totalBytes, &observed.freeBytes);
    if (error == ESP_OK)
        result = observed;
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Create the logs directory on demand, then append and synchronize one log batch.
 * @param[in] day Logger-produced date or unsynced marker used as the filename stem.
 * @param[in] lines Borrowed complete log records, written as supplied.
 * @return Confirmed success or a write error with its duplication risk. An unmounted
 * or busy volume returns ESP_ERR_INVALID_STATE without appending any bytes.
 * @note The card mutex excludes all lifecycle operations through close, including on failure.
 * @endcond
 */
LogAppendResult append_log(const char* day, std::string_view lines)
{
    if (!day || !log_day_valid(day) || lines.empty()
        || lines.size() > static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()))
        return {ESP_ERR_INVALID_ARG, false};

    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock() || !state.mounted)
        return {ESP_ERR_INVALID_STATE, false};

    char directory[sizeof(kMountPath) + sizeof("/logs") - 1];
    std::snprintf(directory, sizeof(directory), "%s/logs", kMountPath);
    char path[sizeof(directory) + sizeof("/YYYY-MM-DD.log") - 1];
    std::snprintf(path, sizeof(path), "%s/%s.log", directory, day);

    constexpr int flags = O_WRONLY | O_APPEND | O_CREAT;
    int file = open(path, flags, 0644);
    if (file < 0 && errno == ENOENT) {
        if (mkdir(directory, 0755) < 0 && errno != EEXIST)
            return {file_error(errno), false};
        file = open(path, flags, 0644);
    }
    if (file < 0)
        return {file_error(errno), false};

    const auto written = write(file, lines.data(), lines.size());
    const int write_error = written < 0 ? errno : 0;
    // The FAT VFS reports ENOSPC when f_write returned success with zero bytes.
    // Other write errors can follow a partial device write.
    const bool may_have_appended = written > 0 || (written < 0 && write_error != ENOSPC);
    esp_err_t error = ESP_OK;
    if (written < 0)
        error = file_error(write_error);
    else if (static_cast<std::size_t>(written) != lines.size())
        error = ESP_FAIL;
    else if (fsync(file) < 0)
        error = file_error(errno);
    const int closed = close(file);
    return {closed < 0 && error == ESP_OK ? file_error(errno) : error, may_have_appended};
}

}  // namespace fcplcn::microsd
