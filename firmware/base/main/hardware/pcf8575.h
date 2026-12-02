/**
 * @file pcf8575.h
 * @brief Raw pin observation and quasi-bidirectional output latch control.
 */
#pragma once

#include <cstdint>

#include "esp_err.h"

namespace fcplcn {

/**
 * @brief PCF8575 16-bit I/O expander on the profile-selected auxiliary I2C bus.
 * @details Bits 0..7 represent P00..P07, and bits 8..15 represent P10..P17.
 * A latch bit of 1 releases the pin to its weak source, allowing external input.
 * A latch bit of 0 drives the pin low. Pin levels and latch commands are separate.
 */
class Pcf8575 {
public:
    /**
     * @brief Select the strap-configured seven-bit address without transmitting.
     * @param address PCF8575 address 0x20 through 0x27.
     */
    explicit constexpr Pcf8575(std::uint8_t address = 0x20) : address_(address)
    {
    }

    /**
     * @brief Release every pin and initialize the software latch.
     * @return ESP_OK on I2C acknowledgment, otherwise an error.
     * @pre Initialize the profile I2C buses first. Call from task context.
     */
    esp_err_t initialize() const;

    /**
     * @brief Read the electrical state of all sixteen pins.
     * @param[out] levels Electrical HIGH bitmask, unchanged on transfer failure.
     * @return ESP_OK or an address/state/bus error.
     * @note Release any pin before using it as an input.
     */
    esp_err_t read(std::uint16_t& levels) const;

    /**
     * @brief Set the complete latch image and establish it as the software baseline.
     * @param latch A 1 releases the pin and a 0 drives it low.
     * @return ESP_OK on I2C acknowledgment, or a validation/state/bus error.
     * @note No electrical readback is implied. After an error the latch is unknown.
     */
    esp_err_t write(std::uint16_t latch) const;

    /**
     * @brief Update selected latch bits without interpreting physical inputs as output intent.
     * @param mask Bits to update.
     * @param values Latch values for selected bits. Bits outside mask are ignored.
     * @return ESP_OK, an address/bus error, or ESP_ERR_INVALID_STATE if the latch is unknown.
     * @note Call initialize or write first and after an I2C fault or known peripheral power loss.
     * Independent users of the same address share the latest acknowledged latch.
     */
    esp_err_t update(std::uint16_t mask, std::uint16_t values) const;

private:
    const std::uint8_t address_;
};

}  // namespace fcplcn
