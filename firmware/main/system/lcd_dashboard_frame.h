/**
 * @file lcd_dashboard_frame.h
 * @brief Frame data and rendering for the local RGB Meteo dashboard.
 */
#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include "controllers/meteo_readings.h"

namespace fcplcn::lcd_dashboard {

inline constexpr int kWidth = 480;  ///< Native dashboard width in pixels.
inline constexpr int kHeight = 480;  ///< Native dashboard height in pixels.

/** @brief Dashboard overview or one of its two sensor detail screens. */
enum class Screen {
    Home,  ///< Overview with the assigned sensor cards.
    Room,  ///< First sensor temperature and available humidity.
    Floor  ///< Second sensor temperature.
};
/** @brief Status of the sensor assigned to a tile. */
using Status = MeteoReadingStatus;

/** @brief Sensor data and state displayed on one dashboard card. */
struct Tile {
    std::string name;  ///< Label of the assigned sensor.
    Status status = Status::Unassigned;  ///< Assignment and sample freshness status.
    std::optional<int> temperatureTenths;  ///< Temperature in tenths of a degree Celsius.
    std::optional<int> humidityTenths;  ///< Relative humidity in tenths of a percent.

    /**
     * @brief Compare all visible tile data.
     * @param[in] other Tile to compare with this one.
     * @return True when the two tiles have identical data and status.
     */
    bool operator==(const Tile& other) const
    {
        return name == other.name && status == other.status
               && temperatureTenths == other.temperatureTenths
               && humidityTenths == other.humidityTenths;
    }
};

/** @brief Complete renderer input for one dashboard frame. */
struct Frame {
    Screen screen = Screen::Home;  ///< Currently displayed page.
    Tile room;  ///< First sensor tile state.
    Tile floor;  ///< Second sensor tile state.
    std::string ipv4;  ///< Current IP address text, empty when unavailable.

    /**
     * @brief Compare the rendered page, its sensor data and network label.
     * @param[in] other Frame to compare with this one.
     * @return True when all stored fields match.
     */
    bool operator==(const Frame& other) const
    {
        return screen == other.screen && room == other.room && floor == other.floor
               && ipv4 == other.ipv4;
    }
};

/**
 * @brief Draw the current dashboard into a kWidth × kHeight RGB565 buffer.
 * @param[out] pixels Caller-owned output pixel buffer.
 * @param[in] frame Current page and the two sensor tiles.
 * @param[in] productName Product label shown by the dashboard.
 */
void render(std::uint16_t* pixels, const Frame& frame, std::string_view productName);

/**
 * @brief Resolve a tap against the targets visible on the current page.
 * @param[in] frame Current page and sensor assignments.
 * @param[in] x Horizontal coordinate in native pixels.
 * @param[in] y Vertical coordinate in native pixels.
 * @return Screen to show after processing the tap.
 */
Screen tap(const Frame& frame, int x, int y);

}  // namespace fcplcn::lcd_dashboard
