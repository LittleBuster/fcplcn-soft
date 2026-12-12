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
void reading(std::string_view id, const AnalogInputReading& sample)
{
    const std::lock_guard<std::mutex> lock(mutex);
    samples[std::string(id)] = sample;
}

void clear()
{
    const std::lock_guard<std::mutex> lock(mutex);
    samples.clear();
}
}  // namespace analog_fake

std::optional<AnalogInputReading> analog_input_cached_read(std::string_view id)
{
    const std::lock_guard<std::mutex> lock(mutex);
    const auto sample = samples.find(id);
    if (sample == samples.end() || !sample->second.fresh(esp_timer_get_time()))
        return std::nullopt;
    return sample->second;
}
