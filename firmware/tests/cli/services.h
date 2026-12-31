/**
 * @file services.h
 * @brief Controls and observations for services called by the USB console.
 */
#pragma once

#include <cstdint>
#include <string>

namespace cli_test {
inline unsigned networkApplies = 0, timeApplies = 0, clockWrites = 0;
inline std::int64_t lastEpoch = 0;
inline std::string expectedZone;
inline unsigned restarts = 0;
}  // namespace cli_test
