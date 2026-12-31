/**
 * @file ch32v003.h
 * @brief Onboard Waveshare helper controller over the shared I2C bus.
 */
#pragma once

#include "esp_err.h"
#include <cstdint>

namespace fcplcn::ch32v003 {

/** @brief Battery measurement from the helper's ADC. */
struct BatteryReading {
    std::uint16_t raw = 0;  ///< Raw 10-bit ADC result.
    float volts = 0;  ///< Battery voltage after applying the board divider ratio.
};

/** @brief Snapshot of helper inputs and battery measurement. */
struct Status {
    std::uint8_t pinLevels = 0;  ///< Raw EXIO0..7 levels.
    std::uint8_t rtcInterrupt = 0;  ///< Helper RTC interrupt register.
    BatteryReading battery;  ///< Battery sample included in the snapshot.
};

/** @brief Result of the latest I2C refresh or failed helper transfer. */
struct Health {
    esp_err_t error = ESP_ERR_INVALID_STATE;  ///< Latest helper result, ESP_OK when healthy.
    std::uint32_t recoveries = 0;  ///< Successful refreshes after a recorded fault.
    bool lcdResetObserved = false;  ///< A previously released LCD reset read back asserted.
};

/** @brief Hold board power on, leave panel and touch in reset, and silence the buzzer. */
esp_err_t init();

/** @brief Reapply the last acknowledged helper settings at a bounded interval. */
void poll();

/** @brief Copy recovery status without an I2C transaction. */
Health health();

esp_err_t set_lcd_reset(bool asserted);
esp_err_t set_touch_reset(bool asserted);
esp_err_t set_backlight(std::uint8_t percent);
esp_err_t set_buzzer(bool enabled);
esp_err_t set_power_hold(bool enabled);

/** @brief Read the 10-bit battery ADC and apply the board's divider conversion. */
esp_err_t read_battery(BatteryReading& result);
esp_err_t read_status(Status& result);

}  // namespace fcplcn::ch32v003
