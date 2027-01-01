/**
 * @file nvs.h
 * @brief Nonvolatile storage types and operations used by the test adapter.
 */
#pragma once
#include <cstddef>
#include <cstdint>
#include "esp_err.h"
using nvs_handle_t = std::uint32_t;

enum nvs_open_mode_t { NVS_READONLY = 0, NVS_READWRITE = 1 };

/**
 * @brief Resolve a namespace and allocate a simulated NVS handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_open(const char*, nvs_open_mode_t, nvs_handle_t*);
/**
 * @brief Read a binary setting or query the required buffer size.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_blob(nvs_handle_t, const char*, void*, std::size_t*);
/**
 * @brief Stage a binary setting on the selected handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_blob(nvs_handle_t, const char*, const void*, std::size_t);
/**
 * @brief Read a string or query its required size with the terminator.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_str(nvs_handle_t, const char*, char*, std::size_t*);
/**
 * @brief Stage a NUL-terminated setting in the emulated namespace.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_str(nvs_handle_t, const char*, const char*);
/**
 * @brief Remove a setting from the test namespace.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_erase_key(nvs_handle_t, const char*);
/**
 * @brief Apply staged writes subject to the configured failure mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_commit(nvs_handle_t);
/** @brief Release the simulated namespace handle. */
void nvs_close(nvs_handle_t);
