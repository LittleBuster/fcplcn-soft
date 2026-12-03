/**
 * @file ch32v003.cpp
 * @brief I2C register protocol for the Waveshare CH32V003 helper firmware.
 * @see https://github.com/waveshareteam/ESP32-S3-Touch-LCD-4/tree/main/examples/esp-idf/ioexpander
 */
#include "ch32v003.h"
#include "board_profile.h"
#include "hardware_io.h"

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
constexpr std::uint8_t kPowerHold = 1u << 5;
constexpr std::uint8_t kBuzzer = 1u << 6;

// EXIO4 (SD DAT3) remains input so its PCB pull-up selects native SD mode.
// Charge status, touch interrupt and RTC interrupt remain inputs.
constexpr std::uint8_t kOutputs = kTouchReset | kLcdReset | kPowerHold | kBuzzer;

std::mutex mutex;
bool initialized = false;
std::uint8_t outputs = 0;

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
    const auto error = write(*wiring, kOutput, desired);
    if (error == ESP_OK)
        outputs = desired;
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
    auto error = write(*wiring, kOutput, kPowerHold);
    if (error == ESP_OK)
        error = write(*wiring, kDirection, kOutputs);
    if (error == ESP_OK)
        error = write(*wiring, kPwm, 255);
    if (error == ESP_OK) {
        outputs = kPowerHold;
        initialized = true;
    }
    return error;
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
    const auto pwm = static_cast<std::uint8_t>(((100u - percent) * 255u + 50u) / 100u);
    return write(*wiring, kPwm, pwm);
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
