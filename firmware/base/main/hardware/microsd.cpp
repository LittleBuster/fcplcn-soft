/**
 * @file microsd.cpp
 * @brief Explicit SDSPI or native SDMMC and FatFs lifecycle for the fitted socket.
 */
#include "microsd.h"
#include "board_profile.h"

#include <array>
#include <mutex>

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

struct CardState {
    spi_host_device_t host = SPI_HOST_MAX;
    gpio_num_t select = GPIO_NUM_NC;
    sdspi_dev_handle_t device = kNoDevice;
    bool sdmmcInitialized = false;
    sdmmc_card_t card{};
    BYTE drive = FF_DRV_NOT_USED;
    bool vfsRegistered = false;
    bool mounted = false;
};

std::mutex cardMutex;
CardState state;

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
 * @brief Read the card-detect switch using the profile's signal polarity.
 * @param[out] present Set to the detected insertion state on success.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED when absent, or ESP_ERR_INVALID_ARG.
 * @pre Configure the card-detect input first.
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
 * @brief Mount the fitted card on demand under exclusive ownership of its transport.
 * @param[out] cardResponded Optional card initialization result, regardless of FAT mount success.
 * @return ESP_OK on success, or a profile, concurrency or driver error.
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
        return ESP_ERR_INVALID_STATE;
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
    return lock.owns_lock() ? release_card() : ESP_ERR_INVALID_STATE;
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
 * @brief Query the mounted card to detect removal without a dedicated switch.
 * @return ESP_OK for a responding card, ESP_ERR_INVALID_STATE if unavailable, or a transport error.
 */
esp_err_t probe_mounted_card()
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock() || !state.mounted)
        return ESP_ERR_INVALID_STATE;
    return sdmmc_get_status(&state.card);
}

/**
 * @brief Read FatFs capacity while serializing against unmount.
 * @param[out] result Filled on success only.
 * @return ESP_OK, INVALID_STATE when unavailable, or a FAT error.
 */
esp_err_t info(FileSystemInfo& result)
{
    const std::unique_lock lock(cardMutex, std::try_to_lock);
    if (!lock.owns_lock() || !state.mounted)
        return ESP_ERR_INVALID_STATE;
    FileSystemInfo observed;
    const auto error = esp_vfs_fat_info(kMountPath, &observed.totalBytes, &observed.freeBytes);
    if (error == ESP_OK)
        result = observed;
    return error;
}

}  // namespace fcplcn::microsd
