/**
 * @file esp_err.h
 * @brief ESP-IDF status codes used by the host fixture.
 */
#pragma once

#include <cstdint>

using esp_err_t = std::int32_t;
constexpr esp_err_t ESP_OK = 0;
constexpr esp_err_t ESP_FAIL = -1;
constexpr esp_err_t ESP_ERR_INVALID_ARG = 0x102;
constexpr esp_err_t ESP_ERR_INVALID_STATE = 0x103;
/**
 * @brief Format an ESP error code for host diagnostics.
 * @param error Failure code returned or injected by the fixture.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t error);
