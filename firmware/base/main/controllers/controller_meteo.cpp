/**
 * @file controller_meteo.cpp
 * @brief Meteo bindings, source acquisition configuration and reading serialization.
 */
#include "controllers/controller_internal.h"
#include "controllers/controller_event_log.h"
#include "controllers/meteo_readings.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <vector>

#include "hardware/board_profile.h"
#include "cJSON.h"
#include "hardware/hardware_io.h"
#include "hardware/analog_inputs.h"
#include "hardware/chip_temperature.h"
#include "sensors/meteo_sensors.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "config/settings_json.h"
#include "config/model.h"
#include "platform/runtime_supervisor.h"
#include "platform/checksum.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {

namespace {

/** @brief Read a required integer JSON field within a bounded protocol range.
 * @param json Field value. @param low Minimum. @param high Maximum.
 * @return The bounded integer, or -1 for invalid input.
 */
int meteo_integer(const cJSON* json, int low, int high)
{
    return cJSON_IsNumber(json) && std::isfinite(json->valuedouble) && json->valuedouble >= low
                   && json->valuedouble <= high
                   && std::floor(json->valuedouble) == json->valuedouble
               ? json->valueint
               : -1;
}

/** @brief Get the JSON name of a Modbus sensor model that changes register interpretation.
 * @param model Saved Modbus sensor model.
 * @return Name for a preset or nullptr for a generic Modbus sensor.
 */
const char* modbus_sensor_model_id(ModbusMeteoSensorModel model)
{
    switch (model) {
        case ModbusMeteoSensorModel::Generic:
            return nullptr;
        case ModbusMeteoSensorModel::Ntc10k:
            return "ntc10k";
        case ModbusMeteoSensorModel::Fcplcn:
            return "fcplcn";
    }
    return nullptr;
}

/** @brief Decode an RS-485 device address and its register mapping.
 * @param json Complete Modbus binding. @param binding Validated destination.
 * @return True for a supported address, channel, function and register map.
 */
bool parse_modbus_binding(const cJSON* json, ModbusMeteoBinding& binding)
{
    if (!settings_json_fields(json,
                              {"address",
                               "channel",
                               "function",
                               "temperatureRegister",
                               "temperatureScale",
                               "humidityRegister",
                               "humidityScale"},
                              {"sensorModel"}))
        return false;
    const auto field = [json](const char* key) {
        return cJSON_GetObjectItemCaseSensitive(json, key);
    };
    const int address = meteo_integer(field("address"), 1, 247);
    const int channel = meteo_integer(field("channel"), 1, 247);
    const int function = meteo_integer(field("function"), 3, 4);
    const int temperature = meteo_integer(field("temperatureRegister"), 0, UINT16_MAX);
    const auto* optional_humidity = field("humidityRegister");
    const int humidity = meteo_integer(optional_humidity, 0, UINT16_MAX);
    const auto* temperature_scale = field("temperatureScale");
    const auto* humidity_scale = field("humidityScale");
    if (address < 0 || channel < 0 || function < 0 || temperature < 0
        || (humidity < 0 && !cJSON_IsNull(optional_humidity)) || !cJSON_IsNumber(temperature_scale)
        || !cJSON_IsNumber(humidity_scale))
        return false;
    ModbusMeteoBinding candidate;
    if (field("sensorModel")) {
        std::string sensor_model;
        if (!text_field(json, "sensorModel", sensor_model, 6))
            return false;
        if (sensor_model == modbus_sensor_model_id(ModbusMeteoSensorModel::Ntc10k))
            candidate.sensorModel = ModbusMeteoSensorModel::Ntc10k;
        else if (sensor_model == modbus_sensor_model_id(ModbusMeteoSensorModel::Fcplcn))
            candidate.sensorModel = ModbusMeteoSensorModel::Fcplcn;
        else
            return false;
    }
    candidate.slaveAddress = address;
    candidate.channel = channel;
    candidate.function = function;
    candidate.temperatureRegister = temperature;
    candidate.temperatureScale = temperature_scale->valuedouble;
    candidate.humidityRegister = humidity;
    candidate.humidityScale = humidity_scale->valuedouble;
    if (!modbus_meteo_valid_binding(candidate))
        return false;
    binding = candidate;
    return true;
}

/**
 * @brief Check whether a local sensor can supply a metric without using the RS-485 bus.
 * @param item Saved sensor binding.
 * @param metric Requested metric.
 * @return True for local temperature or DHT22 humidity.
 */
bool eligible_meteo_source(const Item& item, ModbusMeteoMetric metric)
{
    if (metric == ModbusMeteoMetric::Humidity)
        return item.sensorType == SensorProtocol::Dht22;
    return metric == ModbusMeteoMetric::Temperature
           && (item.sensorType == SensorProtocol::Dht22
               || item.sensorType == SensorProtocol::OneWire
               || item.sensorType == SensorProtocol::Ntc10k);
}

/**
 * @brief Resolve a server channel to an eligible source in the saved Meteo list.
 * @param config Complete Meteo configuration.
 * @param channel Published channel mapping.
 * @return Iterator to the eligible sensor, or the end of the item list.
 */
auto find_export_source(const Configuration& config, const ModbusMeteoServerChannel& channel)
{
    return std::find_if(config.items.begin(), config.items.end(), [&](const Item& item) {
        return item.id == channel.meteoId && eligible_meteo_source(item, channel.metric);
    });
}

/**
 * @brief Check whether the channel can supply its selected metric.
 * @param config Complete Meteo configuration.
 * @param channel Published channel mapping.
 * @return True for an eligible local sensor, CPU temperature or controller metric.
 */
bool valid_export_source(const Configuration& config, const ModbusMeteoServerChannel& channel)
{
    switch (channel.source) {
        case ModbusMeteoSource::Meteo:
            return find_export_source(config, channel) != config.items.end();
        case ModbusMeteoSource::Cpu:
            return channel.meteoId.empty() && channel.metric == ModbusMeteoMetric::Temperature;
        case ModbusMeteoSource::Controller:
            return valid_modbus_controller_binding(channel);
    }
    return false;
}

}  // namespace

/** @brief Evaluate whether a Meteo configuration needs the RS-485 storage extension.
 * @param config Complete Meteo configuration.
 * @return True for a Modbus sensor or non-default bus settings.
 */
bool has_modbus_settings(const Configuration& config)
{
    return !modbus_meteo_same_bus(config.rs485, {})
           || std::any_of(config.items.begin(), config.items.end(), [](const Item& item) {
                  return item.sensorType == SensorProtocol::ModbusRtu;
              });
}

/**
 * @brief Detect a server configuration that requires the RS-485 storage extension.
 * @param config Complete Meteo configuration.
 * @return True when the server role, address or mapping differs from the defaults.
 */
bool has_modbus_server_settings(const Configuration& config)
{
    return !(config.rs485Server == ModbusMeteoServerConfig{});
}

/**
 * @brief Detect a Modbus binding that uses an explicit sensor model.
 * @param config Complete Meteo configuration.
 * @return True when an RS-485 sensor uses a model other than the generic one.
 */
bool has_modbus_sensor_models(const Configuration& config)
{
    return std::any_of(config.items.begin(), config.items.end(), [](const Item& item) {
        return item.sensorType == SensorProtocol::ModbusRtu
               && item.modbus.sensorModel != ModbusMeteoSensorModel::Generic;
    });
}

/**
 * @brief Translate a stored coil target kind into its local controller family.
 * @param kind Validated or untrusted persisted coil kind.
 * @return One of the five button-controlled families, or no value for an invalid kind.
 */
std::optional<ControllerKind> modbus_control_kind(ModbusMeteoControlKind kind)
{
    switch (kind) {
        case ModbusMeteoControlKind::Lights:
            return ControllerKind::Lights;
        case ModbusMeteoControlKind::Sockets:
            return ControllerKind::Sockets;
        case ModbusMeteoControlKind::Thermostats:
            return ControllerKind::Thermostats;
        case ModbusMeteoControlKind::Tanks:
            return ControllerKind::Tanks;
        case ModbusMeteoControlKind::Irrigation:
            return ControllerKind::Irrigation;
    }
    return std::nullopt;
}

/**
 * @brief Check the saved server address, channel numbers and source references.
 * @param config Meteo settings with all local sensor rows.
 * @return True for unique channels with supported sources and metrics.
 */
bool valid_meteo_server(const Configuration& config)
{
    const auto& server = config.rs485Server;
    if (server.address < 1 || server.address > 247
        || server.channels.size() > kModbusMeteoServerChannels
        || server.controls.size() > kModbusMeteoServerChannels)
        return false;
    std::array<bool, kModbusMeteoServerChannels> mapped{};
    for (const auto& channel : server.channels) {
        if (channel.channel < 1 || channel.channel > mapped.size() || mapped[channel.channel - 1]
            || !valid_export_source(config, channel))
            return false;
        mapped[channel.channel - 1] = true;
    }
    mapped.fill(false);
    for (const auto& channel : server.controls) {
        if (channel.channel < 1 || channel.channel > mapped.size() || mapped[channel.channel - 1]
            || !modbus_control_kind(channel.kind) || !valid_id(channel.itemId))
            return false;
        mapped[channel.channel - 1] = true;
    }
    return true;
}

/**
 * @brief Report whether Meteo contains a saved NTC-10K binding.
 * @param config Complete Meteo configuration.
 * @return True when the record needs to store an NTC-10K binding.
 */
bool has_ntc_settings(const Configuration& config)
{
    return std::any_of(config.items.begin(), config.items.end(), [](const Item& item) {
        return item.sensorType == SensorProtocol::Ntc10k;
    });
}

/** @brief Decode complete bus-wide parameters for the local RS-485 port.
 * @param json Bus settings object. @param config Validated destination.
 * @return True for a supported baud rate, parity and stop-bit count.
 */
bool parse_meteo_bus(const cJSON* json, ModbusMeteoBusConfig& config)
{
    using fcplcn::modbus_rtu::Parity;
    std::string parity;
    if (!settings_json_fields(json, {"baudRate", "parity", "stopBits"})
        || !text_field(json, "parity", parity, 4)
        || (parity != "even" && parity != "odd" && parity != "none"))
        return false;
    const int baud =
        meteo_integer(cJSON_GetObjectItemCaseSensitive(json, "baudRate"), 1200, 115200);
    const int stop = meteo_integer(cJSON_GetObjectItemCaseSensitive(json, "stopBits"), 1, 2);
    if (baud < 0 || stop < 0)
        return false;
    config = {static_cast<std::uint32_t>(baud),
              parity == "even"  ? Parity::Even
              : parity == "odd" ? Parity::Odd
                                : Parity::None,
              static_cast<std::uint8_t>(stop)};
    return true;
}

/** @brief Append the saved serial configuration to the Meteo module.
 * @param root Destination JSON object. @param config Validated serial settings.
 * @return True when all fields could be allocated.
 */
bool add_meteo_bus(cJSON* root, const ModbusMeteoBusConfig& config)
{
    using fcplcn::modbus_rtu::Parity;
    auto* json = cJSON_AddObjectToObject(root, "rs485");
    const char* parity = config.parity == Parity::Even  ? "even"
                         : config.parity == Parity::Odd ? "odd"
                                                        : "none";
    return json && cJSON_AddNumberToObject(json, "baudRate", config.baudRate)
           && cJSON_AddStringToObject(json, "parity", parity)
           && cJSON_AddNumberToObject(json, "stopBits", config.stopBits);
}

/**
 * @brief Decode the strict RS-485 server configuration object.
 * @param json Borrowed JSON settings.
 * @param server Destination replaced only after successful decoding.
 * @return True for a valid address and well-formed mappings.
 * @note Cross-references and duplicate channel numbers are checked against the complete settings.
 */
bool parse_meteo_server(const cJSON* json, ModbusMeteoServerConfig& server)
{
    if (!settings_json_fields(json, {"enabled", "address", "channels"}, {"controls"}))
        return false;
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(json, "enabled");
    const auto* channels = cJSON_GetObjectItemCaseSensitive(json, "channels");
    const auto address = meteo_integer(cJSON_GetObjectItemCaseSensitive(json, "address"), 1, 247);
    if (!cJSON_IsBool(enabled) || address < 0 || !cJSON_IsArray(channels)
        || cJSON_GetArraySize(channels) > static_cast<int>(kModbusMeteoServerChannels))
        return false;
    ModbusMeteoServerConfig candidate;
    candidate.enabled = cJSON_IsTrue(enabled);
    candidate.address = address;
    const cJSON* row;
    cJSON_ArrayForEach(row, channels)
    {
        ModbusMeteoServerChannel channel{};
        std::string metric;
        const auto number = meteo_integer(
            cJSON_GetObjectItemCaseSensitive(row, "channel"), 1, kModbusMeteoServerChannels);
        if (number < 0 || !text_field(row, "metric", metric, kModbusControllerMetricBytes))
            return false;
        channel.channel = number;
        if (cJSON_GetObjectItemCaseSensitive(row, "source")) {
            std::string source;
            if (!text_field(row, "source", source, kModbusControllerIdBytes))
                return false;
            if (source == "cpu") {
                if (!settings_json_fields(row, {"channel", "source", "metric"})
                    || metric != "temperature")
                    return false;
                channel.source = ModbusMeteoSource::Cpu;
            } else {
                if (!settings_json_fields(row, {"channel", "source", "itemId", "metric"})
                    || !text_field(row, "itemId", channel.itemId, kModbusControllerItemIdBytes))
                    return false;
                channel.source = ModbusMeteoSource::Controller;
                channel.controller = std::move(source);
                channel.statusMetric = std::move(metric);
                if (!valid_modbus_controller_binding(channel))
                    return false;
            }
        } else {
            if (!settings_json_fields(row, {"channel", "meteoId", "metric"})
                || !text_field(row, "meteoId", channel.meteoId, kSocketMaxIdBytes)
                || !valid_id(channel.meteoId) || (metric != "temperature" && metric != "humidity"))
                return false;
            channel.metric = metric == "temperature" ? ModbusMeteoMetric::Temperature
                                                     : ModbusMeteoMetric::Humidity;
        }
        candidate.channels.push_back(std::move(channel));
    }
    if (const auto* controls = cJSON_GetObjectItemCaseSensitive(json, "controls")) {
        if (!cJSON_IsArray(controls)
            || cJSON_GetArraySize(controls) > static_cast<int>(kModbusMeteoServerChannels))
            return false;
        constexpr std::array kinds{ModbusMeteoControlKind::Lights,
                                   ModbusMeteoControlKind::Sockets,
                                   ModbusMeteoControlKind::Thermostats,
                                   ModbusMeteoControlKind::Tanks,
                                   ModbusMeteoControlKind::Irrigation};
        cJSON_ArrayForEach(row, controls)
        {
            std::string kind;
            ModbusMeteoControlChannel mapping;
            const auto number = meteo_integer(
                cJSON_GetObjectItemCaseSensitive(row, "channel"), 1, kModbusMeteoServerChannels);
            if (number < 0 || !settings_json_fields(row, {"channel", "controller", "itemId"})
                || !text_field(row, "controller", kind, kModbusControllerIdBytes)
                || !text_field(row, "itemId", mapping.itemId, kSocketMaxIdBytes)
                || !valid_id(mapping.itemId))
                return false;
            const auto selected = std::find_if(kinds.begin(), kinds.end(), [&](const auto option) {
                return kind == controller_id(*modbus_control_kind(option));
            });
            if (selected == kinds.end())
                return false;
            mapping.channel = static_cast<std::uint8_t>(number);
            mapping.kind = *selected;
            candidate.controls.push_back(std::move(mapping));
        }
    }
    server = std::move(candidate);
    return true;
}

/**
 * @brief Add the saved RS-485 server settings to a Meteo object.
 * @param root Destination JSON object.
 * @param server Saved server settings.
 * @return True if the settings and all channel mappings were serialized.
 */
bool add_meteo_server(cJSON* root, const ModbusMeteoServerConfig& server)
{
    auto* json = cJSON_AddObjectToObject(root, "rs485Server");
    if (!json || !cJSON_AddBoolToObject(json, "enabled", server.enabled)
        || !cJSON_AddNumberToObject(json, "address", server.address))
        return false;
    auto* channels = cJSON_AddArrayToObject(json, "channels");
    if (!channels)
        return false;
    for (const auto& channel : server.channels) {
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddNumberToObject(row.get(), "channel", channel.channel))
            return false;
        if (channel.source == ModbusMeteoSource::Controller) {
            if (!cJSON_AddStringToObject(row.get(), "source", channel.controller.c_str())
                || !cJSON_AddStringToObject(row.get(), "itemId", channel.itemId.c_str())
                || !cJSON_AddStringToObject(row.get(), "metric", channel.statusMetric.c_str()))
                return false;
        } else {
            const char* metric =
                channel.metric == ModbusMeteoMetric::Temperature ? "temperature" : "humidity";
            if (!(channel.source == ModbusMeteoSource::Cpu
                      ? cJSON_AddStringToObject(row.get(), "source", "cpu")
                      : cJSON_AddStringToObject(row.get(), "meteoId", channel.meteoId.c_str()))
                || !cJSON_AddStringToObject(row.get(), "metric", metric))
                return false;
        }
        if (!cJSON_AddItemToArray(channels, row.get()))
            return false;
        row.release();
    }
    if (!server.controls.empty()) {
        auto* controls = cJSON_AddArrayToObject(json, "controls");
        if (!controls)
            return false;
        for (const auto& channel : server.controls) {
            const auto kind = modbus_control_kind(channel.kind);
            Json row(cJSON_CreateObject(), cJSON_Delete);
            if (!row || !kind || !cJSON_AddNumberToObject(row.get(), "channel", channel.channel)
                || !cJSON_AddStringToObject(row.get(), "controller", controller_id(*kind))
                || !cJSON_AddStringToObject(row.get(), "itemId", channel.itemId.c_str())
                || !cJSON_AddItemToArray(controls, row.get()))
                return false;
            row.release();
        }
    }
    return true;
}

/**
 * @brief Append one selectable object to the private register-source catalogue.
 * @param list Controller-specific destination array.
 * @param id Stable item or qualified sensor identifier.
 * @param name Display name.
 * @param levelCount Number of installed tank sensors, when relevant.
 * @return True when the object and all requested fields could be added.
 */
static bool add_modbus_catalog_item(cJSON* list,
                                    const std::string& id,
                                    const std::string& name,
                                    std::optional<std::size_t> levelCount = {})
{
    Json row(cJSON_CreateObject(), cJSON_Delete);
    if (!row || !cJSON_AddStringToObject(row.get(), "id", id.c_str())
        || !cJSON_AddStringToObject(row.get(), "name", name.c_str())
        || (levelCount && !cJSON_AddNumberToObject(row.get(), "levelCount", *levelCount))
        || !cJSON_AddItemToArray(list, row.get()))
        return false;
    row.release();
    return true;
}

/**
 * @brief Append the objects available to the authenticated RS-485 register editor.
 * @param root Destination Meteo status object.
 * @return True on success or on a board without a supported RS-485 port.
 * @pre The caller holds controller_mutex.
 */
bool add_modbus_controller_catalog_locked(cJSON* root)
{
    const auto& board = board_profile_active();
    if (!board.rs485 || !board.rs485->driverImplemented)
        return true;
    auto* objects = cJSON_AddObjectToObject(root, "rs485Objects");
    if (!objects)
        return false;
    for (std::size_t module = 0; module < configurations.size(); ++module) {
        const auto kind = static_cast<ControllerKind>(module);
        if (kind == ControllerKind::Meteo)
            continue;
        auto* list = cJSON_AddArrayToObject(objects, controller_id(kind));
        if (!list)
            return false;
        const auto& config = configurations[module];
        if (config.boardId != board.id)
            continue;
        for (const auto& item : config.items) {
            std::optional<std::size_t> levelCount;
            if (kind == ControllerKind::Tanks)
                levelCount = item.levelInputs.size();
            if (!add_modbus_catalog_item(list, item.id, item.name, levelCount))
                return false;
            if (kind == ControllerKind::Leaks)
                for (const auto& sensor : item.leakSensors)
                    if (!add_modbus_catalog_item(
                            list, item.id + "/" + sensor.id, item.name + " · " + sensor.name))
                        return false;
        }
    }
    return true;
}

/** @brief Append a Meteo item's transport and physical binding.
 * @param root Destination row. @param item Saved Meteo item.
 * @return True when all fields could be allocated.
 */
bool add_meteo_binding(cJSON* root, const Item& item)
{
    if (!cJSON_AddStringToObject(root, "portId", item.portId.c_str())
        || !cJSON_AddStringToObject(root, "sensorType", sensor_id(item.sensorType))
        || !cJSON_AddStringToObject(root, "address", item.address.c_str()))
        return false;
    if (item.sensorType == SensorProtocol::Ntc10k) {
        auto* ntc = cJSON_AddObjectToObject(root, "ntc");
        return ntc && cJSON_AddNumberToObject(ntc, "beta", item.ntcBeta)
               && cJSON_AddNumberToObject(ntc, "referenceMv", item.ntcReferenceMv);
    }
    if (item.sensorType != SensorProtocol::ModbusRtu)
        return true;
    const auto& binding = item.modbus;
    const auto* model = modbus_sensor_model_id(binding.sensorModel);
    auto* json = cJSON_AddObjectToObject(root, "modbus");
    return json && cJSON_AddNumberToObject(json, "address", binding.slaveAddress)
           && cJSON_AddNumberToObject(json, "channel", binding.channel)
           && cJSON_AddNumberToObject(json, "function", binding.function)
           && cJSON_AddNumberToObject(json, "temperatureRegister", binding.temperatureRegister)
           && cJSON_AddNumberToObject(json, "temperatureScale", binding.temperatureScale)
           && (binding.humidityRegister < 0
                   ? cJSON_AddNullToObject(json, "humidityRegister")
                   : cJSON_AddNumberToObject(json, "humidityRegister", binding.humidityRegister))
           && cJSON_AddNumberToObject(json, "humidityScale", binding.humidityScale)
           && (!model || cJSON_AddStringToObject(json, "sensorModel", model));
}

/**
 * @brief Publish one acquisition configuration per distinct saved sensor port.
 * @pre The caller holds controller_mutex and has initialized the sensor service.
 * @note Disabled Meteo pauses local acquisition and client polling. The enabled server continues
 * serving the other sources. OneWire rows sharing a port use one bus configuration.
 */
void apply_meteo_config()
{
    const auto& config = configurations[index(ControllerKind::Meteo)];
    std::vector<MeteoSensorConfig> ports;
    std::vector<ModbusMeteoConfig> modbus;
    for (const auto& item : config.items) {
        if (item.sensorType == SensorProtocol::Ntc10k)
            continue;  // The hardware ADC worker samples independently of Meteo.
        if (item.sensorType == SensorProtocol::ModbusRtu) {
            modbus.push_back({item.id, item.modbus});
            continue;
        }
        if (std::none_of(ports.begin(), ports.end(), [&](const auto& port) {
                return port.portId == item.portId;
            }))
            ports.push_back({item.portId,
                             item.sensorType == SensorProtocol::Dht22 ? MeteoSensorType::Dht22
                                                                      : MeteoSensorType::OneWire});
    }
    const bool same_board = config.boardId == board_profile_active().id;
    const bool active = config.enabled && same_board;
    meteo_sensors_configure(active, ports);
    if (same_board)
        modbus_meteo_configure(active, config.rs485, modbus, config.rs485Server);
    else
        modbus_meteo_configure(false, {}, {});
}

/**
 * @brief Check the coarse 15-second freshness window of a monotonic sample timestamp.
 * @param[in] last Last successful sample time in uptime milliseconds, or a negative missing marker.
 * @param[in] now Current monotonic uptime milliseconds.
 * @return True for a nonfuture timestamp no more than 15 seconds old.
 * @note Thermostat actuation additionally rechecks the precise absolute expiry before its hardware
 * write.
 */
bool fresh_measurement(std::int64_t last, std::int64_t now)
{
    return last >= 0 && last <= now && now - last <= kMeteoStaleMs;
}

/** @brief Resolve the saved sensor item through its corresponding acquisition cache.
 * @param item Saved Meteo item.
 * @param devices Optional OneWire inventory for the service page.
 * @return Selected reading with acquisition time and an optional diagnostic.
 */
SelectedMeteoReading read_meteo_item(const Item& item, std::vector<MeteoDeviceReading>* devices)
{
    if (item.sensorType == SensorProtocol::Ntc10k) {
        const auto reading = analog_input_cached_read(item.portId);
        if (!reading)
            return {false, 0.0, std::nullopt, -1, "Нет свежего измерения АЦП"};
        const auto temperature =
            ntc10k_temperature_c(reading->value, item.ntcBeta, item.ntcReferenceMv);
        if (!temperature)
            return {false, 0.0, std::nullopt, -1, "Проверьте цепь NTC-10K"};
        return {true, *temperature, std::nullopt, reading->sampledAtUs / 1000, ""};
    }
    if (item.sensorType == SensorProtocol::ModbusRtu) {
        auto reading = modbus_meteo_read(item.id);
        return {reading.available,
                reading.temperatureC,
                reading.humidityPct,
                reading.lastSuccessMs,
                std::move(reading.error)};
    }
    if (item.sensorType == SensorProtocol::OneWire && !devices) {
        auto reading = meteo_sensors_read_onewire(item.portId, item.address);
        if (!reading)
            return {false, 0.0, std::nullopt, -1, "Выбранный DS18B20 не найден"};
        return {reading->available,
                reading->temperatureC,
                std::nullopt,
                reading->lastSuccessMs,
                std::move(reading->error)};
    }
    auto reading = meteo_sensors_read(item.portId);
    if (item.sensorType == SensorProtocol::Dht22)
        return {reading.available && std::isfinite(reading.humidityPct),
                reading.temperatureC,
                reading.humidityPct,
                reading.lastSuccessMs,
                std::move(reading.error)};
    SelectedMeteoReading selected;
    const auto found =
        std::find_if(reading.devices.begin(), reading.devices.end(), [&](const auto& device) {
            return device.address == item.address;
        });
    if (found == reading.devices.end())
        selected.error = "Выбранный DS18B20 не найден";
    else {
        selected.available = reading.available && found->available;
        selected.temperatureC = found->temperatureC;
        selected.lastSuccessMs = found->lastSuccessMs;
        selected.error = found->error.empty() ? std::move(reading.error) : found->error;
    }
    if (devices)
        *devices = std::move(reading.devices);
    return selected;
}

/**
 * @brief Report per-sensor acquisition availability without writing regular measurements.
 * @pre Hold controller_mutex from the autonomous worker.
 * @note Sample the existing driver caches once per second, with no transport I/O.
 */
void meteo_log_step_locked()
{
    const auto module = index(ControllerKind::Meteo);
    const auto& config = configurations[module];
    if (!config.enabled || config.items.empty() || config.boardId != board_profile_active().id
        || !service_error.empty())
        return;
    constexpr std::int64_t kPeriodMs = 1000;
    static std::int64_t previous_ms = -1;
    const auto now = esp_timer_get_time() / 1000;
    if (previous_ms >= 0 && now >= previous_ms && now - previous_ms < kPeriodMs)
        return;
    previous_ms = now;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        auto& runtime = runtimes[module][i];
        if (runtime.meteoLogFirstSeenMs < 0)
            runtime.meteoLogFirstSeenMs = now;
        const auto reading = read_meteo_item(item);
        const auto last = reading.lastSuccessMs;
        const auto observedAt = esp_timer_get_time() / 1000;
        if (reading.available && last > runtime.bindingChangedAtMs
            && fresh_measurement(last, observedAt) && std::isfinite(reading.temperatureC)) {
            if (!runtime.meteoLoggedReading && runtime.loggedFault.empty())
                fcplcn::log::write(fcplcn::log::Level::Info,
                                   "meteo",
                                   "«%s» (%s): получено первое показание %.1f °C",
                                   item.name.c_str(),
                                   item.id.c_str(),
                                   reading.temperatureC);
            runtime.meteoLoggedReading = true;
            log_controller_fault("meteo", item, runtime, {});
        } else if (runtime.meteoLoggedReading
                   || now - runtime.meteoLogFirstSeenMs >= kMeteoStaleMs) {
            log_controller_fault("meteo", item, runtime, "нет свежих измерений");
        }
    }
}

/**
 * @brief Add a trustworthy monotonic sample age or JSON null to a reading object.
 * @param[in,out] json Borrowed destination object receiving ageMs and sampledAtUptimeMs.
 * @param[in] last Successful sample time in uptime milliseconds, or a negative missing marker.
 * @param[in] now Current uptime milliseconds.
 * @return True when the numeric age or null was allocated and attached successfully.
 */
bool add_age(cJSON* json, std::int64_t last, std::int64_t now)
{
    return last >= 0 && last <= now
               ? cJSON_AddNumberToObject(json, "ageMs", now - last) != nullptr
                     && cJSON_AddNumberToObject(json, "sampledAtUptimeMs", last) != nullptr
               : cJSON_AddNullToObject(json, "ageMs") != nullptr
                     && cJSON_AddNullToObject(json, "sampledAtUptimeMs") != nullptr;
}

/**
 * @brief Serialize one discovered DS18B20 with its ROM, freshness and diagnostic.
 * @param[in] device Borrowed per-device acquisition snapshot.
 * @param[in] enabled Effective module availability for this report.
 * @param[in] now Current monotonic time in milliseconds for freshness/age calculation.
 * @return Owned JSON object, or nullptr on allocation failure; unavailable temperatures are null.
 */
cJSON* device_reading_json(const MeteoDeviceReading& device, bool enabled, std::int64_t now)
{
    const bool available = enabled && device.available
                           && fresh_measurement(device.lastSuccessMs, now)
                           && std::isfinite(device.temperatureC);
    const std::string error = !enabled                ? "Модуль выключен"
                              : available             ? ""
                              : !device.error.empty() ? device.error
                                                      : "Нет свежего измерения";
    Json json(cJSON_CreateObject(), cJSON_Delete);
    if (!json || !cJSON_AddStringToObject(json.get(), "address", device.address.c_str())
        || !cJSON_AddBoolToObject(json.get(), "available", available)
        || !cJSON_AddStringToObject(json.get(), "error", error.c_str())
        || !add_age(json.get(), device.lastSuccessMs, now)
        || !(available ? cJSON_AddNumberToObject(json.get(), "temperatureC", device.temperatureC)
                       : cJSON_AddNullToObject(json.get(), "temperatureC")))
        return nullptr;
    return json.release();
}

/**
 * @brief Build selected Meteo readings, discovered OneWire devices and the sensor-port catalog.
 * @param includeOneWireInventory Attach each port's inventory to its first OneWire item.
 * @return Newly allocated JSON object owned by the caller, or nullptr on allocation failure.
 * @pre The caller holds controller_mutex.
 * @note Missing, stale, nonfinite, disabled or service-failed samples remain unavailable and
 * serialize as null.
 */
cJSON* meteo_status_locked(bool includeOneWireInventory)
{
    const auto& config = configurations[index(ControllerKind::Meteo)];
    const auto& board = board_profile_active();
    const auto now = esp_timer_get_time() / 1000;
    const bool enabled = initialized && config.enabled && config.boardId == board.id;
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    auto* sensors = ports ? cJSON_AddArrayToObject(ports, "sensors") : nullptr;
    auto* analog = ports ? cJSON_AddArrayToObject(ports, "analogInputs") : nullptr;
    const bool rs485 = board.rs485 && board.rs485->driverImplemented;
    if (!items || !sensors || !analog || !cJSON_AddBoolToObject(ports, "rs485", rs485)
        || (rs485
            && (!cJSON_AddBoolToObject(ports, "rs485CpuTemperature", true)
                || !cJSON_AddBoolToObject(ports, "rs485ControllerSources", true)
                || !cJSON_AddBoolToObject(ports, "rs485FcplcnPreset", true)
                || !cJSON_AddBoolToObject(ports, "rs485Diagnostics", true)
                || !cJSON_AddBoolToObject(ports, "rs485Control", true)
                || !add_meteo_bus(root.get(), config.rs485)
                || !add_meteo_server(root.get(), config.rs485Server))))
        return nullptr;
    for (auto current = config.items.cbegin(); current != config.items.cend(); ++current) {
        const auto& item = *current;
        const bool includeDevices =
            includeOneWireInventory && item.sensorType == SensorProtocol::OneWire
            && std::none_of(config.items.cbegin(), current, [&](const auto& earlier) {
                   return earlier.sensorType == SensorProtocol::OneWire
                          && earlier.portId == item.portId;
               });
        std::vector<MeteoDeviceReading> devices;
        auto reading = read_meteo_item(item, includeDevices ? &devices : nullptr);
        const auto last = reading.lastSuccessMs;
        bool available = enabled && reading.available && fresh_measurement(last, now)
                         && std::isfinite(reading.temperatureC);
        std::string error = std::move(reading.error);
        if (!service_error.empty()) {
            error = service_error;
            available = false;
        } else if (!enabled)
            error = "Модуль выключен";
        else if (available && item.sensorType != SensorProtocol::ModbusRtu)
            error.clear();
        else if (!available && error.empty())
            error = "Нет свежего измерения";
        const auto* model = item.sensorType == SensorProtocol::ModbusRtu
                                ? modbus_sensor_model_id(item.modbus.sensorModel)
                                : nullptr;
        Json json(cJSON_CreateObject(), cJSON_Delete);
        if (!json || !cJSON_AddStringToObject(json.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(json.get(), "name", item.name.c_str())
            || !add_meteo_binding(json.get(), item)
            || (model && !cJSON_AddStringToObject(json.get(), "sensorModel", model))
            || !cJSON_AddBoolToObject(json.get(), "available", available)
            || !cJSON_AddStringToObject(json.get(), "error", error.c_str())
            || !add_age(json.get(), last, now)
            || !(available
                     ? cJSON_AddNumberToObject(json.get(), "temperatureC", reading.temperatureC)
                     : cJSON_AddNullToObject(json.get(), "temperatureC"))
            || !(available && reading.humidityPct
                     ? cJSON_AddNumberToObject(json.get(), "humidityPct", *reading.humidityPct)
                     : cJSON_AddNullToObject(json.get(), "humidityPct")))
            return nullptr;
        auto* inventory = cJSON_AddArrayToObject(json.get(), "devices");
        if (!inventory)
            return nullptr;
        for (const auto& device : devices) {
            Json value(device_reading_json(device, enabled, now), cJSON_Delete);
            if (!value || !cJSON_AddItemToArray(inventory, value.get()))
                return nullptr;
            value.release();
        }
        if (!cJSON_AddItemToArray(items, json.get()))
            return nullptr;
        json.release();
    }
    for (std::size_t i = 0; i < board.sensorPortCount; ++i) {
        Json value(cJSON_CreateString(board.sensorPorts[i].name), cJSON_Delete);
        if (!value || !cJSON_AddItemToArray(sensors, value.get()))
            return nullptr;
        value.release();
    }
    if (board.onboardI2c)
        for (const auto& input : board.onboardI2c->analogInputs) {
            if (!input.id || !known_voltage_input(input.id))
                continue;
            Json value(cJSON_CreateString(input.id), cJSON_Delete);
            if (!value || !cJSON_AddItemToArray(analog, value.get()))
                return nullptr;
            value.release();
        }
    if (!service_error.empty()
        && !cJSON_AddStringToObject(root.get(), "error", service_error.c_str()))
        return nullptr;
    return root.release();
}

/**
 * @brief Decode a strict Meteo row and normalize its optional DS18B20 ROM.
 * @param[in] json Borrowed row object containing only the supported Meteo fields.
 * @param[in,out] item Destination populated field by field; may be partial on failure.
 * @return True for bounded text fields and, for OneWire, a normalized valid DS18B20 address.
 * @note Port existence, name validity and resource compatibility are validated by the complete
 * configuration path.
 */
bool parse_meteo_item(const cJSON* json, Item& item)
{
    std::string type;
    if (!settings_json_fields(
            json, {"id", "name", "portId", "sensorType", "address"}, {"modbus", "ntc"})
        || !text_field(json, "id", item.id, kSocketMaxIdBytes)
        || !text_field(json, "name", item.name, kSocketMaxNameBytes)
        || !text_field(json, "portId", item.portId, 32) || !text_field(json, "sensorType", type, 16)
        || !text_field(json, "address", item.address, 16))
        return false;
    const auto* modbus = cJSON_GetObjectItemCaseSensitive(json, "modbus");
    const auto* ntc = cJSON_GetObjectItemCaseSensitive(json, "ntc");
    if (ntc && type != "ntc10k")
        return false;
    if (type == "ntc10k") {
        if (modbus || !item.address.empty())
            return false;
        item.sensorType = SensorProtocol::Ntc10k;
        if (!ntc)
            return true;
        if (!settings_json_fields(ntc, {"beta", "referenceMv"}))
            return false;
        const auto beta = meteo_integer(
            cJSON_GetObjectItemCaseSensitive(ntc, "beta"), kNtc10kMinBeta, kNtc10kMaxBeta);
        const auto reference = meteo_integer(cJSON_GetObjectItemCaseSensitive(ntc, "referenceMv"),
                                             kNtc10kMinReferenceMv,
                                             kNtc10kMaxReferenceMv);
        if (!ntc10k_calibration_valid(beta, reference))
            return false;
        item.ntcBeta = static_cast<std::uint16_t>(beta);
        item.ntcReferenceMv = static_cast<std::uint16_t>(reference);
        return true;
    }
    if (type == "modbus_rtu") {
        item.sensorType = SensorProtocol::ModbusRtu;
        return item.portId == kRs485MeteoPort && item.address.empty()
               && parse_modbus_binding(modbus, item.modbus);
    }
    if (modbus || (type != "dht22" && type != "onewire"))
        return false;
    item.sensorType = type == "dht22" ? SensorProtocol::Dht22 : SensorProtocol::OneWire;
    return item.sensorType != SensorProtocol::OneWire || normalize_address(item.address);
}

/**
 * @brief Commit Meteo metadata and advance only changed physical binding epochs.
 * @details Sensor acquisition is configured after durable success. Cosmetic
 * renames retain measurement continuity; port/protocol/ROM changes invalidate
 * old observations for dependent thermostats until a post-edit sample arrives.
 * @param[in] request Borrowed strict replacement document with baseRevision, enabled and items.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in,out] lock Held controller state lock, released briefly during persistence.
 * @return Confirmation, invalid schema/binding, ownership/revision conflict or storage failure.
 * @pre The caller holds controller_mutex after entering the settings writer gate.
 */
ControllerResult
update_meteo_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock)
{
    const auto module = index(ControllerKind::Meteo);
    const auto& config = configurations[module];
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    if (!settings_json_fields(
            request, {"baseRevision", "enabled", "items"}, {"rs485", "rs485Server"})
        || !cJSON_IsNumber(revision) || !std::isfinite(revision->valuedouble)
        || revision->valuedouble < 1 || revision->valuedouble > UINT32_MAX
        || std::floor(revision->valuedouble) != revision->valuedouble || !cJSON_IsBool(enabled)
        || !cJSON_IsArray(items) || cJSON_GetArraySize(items) > static_cast<int>(kMeteoMaxItems)) {
        error = "Укажите baseRevision, enabled и не более 16 датчиков";
        return SocketResult::InvalidInput;
    }
    if (static_cast<std::uint32_t>(revision->valuedouble) != config.revision) {
        error = "Настройки Метео изменились. Обновите страницу";
        return SocketResult::Conflict;
    }
    Configurations next = configurations;
    auto& replacement = next[module];
    replacement = Configuration{};
    replacement.boardId = board_profile_active().id;
    replacement.revision = config.revision;
    replacement.enabled = cJSON_IsTrue(enabled);
    replacement.rs485 = config.rs485;
    replacement.rs485Server = config.rs485Server;
    const auto& port = board_profile_active().rs485;
    const bool supports_rs485 = port && port->driverImplemented;
    const auto* bus = cJSON_GetObjectItemCaseSensitive(request, "rs485");
    if (bus && (!supports_rs485 || !parse_meteo_bus(bus, replacement.rs485))) {
        error = "Проверьте параметры RS-485 и наличие порта на плате";
        return SocketResult::InvalidInput;
    }
    const auto* server = cJSON_GetObjectItemCaseSensitive(request, "rs485Server");
    if (server && (!supports_rs485 || !parse_meteo_server(server, replacement.rs485Server))) {
        error = "Проверьте адрес и каналы сервера RS-485";
        return SocketResult::InvalidInput;
    }
    const cJSON* json;
    cJSON_ArrayForEach(json, items)
    {
        Item item;
        if (!parse_meteo_item(json, item)) {
            error = "Проверьте поля датчика, параметры NTC-10K, привязку RS-485 или ROM DS18B20";
            return SocketResult::InvalidInput;
        }
        replacement.items.push_back(std::move(item));
    }
    if (!server) {
        auto& channels = replacement.rs485Server.channels;
        channels.erase(std::remove_if(channels.begin(),
                                      channels.end(),
                                      [&](const auto& channel) {
                                          return !valid_export_source(replacement, channel);
                                      }),
                       channels.end());
    }
    if (!valid_meteo_server(replacement)) {
        error = "Каналы RS-485 должны быть уникальными. Проверьте источники и показания";
        return SocketResult::InvalidInput;
    }
    if (!valid_configuration(replacement, true, ControllerKind::Meteo)) {
        error = "Проверьте имя, тип датчика и выбранный порт";
        return SocketResult::InvalidInput;
    }
    if (resource_conflict(next, true)) {
        error =
            sensor_conflict(next, kRs485MeteoPort)
                ? "Этот адрес и канал RS-485 уже назначены другому датчику"
                : "Конфликт порта: DHT22 и NTC-10K занимают вход целиком, DS18B20 требуют разные ROM";
        return SocketResult::Conflict;
    }
    if (same_configuration(config, replacement)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (replacement.revision == UINT32_MAX) {
        error = "Исчерпан счётчик версий Метео";
        return SocketResult::Conflict;
    }
    ++replacement.revision;
    if (save(next, &lock) != ESP_OK) {
        error = "Не удалось сохранить настройки Метео";
        return SocketResult::StorageError;
    }
    std::vector<Runtime> next_runtime(replacement.items.size());
    const auto changed_at = esp_timer_get_time() / 1000;
    const bool bus_changed = !modbus_meteo_same_bus(config.rs485, replacement.rs485)
                             || config.rs485Server.enabled != replacement.rs485Server.enabled;
    for (std::size_t i = 0; i < replacement.items.size(); ++i) {
        const auto& item = replacement.items[i];
        bool unchanged = false;
        for (std::size_t j = 0; j < config.items.size(); ++j)
            if (same_binding(item, config.items[j])
                && (item.sensorType != SensorProtocol::ModbusRtu || !bus_changed)) {
                next_runtime[i] = runtimes[module][j];
                if (config.enabled != replacement.enabled) {
                    next_runtime[i].meteoLogFirstSeenMs = -1;
                    next_runtime[i].meteoLoggedReading = false;
                    next_runtime[i].loggedFault.clear();
                }
                unchanged = true;
                break;
            }
        if (!unchanged) {
            next_runtime[i].bindingChangedAtMs = changed_at;
            next_runtime[i].meteoBindingRevision = replacement.revision;
        }
    }
    configurations = std::move(next);
    runtimes[module] = std::move(next_runtime);
    apply_meteo_config();
    const auto& active = configurations[module];
    if (bus_changed)
        fcplcn::log::write(fcplcn::log::Level::Info,
                           "meteo",
                           "Параметры RS-485 изменены: режим %s, скорость %lu бод",
                           active.rs485Server.enabled ? "SERVER" : "CLIENT",
                           static_cast<unsigned long>(active.rs485.baudRate));
    service_error.clear();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Resolve one display assignment without passing cached values across binding changes.
 * @param[in] id Selected Meteo item ID, or empty.
 * @param[in] temperatureOnly True to require an item configured without humidity.
 * @return Name, availability state and fresh measurements for the selected item.
 * @pre The caller holds controller_mutex.
 */
MeteoDisplayReading display_reading_locked(std::string_view id, bool temperatureOnly)
{
    MeteoDisplayReading result;
    if (id.empty())
        return result;

    const auto module = index(ControllerKind::Meteo);
    const auto& config = configurations[module];
    result.status = MeteoReadingStatus::Unavailable;
    if (!initialized || config.boardId != board_profile_active().id || !service_error.empty())
        return result;

    const auto item = std::find_if(config.items.begin(), config.items.end(), [id](const Item& row) {
        return row.id == id;
    });
    if (item == config.items.end()) {
        result.status = MeteoReadingStatus::Missing;
        return result;
    }

    result.name = item->name;
    const bool humidity =
        item->sensorType == SensorProtocol::Dht22
        || (item->sensorType == SensorProtocol::ModbusRtu && item->modbus.humidityRegister >= 0);
    if (temperatureOnly && humidity) {
        result.status = MeteoReadingStatus::Incompatible;
        return result;
    }
    if (!config.enabled) {
        result.status = MeteoReadingStatus::Disabled;
        return result;
    }

    const auto position = static_cast<std::size_t>(item - config.items.begin());
    const auto sample = read_meteo_item(*item);
    if (sample.lastSuccessMs <= runtimes[module][position].bindingChangedAtMs)
        return result;

    const auto now = esp_timer_get_time() / 1000;
    if (!fresh_measurement(sample.lastSuccessMs, now)) {
        if (sample.lastSuccessMs >= 0 && sample.lastSuccessMs <= now)
            result.status = MeteoReadingStatus::Stale;
        return result;
    }
    if (!sample.available || !std::isfinite(sample.temperatureC))
        return result;

    result.status = MeteoReadingStatus::Fresh;
    result.temperatureC = sample.temperatureC;
    if (humidity && sample.humidityPct && std::isfinite(*sample.humidityPct)
        && *sample.humidityPct >= 0 && *sample.humidityPct <= 100)
        result.humidityPct = sample.humidityPct;
    return result;
}

}  // namespace fcplcn::controllers::detail

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read both display sensors from one locked Meteo configuration.
 * @param[in] roomId Saved Meteo ID for the room card, or empty.
 * @param[in] floorId Saved ID for the temperature-only floor card, or empty.
 * @return Owned display readings with fresh data only.
 * @endcond
 */
MeteoDisplayReadings controller_meteo_display_readings(std::string_view roomId,
                                                       std::string_view floorId)
{
    using namespace fcplcn::controllers::detail;
    std::lock_guard lock(controller_mutex);
    return {display_reading_locked(roomId, false), display_reading_locked(floorId, true)};
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Encode a consecutive range of server registers from local Meteo and CPU samples.
 * @param server Worker snapshot of the server configuration for this request.
 * @param first Zero-based register offset.
 * @param values Destination array of count words.
 * @param count Number of registers to populate.
 * @note Missing or stale measurements produce the unavailable marker. The worker calls this
 * without holding its cache mutex, allowing a single controller lock for the whole range.
 * @endcond
 */
void modbus_meteo_server_read_channels(const ModbusMeteoServerConfig& server,
                                       std::uint16_t first,
                                       std::uint16_t* values,
                                       std::size_t count)
{
    using namespace fcplcn::controllers::detail;

    std::fill_n(values, count, kModbusMeteoUnavailable);
    std::lock_guard lock(controller_mutex);
    const auto module = index(ControllerKind::Meteo);
    const auto& config = configurations[module];
    if (!initialized || !config.rs485Server.enabled || !(config.rs485Server == server)
        || config.boardId != board_profile_active().id || !service_error.empty())
        return;

    const auto encode = [](double value) -> std::uint16_t {
        if (!std::isfinite(value))
            return kModbusMeteoUnavailable;
        const auto word = std::round(value * 10);
        return word > INT16_MIN && word <= INT16_MAX
                   ? static_cast<std::uint16_t>(static_cast<std::int16_t>(word))
                   : kModbusMeteoUnavailable;
    };

    struct ServerReading {
        bool sampled = false;
        std::uint16_t temperature = kModbusMeteoUnavailable;
        std::uint16_t humidity = kModbusMeteoUnavailable;
    };

    std::optional<std::uint16_t> cpu_word;
    std::array<ServerReading, kMeteoMaxItems> samples{};
    for (const auto& channel : config.rs485Server.channels) {
        const auto position = static_cast<std::size_t>(channel.channel - 1);
        if (position < first || position - first >= count)
            continue;
        if (channel.source == ModbusMeteoSource::Cpu) {
            if (!cpu_word) {
                const auto celsius = chip_temperature_read();
                cpu_word = celsius ? encode(*celsius) : kModbusMeteoUnavailable;
            }
            values[position - first] = *cpu_word;
            continue;
        }
        if (!config.enabled || channel.source != ModbusMeteoSource::Meteo)
            continue;
        const auto item = find_export_source(config, channel);
        if (item == config.items.end())
            continue;
        const auto source = static_cast<std::size_t>(item - config.items.begin());
        auto& sample = samples[source];
        if (!sample.sampled) {
            sample.sampled = true;
            const auto reading = read_meteo_item(*item);
            const auto now = esp_timer_get_time() / 1000;
            if (reading.available && fresh_measurement(reading.lastSuccessMs, now)
                && reading.lastSuccessMs > runtimes[module][source].bindingChangedAtMs) {
                sample.temperature = encode(reading.temperatureC);
                if (reading.humidityPct)
                    sample.humidity = encode(*reading.humidityPct);
            }
        }
        values[position - first] =
            channel.metric == ModbusMeteoMetric::Humidity ? sample.humidity : sample.temperature;
    }
    read_modbus_controller_channels_locked(server, first, values, count);
}

/** @endcond */
