/**
 * @file ch32v003.h
 * @brief Onboard Waveshare helper controller over the shared I2C bus.
 */
#pragma once

#include "esp_err.h"
#include <cstdint>

namespace fcplcn::ch32v003 {

struct BatteryReading {
    std::uint16_t raw = 0;
    float volts = 0;
};

struct Status {
    std::uint8_t pinLevels = 0;  ///< Raw EXIO0..7 levels.
    std::uint8_t rtcInterrupt = 0;  ///< Helper RTC interrupt register.
    BatteryReading battery;
};

/** @brief Hold board power on, leave panel and touch in reset, and silence the buzzer. */
esp_err_t init();

esp_err_t set_lcd_reset(bool asserted);
esp_err_t set_touch_reset(bool asserted);
esp_err_t set_backlight(std::uint8_t percent);
esp_err_t set_buzzer(bool enabled);
esp_err_t set_power_hold(bool enabled);

/** @brief Read the 10-bit battery ADC and apply the board's divider conversion. */
esp_err_t read_battery(BatteryReading& result);
esp_err_t read_status(Status& result);

}  // namespace fcplcn::ch32v003
