/**
 * @file ads1115.cpp
 * @brief Bounded single-shot ADS1115 conversions using the profile-selected I2C bus.
 * @details Texas Instruments SBAS444E, Config and Conversion register definitions.
 */
#include "ads1115.h"

#include <array>
#include <mutex>

#include "board_profile.h"
#include "hardware_io.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace fcplcn {
namespace {
constexpr std::uint8_t kFirstAddress = 0x48;
constexpr std::uint8_t kLastAddress = 0x4b;
constexpr std::uint8_t kConversionRegister = 0;
constexpr std::uint8_t kConfigRegister = 1;
constexpr std::uint16_t kStartOrReady = 0x8000;
constexpr std::uint16_t kSingleShot = 0x0100;
constexpr std::uint16_t kComparatorDisabled = 0x0003;
constexpr std::array<float, 6> kRangesVolts{6.144F, 4.096F, 2.048F, 1.024F, 0.512F, 0.256F};
std::array<std::mutex, kLastAddress - kFirstAddress + 1> address_mutexes;

/**
 * @brief Read one ADS1115 big-endian register.
 * @param address ADS1115 address.
 * @param reg Pointer register value.
 * @param[out] word Decoded register value, unchanged on I2C error.
 * @return Shared I2C read result.
 */
esp_err_t read_register(std::uint8_t address, std::uint8_t reg, std::uint16_t& word)
{
    std::uint8_t bytes[2]{};
    const auto error = hardware_i2c_read(kPeripheralI2cBusId, address, reg, bytes, sizeof(bytes));
    if (error == ESP_OK)
        word = static_cast<std::uint16_t>((std::uint16_t{bytes[0]} << 8) | bytes[1]);
    return error;
}

/**
 * @brief Write the big-endian configuration word.
 * @param address ADS1115 address.
 * @param config Config register value.
 * @return Shared I2C write result.
 */
esp_err_t write_config(std::uint8_t address, std::uint16_t config)
{
    const std::uint8_t bytes[]{static_cast<std::uint8_t>(config >> 8),
                               static_cast<std::uint8_t>(config)};
    return hardware_i2c_write(kPeripheralI2cBusId, address, kConfigRegister, bytes, sizeof(bytes));
}

/**
 * @brief Poll the operational-status bit while enforcing a monotonic deadline.
 * @param address ADS1115 I2C address.
 * @param config Expected configuration, or zero when waiting for a previous conversion.
 * @param deadlineUs Absolute monotonic cutoff in microseconds.
 * @return ESP_OK when idle with the requested configuration, otherwise an error.
 */
esp_err_t wait_idle(std::uint8_t address, std::uint16_t config, std::int64_t deadlineUs)
{
    while (esp_timer_get_time() < deadlineUs) {
        std::uint16_t observed = 0;
        const auto error = read_register(address, kConfigRegister, observed);
        if (error != ESP_OK)
            return error;
        if (esp_timer_get_time() >= deadlineUs)
            return ESP_ERR_TIMEOUT;
        if (config != 0 && (observed & ~kStartOrReady) != config)
            return ESP_ERR_INVALID_RESPONSE;
        if ((observed & kStartOrReady) != 0)
            return ESP_OK;
        vTaskDelay(1);
    }
    return ESP_ERR_TIMEOUT;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Start and read a new single-shot measurement on the strapped address.
 * @param options Multiplexer selection, voltage range and data rate.
 * @param[out] result Complete ADC measurement and converted voltage.
 * @param timeoutMs Conversion and transfer timeout after locking the address.
 * @return ESP_OK, validation error, timeout, configuration mismatch, or shared bus error.
 * @endcond
 */
esp_err_t Ads1115::sample(const Options& options, Sample& result, std::uint32_t timeoutMs) const
{
    const auto input = static_cast<std::uint16_t>(options.input);
    const auto range = static_cast<std::uint16_t>(options.range);
    const auto rate = static_cast<std::uint16_t>(options.rate);
    if (address_ < kFirstAddress || address_ > kLastAddress || input > 7
        || range >= kRangesVolts.size() || rate > 7 || timeoutMs == 0 || timeoutMs > 1000)
        return ESP_ERR_INVALID_ARG;

    const std::uint16_t config =
        (input << 12) | (range << 9) | kSingleShot | (rate << 5) | kComparatorDisabled;
    std::lock_guard<std::mutex> lock(address_mutexes[address_ - kFirstAddress]);
    const auto deadlineUs = esp_timer_get_time() + 1000LL * timeoutMs;

    std::uint16_t previous = 0;
    auto error = read_register(address_, kConfigRegister, previous);
    if (error != ESP_OK)
        return error;
    if ((previous & (kSingleShot | kStartOrReady)) != (kSingleShot | kStartOrReady)) {
        // A running conversion ignores a new single-shot start. If it is continuous, stop it first.
        if ((previous & kSingleShot) == 0) {
            if (esp_timer_get_time() >= deadlineUs)
                return ESP_ERR_TIMEOUT;
            error = write_config(address_, config);
            if (error != ESP_OK)
                return error;
        }
        error = wait_idle(address_, 0, deadlineUs);
        if (error != ESP_OK)
            return error;
    }
    if (esp_timer_get_time() >= deadlineUs)
        return ESP_ERR_TIMEOUT;
    error = write_config(address_, config | kStartOrReady);
    if (error != ESP_OK)
        return error;
    error = wait_idle(address_, config, deadlineUs);
    if (error != ESP_OK)
        return error;

    std::uint16_t word = 0;
    error = read_register(address_, kConversionRegister, word);
    if (error != ESP_OK)
        return error;
    if (esp_timer_get_time() >= deadlineUs)
        return ESP_ERR_TIMEOUT;
    // Decode two's complement without an implementation-defined unsigned-to-signed narrowing.
    const auto signedCounts =
        word < kStartOrReady ? std::int32_t{word} : std::int32_t{word} - 65536;
    result = {static_cast<std::int16_t>(signedCounts),
              signedCounts * (kRangesVolts[range] / 32768.0F)};
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Resolve a named board input and sample its single-ended ADC channel.
 * @param id Exact stable analog input identifier.
 * @param[out] result Code and input voltage at the ADC pin, unchanged on failure.
 * @param timeoutMs Conversion timeout passed to the ADS1115 driver.
 * @return ESP_OK, ESP_ERR_NOT_FOUND for an unknown input, or a driver error.
 * @endcond
 */
esp_err_t analog_input_read(std::string_view id, Ads1115::Sample& result, std::uint32_t timeoutMs)
{
    const auto& devices = board_profile_active().onboardI2c;
    if (!devices)
        return ESP_ERR_NOT_FOUND;

    constexpr std::array channels{Ads1115::Input::Single0,
                                  Ads1115::Input::Single1,
                                  Ads1115::Input::Single2,
                                  Ads1115::Input::Single3};
    for (std::size_t channel = 0; channel < channels.size(); ++channel) {
        const auto* name = devices->analogInputs[channel].id;
        if (name && id == name)
            return Ads1115(devices->ads1115Address).sample({channels[channel]}, result, timeoutMs);
    }
    return ESP_ERR_NOT_FOUND;
}

}  // namespace fcplcn
