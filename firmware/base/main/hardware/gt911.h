/**
 * @file gt911.h
 * @brief Five-point capacitive touch over the shared I²C bus.
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include "esp_err.h"

struct BoardTouch;

namespace fcplcn::gt911 {
struct Point {
    std::uint8_t id = 0;
    std::uint16_t x = 0;
    std::uint16_t y = 0;
    std::uint16_t size = 0;
};

struct Sample {
    bool updated = false;  ///< True for a new frame, including a zero-point release.
    std::size_t count = 0;
    std::array<Point, 5> points{};
};

/** @brief Release the external reset and identify GT911 after shared I²C startup. */
esp_err_t init(const BoardTouch& wiring);

/** @brief Report whether the touch controller was identified this boot. */
bool ready();

/** @brief Poll the newest complete touch frame and acknowledge it to the controller. */
esp_err_t read(Sample& sample);
}  // namespace fcplcn::gt911
