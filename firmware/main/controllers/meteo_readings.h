/**
 * @file meteo_readings.h
 * @brief Read-only snapshots of selected local Meteo sensors for the PLC display.
 */
#pragma once

#include <optional>
#include <string>
#include <string_view>

/** @brief Availability of a local Meteo reading selected for display. */
enum class MeteoReadingStatus {
    Unassigned,  ///< No Meteo item was selected.
    Missing,  ///< The selected item is absent from the current configuration.
    Unavailable,  ///< A current usable measurement is unavailable.
    Stale,  ///< The last successful observation expired.
    Fresh,  ///< A current temperature measurement is available.
    Disabled  ///< The Meteo module is switched off.
};

/** @brief Owned display state and optional fresh measurements for one assigned Meteo item. */
struct MeteoDisplayReading {
    std::string name;  ///< Configured name, empty while the item cannot be resolved.
    MeteoReadingStatus status = MeteoReadingStatus::Unassigned;  ///< Reading availability.
    std::optional<double> temperatureC;  ///< Fresh temperature in degrees Celsius.
    std::optional<double> humidityPct;  ///< Fresh humidity percentage when supported by the item.
};

/** @brief Both display snapshots collected under the same controller lock. */
struct MeteoDisplayReadings {
    MeteoDisplayReading room;  ///< First sensor temperature and optional humidity.
    MeteoDisplayReading floor;  ///< Second sensor temperature.
};

/**
 * @brief Read the two display assignments from the current local Meteo configuration and cache.
 * @param[in] roomId Saved Meteo ID for the first card, or empty.
 * @param[in] floorId Saved Meteo ID for the second card, or empty.
 * @return Owned snapshots. Fresh measurements alone contain values.
 * @note Acquires the controller mutex and performs no bus I/O or network requests.
 */
MeteoDisplayReadings controller_meteo_display_readings(std::string_view roomId,
                                                       std::string_view floorId);
