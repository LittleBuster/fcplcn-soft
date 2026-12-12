#include "hardware/chip_temperature.h"
#include "chip_temperature_fake.h"
#include <mutex>

namespace {
std::mutex sensor_mutex;
std::optional<float> sample;
std::size_t read_count = 0;
}  // namespace

std::optional<float> chip_temperature_read()
{
    const std::lock_guard lock(sensor_mutex);
    ++read_count;
    return sample;
}

namespace chip_temperature_fake {
void set(std::optional<float> value)
{
    const std::lock_guard lock(sensor_mutex);
    sample = value;
    read_count = 0;
}

std::size_t reads()
{
    const std::lock_guard lock(sensor_mutex);
    return read_count;
}
}  // namespace chip_temperature_fake
