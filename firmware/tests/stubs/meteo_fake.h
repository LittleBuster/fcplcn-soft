/**
 * @file meteo_fake.h
 * @brief Test controls for local meteorological sensors and discovery.
 */
#pragma once
#include "sensors/meteo_sensors.h"

namespace meteo_fake {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param port Port assigned to the test device.
 * @param value Sample to make available to the controller.
 */
void reading(std::string_view port, const MeteoPortReading& value);
/**
 * @brief Supply a discovery response for the test bus.
 * @param port Port assigned to the test device.
 * @param value Discovery result returned by the fake driver.
 */
void scan(std::string_view port, const MeteoScanSnapshot& value);
/**
 * @brief Inspect the last sensor configuration accepted by the fake driver.
 * @return Last set of configured sensor assignments.
 */
std::vector<MeteoSensorConfig> configured();
/**
 * @brief Report whether the simulated sensor module is active.
 * @return True if the tested service is enabled.
 */
bool enabled();
/**
 * @brief Count sensor reconfiguration attempts.
 * @return Number of configuration calls observed by the fixture.
 */
unsigned configure_calls();
/**
 * @brief Count explicit discovery requests since reset.
 * @return Number of scans requested from the simulated driver.
 */
unsigned scan_calls();
}  // namespace meteo_fake
