/**
 * @file controller_model.cpp
 * @brief Controller model validation, typed resources and coherent shared state.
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

std::mutex controller_mutex;
std::mutex controller_mutation_mutex;
bool controller_save_active = false;
Configurations configurations;
std::array<std::vector<Runtime>, kControllerCount> runtimes;
bool initialized = false;
esp_err_t worker_error = ESP_OK;
std::string service_error;

/**
 * @brief Select the stable JSON spelling of a thermostat direction.
 * @param[in] mode Valid internal thermostat direction.
 * @return Borrowed lowercase protocol spelling.
 */
const char* mode_id(ThermostatMode mode)
{
    return mode == ThermostatMode::Heating ? "heating" : "cooling";
}

/**
 * @brief Select the stable JSON spelling of a physical sensor protocol.
 * @param[in] type Valid internal sensor protocol.
 * @return Borrowed lowercase protocol spelling.
 */
const char* sensor_id(SensorProtocol type)
{
    if (type == SensorProtocol::Ntc10k)
        return "ntc10k";
    if (type == SensorProtocol::ModbusRtu)
        return "modbus_rtu";
    return type == SensorProtocol::Dht22 ? "dht22" : "onewire";
}

/**
 * @brief Select the protocol spelling of a logical resource category.
 * @param[in] kind Internal resource category.
 * @return Borrowed lowercase catalog spelling.
 */
const char* resource_id(ResourceKind kind)
{
    switch (kind) {
        case ResourceKind::Relay:
            return "relay";
        case ResourceKind::Input:
            return "input";
        case ResourceKind::Sensor:
            return "sensor";
        case ResourceKind::AnalogInput:
            return "analog-input";
    }
    return "";
}

/**
 * @brief Convert a controller kind to its shared configuration/runtime slot.
 * @param[in] kind Controller enum value; range checking is performed separately.
 * @return Zero-based slot, including an out-of-range value for an invalid enum.
 */
std::size_t index(ControllerKind kind)
{
    return static_cast<std::size_t>(kind);
}

/**
 * @brief Check whether an enum value names a supported controller module.
 * @param[in] kind Candidate controller enum value.
 * @return True when the corresponding shared-array slot exists.
 */
bool valid_kind(ControllerKind kind)
{
    return index(kind) < kControllerCount;
}

/**
 * @brief Select the stable JSON/MQTT identifier for a supported module.
 * @param[in] kind Valid module enum matching the durable module order.
 * @return Borrowed static lowercase identifier.
 * @pre The caller has rejected unsupported enum values.
 */
const char* controller_id(ControllerKind kind)
{
    static constexpr const char* ids[] = {"sockets",
                                          "lights",
                                          "meteo",
                                          "thermostats",
                                          "security",
                                          "tanks",
                                          "irrigation",
                                          "buttons",
                                          "leaks",
                                          "heating",
                                          "power"};
    static_assert(std::size(ids) == kControllerCount);
    return ids[index(kind)];
}

/**
 * @brief Create empty, disabled module settings bound to the active board.
 * @return Independent configurations with initial revision values and no output claims.
 * @pre The board profile has been activated.
 */
Configurations defaults()
{
    Configurations result;
    for (auto& config : result)
        config.boardId = board_profile_active().id;
    return result;
}

/**
 * @brief Validate an item identifier used by storage, JSON and MQTT commands.
 * @param[in] value Candidate byte string.
 * @return True for a nonempty bounded ASCII identifier containing letters, digits, dash or
 * underscore.
 */
bool valid_id(std::string_view value)
{
    return fcplcn::valid_controller_item_id(value);
}

/**
 * @brief Validate the device part of a qualified sensor or tank reference.
 * @param[in] id Candidate device identifier as an ASCII byte string.
 * @return True for the fcplcn- prefix followed by a nonempty supported suffix within the size
 * limit.
 */
bool remote_device_id(std::string_view id)
{
    constexpr std::string_view prefix = "fcplcn-";
    return id.size() > prefix.size() && id.size() <= kRemoteDeviceIdBytes
           && id.substr(0, prefix.size()) == prefix
           && std::all_of(id.begin() + prefix.size(), id.end(), [](unsigned char c) {
                  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                         || c == '_' || c == '-';
              });
}

/**
 * @brief Validate an explicit device/item reference.
 * @param[in] id Qualified identifier with a slash between the device and local item IDs.
 * @return True when both parts satisfy their identifier contracts.
 */
bool remote_item_id(std::string_view id)
{
    const auto slash = id.find('/');
    return slash != std::string_view::npos && remote_device_id(id.substr(0, slash))
           && valid_id(id.substr(slash + 1));
}

/**
 * @brief Validate a bounded UTF-8 controller name with at least one visible character.
 * @param[in] text Candidate name as encoded UTF-8 bytes.
 * @return False for blank text, controls, malformed/overlong UTF-8, surrogates or oversized names.
 */
bool valid_name(std::string_view text)
{
    return valid_utf8_name(text, kSocketMaxNameBytes);
}

/**
 * @brief Resolve a relay or digital-input name against the active board profile.
 * @param[in] id Exact logical port identifier.
 * @param[in] relay True selects relay ports; false selects digital inputs.
 * @return True when the requested port belongs to that profile catalog.
 */
bool known_port(std::string_view id, bool relay)
{
    const auto& board = board_profile_active();
    const auto* ports = relay ? board.relays : board.inputs;
    const auto count = relay ? board.relayCount : board.inputCount;
    for (std::size_t i = 0; i < count; ++i)
        if (id == ports[i].name)
            return true;
    return false;
}

/**
 * @brief Translate a physical digital-input level into contact closure using the board wiring.
 * @param[in] id Known input identifier in the active board profile.
 * @param[in] level Physical HIGH/LOW from a valid input observation.
 * @return True for a closed contact; false for an open or unknown input.
 * @pre Callers reject unavailable observations and validate the input binding first.
 * @note Pure profile lookup; diagnostic hardware levels remain unchanged.
 */
bool input_contact_closed(std::string_view id, bool level)
{
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.inputCount; ++i)
        if (id == board.inputs[i].name)
            return level == board.inputs[i].activeHigh;
    return false;
}

/**
 * @brief Check whether a logical sensor connector exists on the active board.
 * @param[in] id Exact sensor-port identifier.
 * @return True for a sensor port declared by the active profile.
 */
bool known_sensor_port(std::string_view id)
{
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.sensorPortCount; ++i)
        if (id == board.sensorPorts[i].name)
            return true;
    return false;
}

/**
 * @brief Check whether an ID is a calibrated voltage input on the active board.
 * @param id Exact analog resource identifier.
 * @return True for a readable voltage terminal.
 */
bool known_voltage_input(std::string_view id)
{
    const auto& devices = board_profile_active().onboardI2c;
    if (!devices)
        return false;
    return std::any_of(
        std::begin(devices->analogInputs), std::end(devices->analogInputs), [&](const auto& input) {
            return !input.current && input.terminalUnitsPerAdcVolt > 0.0F && input.id
                   && id == input.id;
        });
}

/**
 * @brief Normalize a DS18B20 ROM and verify its family code and Dallas CRC.
 * @param[in,out] address Sixteen hexadecimal ROM characters; uppercase digits are lowered in place.
 * @return True for a complete family-0x28 ROM with a valid CRC; failure may leave normalized
 * digits.
 */
bool normalize_address(std::string& address)
{
    if (address.size() != 16)
        return false;
    std::array<std::uint8_t, 8> bytes{};
    for (std::size_t i = 0; i < address.size(); ++i) {
        auto& c = address[i];
        if (c >= 'A' && c <= 'F')
            c = static_cast<char>(c + ('a' - 'A'));
        const int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
        if (digit < 0)
            return false;
        bytes[i / 2] = static_cast<std::uint8_t>((bytes[i / 2] << 4) | digit);
    }
    return bytes[0] == 0x28 && fcplcn::util::crc8_dallas(bytes.data(), bytes.size()) == 0;
}

/**
 * @brief Validate one module's persisted fields, item limits and port bindings.
 * @param[in] config Borrowed complete module candidate.
 * @param[in] check_ports Require referenced connectors to exist on the active board when true.
 * @param[in] kind Module schema selecting switch, Meteo or thermostat validation.
 * @return True for supported values and unique item IDs; cross-module resource claims are checked
 * separately.
 */
bool valid_configuration(const Configuration& config, bool check_ports, ControllerKind kind)
{
    const bool meteo = kind == ControllerKind::Meteo;
    if (config.revision == 0 || config.boardId.empty() || config.boardId.size() > 64
        || config.items.size() > (meteo ? kMeteoMaxItems : kSocketMaxItems))
        return false;
    if (meteo && (has_modbus_settings(config) || has_modbus_server_settings(config))) {
        const auto* profile = board_profile_find(config.boardId);
        if (profile == nullptr || !profile->rs485 || !profile->rs485->driverImplemented
            || !modbus_meteo_valid_bus(config.rs485) || !valid_meteo_server(config))
            return false;
    }
    if (kind == ControllerKind::Security) {
        const auto& security = config.security;
        if (security.sirenRelayId.size() > 32 || security.readerPortId.size() > 32
            || security.entryDelaySeconds > 300 || security.exitDelaySeconds > 300
            || security.keys.size() > 16 || (config.triggered && !config.armed)
            || (!config.enabled && (config.armed || config.triggered))
            || (config.armed && config.items.empty())
            || (check_ports
                && ((!security.sirenRelayId.empty() && !known_port(security.sirenRelayId, true))
                    || (!security.readerPortId.empty()
                        && !known_sensor_port(security.readerPortId)))))
            return false;
        for (std::size_t i = 0; i < security.keys.size(); ++i) {
            const auto& key = security.keys[i];
            auto address = key.address;
            if (!valid_id(key.id) || !valid_name(key.name) || !normalize_security_address(address)
                || key.address != address)
                return false;
            for (std::size_t j = 0; j < i; ++j)
                if (security.keys[j].id == key.id || security.keys[j].address == key.address)
                    return false;
        }
    } else if (config.armed || config.triggered)
        return false;
    if (kind == ControllerKind::Heating) {
        const auto& heating = config.heating;
        const auto& guard = heating.boilerProtection;
        const auto valid_relay = [&](const std::string& id) {
            return id.empty() || (id.size() <= 32 && (!check_ports || known_port(id, true)));
        };
        const auto unique_ids = [](const std::vector<std::string>& ids) {
            for (auto item = ids.begin(); item != ids.end(); ++item)
                if (!valid_id(*item) || std::find(ids.begin(), item, *item) != item)
                    return false;
            return true;
        };
        if (!config.items.empty() || !valid_relay(heating.boilerRelayId)
            || !valid_relay(heating.pumpRelayId) || !valid_relay(heating.restartRelayId)
            || (!heating.boilerRelayId.empty() && heating.boilerRelayId == heating.pumpRelayId)
            || (!heating.restartRelayId.empty()
                && (heating.restartRelayId == heating.boilerRelayId
                    || heating.restartRelayId == heating.pumpRelayId))
            || (!heating.supplyMeteoId.empty() && !valid_id(heating.supplyMeteoId))
            || (!heating.returnMeteoId.empty() && !valid_id(heating.returnMeteoId))
            || (!heating.pumpSupplyMeteoId.empty() && !valid_id(heating.pumpSupplyMeteoId))
            || (!heating.pumpReturnMeteoId.empty() && !valid_id(heating.pumpReturnMeteoId))
            || !std::isfinite(guard.targetC)
            || (guard.targetC != 0
                && (guard.targetC < 5 || guard.targetC > 125 || guard.deltaC >= guard.targetC
                    || heating.supplyMeteoId.empty()))
            || !std::isfinite(guard.deltaC) || guard.deltaC < 0.5 || guard.deltaC > 50
            || guard.delaySeconds < 10 || guard.delaySeconds > 3600 || guard.restartOffSeconds < 1
            || guard.restartOffSeconds > 60
            || (guard.restart && (guard.targetC == 0 || heating.restartRelayId.empty()))
            || (!guard.powerLineId.empty() && !valid_id(guard.powerLineId)
                && !remote_item_id(guard.powerLineId))
            || heating.valveOpenDelaySeconds == 0 || heating.valveOpenDelaySeconds > 900
            || (heating.pumpOnDelaySeconds
                && (*heating.pumpOnDelaySeconds == 0 || *heating.pumpOnDelaySeconds > 900))
            || heating.pumpOffDelaySeconds > 900
            || heating.floorThermostatIds.size() + heating.airThermostatIds.size() > kSocketMaxItems
            || !unique_ids(heating.floorThermostatIds) || !unique_ids(heating.airThermostatIds))
            return false;
        for (const auto& id : heating.floorThermostatIds)
            if (std::find(heating.airThermostatIds.begin(), heating.airThermostatIds.end(), id)
                != heating.airThermostatIds.end())
                return false;
        if (heating.floorProbes.size() > heating.floorThermostatIds.size())
            return false;
        for (auto probe = heating.floorProbes.begin(); probe != heating.floorProbes.end();
             ++probe) {
            if (!valid_id(probe->meteoId)
                || std::find(heating.floorThermostatIds.begin(),
                             heating.floorThermostatIds.end(),
                             probe->thermostatId)
                       == heating.floorThermostatIds.end()
                || std::any_of(heating.floorProbes.begin(), probe, [&](const auto& previous) {
                       return previous.thermostatId == probe->thermostatId;
                   }))
                return false;
        }
        return !config.enabled
               || (!heating.boilerRelayId.empty()
                   && (!heating.floorThermostatIds.empty() || !heating.airThermostatIds.empty())
                   && (heating.floorThermostatIds.empty() || !heating.pumpRelayId.empty()));
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        if (!valid_id(item.id) || !valid_name(item.name))
            return false;
        if (meteo) {
            if (!item.relayId.empty() || !item.inputId.empty() || item.state || item.portId.empty()
                || item.portId.size() > 32)
                return false;
            if (item.sensorType == SensorProtocol::ModbusRtu) {
                if (item.portId != kRs485MeteoPort || !item.address.empty()
                    || !modbus_meteo_valid_binding(item.modbus))
                    return false;
            } else if (item.sensorType == SensorProtocol::Ntc10k) {
                if (!item.address.empty()
                    || !ntc10k_calibration_valid(item.ntcBeta, item.ntcReferenceMv)
                    || (check_ports && !known_voltage_input(item.portId)))
                    return false;
            } else {
                auto address = item.address;
                if (item.portId == kRs485MeteoPort
                    || (item.sensorType != SensorProtocol::Dht22
                        && item.sensorType != SensorProtocol::OneWire)
                    || (item.sensorType == SensorProtocol::Dht22
                            ? !item.address.empty()
                            : !normalize_address(address) || address != item.address)
                    || (check_ports && !known_sensor_port(item.portId)))
                    return false;
            }
        } else if (kind == ControllerKind::Thermostats) {
            const auto tenth = std::round(item.setpointC * 10);
            if ((!valid_id(item.meteoId) && !remote_item_id(item.meteoId)) || item.relayId.empty()
                || item.relayId.size() > 32 || item.inputId.size() > 32 || item.state
                || (item.mode != ThermostatMode::Heating && item.mode != ThermostatMode::Cooling)
                || !std::isfinite(item.setpointC) || item.setpointC < -55 || item.setpointC > 125
                || std::abs(item.setpointC * 10 - tenth) > 1e-7 || !std::isfinite(item.hysteresisC)
                || item.hysteresisC < 1 || item.hysteresisC > 20
                || std::floor(item.hysteresisC) != item.hysteresisC
                || item.minOnSeconds > kThermostatMaxDwellSeconds
                || item.minOffSeconds > kThermostatMaxDwellSeconds
                || (check_ports
                    && (!known_port(item.relayId, true)
                        || (!item.inputId.empty() && !known_port(item.inputId, false)))))
                return false;
        } else if (kind == ControllerKind::Irrigation) {
            if ((!item.tankId.empty() && !valid_id(item.tankId) && !remote_item_id(item.tankId))
                || item.relayId.empty() || item.relayId.size() > 32 || !item.daysMask
                || item.daysMask > 127 || item.startMinute >= 1440 || !item.durationMinutes
                || item.durationMinutes > 1440 || (check_ports && !known_port(item.relayId, true)))
                return false;
            for (std::size_t j = 0; j < i; ++j)
                if (config.items[j].relayId == item.relayId
                    && config.items[j].tankId != item.tankId)
                    return false;
        } else if (kind == ControllerKind::Leaks) {
            if (item.relayId.empty() || item.relayId.size() > 32 || !item.inputId.empty()
                || item.state || item.enabled || item.leakSensors.empty()
                || item.leakSensors.size() > kLeakMaxSensors
                || (check_ports && !known_port(item.relayId, true)))
                return false;
            std::size_t total = 0;
            for (const auto& row : config.items)
                total += row.leakSensors.size();
            if (total > kLeakMaxSensors)
                return false;
            for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
                const auto& sensor = item.leakSensors[n];
                if (!valid_id(sensor.id) || !valid_name(sensor.name) || sensor.inputId.empty()
                    || sensor.inputId.size() > 32
                    || (check_ports && !known_port(sensor.inputId, false)))
                    return false;
                for (std::size_t j = 0; j < n; ++j)
                    if (item.leakSensors[j].id == sensor.id
                        || item.leakSensors[j].inputId == sensor.inputId)
                        return false;
            }
        } else if (kind == ControllerKind::Power) {
            if (item.levelInputs.size() != 1 && item.levelInputs.size() != 3)
                return false;
            for (auto input = item.levelInputs.begin(); input != item.levelInputs.end(); ++input)
                if (input->empty() || input->size() > 32
                    || (check_ports && !known_port(*input, false))
                    || std::find(item.levelInputs.begin(), input, *input) != input)
                    return false;
        } else if (kind == ControllerKind::Tanks) {
            if (!item.relayId.empty() || !item.inputId.empty() || !item.portId.empty() || item.state
                || item.levelInputs.empty() || item.levelInputs.size() > 3 || item.fillLevel < 1
                || item.fillLevel > item.levelInputs.size() || item.pumpRelayId.size() > 32
                || item.valveRelayId.size() > 32
                || (!item.pumpRelayId.empty() && item.pumpRelayId == item.valveRelayId)
                || (check_ports
                    && ((!item.pumpRelayId.empty() && !known_port(item.pumpRelayId, true))
                        || (!item.valveRelayId.empty() && !known_port(item.valveRelayId, true)))))
                return false;
            for (std::size_t n = 0; n < item.levelInputs.size(); ++n) {
                if (item.levelInputs[n].empty() || item.levelInputs[n].size() > 32
                    || (check_ports && !known_port(item.levelInputs[n], false)))
                    return false;
                for (std::size_t j = 0; j < n; ++j)
                    if (item.levelInputs[j] == item.levelInputs[n])
                        return false;
            }
        } else if (kind == ControllerKind::Security) {
            if (!item.relayId.empty() || !item.portId.empty() || !item.meteoId.empty()
                || item.inputId.empty() || item.inputId.size() > 32 || item.state || item.enabled
                || !security_type_id(item.securityType)
                || (check_ports && !known_port(item.inputId, false)))
                return false;
        } else if (kind == ControllerKind::Buttons) {
            if (!item.relayId.empty() || item.inputId.empty() || item.inputId.size() > 32
                || item.state || item.enabled || (check_ports && !known_port(item.inputId, false)))
                return false;
            if (item.buttonRs485) {
                const auto& binding = *item.buttonRs485;
                const auto* profile = board_profile_find(config.boardId);
                using Action = ModbusMeteoControlAction;
                if (!profile || !profile->rs485 || !profile->rs485->driverImplemented
                    || !item.targetDeviceId.empty() || !item.targetItemId.empty()
                    || binding.address < 1 || binding.address > 247 || binding.channel < 1
                    || binding.channel > kModbusMeteoServerChannels
                    || (binding.action != Action::On && binding.action != Action::Off
                        && binding.action != Action::Toggle))
                    return false;
            } else if (!buttons_target_kind(item.targetKind) || !valid_id(item.targetItemId)
                       || (!item.targetDeviceId.empty()
                           && !remote_device_id(item.targetDeviceId))) {
                return false;
            }
        } else {
            if (item.relayId.empty() || item.relayId.size() > 32 || item.inputId.size() > 32
                || (!config.enabled && item.state))
                return false;
            if (check_ports
                && (!known_port(item.relayId, true)
                    || (!item.inputId.empty() && !known_port(item.inputId, false))))
                return false;
        }
        for (std::size_t j = 0; j < i; ++j) {
            if (item.id == config.items[j].id)
                return false;
        }
    }
    return true;
}

/**
 * @brief Verify the thermostat assignments of the Heating module.
 * @param[in] configs Coherent configuration set with local thermostat definitions.
 * @return True when every assigned ID resolves to a local thermostat in heating mode.
 */
bool valid_heating_thermostats(const Configurations& configs)
{
    const auto& heating = configs[index(ControllerKind::Heating)].heating;
    const auto& thermostats = configs[index(ControllerKind::Thermostats)].items;
    for (const auto* group : {&heating.floorThermostatIds, &heating.airThermostatIds})
        for (const auto& id : *group)
            if (std::none_of(thermostats.begin(), thermostats.end(), [&](const auto& thermostat) {
                    return thermostat.id == id && thermostat.mode == ThermostatMode::Heating;
                }))
                return false;
    return true;
}

/**
 * @brief Check whether a local Meteo probe is suitable for Heating temperature monitoring.
 * @param[in] configs Borrowed controller configurations.
 * @param[in] id Local saved Meteo identifier.
 * @return True for a saved DS18B20 or NTC-10K entry, including explicitly typed Modbus NTC-10K.
 */
bool valid_heating_probe(const Configurations& configs, std::string_view id)
{
    const auto& meteo = configs[index(ControllerKind::Meteo)].items;
    return std::any_of(meteo.begin(), meteo.end(), [&](const auto& item) {
        return item.id == id
               && (item.sensorType == SensorProtocol::OneWire
                   || item.sensorType == SensorProtocol::Ntc10k
                   || (item.sensorType == SensorProtocol::ModbusRtu
                       && item.modbus.sensorModel == ModbusMeteoSensorModel::Ntc10k));
    });
}

/**
 * @brief Determine whether Heating needs its own persisted settings section.
 * @param[in] config Heating module configuration and its revision.
 * @return True for an enabled module, non-default settings or a revision beyond the initial one.
 */
bool has_heating_settings(const Configuration& config)
{
    return config.enabled || config.revision > 1 || config.heating != HeatingSettings{};
}

/**
 * @brief Check whether the read-only power module needs its own persisted section.
 * @param config Borrowed power module configuration.
 * @return True when a line is assigned, monitoring is enabled, or the revision was advanced.
 */
bool has_power_settings(const Configuration& config)
{
    return config.enabled || config.revision > 1 || !config.items.empty();
}

// All modules contribute claims here, even while disabled. Future modules can
// add sensor bindings without changing the catalog or ownership semantics.
/**
 * @brief Count logical resource claims across all modules, including disabled ones.
 * @param[in] configs Coherent borrowed configuration set.
 * @param[in] kind Resource category, including voltage terminals assigned to NTC readings.
 * @param[in] id Logical port name; an empty name has no owner.
 * @return Number of matching item bindings, without treating Meteo references as sensor claims.
 */
unsigned claim_count(const Configurations& configs, ResourceKind kind, std::string_view id)
{
    if (id.empty())
        return 0;
    unsigned count = 0;
    const auto& security = configs[index(ControllerKind::Security)].security;
    if ((kind == ResourceKind::Relay && security.sirenRelayId == id)
        || (kind == ResourceKind::Sensor && security.readerPortId == id))
        ++count;
    const auto& heating = configs[index(ControllerKind::Heating)].heating;
    if (kind == ResourceKind::Relay)
        count += (heating.boilerRelayId == id) + (heating.pumpRelayId == id)
                 + (heating.restartRelayId == id);
    bool irrigation_owner = false;
    for (const auto& config : configs)
        for (const auto& item : config.items) {
            if (&config == &configs[index(ControllerKind::Irrigation)]) {
                irrigation_owner |= kind == ResourceKind::Relay && item.relayId == id;
                continue;
            }
            if ((kind == ResourceKind::Relay && item.relayId == id)
                || (kind == ResourceKind::Input && item.inputId == id)
                || (kind == ResourceKind::Sensor && item.portId == id
                    && (item.sensorType == SensorProtocol::Dht22
                        || item.sensorType == SensorProtocol::OneWire))
                || (kind == ResourceKind::AnalogInput && item.portId == id
                    && item.sensorType == SensorProtocol::Ntc10k))
                ++count;
            if (kind == ResourceKind::Relay)
                count += (item.pumpRelayId == id) + (item.valveRelayId == id);
            if (kind == ResourceKind::Input) {
                count += std::count(item.levelInputs.begin(), item.levelInputs.end(), id);
                for (const auto& sensor : item.leakSensors)
                    count += sensor.inputId == id;
            }
        }
    return count + irrigation_owner;
}

/**
 * @brief Check whether Meteo bindings may safely share one physical sensor port.
 * @param[in] configs Coherent borrowed configuration set.
 * @param[in] port Sensor-port identifier; an empty identifier cannot conflict.
 * @return True for conflicting DATA assignments or repeated RS-485 addresses and channels.
 */
bool sensor_conflict(const Configurations& configs, std::string_view port)
{
    if (port.empty())
        return false;
    const auto& items = configs[index(ControllerKind::Meteo)].items;
    if (port == kRs485MeteoPort) {
        for (std::size_t i = 0; i < items.size(); ++i)
            if (items[i].sensorType == SensorProtocol::ModbusRtu)
                for (std::size_t j = i + 1; j < items.size(); ++j)
                    if (items[j].sensorType == SensorProtocol::ModbusRtu
                        && items[j].modbus.slaveAddress == items[i].modbus.slaveAddress
                        && items[j].modbus.channel == items[i].modbus.channel)
                        return true;
        return false;
    }
    if (configs[index(ControllerKind::Security)].security.readerPortId == port)
        for (const auto& item : items)
            if (item.portId == port)
                return true;
    for (std::size_t i = 0; i < items.size(); ++i) {
        if (items[i].portId != port)
            continue;
        for (std::size_t j = i + 1; j < items.size(); ++j)
            if (items[j].portId == port
                && (items[i].sensorType != SensorProtocol::OneWire
                    || items[j].sensorType != SensorProtocol::OneWire
                    || items[i].address == items[j].address))
                return true;
    }
    return false;
}

/**
 * @brief Detect conflicting relay, optional input and sensor-port ownership.
 * @param[in] configs Complete candidate module set, including disabled rows.
 * @param[in] include_inputs Reject shared input claims when true; legacy loading may retain them
 * diagnostically.
 * @return True if any checked exclusive claim or incompatible sensor sharing is present.
 */
bool resource_conflict(const Configurations& configs, bool include_inputs)
{
    const auto& security = configs[index(ControllerKind::Security)].security;
    const auto& heating = configs[index(ControllerKind::Heating)].heating;
    if (claim_count(configs, ResourceKind::Relay, security.sirenRelayId) > 1
        || claim_count(configs, ResourceKind::Relay, heating.boilerRelayId) > 1
        || claim_count(configs, ResourceKind::Relay, heating.pumpRelayId) > 1
        || claim_count(configs, ResourceKind::Relay, heating.restartRelayId) > 1
        || !valid_heating_thermostats(configs) || sensor_conflict(configs, security.readerPortId))
        return true;
    const auto& tanks = configs[index(ControllerKind::Tanks)].items;
    for (const auto& rule : configs[index(ControllerKind::Irrigation)].items)
        if (!rule.tankId.empty() && !remote_item_id(rule.tankId)
            && std::none_of(tanks.begin(), tanks.end(), [&](const auto& tank) {
                   return rule.tankId == tank.id;
               }))
            return true;
    for (const auto& config : configs)
        for (const auto& item : config.items) {
            if (claim_count(configs, ResourceKind::Relay, item.relayId) > 1
                || (include_inputs && claim_count(configs, ResourceKind::Input, item.inputId) > 1)
                || sensor_conflict(configs, item.portId))
                return true;
            for (const auto& relay : {item.pumpRelayId, item.valveRelayId})
                if (claim_count(configs, ResourceKind::Relay, relay) > 1)
                    return true;
            if (include_inputs)
                for (const auto& sensor : item.leakSensors)
                    if (claim_count(configs, ResourceKind::Input, sensor.inputId) > 1)
                        return true;
            if (include_inputs)
                for (const auto& input : item.levelInputs)
                    if (claim_count(configs, ResourceKind::Input, input) > 1)
                        return true;
        }
    return false;
}

/**
 * @brief Count relay-consuming rows for the common controller capacity limit.
 * @param[in] configs Coherent configuration set.
 * @return Number of configured switch, thermostat, siren and tank outputs; Meteo has its own limit.
 */
std::size_t item_count(const Configurations& configs)
{
    std::size_t result = 0;
    for (std::size_t module = 0; module < kRelayControllerCount; ++module)
        result += configs[module].items.size();
    result += configs[index(ControllerKind::Thermostats)].items.size();
    result += configs[index(ControllerKind::Leaks)].items.size();
    result += !configs[index(ControllerKind::Security)].security.sirenRelayId.empty();
    const auto& heating = configs[index(ControllerKind::Heating)].heating;
    result += !heating.boilerRelayId.empty() + !heating.pumpRelayId.empty();
    for (const auto& item : configs[index(ControllerKind::Tanks)].items)
        result += !item.pumpRelayId.empty() + !item.valveRelayId.empty();
    const auto& rules = configs[index(ControllerKind::Irrigation)].items;
    for (auto it = rules.begin(); it != rules.end(); ++it)
        if (std::none_of(rules.begin(), it, [&](const auto& previous) {
                return previous.relayId == it->relayId;
            }))
            ++result;
    return result;
}

/**
 * @brief Determine whether a module contains an input claimed by multiple rows.
 * @param[in] config Module whose input bindings should be diagnosed.
 * @return True when any nonempty input is duplicated in the current shared configurations.
 * @pre The caller holds controller_mutex while reading the global claim set.
 */
bool module_input_conflict(const Configuration& config)
{
    for (const auto& item : config.items)
        if (claim_count(configurations, ResourceKind::Input, item.inputId) > 1)
            return true;
    return false;
}

/**
 * @brief Compare physical/resource bindings and the stable item identity.
 * @param[in] a First row.
 * @param[in] b Second row.
 * @return True when IDs, relay/input, sensor protocol/port/ROM and Meteo reference match.
 * @note Display name, setpoints, operative flags and saved switch state are compared separately.
 */
bool same_binding(const Item& a, const Item& b)
{
    if (a.leakSensors.size() != b.leakSensors.size())
        return false;
    for (std::size_t n = 0; n < a.leakSensors.size(); ++n) {
        const auto& x = a.leakSensors[n];
        const auto& y = b.leakSensors[n];
        if (x.id != y.id || x.name != y.name || x.inputId != y.inputId
            || x.normallyClosed != y.normallyClosed)
            return false;
    }
    return a.id == b.id && a.relayId == b.relayId && a.inputId == b.inputId && a.portId == b.portId
           && a.sensorType == b.sensorType && a.address == b.address && a.meteoId == b.meteoId
           && (a.sensorType != SensorProtocol::ModbusRtu || a.modbus == b.modbus)
           && (a.sensorType != SensorProtocol::Ntc10k
               || (a.ntcBeta == b.ntcBeta && a.ntcReferenceMv == b.ntcReferenceMv))
           && a.securityType == b.securityType && a.entryDelay == b.entryDelay
           && a.pumpRelayId == b.pumpRelayId && a.valveRelayId == b.valveRelayId
           && a.tankId == b.tankId && a.startMinute == b.startMinute && a.daysMask == b.daysMask
           && a.durationMinutes == b.durationMinutes && a.levelInputs == b.levelInputs
           && a.fillLevel == b.fillLevel && a.targetDeviceId == b.targetDeviceId
           && a.targetKind == b.targetKind && a.targetItemId == b.targetItemId
           && a.buttonRs485 == b.buttonRs485;
}

/**
 * @brief Detect a no-op replacement without considering the optimistic revision token.
 * @param[in] a Existing module configuration.
 * @param[in] b Candidate module configuration.
 * @return True when module flags, profile and ordered item settings/states are equal.
 */
bool same_configuration(const Configuration& a, const Configuration& b)
{
    if (a.enabled != b.enabled || a.boardId != b.boardId || a.items.size() != b.items.size()
        || a.heating != b.heating || !modbus_meteo_same_bus(a.rs485, b.rs485)
        || !(a.rs485Server == b.rs485Server) || a.armed != b.armed || a.triggered != b.triggered
        || a.security.sirenRelayId != b.security.sirenRelayId
        || a.security.readerPortId != b.security.readerPortId
        || a.security.entryDelaySeconds != b.security.entryDelaySeconds
        || a.security.exitDelaySeconds != b.security.exitDelaySeconds
        || a.security.keys.size() != b.security.keys.size())
        return false;
    for (std::size_t i = 0; i < a.security.keys.size(); ++i)
        if (a.security.keys[i].id != b.security.keys[i].id
            || a.security.keys[i].name != b.security.keys[i].name
            || a.security.keys[i].address != b.security.keys[i].address)
            return false;
    for (std::size_t i = 0; i < a.items.size(); ++i) {
        if (!same_binding(a.items[i], b.items[i]) || a.items[i].name != b.items[i].name
            || a.items[i].mode != b.items[i].mode || a.items[i].setpointC != b.items[i].setpointC
            || a.items[i].hysteresisC != b.items[i].hysteresisC
            || a.items[i].minOnSeconds != b.items[i].minOnSeconds
            || a.items[i].minOffSeconds != b.items[i].minOffSeconds
            || a.items[i].state != b.items[i].state || a.items[i].enabled != b.items[i].enabled
            || a.items[i].powerNotify != b.items[i].powerNotify)
            return false;
    }
    return true;
}

/**
 * @brief Copy a bounded JSON string field, optionally accepting its absence.
 * @param[in] object Borrowed JSON object.
 * @param[in] key Exact case-sensitive field name.
 * @param[out] value Copied text when present and valid; unchanged for an absent optional field.
 * @param[in] maximum Maximum allowed encoded byte length.
 * @param[in] optional True allows a missing field, while a present field must still be a string.
 * @return True for a valid string or an allowed absence; no output change on type/size failure.
 */
bool text_field(
    const cJSON* object, const char* key, std::string& value, std::size_t maximum, bool optional)
{
    const auto* field = cJSON_GetObjectItemCaseSensitive(object, key);
    if (field == nullptr)
        return optional;
    if (!cJSON_IsString(field) || field->valuestring == nullptr
        || std::strlen(field->valuestring) > maximum)
        return false;
    value = field->valuestring;
    return true;
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
