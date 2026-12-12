#pragma once

#include "hardware/analog_inputs.h"

namespace analog_fake {
void reading(std::string_view id, const AnalogInputReading& sample);
void clear();
}  // namespace analog_fake
