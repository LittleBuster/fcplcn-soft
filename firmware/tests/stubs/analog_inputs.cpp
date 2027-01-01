/**
 * @file analog_inputs.cpp
 * @brief Cached analog input fixture for temperature conversion.
 */
#include "analog_inputs_fake.h"
#include "esp_timer.h"

#include <map>
#include <mutex>
#include <string>

namespace {
std::mutex mutex;
std::map<std::string, AnalogInputReading, std::less<>> samples;
}  // namespace

namespace analog_fake {
/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param id Identifier of the selected device or channel.
 * @param sample Sample supplied to the simulated device.
 */
void reading(std::string_view id, const AnalogInputReading& sample)
{
    const std::lock_guard<std::mutex> lock(mutex);
    samples[std::string(id)] = sample;
}

/** @brief Discard previously injected analog samples. */
void clear()
{
    const std::lock_guard<std::mutex> lock(mutex);
    samples.clear();
}
}  // namespace analog_fake

/**
 * @brief Look up the latest injected sample for this analog channel.
 * @param id Identifier of the selected device or channel.
 * @return Cached reading, or no value if the input has no sample.
 */
std::optional<AnalogInputReading> analog_input_cached_read(std::string_view id)
{
    const std::lock_guard<std::mutex> lock(mutex);
    const auto sample = samples.find(id);
    if (sample == samples.end() || !sample->second.fresh(esp_timer_get_time()))
        return std::nullopt;
    return sample->second;
}
