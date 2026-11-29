#pragma once

#include "sensors/modbus_meteo.h"

namespace modbus_meteo_fake {
void reset();
void reading(std::string_view id, const ModbusMeteoReading& value);
std::vector<ModbusMeteoConfig> configured();
ModbusMeteoBusConfig bus();
bool enabled();
}  // namespace modbus_meteo_fake
