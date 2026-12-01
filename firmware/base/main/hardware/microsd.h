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

/**
 * @brief Initialize the fitted card and mount its existing FAT volume.
 * @return ESP_OK, NOT_SUPPORTED on a profile without a fitted socket (or with
 * a conflicting Ethernet host), INVALID_STATE for a concurrent call, or a driver error.
 * @pre Activate the board profile before calling.
 * @note Call from a task outside the PLC control loop. Mounting is explicit and
 * idempotent. No formatting is performed. At most five files may be open.
 */
esp_err_t mount();

/**
 * @brief Detach the FAT volume and release the owned SPI bus.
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

/**
 * @brief Read capacity and free space from the mounted FAT volume.
 * @param[out] result Filled on success; untouched on error.
 * @return ESP_OK, INVALID_STATE if the volume is not mounted or busy, or a FAT error.
 * @note Reading free space may scan the filesystem. Use a background task.
 */
esp_err_t info(FileSystemInfo& result);

}  // namespace fcplcn::microsd
