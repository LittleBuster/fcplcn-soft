/**
 * @file modbus_meteo_fake.h
 * @brief Test controls for Modbus readings, configuration and queued commands.
 */
#pragma once

#include "sensors/modbus_meteo.h"

namespace modbus_meteo_fake {
struct Control {
    std::uint32_t ticket;
    std::uint8_t address, channel;
    ModbusMeteoControlAction action;
};

/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param id Identifier of the selected device or channel.
 * @param value Sample to make available to the controller.
 */
void reading(std::string_view id, const ModbusMeteoReading& value);
/**
 * @brief Inspect the last sensor configuration accepted by the fake driver.
 * @return Last set of configured sensor assignments.
 */
std::vector<ModbusMeteoConfig> configured();
/**
 * @brief Inspect the Modbus bus parameters selected by the controller.
 * @return Most recent serial bus configuration.
 */
ModbusMeteoBusConfig bus();
/**
 * @brief Inspect the Modbus server configuration.
 * @return Last server configuration accepted by the fake service.
 */
ModbusMeteoServerConfig server();
/**
 * @brief Check the current generation used to reject superseded readings.
 * @return Current generation counter for this source.
 */
std::uint64_t generation();
/**
 * @brief Report whether the simulated sensor module is active.
 * @return True if the tested service is enabled.
 */
bool enabled();
/**
 * @brief Inspect the latest queued Modbus control request.
 * @return Last command observed by the fake driver, or no value before a command.
 */
std::optional<Control> last_control();
}  // namespace modbus_meteo_fake
