/**
 * @file chip_temperature_fake.h
 * @brief Host controls for processor temperature sampling.
 */
#pragma once

#include <cstddef>
#include <optional>

namespace chip_temperature_fake {
/**
 * @brief Select the next simulated processor temperature.
 * @param value Chip temperature in degrees Celsius, or no reading.
 */
void set(std::optional<float> value);
/**
 * @brief Count processor temperature requests.
 * @return Number of reads recorded by the simulated device.
 */
std::size_t reads();
}  // namespace chip_temperature_fake
