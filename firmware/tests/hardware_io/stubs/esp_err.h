/**
 * @file esp_err.h
 * @brief ESP-IDF status codes used by the host fixture.
 */
#pragma once
#include <cstdint>
using esp_err_t = std::int32_t;
constexpr esp_err_t ESP_OK = 0;
constexpr esp_err_t ESP_FAIL = -1;
constexpr esp_err_t ESP_ERR_NO_MEM = 0x101;
constexpr esp_err_t ESP_ERR_INVALID_ARG = 0x102;
constexpr esp_err_t ESP_ERR_INVALID_STATE = 0x103;
constexpr esp_err_t ESP_ERR_INVALID_SIZE = 0x104;
constexpr esp_err_t ESP_ERR_NOT_FOUND = 0x105;
constexpr esp_err_t ESP_ERR_NOT_SUPPORTED = 0x106;
constexpr esp_err_t ESP_ERR_TIMEOUT = 0x107;
constexpr esp_err_t ESP_ERR_INVALID_RESPONSE = 0x108;
constexpr esp_err_t ESP_ERR_NOT_FINISHED = 0x10c;
/**
 * @brief Format an ESP error code for host diagnostics.
 * @param error Failure code returned or injected by the fixture.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t error);
