/**
 * @file esp_err.h
 * @brief ESP-IDF status codes used by the host fixture.
 */
#pragma once

#include <cstdint>
#include <cstdlib>

using esp_err_t = std::int32_t;
constexpr esp_err_t ESP_OK = 0;
constexpr esp_err_t ESP_FAIL = -1;
constexpr esp_err_t ESP_ERR_NO_MEM = 0x101;
constexpr esp_err_t ESP_ERR_INVALID_ARG = 0x102;
constexpr esp_err_t ESP_ERR_INVALID_STATE = 0x103;
constexpr esp_err_t ESP_ERR_INVALID_SIZE = 0x104;
constexpr esp_err_t ESP_ERR_INVALID_RESPONSE = 0x108;
constexpr esp_err_t ESP_ERR_NVS_NOT_FOUND = 0x1102;
constexpr esp_err_t ESP_ERR_NVS_READ_ONLY = 0x1104;
constexpr esp_err_t ESP_ERR_NVS_INVALID_LENGTH = 0x110c;

#define ESP_ERROR_CHECK(expression)                                                                \
    do {                                                                                           \
        if ((expression) != ESP_OK)                                                                \
            std::abort();                                                                          \
    } while (false)
