/**
 * @file ads1115.h
 * @brief Signed single-shot measurements on the profile-selected auxiliary I2C bus.
 */
#pragma once

#include <cstdint>
#include <string_view>

#include "esp_err.h"

namespace fcplcn {

/** @brief Texas Instruments ADS1115 delta-sigma ADC on the profile-selected auxiliary I2C bus. */
class Ads1115 {
public:
    /** @brief Config register MUX selections, expressed as positive minus negative input. */
    enum class Input : std::uint8_t {
        Diff01,  ///< AIN0 minus AIN1.
        Diff03,  ///< AIN0 minus AIN3.
        Diff13,  ///< AIN1 minus AIN3.
        Diff23,  ///< AIN2 minus AIN3.
        Single0,  ///< AIN0 relative to ADC ground.
        Single1,  ///< AIN1 relative to ADC ground.
        Single2,  ///< AIN2 relative to ADC ground.
        Single3,  ///< AIN3 relative to ADC ground.
    };

    /**
     * @brief Magnitude of the selected bipolar PGA full-scale range in millivolts.
     * @note Every analog pin must stay within its permitted range relative to ADC GND and VDD.
     */
    enum class Range : std::uint8_t {
        Millivolts6144,
        Millivolts4096,
        Millivolts2048,
        Millivolts1024,
        Millivolts512,
        Millivolts256,
    };

    /** @brief Rate of the ADC's internal conversion, in samples per second. */
    enum class Rate : std::uint8_t {
        Sps8,
        Sps16,
        Sps32,
        Sps64,
        Sps128,
        Sps250,
        Sps475,
        Sps860,
    };

    /** @brief Per-measurement input, voltage range and data rate. */
    struct Options {
        Input input = Input::Single0;  ///< ADC multiplexer selection.
        Range range = Range::Millivolts4096;  ///< Bipolar PGA full-scale range.
        Rate rate = Rate::Sps128;  ///< Conversion rate in samples per second.
    };

    /** @brief One completed measurement. The sign follows the chosen input order. */
    struct Sample {
        std::int16_t counts = 0;  ///< Signed 16-bit ADC result.
        float volts = 0.0F;  ///< Input voltage difference calculated from the selected PGA.
    };

    /**
     * @brief Select the strap-configured seven-bit address without transmitting.
     * @param address ADS1115 address 0x48 through 0x4b.
     */
    explicit constexpr Ads1115(std::uint8_t address = 0x48) : address_(address)
    {
    }

    /**
     * @brief Configure and wait for one new measurement with the comparator disabled.
     * @param options Multiplexer selection, full-scale range and sampling rate.
     * @param[out] result Signed sample and voltage. Unchanged on failure.
     * @param timeoutMs Maximum measurement window after acquiring the address lock, 1..1000 ms.
     * @return ESP_OK, validation or bus error, ESP_ERR_INVALID_RESPONSE on changed configuration,
     * or ESP_ERR_TIMEOUT if no result is obtained within the measurement window.
     * @pre Initialize the profile I2C buses first. Call from task context.
     * @note The shared I2C lock is held only during transfers. A waiting task or an already
     * started bus transaction may exceed the deadline, but a late sample is never accepted.
     */
    esp_err_t sample(const Options& options, Sample& result, std::uint32_t timeoutMs = 300) const;

private:
    const std::uint8_t address_;
};

/**
 * @brief Sample an analog input named in the active board profile.
 * @param id Stable profile channel ID, for example sensA-0/1.
 * @param[out] result ADC code and voltage at the ADC pin. Unchanged on failure.
 * @param timeoutMs Conversion timeout after acquiring the address lock, 1..1000 ms.
 * @return ESP_OK, ESP_ERR_NOT_FOUND for an unknown input, or a driver error.
 * @pre Initialize the profile I2C buses and call from task context.
 */
esp_err_t
analog_input_read(std::string_view id, Ads1115::Sample& result, std::uint32_t timeoutMs = 300);

}  // namespace fcplcn
