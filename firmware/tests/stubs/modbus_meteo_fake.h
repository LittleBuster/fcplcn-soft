#pragma once

#include "sensors/modbus_meteo.h"

namespace modbus_meteo_fake {
struct Control {
    std::uint32_t ticket;
    std::uint8_t address, channel;
    ModbusMeteoControlAction action;
};

void reset();
void reading(std::string_view id, const ModbusMeteoReading& value);
std::vector<ModbusMeteoConfig> configured();
ModbusMeteoBusConfig bus();
ModbusMeteoServerConfig server();
std::uint64_t generation();
bool enabled();
std::optional<Control> last_control();
}  // namespace modbus_meteo_fake
