/**
 * @file microsd.h
 * @brief On-demand FAT volume on a board-profile microSD socket.
 */
#pragma once

#include "esp_err.h"
#include <cstdint>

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
 * ESP_ERR_INVALID_STATE during concurrent use, or a driver error.
 * @pre Activate the board profile before calling.
 * Release any panel command pins shared with the native SDMMC socket first.
 * @note Call from a task outside the PLC control loop. Mounting is explicit and
 * idempotent. No formatting is performed. At most five files may be open.
 */
esp_err_t mount(bool* cardResponded = nullptr);

/**
 * @brief Detach the FAT volume and release the owned transport.
 * @return ESP_OK when already detached, INVALID_STATE for a concurrent call, or
 * a driver error. A resource that could not be freed may be retried.
 * @pre Stop card I/O and close every file and directory on the volume before calling.
 */
esp_err_t unmount();

/**
 * @brief Report whether the driver has mounted the FAT volume.
 * @return True after a successful mount and before unmount; false while busy.
 * @note This reports driver state. It does not detect physical removal of the card.
 */
bool is_mounted();

/** @brief Issue a status command to check communication with the mounted card.
 * @return ESP_OK when the card responds, ESP_ERR_INVALID_STATE when unmounted or busy,
 * or a transport error. Intended for boards without a dedicated detect pin.
 */
esp_err_t probe_mounted_card();

/**
 * @brief Read capacity and free space from the mounted FAT volume.
 * @param[out] result Filled on success; untouched on error.
 * @return ESP_OK, INVALID_STATE if the volume is not mounted or busy, or a FAT error.
 * @note Reading free space may scan the filesystem. Use a background task.
 */
esp_err_t info(FileSystemInfo& result);

}  // namespace fcplcn::microsd
