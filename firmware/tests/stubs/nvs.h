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
 * @param namespace_name NVS namespace to open.
 * @param mode Requested namespace access mode.
 * @param out_handle Destination for the allocated namespace handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_open(const char* namespace_name, nvs_open_mode_t mode, nvs_handle_t* out_handle);
/**
 * @brief Read a string or query its required size with the terminator.
 * @param handle Handle of the simulated resource.
 * @param key Name of the requested entry.
 * @param out_value Destination buffer or null for a length query.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_str(nvs_handle_t handle, const char* key, char* out_value, std::size_t* length);
/**
 * @brief Stage a NUL-terminated setting in the emulated namespace.
 * @param handle Handle of the simulated resource.
 * @param key Name of the requested entry.
 * @param value NUL-terminated text to persist.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_str(nvs_handle_t handle, const char* key, const char* value);
/**
 * @brief Read a binary setting or query the required buffer size.
 * @param handle Handle of the simulated resource.
 * @param key Name of the requested entry.
 * @param value Output buffer or null for a length query.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_blob(nvs_handle_t handle, const char* key, void* value, std::size_t* length);
/**
 * @brief Stage a binary setting on the selected handle.
 * @param handle Handle of the simulated resource.
 * @param key Name of the requested entry.
 * @param value Raw bytes to persist in the namespace.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_blob(nvs_handle_t handle, const char* key, const void* value, std::size_t length);
/**
 * @brief Apply staged writes subject to the configured failure mode.
 * @param handle Handle of the simulated resource.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_commit(nvs_handle_t handle);
/**
 * @brief Release the simulated namespace handle.
 * @param handle Handle of the simulated resource.
 */
void nvs_close(nvs_handle_t handle);
