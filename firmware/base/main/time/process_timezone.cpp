/**
 * @file process_timezone.cpp
 * @brief Reuse the writable TZ storage allocated by Picolibc for the lifetime of the PLC.
 */
#include "time/process_timezone.h"
#include "config/model.h"

#include <array>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <sys/lock.h>

namespace fcplcn::time {

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply the validated time zone while excluding Picolibc's time conversions.
 * @param zone Saved POSIX time zone.
 * @return ESP_OK, INVALID_ARG for unsupported input, or NO_MEM on initial allocation failure.
 * @details Picolibc 1.8.10 may orphan the previous TZ value when setenv grows it. Reserve the
 * longest supported value once and overwrite bytes in that allocation under the same recursive
 * libc lock used by setenv and localtime_r. The placeholder is never parsed by a time reader.
 * @endcond
 */
esp_err_t set_process_timezone(std::string_view zone)
{
    if (zone.empty() || zone.size() > kMaxTimezoneBytes || zone.find('\0') != zone.npos)
        return ESP_ERR_INVALID_ARG;

    __LIBC_LOCK();
    static char* storage = nullptr;
    if (!storage) {
        std::array<char, kMaxTimezoneBytes + 1> reserve;
        reserve.fill(' ');
        reserve.back() = '\0';
        if (setenv("TZ", reserve.data(), 1) != 0) {
            __LIBC_UNLOCK();
            return ESP_ERR_NO_MEM;
        }
        storage = std::getenv("TZ");
    }

    std::memcpy(storage, zone.data(), zone.size());
    storage[zone.size()] = '\0';
    tzset();
    __LIBC_UNLOCK();
    return ESP_OK;
}

}  // namespace fcplcn::time
