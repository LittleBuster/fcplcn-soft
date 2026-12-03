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
/** @brief One active contact reported by the GT911 controller. */
struct Point {
    std::uint8_t id = 0;  ///< Controller-supplied contact identifier.
    std::uint16_t x = 0;  ///< Horizontal position in the native coordinate space.
    std::uint16_t y = 0;  ///< Vertical position in the native coordinate space.
    std::uint16_t size = 0;  ///< Contact size in controller units.
};

/** @brief One complete touch frame, including an explicit release frame. */
struct Sample {
    bool updated = false;  ///< True for a new frame, including a zero-point release.
    std::size_t count = 0;  ///< Number of valid contacts at the start of points.
    std::array<Point, 5> points{};  ///< Storage for up to five simultaneous contacts.
};

/**
 * @brief Release the external reset and identify GT911 after shared I²C startup.
 * @param[in] wiring Profile bus and preferred I²C address.
 * @return ESP_OK, an invalid argument, or a reset or identification error.
 */
esp_err_t init(const BoardTouch& wiring);

/**
 * @brief Report whether the touch controller was identified this boot.
 * @return True after successful identification.
 */
bool ready();

/**
 * @brief Poll the newest complete touch frame and acknowledge it to the controller.
 * @param[out] sample New frame, or an empty sample when no frame is ready or a read fails.
 * @return ESP_OK, a driver state error, a malformed frame error, or an I²C error.
 */
esp_err_t read(Sample& sample);
}  // namespace fcplcn::gt911
