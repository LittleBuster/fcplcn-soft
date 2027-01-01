/**
 * @file state_memory.h
 * @brief In-memory state device operations used by the FRAM journal.
 */
#pragma once
#include <cstddef>
#include <cstdint>
#include "esp_err.h"
/**
 * @brief Read a range from the test state-memory image.
 * @param offset Starting position in the selected data.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t state_memory_read(std::uint16_t offset, std::uint8_t* data, std::size_t length);
/**
 * @brief Apply a write to the test state-memory image.
 * @param offset Starting position in the selected data.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t state_memory_write(std::uint16_t offset, const std::uint8_t* data, std::size_t length);
