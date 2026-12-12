/**
 * @file eeprom_ready.h
 * @brief Shared readiness policy for I2C EEPROM devices with autonomous programming cycles.
 */
#pragma once

#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "hardware_io.h"

namespace fcplcn::eeprom_detail {

/**
 * @brief Wait for a write-direction ACK until a monotonic readiness deadline.
 * @param bus Profile bus identifier for the selected EEPROM.
 * @param address Seven-bit address.
 * @param timeoutMs Programming-cycle deadline in milliseconds.
 * @return ESP_OK for ACK, ESP_ERR_TIMEOUT for persistent NACK, or the first bus error.
 * @pre The caller owns the EEPROM lock. The shared hardware lock is acquired per probe.
 * @details A bus error can consume the separate 20-ms transfer timeout. Scheduling
 * and bus contention may extend the wall time. An ACK after the deadline fails.
 */
inline esp_err_t wait_ready(std::string_view bus, std::uint8_t address, std::uint32_t timeoutMs)
{
    constexpr std::uint32_t pollPauseUs = 500;
    constexpr std::uint32_t probeTimeoutMs = 20;
    const auto deadline = esp_timer_get_time() + timeoutMs * 1000LL;
    for (;;) {
        if (esp_timer_get_time() >= deadline)
            return ESP_ERR_TIMEOUT;
        const auto result = hardware_i2c_probe(bus, address, probeTimeoutMs);
        if (result != ESP_OK && result != ESP_ERR_NOT_FOUND)
            return result;
        if (esp_timer_get_time() > deadline)
            return ESP_ERR_TIMEOUT;
        if (result == ESP_OK)
            return ESP_OK;
        esp_rom_delay_us(pollPauseUs);
    }
}

}  // namespace fcplcn::eeprom_detail
