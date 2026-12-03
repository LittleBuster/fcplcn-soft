/**
 * @file lcd_dashboard_frame.h
 * @brief Frame data and rendering for the local RGB thermostat dashboard.
 */
#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include "controllers/meteo_readings.h"

namespace fcplcn::lcd_dashboard {

inline constexpr int kWidth = 480;
inline constexpr int kHeight = 480;

enum class Screen { Home, Room, Floor };
using Status = MeteoReadingStatus;

struct Tile {
    std::string name;
    Status status = Status::Unassigned;
    std::optional<int> temperatureTenths;
    std::optional<int> humidityTenths;

    bool operator==(const Tile& other) const
    {
        return name == other.name && status == other.status
               && temperatureTenths == other.temperatureTenths
               && humidityTenths == other.humidityTenths;
    }
};

struct Frame {
    Screen screen = Screen::Home;
    Tile room;
    Tile floor;
    std::string ipv4;

    bool operator==(const Frame& other) const
    {
        return screen == other.screen && room == other.room && floor == other.floor
               && ipv4 == other.ipv4;
    }
};

/** @brief Draw the current dashboard into a kWidth × kHeight RGB565 buffer. */
void render(std::uint16_t* pixels, const Frame& frame, std::string_view productName);

/** @brief Resolve a tap against the visible cards in native display coordinates. */
Screen tap(const Frame& frame, int x, int y);

}  // namespace fcplcn::lcd_dashboard
