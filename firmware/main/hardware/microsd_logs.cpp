/**
 * @file microsd_logs.cpp
 * @brief Keep the current local date and the six preceding calendar dates.
 */
#include "microsd_logs.h"

#include <cerrno>
#include <cstdio>
#include <dirent.h>
#include <fcntl.h>
#include <limits>
#include <sys/stat.h>
#include <unistd.h>

namespace fcplcn::microsd {
namespace {
constexpr int kDays = 7;
constexpr std::int64_t kRetryMs = 30'000;
using Path = char[128];

/** @brief Convert a FAT operation error without confusing it with an unmounted volume.
 * @param[in] code POSIX errno.
 * @return SDK error.
 */
esp_err_t file_error(int code)
{
    return code == ENOMEM ? ESP_ERR_NO_MEM : ESP_FAIL;
}

/** @brief Compute a civil day number without assuming that each local day lasts 24 hours.
 * @param[in] year Full Gregorian year.
 * @param[in] month One-based month.
 * @param[in] day One-based day of the month.
 * @return One-based day number, zero for impossible dates.
 */
int day_number(int year, int month, int day)
{
    constexpr int starts[] = {0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365};
    if (year < 1 || month < 1 || month > 12 || day < 1)
        return 0;
    const bool leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    if (day > starts[month] - starts[month - 1] + (month == 2 && leap))
        return 0;
    const int prior = year - 1;
    return prior * 365 + prior / 4 - prior / 100 + prior / 400 + starts[month - 1] + day
           + (month > 2 && leap);
}

/** @brief Recognize only exact YYYY-MM-DD stems.
 * @param[in] text Filename stem.
 * @return Local day number or zero.
 */
int log_day(std::string_view text)
{
    if (text.size() != 10 || text[4] != '-' || text[7] != '-')
        return 0;
    int value = 0;
    for (std::size_t i = 0; i < text.size(); ++i) {
        if (i == 4 || i == 7)
            continue;
        if (text[i] < '0' || text[i] > '9')
            return 0;
        value = value * 10 + (text[i] - '0');
    }
    return day_number(value / 10000, value / 100 % 100, value % 100);
}

/** @brief Build a path without accepting truncation.
 * @param[out] path Filename buffer.
 * @param[in] directory Trusted logs directory.
 * @param[in] name Validated filename.
 * @return True when the complete path fits.
 */
bool log_path(Path& path, const char* directory, const char* name)
{
    const int size = std::snprintf(path, sizeof(path), "%s/%s", directory, name);
    return size > 0 && size < static_cast<int>(sizeof(path));
}

/** @brief Remove only expired regular daily files, without recursing into subdirectories.
 * @param[in] directory Trusted logs directory.
 * @param[in] today Valid local day number.
 * @return ESP_OK if absent or fully scanned, otherwise an error to retry.
 */
esp_err_t prune_days(const char* directory, int today)
{
    DIR* entries = opendir(directory);
    if (!entries)
        return errno == ENOENT ? ESP_OK : file_error(errno);
    esp_err_t result = ESP_OK;
    while (true) {
        errno = 0;
        const auto* entry = readdir(entries);
        if (!entry) {
            if (errno)
                result = file_error(errno);
            break;
        }
        const std::string_view name(entry->d_name);
        if (entry->d_type != DT_REG || name.size() != 14 || name.substr(10) != ".log")
            continue;
        const auto day = log_day(name.substr(0, 10));
        if (!day || today - day < kDays)
            continue;
        Path path;
        if (!log_path(path, directory, entry->d_name))
            result = ESP_ERR_INVALID_SIZE;
        else if (unlink(path) != 0 && errno != ENOENT)
            result = file_error(errno);
    }
    if (closedir(entries) != 0)
        result = file_error(errno);
    return result;
}

/** @brief Retire a file that cannot be dated reliably across mounts or reboots.
 * @param[in] directory Trusted logs directory.
 * @return ESP_OK for successful removal or an absent log.
 */
esp_err_t clear_unsynced(const char* directory)
{
    Path path;
    if (!log_path(path, directory, "unsynced.log"))
        return ESP_ERR_INVALID_SIZE;
    struct stat status{};
    if (stat(path, &status) != 0)
        return errno == ENOENT ? ESP_OK : file_error(errno);
    if (!S_ISREG(status.st_mode))
        return ESP_ERR_INVALID_RESPONSE;
    return unlink(path) == 0 || errno == ENOENT ? ESP_OK : file_error(errno);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply the existing 2024–2099 UTC clock window before using local dates.
 * @param[in] timestamp UTC seconds.
 * @param[out] local Local calendar on success.
 * @return True for a trusted clock.
 * @endcond
 */
bool log_local_time(std::time_t timestamp, std::tm& local)
{
    return timestamp >= 1704067200 && timestamp <= 4102444799LL
           && localtime_r(&timestamp, &local) != nullptr;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Run at mount, date change or retry, independent of pending writes.
 * @param[in] directory Trusted logs directory.
 * @param[in] now Current UTC seconds.
 * @param[in] uptimeMs Time since boot in milliseconds.
 * @return ESP_OK or a cleanup error.
 * @endcond
 */
esp_err_t LogFiles::maintain(const char* directory, std::time_t now, std::int64_t uptimeMs)
{
    std::tm local{};
    today_ = log_local_time(now, local)
                 ? day_number(local.tm_year + 1900, local.tm_mon + 1, local.tm_mday)
                 : 0;
    if (uptimeMs < retryMs_)
        return ESP_OK;
    esp_err_t result = ESP_OK;
    if (today_ && today_ != scanned_) {
        result = prune_days(directory, today_);
        if (result == ESP_OK)
            scanned_ = today_;
    }
    if (uptimeMs >= expireUnsyncedMs_) {
        const auto error = clear_unsynced(directory);
        if (error == ESP_OK)
            expireUnsyncedMs_ = uptimeMs + kLogLifetimeMs;
        else
            result = error;
    }
    if (result != ESP_OK)
        retryMs_ = uptimeMs + kRetryMs;
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Do not recreate an expired daily file from a stalled writer backlog.
 * @param[in] directory Trusted logs directory.
 * @param[in] day Logger-produced date or unsynced marker.
 * @param[in] lines Complete log records.
 * @return Confirmed success or a write error with its duplication risk.
 * @endcond
 */
LogAppendResult
LogFiles::append(const char* directory, const char* day, std::string_view lines) const
{
    const bool undated = day && std::string_view(day) == "unsynced";
    const auto number = day ? log_day(day) : 0;
    if ((!undated && !number) || lines.empty()
        || lines.size() > static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()))
        return {ESP_ERR_INVALID_ARG, false};
    // The card can change between the writer's idle maintenance and append lock.
    if (today_ < 0)
        return {ESP_ERR_INVALID_STATE, false};
    if (!undated && today_ - number >= kDays)
        return {ESP_OK, false};
    Path path;
    char name[sizeof("YYYY-MM-DD.log")];
    std::snprintf(name, sizeof(name), "%s.log", day);
    if (!log_path(path, directory, name))
        return {ESP_ERR_INVALID_SIZE, false};
    int flags = O_WRONLY | O_APPEND | O_CREAT;
    if (undated) {
        if (lines.size() > kUnsyncedLogBytes)
            return {ESP_ERR_INVALID_SIZE, false};
        struct stat status{};
        if (stat(path, &status) == 0) {
            if (!S_ISREG(status.st_mode))
                return {ESP_ERR_INVALID_RESPONSE, false};
            if (static_cast<std::uint64_t>(status.st_size) > kUnsyncedLogBytes - lines.size())
                flags |= O_TRUNC;
        } else if (errno != ENOENT) {
            return {file_error(errno), false};
        }
    }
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
