/**
 * @file analog_inputs_fake.h
 * @brief Injection of cached analog samples for host controller tests.
 */
#pragma once

#include "hardware/analog_inputs.h"

namespace analog_fake {
/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param id Identifier of the selected device or channel.
 * @param sample Sample supplied to the simulated device.
 */
void reading(std::string_view id, const AnalogInputReading& sample);
/** @brief Discard previously injected analog samples. */
void clear();
}  // namespace analog_fake
