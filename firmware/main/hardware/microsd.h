/**
 * @file microsd.h
 * @brief On-demand FAT volume on a board-profile microSD socket.
 */
#pragma once

#include "esp_err.h"
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

namespace fcplcn::microsd {

/// Mounted files and directories are available through POSIX or standard C I/O.
inline constexpr char kMountPath[] = "/sdcard";

/** @brief Usable space in the mounted FAT volume. */
struct FileSystemInfo {
    std::uint64_t totalBytes = 0;  ///< File system capacity excluding its reserved sectors.
    std::uint64_t freeBytes = 0;  ///< Space currently available for files.
};

/** @brief Configure the profile's card-detect input with its inactive pull.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED without a detector, or a GPIO error.
 * @pre Activate the board profile before calling.
 */
esp_err_t init_card_detect();

/** @brief Read the raw card-detect state without issuing SPI requests.
 * @param[out] present Filled on success only; the caller owns debouncing.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED without a detector, or an invalid GPIO error.
 * @pre Initialize the detector before reading it on profiles that have one.
 */
esp_err_t card_present(bool& present);

/**
 * @brief Initialize the fitted card and mount its existing FAT volume.
 * @param[out] cardResponded Optional flag set when card initialization succeeds or the
 * volume was already mounted, independent of FAT mount success.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED without a usable socket or a supported FAT volume,
 * ESP_ERR_NOT_FINISHED while the volume is busy, or a driver error.
 * @pre Activate the board profile before calling.
 * Release any panel command pins shared with the native SDMMC socket first.
 * @note Call from a task outside the PLC control loop. Mounting is explicit and
 * idempotent. No formatting is performed. At most five files may be open.
 */
esp_err_t mount(bool* cardResponded = nullptr);

/**
 * @brief Detach the FAT volume and release the owned transport.
 * @return ESP_OK when already detached, ESP_ERR_NOT_FINISHED while busy, or
 * a driver error. A resource that could not be freed may be retried.
 * @pre Stop unmanaged card I/O and close any other files or directories before calling.
 */
esp_err_t unmount();

/**
 * @brief Report whether the driver has mounted the FAT volume.
 * @return True after a successful mount and before unmount; false while busy.
 * @note This reports driver state. It does not detect physical removal of the card.
 */
bool is_mounted();

/** @brief Report whether the FAT volume is mounted, including during other card I/O.
 * @return True from a successful mount until the volume is detached.
 * @note This snapshot does not report physical removal before the monitor detects it.
 */
bool mounted_volume_available();

/** @brief Read the root startup-config.json under the card lock.
 * @param[out] out File contents, unchanged on failure.
 * @param[in] maxBytes Maximum accepted size of the file.
 * @return ESP_OK, ESP_ERR_NOT_FOUND when absent, ESP_ERR_INVALID_SIZE for an empty or
 * oversized file, ESP_ERR_NOT_FINISHED while busy, ESP_ERR_INVALID_STATE if unmounted,
 * or an argument or file error.
 * @note A tracked rollback file is restored if a prior replace was interrupted.
 */
esp_err_t read_startup_config(std::string& out, std::size_t maxBytes);

/** @brief Replace the root startup-config.json after synchronizing a complete staging file.
 * @param[in] json Borrowed document bytes. The caller validates their contents and schema.
 * @return ESP_OK after publication, ESP_ERR_NOT_FINISHED while busy,
 * ESP_ERR_INVALID_STATE if unmounted, or an input or filesystem error.
 * @note Call outside the control loop. Uses private staging and rollback filenames.
 */
esp_err_t write_startup_config(std::string_view json);

/** @brief Issue a status command to check communication with the mounted card.
 * @return ESP_OK when the card responds, ESP_ERR_NOT_FINISHED while busy,
 * ESP_ERR_INVALID_STATE when unmounted, or a transport error.
 */
esp_err_t probe_mounted_card();

/**
 * @brief Read capacity and free space from the mounted FAT volume.
 * @param[out] result Filled on success; untouched on error.
 * @return ESP_OK, ESP_ERR_NOT_FINISHED while busy, ESP_ERR_INVALID_STATE if
 * unmounted, or a FAT error.
 * @note Reading free space may scan the filesystem. Use a background task.
 */
esp_err_t info(FileSystemInfo& result);

/** @brief Retire expired logs in the background SD writer, including idle periods.
 * @param[in] uptimeMs Monotonic time since boot in milliseconds.
 * @return ESP_OK, ESP_ERR_INVALID_STATE if unavailable, or a filesystem error.
 */
esp_err_t maintain_logs(std::int64_t uptimeMs);

/** @brief Outcome of appending one log batch. */
struct LogAppendResult {
    esp_err_t error;  ///< ESP_OK after a synchronized write or intentional expiry.
    bool mayHaveAppended;  ///< False when a failed attempt left the log data untouched.
};

/** @brief Append a batch of log records to a dated file in the mounted volume's logs directory.
 * @param[in] day A null-terminated YYYY-MM-DD or unsynced filename stem.
 * @param[in] lines Complete records including their newline bytes.
 * @return Outcome indicating whether a failed batch can be retried without duplication.
 * @note Call from a background task. Filesystem failures may leave a partially written batch.
 */
LogAppendResult append_log(const char* day, std::string_view lines);

}  // namespace fcplcn::microsd
