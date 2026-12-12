// Cached sensor boundary for tests of controller configuration and control logic.
#include "modbus_meteo_fake.h"
#include "hardware/board_profile.h"
#include "platform/operation_context.h"

#include <algorithm>
#include <map>
#include <mutex>

namespace {
std::mutex sensorMutex;
bool active = false;
std::uint64_t configGeneration = 0;
ModbusMeteoBusConfig serialConfig;
ModbusMeteoServerConfig serverConfig;
std::vector<ModbusMeteoConfig> sensors;
std::map<std::string, ModbusMeteoReading, std::less<>> readings;
std::optional<ModbusMeteoProbe> lastProbe;
std::optional<modbus_meteo_fake::Control> lastControl;
}  // namespace

namespace modbus_meteo_fake {
void reset()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    active = false;
    configGeneration = 0;
    serialConfig = {};
    serverConfig = {};
    sensors.clear();
    readings.clear();
    lastProbe.reset();
    lastControl.reset();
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

ModbusMeteoServerConfig server()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return serverConfig;
}

std::uint64_t generation()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return configGeneration;
}

bool enabled()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return active;
}

std::optional<Control> last_control()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    return lastControl;
}
}  // namespace modbus_meteo_fake

esp_err_t modbus_meteo_init()
{
    return ESP_OK;
}

void modbus_meteo_configure(bool enabled,
                            const ModbusMeteoBusConfig& config,
                            const std::vector<ModbusMeteoConfig>& configurations,
                            const ModbusMeteoServerConfig& server)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    const bool polling = enabled && !server.enabled;
    const bool sameBus = modbus_meteo_same_bus(config, serialConfig);
    if (active != polling || !sameBus || !(server == serverConfig)
        || !std::equal(sensors.begin(),
                       sensors.end(),
                       configurations.begin(),
                       configurations.end(),
                       [](const auto& a, const auto& b) {
                           return a.id == b.id && a.binding == b.binding;
                       }))
        ++configGeneration;
    if (lastProbe && lastProbe->pending && (!sameBus || !(server == serverConfig))) {
        lastProbe->pending = false;
        lastProbe->error = "Настройки RS-485 изменились во время проверки";
    }
    active = polling;
    serialConfig = config;
    serverConfig = server;
    sensors = configurations;
}

bool modbus_meteo_generation_current(std::uint64_t generation)
{
    return generation == modbus_meteo_fake::generation();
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

ModbusMeteoDiagnostics modbus_meteo_diagnostics()
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    ModbusMeteoDiagnostics snapshot;
    const auto& wiring = board_profile_active().rs485;
    snapshot.supported = wiring && wiring->driverImplemented;
    snapshot.server = serverConfig.enabled;
    snapshot.bus = serialConfig;
    snapshot.probe = lastProbe;
    return snapshot;
}

esp_err_t modbus_meteo_probe(std::uint8_t address,
                             std::uint8_t function,
                             std::uint16_t registerOffset,
                             ModbusMeteoProbe& accepted)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    if (address < 1 || address > 247 || (function != 3 && function != 4))
        return ESP_ERR_INVALID_ARG;
    const auto& wiring = board_profile_active().rs485;
    if (!wiring || !wiring->driverImplemented || serverConfig.enabled || !operation_permitted())
        return ESP_ERR_INVALID_STATE;
    if (lastProbe && lastProbe->pending)
        return ESP_ERR_NOT_FINISHED;
    const auto id = lastProbe ? lastProbe->id + 1U : 1U;
    accepted = ModbusMeteoProbe{id, address, function, registerOffset, true, {}, {}};
    lastProbe = accepted;
    return ESP_OK;
}

std::uint32_t modbus_meteo_queue_control(std::uint8_t address,
                                         std::uint8_t channel,
                                         ModbusMeteoControlAction action)
{
    std::lock_guard<std::mutex> lock(sensorMutex);
    const auto& wiring = board_profile_active().rs485;
    if (!wiring || !wiring->driverImplemented || serverConfig.enabled)
        return 0;
    const auto ticket = lastControl ? lastControl->ticket + 1U : 1U;
    lastControl = modbus_meteo_fake::Control{ticket, address, channel, action};
    return ticket;
}
