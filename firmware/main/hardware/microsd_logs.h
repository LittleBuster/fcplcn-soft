/**
 * @file microsd_logs.h
 * @brief Daily FAT logs owned by one mount, used only under the card lock.
 */
#pragma once

#include <ctime>
#include "microsd.h"

namespace fcplcn::microsd {

/// Maximum age of queued or undated data measured by the monotonic timer.
inline constexpr std::int64_t kLogLifetimeMs = 7LL * 24 * 60 * 60 * 1000;
/// Bound the file written before the PLC has a usable local date.
inline constexpr std::size_t kUnsyncedLogBytes = 256 * 1024;

/**
 * @brief Resolve a timestamp using the same clock limits for formatting and cleanup.
 * @param[in] timestamp Wall time in UTC seconds.
 * @param[out] local Local calendar on success.
 * @return False for an unset or implausible clock.
 */
bool log_local_time(std::time_t timestamp, std::tm& local);

/** @brief Reset on every mount, including a card exchange on the same day. */
class LogFiles {
public:
    /** @brief Remove obsolete logs before appending, also when the writer is idle.
     * @param[in] directory Absolute path of the reserved logs directory.
     * @param[in] now Current wall time, never an event timestamp from the backlog.
     * @param[in] uptimeMs Monotonic time in milliseconds.
     * @return ESP_OK or the filesystem failure.
     */
    esp_err_t maintain(const char* directory, std::time_t now, std::int64_t uptimeMs);

    /** @brief Append an eligible batch to the maintained directory.
     * @param[in] directory Absolute logs directory.
     * @param[in] day Local YYYY-MM-DD or unsynced.
     * @param[in] lines Complete records including newline bytes.
     * @return Outcome indicating whether a failed batch can be retried.
     */
    LogAppendResult append(const char* directory, const char* day, std::string_view lines) const;

private:
    int today_ = -1;  ///< -1 before first maintenance on this mount, 0 with no trusted time.
    int scanned_ = 0;
    std::int64_t expireUnsyncedMs_ = 0;
    std::int64_t retryMs_ = 0;
};

}  // namespace fcplcn::microsd
