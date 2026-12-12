/**
 * @file process_timezone.h
 * @brief Allocation-bounded process time zone for the PLC's Picolibc runtime.
 */
#pragma once

#include <string_view>
#include "esp_err.h"

namespace fcplcn::time {

/**
 * @brief Set the process time zone using one reserved environment value.
 * @param zone Saved POSIX time zone.
 * @return ESP_OK, INVALID_ARG for unsupported input, or NO_MEM on initial allocation failure.
 * @note Callers must use this function for changes to TZ. Picolibc reads TZ under its libc lock.
 */
esp_err_t set_process_timezone(std::string_view zone);

}  // namespace fcplcn::time
