/**
 * @file analog_inputs.cpp
 * @brief Poll the active board ADC separately from time-sensitive digital I/O.
 */
#include "analog_inputs.h"

#include <array>
#include <memory>
#include <mutex>
#include <optional>
#include <type_traits>

#include "ads1115.h"
#include "board_profile.h"
#include "cJSON.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
constexpr char kTag[] = "fcplcn_analog";
constexpr int kPollIntervalMs = 1000;
constexpr std::uint32_t kConversionTimeoutMs = 80;
constexpr auto kChannelCount = std::extent_v<decltype(BoardOnboardI2c::analogInputs)>;

struct Reading {
    std::optional<AnalogInputReading> sample;
    esp_err_t error = ESP_ERR_INVALID_STATE;
};

std::mutex readings_mutex;
std::array<Reading, kChannelCount> readings;
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Measure one ADC input and convert it using the active board's input circuit.
 * @param input Immutable board input descriptor.
 * @return Terminal value with sample time, or a driver/conversion error.
 */
Reading read_input(const BoardAnalogInput& input)
{
    fcplcn::Ads1115::Sample sample;
    const auto error = fcplcn::analog_input_read(input.id, sample, kConversionTimeoutMs);
    if (error != ESP_OK)
        return {std::nullopt, error};
    const auto value = board_analog_terminal_value(input, sample.volts);
    if (!value)
        return {std::nullopt, ESP_ERR_INVALID_RESPONSE};
    return {AnalogInputReading{*value, esp_timer_get_time()}, ESP_OK};
}

/**
 * @brief Replace each cached observation after a bounded read of its named input.
 * @param devices Immutable ADC descriptor for the active board.
 * @note The cache lock is never held while the ADC is being read.
 */
void poll_inputs(const BoardOnboardI2c& devices)
{
    for (std::size_t channel = 0; channel < readings.size(); ++channel) {
        const auto observation = read_input(devices.analogInputs[channel]);
        const std::lock_guard<std::mutex> lock(readings_mutex);
        readings[channel] = observation;
    }
}

/**
 * @brief Run the analog polling loop below the priority of digital input sampling.
 * @note The board is immutable and the task is created only for a fitted ADC.
 */
void analog_worker(void*)
{
    const auto& devices = *board_profile_active().onboardI2c;
    while (true) {
        poll_inputs(devices);
        vTaskDelay(pdMS_TO_TICKS(kPollIntervalMs));
    }
}
}  // namespace

/**
 * @brief Start analog sampling only when the profile has an ADC.
 * @pre Call once after hardware I²C bus initialization.
 */
void analog_inputs_init()
{
    if (!board_profile_active().onboardI2c)
        return;
    if (xTaskCreate(analog_worker, kTag, 4096, nullptr, 2, nullptr) == pdPASS)
        return;
    {
        const std::lock_guard<std::mutex> lock(readings_mutex);
        for (auto& reading : readings)
            reading.error = ESP_ERR_NO_MEM;
    }
    ESP_LOGE(kTag, "Cannot start analog inputs worker");
}

/**
 * @brief Retrieve one successful, fresh cached analog input by profile ID.
 * @param id Stable identifier of a terminal in the active board profile.
 * @return Terminal value and sample time, or no observation after an error or expiry.
 * @note This accessor performs no I²C work and only holds the mutex to copy the cache.
 */
std::optional<AnalogInputReading> analog_input_cached_read(std::string_view id)
{
    const auto& devices = board_profile_active().onboardI2c;
    if (!devices)
        return std::nullopt;
    for (std::size_t channel = 0; channel < readings.size(); ++channel) {
        if (id != devices->analogInputs[channel].id)
            continue;
        std::optional<AnalogInputReading> sample;
        {
            const std::lock_guard<std::mutex> lock(readings_mutex);
            sample = readings[channel].sample;
        }
        return sample && sample->fresh(esp_timer_get_time()) ? sample : std::nullopt;
    }
    return std::nullopt;
}

/**
 * @brief Serialize the active board's cached analog readings.
 * @return Owned array with nullable values and diagnostic codes, or nullptr on allocation failure.
 * @note The sampler can be in flight. A stale or failed read never appears as a number.
 */
cJSON* analog_inputs_status_json()
{
    Json array(cJSON_CreateArray(), cJSON_Delete);
    if (!array)
        return nullptr;
    const auto& devices = board_profile_active().onboardI2c;
    if (!devices)
        return array.release();

    std::array<Reading, kChannelCount> snapshot;
    {
        const std::lock_guard<std::mutex> lock(readings_mutex);
        snapshot = readings;
    }
    const auto now = esp_timer_get_time();
    for (std::size_t channel = 0; channel < snapshot.size(); ++channel) {
        const auto& observation = snapshot[channel];
        const auto& sample = observation.sample;
        const bool fresh = sample && sample->fresh(now);
        const auto error = sample && !fresh ? ESP_ERR_TIMEOUT : observation.error;
        Json item(cJSON_CreateObject(), cJSON_Delete);
        if (!item || !cJSON_AddStringToObject(item.get(), "id", devices->analogInputs[channel].id)
            || !cJSON_AddBoolToObject(item.get(), "valid", fresh)
            || !cJSON_AddBoolToObject(item.get(), "fresh", fresh)
            || !cJSON_AddNumberToObject(item.get(), "error", error)
            || !(fresh ? cJSON_AddNumberToObject(item.get(), "value", sample->value)
                       : cJSON_AddNullToObject(item.get(), "value"))
            || !cJSON_AddItemToArray(array.get(), item.get()))
            return nullptr;
        item.release();
    }
    return array.release();
}

#ifdef FCPLCN_HARDWARE_IO_TESTING
/** @brief Execute the sampling cycle with host I²C adapters and a fake clock. */
void analog_inputs_test_poll()
{
    if (const auto& devices = board_profile_active().onboardI2c)
        poll_inputs(*devices);
}
#endif
