/**
 * @file ch32v003.cpp
 * @brief I2C register protocol for the Waveshare CH32V003 helper firmware.
 * @see https://github.com/waveshareteam/ESP32-S3-Touch-LCD-4/tree/main/examples/esp-idf/ioexpander
 * @see
 * https://components.espressif.com/components/waveshare/custom_io_expander_ch32v003/versions/2.0.0
 */
#include "ch32v003.h"
#include "board_profile.h"
#include "hardware_io.h"
#include "esp_timer.h"
#include "plc_log.h"

#include <array>
#include <mutex>

namespace fcplcn::ch32v003 {
namespace {
constexpr std::uint8_t kDirection = 0x02;  // 1 enables push-pull output.
constexpr std::uint8_t kOutput = 0x03;
constexpr std::uint8_t kInput = 0x04;
constexpr std::uint8_t kPwm = 0x05;
constexpr std::uint8_t kAdc = 0x06;
constexpr std::uint8_t kRtcInterrupt = 0x07;

constexpr std::uint8_t kTouchReset = 1u << 1;
constexpr std::uint8_t kLcdReset = 1u << 3;
constexpr std::uint8_t kSdDat3 = 1u << 4;
constexpr std::uint8_t kPowerHold = 1u << 5;
constexpr std::uint8_t kBuzzer = 1u << 6;

// EXIO4 (SD DAT3) remains input so its PCB pull-up selects native SD mode.
// Charge status, touch interrupt and RTC interrupt remain inputs.
constexpr std::uint8_t kOutputs = kTouchReset | kLcdReset | kPowerHold | kBuzzer;
constexpr std::int64_t kRefreshUs = 1'000'000;

std::mutex mutex;
bool initialized = false;
std::uint8_t outputs = kPowerHold;
std::uint8_t pwm = 255;  // PCB backlight polarity: 255 is off.
std::int64_t next_refresh_us = 0;
Health recovery;

/**
 * @brief Write one register through the shared I²C service.
 * @param[in] wiring Bus and address from the active profile.
 * @param[in] reg Helper register index.
 * @param[in] value Complete byte to write.
 * @return ESP_OK or the I²C error.
 */
esp_err_t write(const BoardCh32v003& wiring, std::uint8_t reg, std::uint8_t value)
{
    return hardware_i2c_write(wiring.i2cBusId, wiring.address, reg, &value, 1);
}

/**
 * @brief Read one register through the shared I²C service.
 * @param[in] wiring Bus and address from the active profile.
 * @param[in] reg Helper register index.
 * @param[out] value Register contents on success.
 * @return ESP_OK or the I²C error.
 */
esp_err_t read(const BoardCh32v003& wiring, std::uint8_t reg, std::uint8_t& value)
{
    return hardware_i2c_read(wiring.i2cBusId, wiring.address, reg, &value, 1);
}

/**
 * @brief Compare the configured outputs with the actual pin levels.
 * @param wiring Active profile's CH32V003 connection.
 * @param expected Intended output latch; unrelated input pins are ignored.
 * @return ESP_OK, ESP_ERR_INVALID_RESPONSE for mismatching pins, or an I2C error.
 * @pre Hold the helper mutex.
 */
esp_err_t verify_levels(const BoardCh32v003& wiring, std::uint8_t expected)
{
    std::uint8_t levels;
    const auto error = read(wiring, kInput, levels);
    if (error != ESP_OK)
        return error;
    if ((outputs & expected & kLcdReset) != 0 && (levels & kLcdReset) == 0
        && !recovery.lcdResetObserved) {
        recovery.lcdResetObserved = true;
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "io",
                           "CH32V003: обнаружен сброс LCD. При пропаже изображения "
                           "перезапустите ПЛК");
    }
    return ((levels ^ expected) & kOutputs) == 0 ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}

/**
 * @brief Restore the intended latch, direction and PWM, then check actual output levels.
 * @param wiring Active profile's CH32V003 connection.
 * @return ESP_OK after verifying levels, or the first communication or verification error.
 * @pre Hold the helper mutex.
 * @details The Waveshare component exposes only software shadows for direction and latch,
 * and no PWM readback. A periodic refresh also repairs silent resets. Preload the image
 * before selecting outputs; keep the SD DAT3 latch high even if its direction had drifted.
 */
esp_err_t refresh(const BoardCh32v003& wiring)
{
    auto error = write(wiring, kOutput, outputs | kSdDat3);
    if (error == ESP_OK)
        error = write(wiring, kDirection, kOutputs);
    if (error == ESP_OK)
        error = write(wiring, kPwm, pwm);
    return error == ESP_OK ? verify_levels(wiring, outputs) : error;
}

/**
 * @brief Mark a helper transfer failure and cancel any latched buzzer command.
 * @param error Failed helper operation result.
 * @pre Hold the helper mutex.
 */
void record_failure(esp_err_t error)
{
    if (recovery.error != error)
        fcplcn::log::write(
            fcplcn::log::Level::Warning, "io", "CH32V003: %s", esp_err_to_name(error));
    recovery.error = error;
    outputs &= static_cast<std::uint8_t>(~kBuzzer);
}

/**
 * @brief Update selected latch bits without changing the other outputs.
 * @param[in] mask Bitmap of outputs to update.
 * @param[in] high Desired electrical level of the selected outputs.
 * @return ESP_OK, an unsupported or uninitialized driver error, or the I²C error.
 * @note Serializes writes and updates the latch shadow after a successful transfer.
 */
esp_err_t set_output(std::uint8_t mask, bool high)
{
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;

    const std::lock_guard lock(mutex);
    if (!initialized)
        return ESP_ERR_INVALID_STATE;
    const auto desired = static_cast<std::uint8_t>(high ? outputs | mask : outputs & ~mask);
    auto error = write(*wiring, kOutput, desired | kSdDat3);
    // Releasing SYS_EN can power down the helper before another transaction is possible.
    if (error == ESP_OK && (mask != kPowerHold || high))
        error = verify_levels(*wiring, desired);
    if (error == ESP_OK)
        outputs = desired;
    else
        record_failure(error);
    return error;
}

/**
 * @brief Decode the helper's little-endian 10-bit battery ADC.
 * @param[in] wiring Bus and address from the active profile.
 * @param[out] result ADC code and divider-adjusted voltage on success.
 * @return ESP_OK, an out-of-range response error, or the I²C error.
 * @pre Hold the helper mutex.
 */
esp_err_t sample_battery(const BoardCh32v003& wiring, BatteryReading& result)
{
    std::array<std::uint8_t, 2> data{};
    const auto error =
        hardware_i2c_read(wiring.i2cBusId, wiring.address, kAdc, data.data(), data.size());
    if (error != ESP_OK)
        return error;
    const auto raw = static_cast<std::uint16_t>(data[0] | (std::uint16_t{data[1]} << 8));
    if (raw > 1023)
        return ESP_ERR_INVALID_RESPONSE;
    result = {raw, raw * (3.3F * 3.0F / 1023.0F)};
    return ESP_OK;
}
}  // namespace

/**
 * @brief Set safe reset, power, buzzer and backlight levels for the fitted helper.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED without a helper, or the I²C error.
 * @pre Initialize the profile's shared I²C bus first.
 * @note Successful initialization is idempotent and serialized with accessors.
 */
esp_err_t init()
{
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;

    const std::lock_guard lock(mutex);
    if (initialized)
        return ESP_OK;

    // Preload the output latch before enabling outputs, keeping SYS_EN high
    // and both panels held in reset. PWM is inverted on revision V4.0.
    const auto error = refresh(*wiring);
    if (error == ESP_OK) {
        recovery.error = ESP_OK;
        initialized = true;
        next_refresh_us = esp_timer_get_time() + kRefreshUs;
    } else {
        record_failure(error);
    }
    return error;
}

/**
 * @brief Refresh established outputs without pulsing resets or changing SDMMC ownership.
 * @details Runs outside the shared I2C state mutex. A failed transfer gets at most one
 * refresh per second. Initial pin sequencing remains with board startup.
 */
void poll()
{
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return;
    const std::lock_guard lock(mutex);
    const auto now = esp_timer_get_time();
    if (!initialized || now < next_refresh_us)
        return;
    next_refresh_us = now + kRefreshUs;
    auto error = verify_levels(*wiring, outputs);
    if (error != ESP_OK) {
        record_failure(error);
        if (error != ESP_ERR_INVALID_RESPONSE)
            return;
    }
    error = refresh(*wiring);
    if (error != ESP_OK) {
        record_failure(error);
        return;
    }
    if (recovery.error != ESP_OK) {
        ++recovery.recoveries;
        fcplcn::log::write(fcplcn::log::Level::Info, "io", "Восстановлен CH32V003");
    }
    recovery.error = ESP_OK;
}

/**
 * @brief Return cached CH32 health and the number of observable recoveries.
 * @return Copy of the latest refresh state without touching the I2C bus.
 */
Health health()
{
    const std::lock_guard lock(mutex);
    return recovery;
}

/**
 * @brief Control the active-low LCD reset line.
 * @param[in] asserted True to hold the LCD in reset.
 * @return ESP_OK, a driver state error, or the I²C error.
 */
esp_err_t set_lcd_reset(bool asserted)
{
    return set_output(kLcdReset, !asserted);
}

/**
 * @brief Control the active-low touch reset line.
 * @param[in] asserted True to hold the touch controller in reset.
 * @return ESP_OK, a driver state error, or the I²C error.
 */
esp_err_t set_touch_reset(bool asserted)
{
    return set_output(kTouchReset, !asserted);
}

/**
 * @brief Set LCD brightness using the board's active-low PWM.
 * @param[in] percent Desired brightness from zero to one hundred.
 * @return ESP_OK, an argument or driver state error, or the I²C error.
 */
esp_err_t set_backlight(std::uint8_t percent)
{
    if (percent > 100)
        return ESP_ERR_INVALID_ARG;
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;

    const std::lock_guard lock(mutex);
    if (!initialized)
        return ESP_ERR_INVALID_STATE;
    const auto desired = static_cast<std::uint8_t>(((100u - percent) * 255u + 50u) / 100u);
    const auto error = write(*wiring, kPwm, desired);
    if (error == ESP_OK)
        pwm = desired;
    else
        record_failure(error);
    return error;
}

/**
 * @brief Switch the onboard active-high buzzer.
 * @param[in] enabled True to sound the buzzer.
 * @return ESP_OK, a driver state error, or the I²C error.
 */
esp_err_t set_buzzer(bool enabled)
{
    return set_output(kBuzzer, enabled);
}

/**
 * @brief Set the board's power-hold output.
 * @param[in] enabled False releases power hold and may turn off the board.
 * @return ESP_OK, a driver state error, or the I²C error.
 */
esp_err_t set_power_hold(bool enabled)
{
    return set_output(kPowerHold, enabled);
}

/**
 * @brief Sample the voltage at the battery connector.
 * @param[out] result ADC code and voltage on success.
 * @return ESP_OK, a driver state or invalid response error, or the I²C error.
 */
esp_err_t read_battery(BatteryReading& result)
{
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;

    const std::lock_guard lock(mutex);
    return initialized ? sample_battery(*wiring, result) : ESP_ERR_INVALID_STATE;
}

/**
 * @brief Sample pin levels, the RTC interrupt register and the battery ADC.
 * @param[out] result Filled only after all register reads succeed.
 * @return ESP_OK, a driver state or invalid response error, or the first I²C error.
 */
esp_err_t read_status(Status& result)
{
    const auto& wiring = board_profile_active().ch32v003;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;

    const std::lock_guard lock(mutex);
    if (!initialized)
        return ESP_ERR_INVALID_STATE;
    Status sampled;
    auto error = read(*wiring, kInput, sampled.pinLevels);
    if (error == ESP_OK)
        error = read(*wiring, kRtcInterrupt, sampled.rtcInterrupt);
    if (error == ESP_OK)
        error = sample_battery(*wiring, sampled.battery);
    if (error == ESP_OK)
        result = sampled;
    return error;
}

}  // namespace fcplcn::ch32v003
