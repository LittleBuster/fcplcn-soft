// Cached sensor boundary for tests of controller configuration and control logic.
#include "modbus_meteo_fake.h"

#include <map>
#include <mutex>

namespace {
std::mutex sensorMutex;
bool active = false;
ModbusMeteoBusConfig serialConfig;
std::vector<ModbusMeteoConfig> sensors;
std::map<std::string, ModbusMeteoReading, std::less<>> readings;
}  // namespace

namespace modbus_meteo_fake {
void reset()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    active = false;
    serialConfig = {};
    sensors.clear();
    readings.clear();
}

void reading(std::string_view id, const ModbusMeteoReading& value)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    readings[std::string(id)] = value;
}

std::vector<ModbusMeteoConfig> configured()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return sensors;
}

ModbusMeteoBusConfig bus()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return serialConfig;
}

bool enabled()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return active;
}
}  // namespace modbus_meteo_fake

esp_err_t modbus_meteo_init()
{
    return ESP_OK;
}

void modbus_meteo_configure(bool enabled,
                            const ModbusMeteoBusConfig& config,
                            const std::vector<ModbusMeteoConfig>& configurations)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    active = enabled;
    serialConfig = config;
    sensors = configurations;
}

ModbusMeteoReading modbus_meteo_read(std::string_view id)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    const auto value = readings.find(id);
    if (active && value != readings.end())
        return value->second;
    ModbusMeteoReading fallback;
    fallback.error = "No cached Modbus reading";
    return fallback;
}
