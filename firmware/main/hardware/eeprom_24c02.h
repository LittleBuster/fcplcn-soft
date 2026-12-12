/**
 * @file eeprom_24c02.h
 * @brief 256-byte peripheral EEPROM on the profile-selected auxiliary I2C bus.
 */
#pragma once

#include <cstddef>
#include <cstdint>

#include "esp_err.h"

namespace fcplcn {

/// Addressable capacity of a 24C02 EEPROM in bytes.
inline constexpr std::size_t kEeprom24c02Capacity = 256;

/**
 * @brief Read bytes from a 24C02-compatible EEPROM on the profile-selected auxiliary I2C bus.
 * @param address Configured seven-bit slave address 0x50..0x57.
 * @param offset Starting byte offset 0..255.
 * @param[out] data Destination of at least length bytes, possibly partially filled on error.
 * @param length Nonzero byte count that fits within the 256-byte memory.
 * @return ESP_OK or an argument, readiness or transport error.
 * @pre Initialize the active board's hardware I2C buses first.
 */
esp_err_t
eeprom_24c02_read(std::uint8_t address, std::size_t offset, std::uint8_t* data, std::size_t length);

/**
 * @brief Program and read back a range without wrapping across an 8-byte write page.
 * @param address Configured seven-bit slave address 0x50..0x57.
 * @param offset Starting byte offset 0..255.
 * @param data Borrowed source valid for the duration of this call.
 * @param length Nonzero byte count that fits within the 256-byte memory.
 * @return ESP_OK after readback, ESP_ERR_INVALID_RESPONSE on mismatch, or an I2C error.
 * @details Unchanged bytes skip programming. A transfer error can leave a partly
 * programmed range. Failed data writes are not retried. The bus is released during ACK polling.
 */
esp_err_t eeprom_24c02_write(std::uint8_t address,
                             std::size_t offset,
                             const std::uint8_t* data,
                             std::size_t length);

}  // namespace fcplcn
