/**
 * @file controller_meteo.cpp
 * @brief Meteo bindings, source acquisition configuration and reading serialization.
 */
#include "controllers/controller_internal.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <vector>

#include "hardware/board_profile.h"
#include "cJSON.h"
#include "hardware/hardware_io.h"
#include "hardware/analog_inputs.h"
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
                               "humidityScale"}))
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
    auto* json = cJSON_AddObjectToObject(root, "modbus");
    return json && cJSON_AddNumberToObject(json, "address", binding.slaveAddress)
           && cJSON_AddNumberToObject(json, "channel", binding.channel)
           && cJSON_AddNumberToObject(json, "function", binding.function)
           && cJSON_AddNumberToObject(json, "temperatureRegister", binding.temperatureRegister)
           && cJSON_AddNumberToObject(json, "temperatureScale", binding.temperatureScale)
           && (binding.humidityRegister < 0
                   ? cJSON_AddNullToObject(json, "humidityRegister")
                   : cJSON_AddNumberToObject(json, "humidityRegister", binding.humidityRegister))
           && cJSON_AddNumberToObject(json, "humidityScale", binding.humidityScale);
}

/**
 * @brief Publish one acquisition configuration per distinct saved sensor port.
 * @pre The caller holds controller_mutex and has initialized the sensor service.
 * @note Disabled or wrong-profile Meteo settings disable acquisition; OneWire rows sharing a port
 * produce a single bus configuration. This function does not persist or poll measurements.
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
    const bool active = config.enabled && config.boardId == board_profile_active().id;
    meteo_sensors_configure(active, ports);
    modbus_meteo_configure(active, config.rs485, modbus);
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
 * @return Newly allocated JSON object owned by the caller, or nullptr on allocation failure.
 * @pre The caller holds controller_mutex.
 * @note Missing, stale, nonfinite, disabled or service-failed samples remain unavailable and
 * serialize as null.
 */
cJSON* meteo_status_locked()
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
        || (rs485 && !add_meteo_bus(root.get(), config.rs485)))
        return nullptr;
    for (const auto& item : config.items) {
        std::vector<MeteoDeviceReading> devices;
        auto reading = read_meteo_item(item, &devices);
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
        Json json(cJSON_CreateObject(), cJSON_Delete);
        if (!json || !cJSON_AddStringToObject(json.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(json.get(), "name", item.name.c_str())
            || !add_meteo_binding(json.get(), item)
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
        if (item.sensorType == SensorProtocol::OneWire)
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
    if (!settings_json_fields(json, {"id", "name", "portId", "sensorType", "address"}, {"modbus", "ntc"})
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
        const auto beta = meteo_integer(cJSON_GetObjectItemCaseSensitive(ntc, "beta"),
                                        kNtc10kMinBeta, kNtc10kMaxBeta);
        const auto reference = meteo_integer(cJSON_GetObjectItemCaseSensitive(ntc, "referenceMv"),
                                             kNtc10kMinReferenceMv, kNtc10kMaxReferenceMv);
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
 * @return Confirmation, invalid schema/binding, ownership/revision conflict or storage failure.
 * @pre The caller holds controller_mutex after entering the settings writer gate.
 */
ControllerResult update_meteo_locked(const cJSON* request, std::string& error)
{
    const auto module = index(ControllerKind::Meteo);
    const auto& config = configurations[module];
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    if (!settings_json_fields(request, {"baseRevision", "enabled", "items"}, {"rs485"})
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
    const auto* bus = cJSON_GetObjectItemCaseSensitive(request, "rs485");
    if (bus && (!board_profile_active().rs485 || !parse_meteo_bus(bus, replacement.rs485))) {
        error = "Проверьте параметры RS-485 и наличие порта на плате";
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
    if (save(next) != ESP_OK) {
        error = "Не удалось сохранить настройки Метео";
        return SocketResult::StorageError;
    }
    std::vector<Runtime> next_runtime(replacement.items.size());
    const auto changed_at = esp_timer_get_time() / 1000;
    const bool bus_changed = !modbus_meteo_same_bus(config.rs485, replacement.rs485);
    for (std::size_t i = 0; i < replacement.items.size(); ++i) {
        const auto& item = replacement.items[i];
        bool unchanged = false;
        for (std::size_t j = 0; j < config.items.size(); ++j)
            if (same_binding(item, config.items[j])
                && (item.sensorType != SensorProtocol::ModbusRtu || !bus_changed)) {
                next_runtime[i] = runtimes[module][j];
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
    service_error.clear();
    error.clear();
    return SocketResult::Ok;
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
