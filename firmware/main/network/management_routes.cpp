/**
 * @file management_routes.cpp
 * @brief Private MQTT service routes using the same configuration, ownership and persistence APIs.
 */
#include "network/management_routes.h"
#include "network/network.h"
#include "config/backup.h"
#include "config/config.h"
#include "config/settings_json.h"
#include "controllers/socket_controller.h"
#include "hardware/board_profile.h"
#include "hardware/hardware_io.h"
#include "security/auth.h"
#include "system/system_metrics.h"
#include "system/firmware_update.h"
#include "time/rtc_clock.h"
#include "time/time_service.h"
#include "platform/operation_context.h"
#include "sensors/modbus_meteo.h"
#include "product_identity.h"
#include "esp_app_desc.h"
#include "esp_mac.h"
#include "esp_system.h"
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <optional>

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Attach an owned subtree and release it if the attachment fails.
 * @param parent Borrowed parent object.
 * @param key Borrowed name copied by cJSON.
 * @param child Transferred subtree, including nullptr if its construction failed.
 * @return True when the parent took ownership.
 */
bool attach_json(cJSON* parent, const char* key, cJSON* child)
{
    Json owned(child, cJSON_Delete);
    if (!cJSON_AddItemToObject(parent, key, owned.get()))
        return false;
    owned.release();
    return true;
}

/**
 * @brief Build a diagnostic compatible with local HTTP error bodies.
 * @param[in] status HTTP-compatible failure status.
 * @param[in] message Public failure description.
 * @return Owned route result consumed by the protocol.
 */
ManagementRouteResult failure(int status, const std::string& message)
{
    auto* data = cJSON_CreateObject();
    if (data)
        cJSON_AddStringToObject(data, "error", message.c_str());
    return {status, data, {}};
}

/**
 * @brief Allocate the common successful mutation response body.
 * @return Owned object containing ok=true, or nullptr on allocation failure.
 */
cJSON* success()
{
    auto* data = cJSON_CreateObject();
    if (data)
        cJSON_AddBoolToObject(data, "ok", true);
    return data;
}

/**
 * @brief Read one required or optional bounded JSON string, including an explicitly empty password.
 * @param[in] root Borrowed request body.
 * @param[in] key Case-sensitive field name.
 * @param[out] out Copied text when present and valid.
 * @param[in] maximum Maximum accepted byte length.
 * @param[in] optional Whether omission is accepted.
 * @return True for a bounded string or permitted omission.
 */
bool string_field(const cJSON* root,
                  const char* key,
                  std::string& out,
                  std::size_t maximum,
                  bool optional = false)
{
    const auto* value = cJSON_GetObjectItemCaseSensitive(root, key);
    if (!value)
        return optional;
    if (!cJSON_IsString(value) || !value->valuestring || std::strlen(value->valuestring) > maximum)
        return false;
    out = value->valuestring;
    return true;
}

/**
 * @brief Select a module only for its exact compiled local service path.
 * @param[in] path Complete relative service path.
 * @param[out] kind Selected controller family.
 * @param[out] suffix Remaining operation suffix.
 * @return True for a supported compiled controller family.
 */
bool controller_path(std::string_view path, ControllerKind& kind, std::string_view& suffix)
{
    constexpr std::string_view prefix = "/controllers/";
    if (path.substr(0, prefix.size()) != prefix)
        return false;
    auto part = path.substr(prefix.size());
    const auto slash = part.find('/');
    const auto name = part.substr(0, slash);
    suffix = slash == std::string_view::npos ? std::string_view{} : part.substr(slash);
    if (name == "sockets")
        kind = ControllerKind::Sockets;
    else if (name == "lights")
        kind = ControllerKind::Lights;
    else if (name == "meteo")
        kind = ControllerKind::Meteo;
    else if (name == "thermostats")
        kind = ControllerKind::Thermostats;
    else if (name == "heating")
        kind = ControllerKind::Heating;
    else if (name == "power")
        kind = ControllerKind::Power;
    else if (name == "irrigation")
        kind = ControllerKind::Irrigation;
    else if (name == "tanks")
        kind = ControllerKind::Tanks;
    else if (name == "security")
        kind = ControllerKind::Security;
    else if (name == "leaks")
        kind = ControllerKind::Leaks;
    else if (name == "buttons")
        kind = ControllerKind::Buttons;
    else
        return false;
    return true;
}

/**
 * @brief Preserve the local HTTP mapping for validation, ownership and operational failures.
 * @param[in] result Business-service failure classification.
 * @param[in] message Optional detailed failure description.
 * @return Owned HTTP-compatible diagnostic.
 */
ManagementRouteResult controller_failure(ControllerResult result, const std::string& message)
{
    if (!operation_permitted())
        return failure(409, "Срок запроса истёк или соединение сменилось");
    const auto status =
        result == ControllerResult::InvalidInput                                       ? 400
        : result == ControllerResult::Conflict || result == ControllerResult::Disabled ? 409
        : result == ControllerResult::NotFound                                         ? 404
                                                                                       : 503;
    return failure(status, message.empty() ? "Контроллер не подтвердил операцию" : message);
}

/**
 * @brief Return the fresh selected controller snapshot with the common mutation acknowledgement.
 * @param[in] kind Controller family whose state is read.
 * @return Owned snapshot with ok=true, or an allocation diagnostic.
 */
ManagementRouteResult controller_response(ControllerKind kind)
{
    auto* data = controller_status_json(
        kind, kind == ControllerKind::Meteo || kind == ControllerKind::Power);
    if (!data || !cJSON_AddBoolToObject(data, "ok", true)) {
        cJSON_Delete(data);
        return failure(500, "Не удалось прочитать состояния контроллера");
    }
    return {200, data, {}};
}

/**
 * @brief Encode one asynchronous, read-only register probe.
 * @param[in] json Destination object created for this probe.
 * @param[in] probe Probe accepted by the worker or its later result.
 * @return True when all fields were written.
 */
bool add_rs485_probe(cJSON* json, const ModbusMeteoProbe& probe)
{
    return json && cJSON_AddNumberToObject(json, "id", probe.id)
           && cJSON_AddNumberToObject(json, "address", probe.address)
           && cJSON_AddNumberToObject(json, "function", probe.function)
           && cJSON_AddNumberToObject(json, "register", probe.registerOffset)
           && cJSON_AddBoolToObject(json, "pending", probe.pending)
           && (probe.value ? cJSON_AddNumberToObject(json, "value", *probe.value)
                           : cJSON_AddNullToObject(json, "value"))
           && cJSON_AddStringToObject(json, "error", probe.error.c_str());
}

/**
 * @brief Serve a bounded snapshot of traffic and saved server channels.
 * @return Owned private JSON reply without performing UART I/O.
 */
ManagementRouteResult rs485_diagnostics()
{
    const auto snapshot = modbus_meteo_diagnostics();
    Json json(cJSON_CreateObject(), cJSON_Delete);
    auto* addresses = json ? cJSON_AddArrayToObject(json.get(), "addresses") : nullptr;
    auto* channels = json ? cJSON_AddArrayToObject(json.get(), "channels") : nullptr;
    const auto unavailable = [] {
        return failure(503, "Не удалось прочитать диагностику RS-485");
    };
    if (!addresses || !channels
        || !cJSON_AddBoolToObject(json.get(), "supported", snapshot.supported)
        || !cJSON_AddStringToObject(json.get(), "mode", snapshot.server ? "server" : "client")
        || !cJSON_AddStringToObject(json.get(), "error", snapshot.error.c_str()))
        return unavailable();
    if (snapshot.probe
        && !add_rs485_probe(cJSON_AddObjectToObject(json.get(), "probe"), *snapshot.probe))
        return unavailable();
    for (const auto& address : snapshot.addresses) {
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddNumberToObject(row.get(), "address", address.address)
            || !cJSON_AddNumberToObject(row.get(), "replies", address.replies)
            || !cJSON_AddNumberToObject(row.get(), "timeouts", address.timeouts)
            || !cJSON_AddNumberToObject(row.get(), "crcErrors", address.crcErrors)
            || !cJSON_AddNumberToObject(row.get(), "exceptions", address.exceptions)
            || !cJSON_AddNumberToObject(row.get(), "otherErrors", address.otherErrors)
            || !(address.lastReplyAgeMs < 0
                     ? cJSON_AddNullToObject(row.get(), "lastReplyAgeMs")
                     : cJSON_AddNumberToObject(row.get(), "lastReplyAgeMs", address.lastReplyAgeMs))
            || !cJSON_AddItemToArray(addresses, row.get()))
            return unavailable();
        row.release();
    }
    for (const auto& channel : snapshot.channels) {
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddNumberToObject(row.get(), "channel", channel.channel)
            || !(channel.value ? cJSON_AddNumberToObject(row.get(), "value", *channel.value)
                               : cJSON_AddNullToObject(row.get(), "value"))
            || !cJSON_AddItemToArray(channels, row.get()))
            return unavailable();
        row.release();
    }
    return {200, json.release(), {}};
}

/**
 * @brief Enqueue one Modbus read using the active, saved bus configuration.
 * @param[in] body Borrowed JSON with an address, function and zero-based register.
 * @return Owned acceptance or error response. The UART task handles the actual request.
 */
ManagementRouteResult rs485_probe(const cJSON* body)
{
    const auto number = [body](const char* key, int low, int high) {
        const auto* value = cJSON_GetObjectItemCaseSensitive(body, key);
        return cJSON_IsNumber(value) && value->valuedouble >= low && value->valuedouble <= high
                       && std::floor(value->valuedouble) == value->valuedouble
                   ? value->valueint
                   : -1;
    };
    const int address = number("address", 1, 247);
    const int function = number("function", 3, 4);
    const int offset = number("register", 0, UINT16_MAX);
    if (!settings_json_fields(body, {"address", "function", "register"}) || address < 0
        || function < 0 || offset < 0)
        return failure(400, "Укажите адрес 1–247, функцию 03 или 04 и регистр 0–65535");
    if (!operation_permitted())
        return failure(409, "Срок запроса истёк или соединение сменилось");
    ModbusMeteoProbe probe{};
    const auto result = modbus_meteo_probe(address, function, offset, probe);
    if (result == ESP_ERR_NOT_FINISHED)
        return failure(409, "Дождитесь завершения текущего чтения RS-485");
    if (result == ESP_ERR_INVALID_STATE)
        return failure(409, "Проверочное чтение доступно на работающей шине в режиме CLIENT");
    if (result != ESP_OK)
        return failure(503, "Не удалось запустить проверочное чтение RS-485");
    Json json(cJSON_CreateObject(), cJSON_Delete);
    if (!add_rs485_probe(json.get(), probe))
        return failure(503, "Не удалось прочитать результат проверки RS-485");
    return {200, json.release(), {}};
}

/**
 * @brief Combine actual hardware, verified FRAM diagnostics, RTC and immutable active-profile pins.
 * @return Owned object for cJSON_Delete(), or nullptr on allocation failure.
 */
cJSON* hardware_snapshot()
{
    Json root(hardware_io_status_json(), cJSON_Delete);
    Json rtc(rtc_clock_status_json(), cJSON_Delete);
    Json pins(board_profile_pin_map_json(board_profile_active()), cJSON_Delete);
    Json storage(controllers_probe_state_storage_json(), cJSON_Delete);
    if (!root || !rtc || !pins || !storage)
        return nullptr;
    if (!cJSON_AddItemToObject(root.get(), "rtc", rtc.get()))
        return nullptr;
    rtc.release();
    if (!cJSON_AddItemToObject(root.get(), "pinMap", pins.get()))
        return nullptr;
    pins.release();
    if (!cJSON_AddItemToObject(root.get(), "stateStorage", storage.get()))
        return nullptr;
    storage.release();
    if (!system_metrics_add_flash(root.get()))
        return nullptr;
    return root.release();
}

/**
 * @brief Validate selected controller mutations and preserve all autonomous service invariants.
 * @param[in] request Validated request with borrowed body.
 * @param[in] kind Selected controller family.
 * @param[in] suffix Exact operation suffix.
 * @return Owned HTTP-compatible business result.
 */
ManagementRouteResult
controller_route(const ManagementRequest& request, ControllerKind kind, std::string_view suffix)
{
    if (request.method == "GET")
        return suffix.empty() ? ManagementRouteResult{200, controller_status_json(kind), {}}
                              : failure(404, "Неизвестный путь");
    const auto* body = request.body;
    std::string message, id;
    auto result = ControllerResult::InvalidInput;
    const auto* value = cJSON_GetObjectItemCaseSensitive(body, "value");
    if (suffix.empty()) {
        result = controller_update(kind, body, message);
    } else if ((suffix == "/state"
                && (kind == ControllerKind::Sockets || kind == ControllerKind::Lights))
               || (suffix == "/enabled"
                   && (kind == ControllerKind::Thermostats || kind == ControllerKind::Tanks
                       || kind == ControllerKind::Irrigation))) {
        std::uint32_t base_revision;
        const bool valid_fields =
            suffix == "/state" ? settings_json_fields(body, {"id", "value"}, {"baseRevision"})
                               : settings_json_fields(body, {"id", "value"});
        if (!valid_fields || !string_field(body, "id", id, kSocketMaxIdBytes)
            || !cJSON_IsBool(value) || !settings_json_optional_revision(body, base_revision))
            return failure(400, "Проверьте ID, состояние и ревизию канала");
        result = kind == ControllerKind::Irrigation
                     ? controller_irrigation_set_enabled_until(
                           id, cJSON_IsTrue(value), request.expiresAtUptimeMs, message)
                 : kind == ControllerKind::Tanks
                     ? controller_tank_set_enabled_until(
                           id, cJSON_IsTrue(value), request.expiresAtUptimeMs, message)
                 : kind == ControllerKind::Thermostats
                     ? controller_thermostat_set_enabled_until(
                           id, cJSON_IsTrue(value), request.expiresAtUptimeMs, message)
                     : controller_set_state_until(kind,
                                                  id,
                                                  cJSON_IsTrue(value),
                                                  request.expiresAtUptimeMs,
                                                  message,
                                                  base_revision);
    } else if (suffix == "/enabled" && kind == ControllerKind::Heating) {
        result = controller_heating_set_enabled(body, message);
    } else if (suffix == "/valve" && kind == ControllerKind::Leaks) {
        result = controller_leak_set_valve_until(body, request.expiresAtUptimeMs, message);
    } else if (suffix == "/armed" && kind == ControllerKind::Security) {
        if (!settings_json_fields(body, {"value"}) || !cJSON_IsBool(value))
            return failure(400, "Укажите режим охраны true/false");
        result = controller_security_set_armed_until(
            cJSON_IsTrue(value), request.expiresAtUptimeMs, message);
    } else if (suffix == "/scan"
               && (kind == ControllerKind::Meteo || kind == ControllerKind::Security)) {
        std::string port, item;
        const auto* refresh = cJSON_GetObjectItemCaseSensitive(body, "refresh");
        const auto* revision = cJSON_GetObjectItemCaseSensitive(body, "baseRevision");
        if (!string_field(body, "portId", port, 32)
            || !string_field(body, "itemId", item, kSocketMaxIdBytes, true)
            || (refresh && !cJSON_IsBool(refresh))
            || (revision
                && (!cJSON_IsNumber(revision) || !std::isfinite(revision->valuedouble)
                    || revision->valuedouble < 1 || revision->valuedouble > UINT32_MAX
                    || std::floor(revision->valuedouble) != revision->valuedouble)))
            return failure(400, "Укажите sensor-порт и корректные параметры поиска");
        if (kind == ControllerKind::Security
            && (!settings_json_fields(body, {"portId", "refresh"}) || !cJSON_IsBool(refresh)))
            return failure(400, "Выберите порт считывателя и режим поиска");
        cJSON* response = nullptr;
        result = kind == ControllerKind::Security
                     ? controller_security_scan(port, cJSON_IsTrue(refresh), response, message)
                     : controller_meteo_scan(
                           port,
                           cJSON_IsTrue(refresh),
                           response,
                           message,
                           item,
                           revision ? static_cast<std::uint32_t>(revision->valuedouble) : 0);
        if (result == ControllerResult::Ok)
            return {200, response, {}};
        cJSON_Delete(response);
    } else
        return failure(404, "Неизвестный путь контроллера");
    return result == ControllerResult::Ok ? controller_response(kind)
                                          : controller_failure(result, message);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compose the public device status used by both local HTTP and hub management.
 * @return Owned JSON object, or nullptr if a required subtree could not be allocated.
 * @endcond
 */
cJSON* device_status_snapshot_json()
{
    Json root(network_status_json(), cJSON_Delete);
    if (!root)
        return nullptr;
    auto* product = cJSON_AddObjectToObject(root.get(), "product");
    auto* device = cJSON_AddObjectToObject(root.get(), "device");
    const auto config = config_get();
    if (!product || !device || !cJSON_AddStringToObject(product, "name", FCPLCN_PRODUCT_NAME)
        || !cJSON_AddStringToObject(product, "fullName", FCPLCN_PRODUCT_FULL_NAME)
        || !cJSON_AddStringToObject(device, "id", device_id().c_str())
        || !cJSON_AddStringToObject(device, "name", config.device.name.c_str()))
        return nullptr;
    std::uint8_t mac[6]{};
    char formatted_mac[18]{};
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) == ESP_OK) {
        std::snprintf(formatted_mac,
                      sizeof(formatted_mac),
                      "%02X:%02X:%02X:%02X:%02X:%02X",
                      mac[0],
                      mac[1],
                      mac[2],
                      mac[3],
                      mac[4],
                      mac[5]);
        if (!cJSON_AddStringToObject(device, "mac", formatted_mac))
            return nullptr;
    }
    if (!cJSON_AddStringToObject(root.get(), "firmwareVersion", esp_app_get_description()->version)
        || !cJSON_AddNumberToObject(
            root.get(), "uptimeSec", static_cast<double>(esp_timer_get_time() / 1'000'000))
        || !cJSON_AddNumberToObject(root.get(), "freeHeap", esp_get_free_heap_size())
        || !attach_json(root.get(), "system", system_metrics_json(true))
        || !attach_json(root.get(), "stateStorage", controllers_state_storage_json()))
        return nullptr;
    Json hardware(board_profile_status_json(), cJSON_Delete);
    if (!hardware
        || !cJSON_AddStringToObject(
            hardware.get(), "configuredBoardId", config.hardware.boardId.c_str())
        || !cJSON_AddBoolToObject(
            hardware.get(), "rebootRequired", config.hardware.boardId != board_profile_active().id)
        || !cJSON_AddItemToObject(root.get(), "hardware", hardware.get()))
        return nullptr;
    hardware.release();
    if (!attach_json(root.get(), "time", time_service_status_json())
        || !cJSON_AddNumberToObject(root.get(), "revision", config.revision))
        return nullptr;
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Dispatch only compiled local-service operations without accepting login or arbitrary
 * paths.
 * @param[in] request Validated request within its active cancellation context.
 * @param[in] hooks Idle reboot-worker reservation before accepting restore or restart.
 * @return Owned private result with deferred work after its reply send attempt.
 * @endcond
 */
ManagementRouteResult management_dispatch(const ManagementRequest& request,
                                          const ManagementRouteHooks& hooks)
{
    if (!operation_permitted())
        return failure(409, "Срок запроса истёк или соединение сменилось");
    if (request.path == "/firmware" || request.path.substr(0, 10) == "/firmware/") {
        auto result = firmware_update_request(
            request.method, request.path, request.body, hooks.reserveReboot);
        return {result.status, result.data, {false, false, result.reboot}};
    }
    if (request.method == "POST" && request.path != "/reboot" && firmware_update_busy())
        return failure(
            409, "Выполняется обновление прошивки; дождитесь завершения или отмените загрузку");
    if (request.method == "GET" && request.path == "/network/rs485/diagnostics")
        return rs485_diagnostics();
    if (request.method == "POST" && request.path == "/network/rs485/probe")
        return rs485_probe(request.body);
    ControllerKind kind;
    std::string_view suffix;
    if (controller_path(request.path, kind, suffix))
        return controller_route(request, kind, suffix);
    if (request.method == "GET") {
        if (request.path == "/config") {
            auto* config = config_public_json();
            auto* user = cJSON_AddObjectToObject(config, "user");
            cJSON_AddStringToObject(user, "username", auth_get_username().c_str());
            return {200, config, {}};
        }
        if (request.path == "/status") {
            if (auto* snapshot = device_status_snapshot_json())
                return {200, snapshot, {}};
            return failure(500, "Недостаточно памяти");
        }
        if (request.path == "/config-storage")
            return {200, config_storage_json(), {}};
        if (request.path == "/board-profiles")
            return {200, board_profiles_json(), {}};
        if (request.path == "/hardware")
            return {200, hardware_snapshot(), {}};
        if (request.path == "/controllers")
            return {200, controllers_status_json(), {}};
        if (request.path == "/config/backup") {
            std::string error;
            auto* data = backup_export_json(error);
            return data ? ManagementRouteResult{200, data, {}} : failure(503, error);
        }
        return failure(404, "Неизвестный путь управления");
    }
    if (request.method != "POST")
        return failure(405, "Метод не поддерживается");
    const auto* body = request.body;
    if (request.path == "/config-storage") {
        const auto result = config_storage_select(body);
        if (result == ESP_ERR_INVALID_ARG)
            return failure(400, "Укажите хранилище auto, sd или nvs");
        if (result == ESP_ERR_NOT_FOUND)
            return failure(409, "Карта microSD не смонтирована");
        if (result == ESP_ERR_INVALID_STATE)
            return failure(409, "Сохранение настроек сейчас недоступно");
        if (result != ESP_OK)
            return failure(503, "Не удалось сохранить в выбранное хранилище");
        return {200, config_storage_json(), {}};
    }
    if (request.path == "/config") {
        std::string error;
        bool network = false;
        ConfigCommit commit;
        const auto result = config_update(body, error, network, &commit);
        if (result != ESP_OK)
            return failure(!operation_permitted() || result == ESP_ERR_INVALID_STATE ? 409
                           : result == ESP_ERR_INVALID_ARG                           ? 400
                                                                                     : 500,
                           error);
        auto* response = success();
        cJSON_AddNumberToObject(response, "revision", commit.revision);
        cJSON_AddBoolToObject(response, "networkRestart", network);
        cJSON_AddBoolToObject(response, "rebootRequired", commit.rebootRequired);
        return {200, response, {network, true, false}};
    }
    if (request.path == "/hardware/relay") {
        std::string id, error;
        const auto* value = cJSON_GetObjectItemCaseSensitive(body, "value");
        if (!settings_json_fields(body, {"id", "value"}) || !string_field(body, "id", id, 64)
            || !cJSON_IsBool(value))
            return failure(400, "Укажите имя реле и состояние true/false");
        const auto result = controllers_set_relay(id, cJSON_IsTrue(value), error);
        if (result != ControllerResult::Ok)
            return controller_failure(result, error);
        auto* response = success();
        attach_json(response, "hardware", hardware_snapshot());
        return {200, response, {}};
    }
    if (request.path == "/hardware/scan") {
        hardware_io_request_scan();
        auto* response = success();
        cJSON_AddBoolToObject(response, "queued", true);
        return {200, response, {}};
    }
    if (request.path == "/user") {
        std::string username, current, password;
        if (!settings_json_fields(body, {"username", "currentPassword"}, {"newPassword"})
            || !string_field(body, "username", username, 64)
            || !string_field(body, "currentPassword", current, 128)
            || !string_field(body, "newPassword", password, 128, true))
            return failure(400, "Некорректные данные пользователя");
        const auto result = auth_change_user(current,
                                             username,
                                             cJSON_HasObjectItem(body, "newPassword")
                                                 ? std::optional<std::string>(password)
                                                 : std::nullopt);
        if (result != AuthResult::Ok)
            return failure(!operation_permitted()                     ? 409
                           : result == AuthResult::InvalidCredentials ? 403
                           : result == AuthResult::InvalidInput       ? 400
                           : result == AuthResult::RateLimited        ? 429
                                                                      : 500,
                           "Не удалось проверить пароль или сохранить учётную запись");
        auto* response = success();
        cJSON_AddBoolToObject(response, "reauthenticate", true);
        return {200, response, {}};
    }
    if (request.path == "/time") {
        const auto* unixTime = cJSON_GetObjectItemCaseSensitive(body, "unixTime");
        std::string timezone;
        if (!cJSON_IsNumber(unixTime) || !std::isfinite(unixTime->valuedouble)
            || unixTime->valuedouble < 1704067200 || unixTime->valuedouble > 4102444799.0
            || !string_field(body, "timezone", timezone, kMaxTimezoneBytes, true))
            return failure(400, "Время должно быть в диапазоне 2024–2099");
        const auto expected_timezone = cJSON_HasObjectItem(body, "timezone")
                                           ? std::optional<std::string_view>(timezone)
                                           : std::nullopt;
        const auto result = time_service_set_unix(static_cast<std::int64_t>(unixTime->valuedouble),
                                                  expected_timezone);
        if (result == ESP_ERR_INVALID_VERSION)
            return failure(409,
                           "Часовой пояс изменился. Обновите настройки перед установкой времени");
        if (result != ESP_OK)
            return failure(operation_permitted() ? 500 : 409, "Не удалось установить время");
        auto* response = success();
        cJSON_AddNumberToObject(response, "revision", config_get().revision);
        return {200, response, {}};
    }
    const bool restore = request.path == "/config/restore";
    const bool factory = request.path == "/config/factory-reset";
    if (request.path == "/reboot" || restore || factory) {
        if (!firmware_update_prepare_restart(request.path == "/reboot"))
            return failure(409, "Во время загрузки прошивки перезагрузка и импорт недоступны");
        if (!hooks.reserveReboot || !hooks.reserveReboot()) {
            firmware_update_cancel_restart();
            return failure(503, "Не удалось подготовить перезагрузку");
        }
        bool account_from_file = false;
        if (restore || factory) {
            std::string error;
            const auto result = factory ? backup_stage_factory_reset(body, error)
                                        : backup_stage_restore(body, error, &account_from_file);
            if (result != BackupResult::Ok) {
                firmware_update_cancel_restart();
                return failure(!operation_permitted()                 ? 409
                               : result == BackupResult::InvalidInput ? 400
                               : result == BackupResult::Conflict     ? 409
                                                                      : 503,
                               error);
            }
        }
        auto* response = success();
        if (restore || factory)
            cJSON_AddBoolToObject(response, "rebootRequired", true);
        if (restore)
            cJSON_AddBoolToObject(response, "accountFromFile", account_from_file);
        return {200, response, {false, false, true}};
    }
    return failure(404, "Неизвестный путь управления");
}
