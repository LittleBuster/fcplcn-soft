#pragma once

#include <cstddef>
#include <optional>

namespace chip_temperature_fake {
void set(std::optional<float> value);
std::size_t reads();
}  // namespace chip_temperature_fake
