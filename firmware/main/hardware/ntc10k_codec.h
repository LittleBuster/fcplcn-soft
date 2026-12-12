/**
 * @file ntc10k_codec.h
 * @brief Convert a loaded 3.3 V divider with a 10 kΩ NTC to temperature.
 */
#pragma once

#include <cmath>
#include <optional>

inline constexpr int kNtc10kDefaultBeta = 3950;  ///< Default thermistor Beta in kelvins.
inline constexpr int kNtc10kMinBeta = 2000;  ///< Minimum accepted Beta in kelvins.
inline constexpr int kNtc10kMaxBeta = 6000;  ///< Maximum accepted Beta in kelvins.
inline constexpr int kNtc10kDefaultReferenceMv = 1240;  ///< Default calibration voltage in mV.
inline constexpr int kNtc10kMinReferenceMv = 500;  ///< Minimum accepted reference in mV.
inline constexpr int kNtc10kMaxReferenceMv = 1650;  ///< Maximum accepted reference in mV.

/**
 * @brief Check the Beta constant and voltage measured with a 10 kΩ reference resistor.
 * @param[in] beta Thermistor Beta in kelvins.
 * @param[in] referenceMv Measured calibration voltage in millivolts.
 * @return True when both values are within their supported ranges.
 */
constexpr bool ntc10k_calibration_valid(int beta, int referenceMv)
{
    return beta >= kNtc10kMinBeta && beta <= kNtc10kMaxBeta && referenceMv >= kNtc10kMinReferenceMv
           && referenceMv <= kNtc10kMaxReferenceMv;
}

/**
 * @brief Calculate Celsius from the terminal voltage of a calibrated 10 kΩ divider.
 * @param volts Terminal voltage with the NTC connected from the input to ground.
 * @param beta Datasheet Beta constant in kelvins.
 * @param referenceMv Terminal voltage in mV with a precision 10 kΩ resistor in place of the NTC.
 * @return Temperature in -55 to 125 °C, or no reading when out of range or invalid.
 * @note The divider is excited by 3.3 V through a fixed 10 kΩ resistor. The reference
 * measurement accounts for DC loading of the input in parallel with the thermistor.
 */
inline std::optional<double> ntc10k_temperature_c(double volts, int beta, int referenceMv)
{
    constexpr double supplyVolts = 3.3;
    constexpr double roomK = 298.15;
    constexpr double kelvinOffset = 273.15;
    if (!ntc10k_calibration_valid(beta, referenceMv) || !std::isfinite(volts) || volts <= 0.0
        || volts >= supplyVolts)
        return std::nullopt;

    const double referenceVolts = referenceMv / 1000.0;
    // Subtract the fixed input load by comparing conductance with the 10 kΩ reference.
    const double normalizedConductance = 1.0 + supplyVolts * (1.0 / volts - 1.0 / referenceVolts);
    if (!std::isfinite(normalizedConductance) || normalizedConductance <= 0.0)
        return std::nullopt;
    const double inverseK = (1.0 / roomK) - std::log(normalizedConductance) / beta;
    if (inverseK <= 0.0)
        return std::nullopt;
    const double temperature = (1.0 / inverseK) - kelvinOffset;
    return temperature >= -55.0 && temperature <= 125.0 ? std::optional<double>{temperature}
                                                        : std::nullopt;
}
