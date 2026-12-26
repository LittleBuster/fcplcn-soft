/**
 * @file controller_status.cpp
 * @brief Controller status snapshots and typed resource ownership catalog.
 */
#include "controllers/controller_internal.h"
#include "controller_status_views.h"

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

/**
 * @brief Read one static switch's observed relay and input and resolve its diagnostic.
 * @param config Owning static-switch module.
 * @param row Valid configuration row index.
 * @param runtime Transient state of the selected switch.
 * @return Confirmed outputs, availability and a borrowed diagnostic string.
 * @pre Hold controller_mutex.
 */
SwitchStatus
switch_status_locked(const Configuration& config, std::size_t row, const Runtime& runtime)
{
    const auto& item = config.items[row];
    const auto observation = observe(config, item);
    SwitchStatus status;
    status.available = initialized && worker_error == ESP_OK && config.enabled
                       && config.boardId == board_profile_active().id && observation.relayReady;
    if (observation.relayReady)
        status.actual = observation.relay.value;
    if (!item.inputId.empty() && observation.inputReady)
        status.inputLevel = observation.input.value;
    status.error = runtime.error.c_str();
    if (!state_storage_error().empty())
        status.error = state_storage_error().c_str();
    else if (!service_error.empty())
        status.error = service_error.c_str();
    else if (claim_count(configurations, ResourceKind::Input, item.inputId) > 1)
        status.error =
            "Вход назначен нескольким элементам: автоматика кнопки остановлена до исправления";
    else if (!observation.relayReady)
        status.error = "Нет свежих данных назначенного реле";
    else if (!observation.inputReady)
        status.error = "Нет свежих данных назначенного входа";
    else if (observation.relay.value != item.state)
        status.error = "Ожидается подтверждение сохранённого состояния";
    return status;
}

/**
 * @brief Dispatch module reporting or serialize a static-switch module with physical observations.
 * @param[in] kind Valid controller module enum.
 * @return Newly allocated JSON object owned by the caller, or nullptr on allocation failure.
 * @pre The caller holds controller_mutex.
 * @note Reports saved switch state separately from confirmed physical levels and includes legacy
 * input conflicts.
 */
cJSON* status_locked(ControllerKind kind)
{
    if (kind == ControllerKind::Heating)
        return heating_status_locked();
    if (kind == ControllerKind::Power)
        return power_status_locked();
    if (kind == ControllerKind::Leaks)
        return leaks_status_locked();
    if (kind == ControllerKind::Irrigation)
        return irrigation_status_locked();
    if (kind == ControllerKind::Tanks)
        return tanks_status_locked();
    if (kind == ControllerKind::Security)
        return security_status_locked();
    if (kind == ControllerKind::Meteo)
        return meteo_status_locked();
    if (kind == ControllerKind::Thermostats)
        return thermostats_status_locked();
    if (kind == ControllerKind::Buttons)
        return buttons_status_locked();
    const auto module = index(kind);
    const auto& config = configurations[module];
    const auto& runtime = runtimes[module];
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddNumberToObject(root.get(), "commandRevisionVersion", 1)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    if (!items || !ports)
        return nullptr;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        const auto status = switch_status_locked(config, i, runtime[i]);
        Json object(cJSON_CreateObject(), cJSON_Delete);
        if (!object || !cJSON_AddStringToObject(object.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(object.get(), "name", item.name.c_str())
            || !cJSON_AddStringToObject(object.get(), "relayId", item.relayId.c_str())
            || !cJSON_AddStringToObject(object.get(), "inputId", item.inputId.c_str())
            || !cJSON_AddBoolToObject(object.get(), "state", item.state)
            || !cJSON_AddBoolToObject(object.get(), "available", status.available)
            || !cJSON_AddStringToObject(object.get(), "error", status.error))
            return nullptr;
        if (!add_optional_bool(object.get(), "actual", status.actual)
            || !add_optional_bool(object.get(), "inputLevel", status.inputLevel)
            || !cJSON_AddItemToArray(items, object.get()))
            return nullptr;
        object.release();
    }
    auto* relays = cJSON_AddArrayToObject(ports, "relays");
    auto* inputs = cJSON_AddArrayToObject(ports, "inputs");
    auto* sensors = cJSON_AddArrayToObject(ports, "sensors");
    if (!relays || !inputs || !sensors)
        return nullptr;
    const auto add_port = [](cJSON* array, const char* name) {
        Json value(cJSON_CreateString(name), cJSON_Delete);
        if (!value || !cJSON_AddItemToArray(array, value.get()))
            return false;
        value.release();
        return true;
    };
    for (std::size_t i = 0; i < board.relayCount; ++i)
        if (!add_port(relays, board.relays[i].name))
            return nullptr;
    for (std::size_t i = 0; i < board.inputCount; ++i)
        if (!add_port(inputs, board.inputs[i].name))
            return nullptr;
    for (std::size_t i = 0; i < board.sensorPortCount; ++i)
        if (!add_port(sensors, board.sensorPorts[i].name))
            return nullptr;
    const auto* module_error =
        !service_error.empty() ? service_error.c_str()
        : module_input_conflict(config)
            ? "Конфликт назначений входа: исправьте настройки; сохранённые состояния не сброшены"
            : nullptr;
    if (module_error && !cJSON_AddStringToObject(root.get(), "error", module_error))
        return nullptr;
    return root.release();
}

/**
 * @brief Build the active-board port catalog with owners and resource-conflict flags.
 * @param includeSensorTypes Include the probe protocol for hardware diagnostics.
 * @return Newly allocated JSON array owned by the caller, or nullptr on allocation failure.
 * @pre The caller holds controller_mutex.
 * @note Disabled rows retain claims; compatible OneWire sharing is represented without an
 * exclusive-port conflict.
 */
cJSON* resources_locked(bool includeSensorTypes)
{
    Json resources(cJSON_CreateArray(), cJSON_Delete);
    if (!resources)
        return nullptr;
    const auto add_resource = [&](const char* id, ResourceKind kind) {
        const Item* owner = nullptr;
        ControllerKind owner_kind = ControllerKind::Sockets;
        for (std::size_t module = 0; module < kControllerCount && owner == nullptr; ++module)
            for (const auto& item : configurations[module].items) {
                if ((kind == ResourceKind::Relay && item.relayId == id)
                    || (kind == ResourceKind::Input && item.inputId == id)
                    || (kind == ResourceKind::Input
                        && std::any_of(item.leakSensors.begin(),
                                       item.leakSensors.end(),
                                       [&](const auto& sensor) {
                                           return sensor.inputId == id;
                                       }))
                    || (kind == ResourceKind::Sensor && item.portId == id)
                    || (kind == ResourceKind::AnalogInput && item.portId == id
                        && item.sensorType == SensorProtocol::Ntc10k)
                    || (kind == ResourceKind::Relay
                        && (item.pumpRelayId == id || item.valveRelayId == id))
                    || (kind == ResourceKind::Input
                        && std::find(item.levelInputs.begin(), item.levelInputs.end(), id)
                               != item.levelInputs.end())) {
                    owner = &item;
                    owner_kind = static_cast<ControllerKind>(module);
                    break;
                }
            }
        Json object(cJSON_CreateObject(), cJSON_Delete);
        if (!object || !cJSON_AddStringToObject(object.get(), "id", id)
            || !cJSON_AddStringToObject(object.get(), "kind", resource_id(kind))
            || !cJSON_AddBoolToObject(object.get(),
                                      "conflict",
                                      kind == ResourceKind::Sensor
                                          ? sensor_conflict(configurations, id)
                                          : claim_count(configurations, kind, id) > 1))
            return false;
        const auto& security = configurations[index(ControllerKind::Security)].security;
        const auto& heating = configurations[index(ControllerKind::Heating)].heating;
        const bool siren = kind == ResourceKind::Relay && security.sirenRelayId == id;
        const bool reader = kind == ResourceKind::Sensor && security.readerPortId == id;
        const bool boiler = kind == ResourceKind::Relay && heating.boilerRelayId == id;
        const bool pump = kind == ResourceKind::Relay && heating.pumpRelayId == id;
        const bool restart = kind == ResourceKind::Relay && heating.restartRelayId == id;
        if (siren || reader) {
            if (!cJSON_AddStringToObject(object.get(), "ownerController", "security")
                || !cJSON_AddStringToObject(object.get(), "ownerId", siren ? "siren" : "reader")
                || !cJSON_AddStringToObject(
                    object.get(), "ownerName", siren ? "Сирена" : "Считыватель iButton"))
                return false;
        } else if (boiler || pump || restart) {
            if (!cJSON_AddStringToObject(object.get(), "ownerController", "heating")
                || !cJSON_AddStringToObject(object.get(),
                                            "ownerId",
                                            boiler ? "boiler"
                                            : pump ? "pump"
                                                   : "restart")
                || !cJSON_AddStringToObject(object.get(),
                                            "ownerName",
                                            boiler ? "Запрос тепла котлу"
                                            : pump ? "Насос тёплого пола"
                                                   : "Перезапуск котла"))
                return false;
        } else if (owner) {
            if (includeSensorTypes && owner_kind == ControllerKind::Meteo
                && !cJSON_AddStringToObject(
                    object.get(), "sensorType", sensor_id(owner->sensorType)))
                return false;
            if (!cJSON_AddStringToObject(object.get(), "ownerController", controller_id(owner_kind))
                || !cJSON_AddStringToObject(object.get(), "ownerId", owner->id.c_str())
                || !cJSON_AddStringToObject(object.get(), "ownerName", owner->name.c_str()))
                return false;
        } else if (!cJSON_AddNullToObject(object.get(), "ownerController")
                   || !cJSON_AddNullToObject(object.get(), "ownerId")
                   || !cJSON_AddNullToObject(object.get(), "ownerName"))
            return false;
        if (!cJSON_AddItemToArray(resources.get(), object.get()))
            return false;
        object.release();
        return true;
    };
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i)
        if (!add_resource(board.relays[i].name, ResourceKind::Relay))
            return nullptr;
    for (std::size_t i = 0; i < board.inputCount; ++i)
        if (!add_resource(board.inputs[i].name, ResourceKind::Input))
            return nullptr;
    for (std::size_t i = 0; i < board.sensorPortCount; ++i)
        if (!add_resource(board.sensorPorts[i].name, ResourceKind::Sensor))
            return nullptr;
    if (board.onboardI2c)
        for (const auto& input : board.onboardI2c->analogInputs)
            if (!add_resource(input.id, ResourceKind::AnalogInput))
                return nullptr;
    return resources.release();
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
