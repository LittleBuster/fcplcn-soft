/**
 * @file chip_temperature.cpp
 * @brief Scripted processor temperature and read counter.
 */
#include "hardware/chip_temperature.h"
#include "chip_temperature_fake.h"
#include <mutex>

namespace {
std::mutex sensor_mutex;
std::optional<float> sample;
std::size_t read_count = 0;
}  // namespace

/**
 * @brief Count a processor sensor read and return the injected sample.
 * @return Temperature in degrees Celsius, or no value when unavailable.
 */
std::optional<float> chip_temperature_read()
{
    const std::lock_guard lock(sensor_mutex);
    ++read_count;
    return sample;
}

namespace chip_temperature_fake {
/**
 * @brief Select the next simulated processor temperature.
 * @param value Chip temperature in degrees Celsius, or no reading.
 */
void set(std::optional<float> value)
{
    const std::lock_guard lock(sensor_mutex);
    sample = value;
    read_count = 0;
}

/**
 * @brief Count processor temperature requests.
 * @return Number of reads recorded by the simulated device.
 */
std::size_t reads()
{
    const std::lock_guard lock(sensor_mutex);
    return read_count;
}
}  // namespace chip_temperature_fake
