/**
 * @file meteo_readings.h
 * @brief Read-only snapshots of selected local Meteo sensors for the PLC display.
 */
#pragma once

#include <optional>
#include <string>
#include <string_view>

enum class MeteoReadingStatus {
    Unassigned,
    Missing,
    Unavailable,
    Stale,
    Fresh,
    Incompatible,
    Disabled
};

struct MeteoDisplayReading {
    std::string name;
    MeteoReadingStatus status = MeteoReadingStatus::Unassigned;
    std::optional<double> temperatureC;
    std::optional<double> humidityPct;
};

struct MeteoDisplayReadings {
    MeteoDisplayReading room;
    MeteoDisplayReading floor;
};

/**
 * @brief Read the two display assignments from the current local Meteo configuration and cache.
 * @param[in] roomId Saved Meteo ID for room temperature and optional humidity, or empty.
 * @param[in] floorId Saved ID for a temperature-only floor sensor, or empty.
 * @return Owned snapshots. Fresh measurements alone contain values.
 * @note Acquires the controller mutex and performs no bus I/O or network requests.
 */
MeteoDisplayReadings controller_meteo_display_readings(std::string_view roomId,
                                                       std::string_view floorId);
