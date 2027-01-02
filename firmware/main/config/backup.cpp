/**
 * @file backup.cpp
 * @brief Complete backup codecs and one-commit restore staging.
 * @details The importer checks the active board and exact versioned schemas before any mutation.
 * Legacy documents gain explicitly empty newer modules; v4 thermostats gain their legacy
 * enabled behavior. The final store-generation CAS protects the validated section set.
 */
#include "config/backup.h"
#include "security/auth.h"
#include "hardware/board_profile.h"
#include "config/config.h"
#include "config/settings_json.h"
#include "config/settings_store.h"
#include "controllers/socket_controller.h"
#include "platform/plc_log.h"
#include "product_identity.h"
#include <cmath>
#include <cstring>
#include <memory>

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Prepare replacement FRAM states after restore writers drain and before flash commits.
 * @param[in] replacement Validated replacement settings and controller identity.
 * @param[in] current Authoritative settings whose FRAM slot must remain intact on failure.
 * @param[in] fallbackControllers Internal controller section to preserve across card restores.
 * @return ESP_OK after verified FRAM staging, or a storage error without changing flash.
 */
esp_err_t prepare_restore_states(const SettingsSnapshot& replacement,
                                 const SettingsSnapshot& current,
                                 const SettingsBytes& fallbackControllers)
{
    constexpr auto section = static_cast<std::size_t>(SettingsSection::Controllers);
    return controllers_prepare_restore_states(
        replacement.sections[section], current.sections[section], fallbackControllers);
}

/**
 * @brief Borrow a case-sensitive member from a JSON object.
 * @param[in] parent Borrowed parent; a missing or non-object parent yields no matching member.
 * @param[in] key NUL-terminated member name.
 * @return Borrowed member node, or nullptr; the parent retains ownership.
 */
const cJSON* get(const cJSON* parent, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(parent, key);
}

/**
 * @brief Compare a JSON string with a required backup-schema literal.
 * @param[in] value Borrowed candidate node; nullptr and non-strings are rejected.
 * @param[in] expected Non-null NUL-terminated literal.
 * @return True for an exact case-sensitive byte match.
 */
bool text(const cJSON* value, const char* expected)
{
    return cJSON_IsString(value) && value->valuestring != nullptr
           && std::strcmp(value->valuestring, expected) == 0;
}

/**
 * @brief Decode a positive integral backup revision or format version.
 * @param[in] value Borrowed JSON number in the inclusive range 1 through UINT32_MAX.
 * @param[out] number Converted value on success; unchanged on failure.
 * @return True only for a finite integral number in range.
 */
bool integer(const cJSON* value, std::uint32_t& number)
{
    if (!cJSON_IsNumber(value) || !std::isfinite(value->valuedouble)
        || std::floor(value->valuedouble) != value->valuedouble || value->valuedouble < 1
        || value->valuedouble > UINT32_MAX)
        return false;
    number = static_cast<std::uint32_t>(value->valuedouble);
    return true;
}

/**
 * @brief Set an import-validation diagnostic and classify the request as invalid.
 * @param[out] error Replaced with the supplied diagnostic.
 * @param[in] message Non-null NUL-terminated failure explanation.
 * @return BackupResult::InvalidInput; no settings or hardware are changed.
 */
BackupResult invalid(std::string& error, const char* message)
{
    error = message;
    return BackupResult::InvalidInput;
}

/**
 * @brief Set an import-conflict diagnostic without mutating the active configuration.
 * @param[out] error Replaced with the supplied diagnostic.
 * @param[in] message Non-null NUL-terminated conflict explanation.
 * @return BackupResult::Conflict; no settings or hardware are changed.
 */
BackupResult conflict(std::string& error, const char* message)
{
    error = message;
    return BackupResult::Conflict;
}

/**
 * @brief Check the controller inventory declared by a portable backup.
 * @param[in] controllers Controller configuration section.
 * @param version Supported portable format version.
 * @return True when every required module occurs and there are no unknown fields.
 */
bool valid_controller_fields(const cJSON* controllers, std::uint32_t version)
{
    switch (version) {
        case 1:
            return settings_json_fields(controllers, {"sockets"});
        case 2:
            return settings_json_fields(controllers, {"sockets", "lights"});
        case 3:
            return settings_json_fields(controllers, {"sockets", "lights", "meteo"});
        case 4:
        case 5:
        case 6:
        case 7:
            return settings_json_fields(controllers, {"sockets", "lights", "meteo", "thermostats"});
        case 8:
            return settings_json_fields(controllers,
                                        {"sockets", "lights", "meteo", "thermostats", "security"});
        case 9:
            return settings_json_fields(
                controllers, {"sockets", "lights", "meteo", "thermostats", "security", "tanks"});
        case 10:
        case 11:
            return settings_json_fields(
                controllers,
                {"sockets", "lights", "meteo", "thermostats", "security", "tanks", "irrigation"});
        case 14:
        case 15:
        case 16:
            return settings_json_fields(
                controllers,
                {"sockets", "lights", "meteo", "thermostats", "security", "tanks", "irrigation"},
                {"buttons", "leaks"});
        case 17:
        case 18:
        case 19:
            return settings_json_fields(controllers,
                                        {"sockets",
                                         "lights",
                                         "meteo",
                                         "thermostats",
                                         "security",
                                         "tanks",
                                         "irrigation",
                                         "heating"},
                                        {"buttons", "leaks"});
        case 20:
            return settings_json_fields(controllers,
                                        {"sockets",
                                         "lights",
                                         "meteo",
                                         "thermostats",
                                         "security",
                                         "tanks",
                                         "irrigation",
                                         "power"},
                                        {"buttons", "leaks", "heating"});
        case 21:
        case 22:
        case 23:
            return settings_json_fields(controllers,
                                        {"sockets",
                                         "lights",
                                         "meteo",
                                         "thermostats",
                                         "security",
                                         "tanks",
                                         "irrigation",
                                         "heating"},
                                        {"buttons", "leaks", "power"});
        case 24:
            return settings_json_fields(
                controllers,
                {"sockets", "lights", "meteo", "thermostats", "security", "tanks", "irrigation"},
                {"buttons", "leaks", "heating", "power"});
        case 13:
            return settings_json_fields(controllers,
                                        {"sockets",
                                         "lights",
                                         "meteo",
                                         "thermostats",
                                         "security",
                                         "tanks",
                                         "irrigation",
                                         "leaks"},
                                        {"buttons"});
        case 12:
            return settings_json_fields(controllers,
                                        {"sockets",
                                         "lights",
                                         "meteo",
                                         "thermostats",
                                         "security",
                                         "tanks",
                                         "irrigation",
                                         "buttons"});
        default:
            return false;
    }
}

/**
 * @brief Detect an NTC-10K entry in a portable Meteo section.
 * @param meteo Controller object containing the item list.
 * @return True when the backup needs the NTC-compatible version.
 */
bool backup_has_ntc(const cJSON* meteo)
{
    const cJSON* item;
    cJSON_ArrayForEach(item, get(meteo, "items"))
    {
        if (text(get(item, "sensorType"), "ntc10k"))
            return true;
    }
    return false;
}

/**
 * @brief Detect RS-485 settings that require portable backup version 15.
 * @param meteo Controller object containing the server settings and sensor rows.
 * @return True when the server settings or a Modbus sensor model are present.
 */
bool backup_has_modbus_extension(const cJSON* meteo)
{
    if (get(meteo, "rs485Server"))
        return true;
    const cJSON* item;
    cJSON_ArrayForEach(item, get(meteo, "items"))
    {
        if (get(get(item, "modbus"), "sensorModel"))
            return true;
    }
    return false;
}

/**
 * @brief Detect direct RS-485 actuation fields requiring portable backup version 16.
 * @param controllers Controller document with its optional button module.
 * @return True for an explicit coil map or direct button binding.
 */
bool backup_has_modbus_control(const cJSON* controllers)
{
    const auto* server = get(get(controllers, "meteo"), "rs485Server");
    if (get(server, "controls"))
        return true;
    const cJSON* item;
    cJSON_ArrayForEach(item, get(get(controllers, "buttons"), "items"))
    {
        if (get(item, "rs485"))
            return true;
    }
    return false;
}

/**
 * @brief Distinguish the extended Heating schema from the legacy portable v17 document.
 * @param[in] controllers Borrowed controller backup sections.
 * @return True when one of the extended Heating fields is present.
 */
bool backup_has_heating_monitoring(const cJSON* controllers)
{
    const auto* heating = get(controllers, "heating");
    return get(heating, "supplyMeteoId") || get(heating, "returnMeteoId")
           || get(heating, "restartRelayId");
}

/**
 * @brief Check the thermostat delay schema from v7 onwards before parsing individual values.
 * @param controllers Borrowed controller settings from a backup.
 * @param version Backup schema version.
 * @return True when the delay fields match that version's requirements.
 * @details v24 carries both durations for every row and at least one non-default duration.
 * Legacy v6 has a separate validator and migration that discards its historical values.
 */
bool valid_thermostat_dwell(const cJSON* controllers, std::uint32_t version)
{
    const auto* rows = get(get(controllers, "thermostats"), "items");
    if (!cJSON_IsArray(rows))
        return false;
    bool custom = false;
    const cJSON* row;
    cJSON_ArrayForEach(row, rows)
    {
        const auto* on = get(row, "minOnSeconds");
        const auto* off = get(row, "minOffSeconds");
        if (version < 24) {
            if (on || off)
                return false;
            continue;
        }
        if (!cJSON_IsNumber(on) || !cJSON_IsNumber(off))
            return false;
        if (on->valuedouble != kThermostatMinimumCycleSeconds
            || off->valuedouble != kThermostatMinimumCycleSeconds)
            custom = true;
    }
    return version < 24 || custom;
}

/**
 * @brief Copy an older controller document into the current module layout.
 * @param[in] controllers Borrowed controller object already checked against its legacy version.
 * @param[in] version Supported older backup version, 1 through 6.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on allocation failure.
 * @details Missing newer modules become empty and disabled. Version 4 thermostat rows
 * receive an empty button binding and enabled=true to preserve their former behavior.
 * Version 6 durations are validated and discarded to preserve the established migration.
 * Only v24 and later carry active relay dwell settings.
 * The original JSON and all persistent settings remain unchanged.
 */
cJSON* upgrade_legacy_controllers(const cJSON* controllers, std::uint32_t version)
{
    Json root(cJSON_Duplicate(controllers, true), cJSON_Delete);
    if (!root)
        return nullptr;
    for (const char* id : {"lights", "meteo", "thermostats"}) {
        if (version >= 2 && std::strcmp(id, "lights") == 0)
            continue;
        if (version >= 3 && std::strcmp(id, "meteo") == 0)
            continue;
        if (version >= 4 && std::strcmp(id, "thermostats") == 0)
            continue;
        auto* module = cJSON_AddObjectToObject(root.get(), id);
        if (!module || !cJSON_AddBoolToObject(module, "enabled", false)
            || !cJSON_AddArrayToObject(module, "items"))
            return nullptr;
    }
    if (version == 4) {
        auto* rows = cJSON_GetObjectItemCaseSensitive(
            cJSON_GetObjectItemCaseSensitive(root.get(), "thermostats"), "items");
        for (auto* row = rows ? rows->child : nullptr; row; row = row->next)
            if (!cJSON_AddStringToObject(row, "inputId", "")
                || !cJSON_AddBoolToObject(row, "enabled", true))
                return nullptr;
    }
    if (version == 6) {
        auto* rows = cJSON_GetObjectItemCaseSensitive(
            cJSON_GetObjectItemCaseSensitive(root.get(), "thermostats"), "items");
        for (auto* row = rows ? rows->child : nullptr; row; row = row->next) {
            cJSON_DeleteItemFromObjectCaseSensitive(row, "minOnSeconds");
            cJSON_DeleteItemFromObjectCaseSensitive(row, "minOffSeconds");
        }
    }
    auto* security = cJSON_AddObjectToObject(root.get(), "security");
    if (!security || !cJSON_AddBoolToObject(security, "enabled", false)
        || !cJSON_AddStringToObject(security, "sirenRelayId", "")
        || !cJSON_AddStringToObject(security, "readerPortId", "")
        || !cJSON_AddNumberToObject(security, "entryDelaySeconds", 15)
        || !cJSON_AddNumberToObject(security, "exitDelaySeconds", 30)
        || !cJSON_AddBoolToObject(security, "armed", false)
        || !cJSON_AddBoolToObject(security, "triggered", false)
        || !cJSON_AddArrayToObject(security, "keys") || !cJSON_AddArrayToObject(security, "items"))
        return nullptr;
    return root.release();
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Export one coherent snapshot with secrets and a password verifier.
 * @param[out] error Diagnostic on failure; cleared on success.
 * @return Caller-owned JSON, to be freed with cJSON_Delete(), or nullptr.
 * @pre Configuration, authentication, controllers and the active board are initialized.
 * @note Thread-safe; reads the atomic store rather than unsaved UI or runtime drafts.
 * @endcond
 */
cJSON* backup_export_json(std::string& error)
{
    SettingsSnapshot snapshot;
    Json controllers(controllers_backup_snapshot(snapshot, error), cJSON_Delete);
    if (!controllers)
        return nullptr;
    Json config(config_backup_json(snapshot.sections[0], error), cJSON_Delete);
    if (!config)
        return nullptr;
    Json user(auth_backup_json(snapshot.sections[1], error), cJSON_Delete);
    if (!user)
        return nullptr;
    if (!text(get(get(config.get(), "hardware"), "boardId"), board_profile_active().id)) {
        error = "Выбран другой профиль платы: сначала завершите перезагрузку";
        return nullptr;
    }
    Json root(cJSON_CreateObject(), cJSON_Delete);
    const auto* meteo = get(controllers.get(), "meteo");
    const auto* heating = get(controllers.get(), "heating");
    const auto* guard = get(heating, "boilerProtection");
    const auto* thermostats = get(get(controllers.get(), "thermostats"), "items");
    const bool dwell = get(cJSON_GetArrayItem(thermostats, 0), "minOnSeconds") != nullptr;
    const bool rs485 = get(meteo, "rs485") != nullptr;
    const bool buttons = get(controllers.get(), "buttons") != nullptr;
    if (!root || !cJSON_AddStringToObject(root.get(), "format", "fcplcn-config")
        || !cJSON_AddNumberToObject(root.get(),
                                    "version",
                                    dwell                                              ? 24
                                    : get(heating, "floorProbes")                      ? 23
                                    : get(heating, "pumpOnDelaySeconds")               ? 22
                                    : get(guard, "powerLineId")                        ? 21
                                    : get(controllers.get(), "power")                  ? 20
                                    : get(heating, "boilerProtection")                 ? 19
                                    : backup_has_heating_monitoring(controllers.get()) ? 18
                                    : heating                                          ? 17
                                    : backup_has_modbus_control(controllers.get())     ? 16
                                    : backup_has_modbus_extension(meteo)               ? 15
                                    : backup_has_ntc(meteo)                            ? 14
                                    : get(controllers.get(), "leaks")                  ? 13
                                    : buttons                                          ? 12
                                    : rs485                                            ? 11
                                                                                       : 10)
        || !cJSON_AddStringToObject(root.get(), "product", FCPLCN_PRODUCT_NAME)
        || !cJSON_AddStringToObject(root.get(), "boardId", board_profile_active().id)
        || !cJSON_AddStringToObject(root.get(), "sourceDeviceId", device_id().c_str()))
        return nullptr;
    if (!cJSON_AddItemToObject(root.get(), "config", config.get()))
        return nullptr;
    config.release();
    if (!cJSON_AddItemToObject(root.get(), "user", user.get()))
        return nullptr;
    user.release();
    if (!cJSON_AddItemToObject(root.get(), "controllers", controllers.get()))
        return nullptr;
    controllers.release();
    error.clear();
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and durably stage a complete replacement without activating it.
 * @param[in] request Borrowed JSON object containing baseRevision and document.
 * @param[out] error Diagnostic on failure; cleared on success.
 * @param[out] accountFromFile Optional result reporting whether the file's account will be active.
 * @return Restore outcome. Success freezes subsequent settings mutations until reboot.
 * @pre The caller authenticates the request, enforces its size and reserves a reboot worker.
 * @note Thread-safe. Do not call while holding a SettingsWriteGuard or a module lock.
 * @details All codecs and board checks run before the single store commit. Existing
 * guards drain before staging; generation CAS rejects intervening configuration changes.
 * The caller schedules reboot only after success; this function does not restart hardware.
 * @endcond
 */
BackupResult backup_stage_restore(const cJSON* request, std::string& error, bool* accountFromFile)
{
    std::uint32_t base_revision;
    if (!settings_json_fields(request, {"baseRevision", "document"})
        || !integer(get(request, "baseRevision"), base_revision))
        return invalid(error, "Укажите baseRevision и полный документ резервной копии");
    const auto* document = get(request, "document");
    std::uint32_t version;
    if (!settings_json_fields(
            document,
            {"format", "version", "product", "boardId", "config", "user", "controllers"},
            {"sourceDeviceId"})
        || !text(get(document, "format"), "fcplcn-config")
        || !text(get(document, "product"), FCPLCN_PRODUCT_NAME)
        || !integer(get(document, "version"), version) || (version < 1 || version > 24))
        return invalid(error, "Неизвестный формат, продукт или версия резервной копии");
    if (get(document, "sourceDeviceId") != nullptr
        && (!cJSON_IsString(get(document, "sourceDeviceId"))
            || get(document, "sourceDeviceId")->valuestring == nullptr
            || std::strlen(get(document, "sourceDeviceId")->valuestring) > 128))
        return invalid(error, "Некорректный sourceDeviceId");
    const auto* board = get(document, "boardId");
    const auto* configured_board = get(get(get(document, "config"), "hardware"), "boardId");
    if (!cJSON_IsString(board) || board->valuestring == nullptr || !cJSON_IsString(configured_board)
        || configured_board->valuestring == nullptr)
        return invalid(error, "Не указан аппаратный профиль резервной копии");
    // Check ACTIVE hardware before reading or mutating persistent settings.
    if (board_profile_canonical_id(board->valuestring) != board_profile_active().id
        || board_profile_canonical_id(configured_board->valuestring) != board_profile_active().id)
        return conflict(error, "Профиль резервной копии не совпадает с активной платой");
    const auto* incoming_controllers = get(document, "controllers");
    if (!valid_controller_fields(incoming_controllers, version))
        return invalid(error, "Неизвестный или отсутствующий контроллер в резервной копии");
    if (version >= 7 && !valid_thermostat_dwell(incoming_controllers, version))
        return invalid(error, "Проверьте паузы термостатов и версию резервной копии");
    const auto* heating = get(incoming_controllers, "heating");
    const auto* floor_probes = get(heating, "floorProbes");
    if ((version == 23 && !floor_probes)
        || (floor_probes && (version < 23 || !cJSON_IsArray(floor_probes) || !floor_probes->child)))
        return invalid(error, "Проверьте датчики температуры пола и версию резервной копии");
    const auto* pump_on = get(heating, "pumpOnDelaySeconds");
    const auto* pump_off = get(heating, "pumpOffDelaySeconds");
    const bool expect_delays = version == 22 || (version >= 23 && (pump_on || pump_off));
    if (expect_delays
            ? (!cJSON_IsNull(pump_on) && !cJSON_IsNumber(pump_on)) || !cJSON_IsNumber(pump_off)
                  || (cJSON_IsNull(pump_on) && pump_off->valuedouble == 0)
            : pump_on || pump_off)
        return invalid(error, "Проверьте задержки насоса и версию резервной копии");
    const auto* guard = get(heating, "boilerProtection");
    const auto* power_line = get(guard, "powerLineId");
    const auto* power_line_id = cJSON_GetStringValue(power_line);
    if ((version == 21 || (version >= 22 && power_line)) ? !power_line_id || !*power_line_id
                                                         : power_line != nullptr)
        return invalid(error, "Проверьте линию питания котла и версию резервной копии");
    const auto* pump_supply = get(heating, "pumpSupplyMeteoId");
    const auto* pump_return = get(heating, "pumpReturnMeteoId");
    const bool monitoring = backup_has_heating_monitoring(incoming_controllers);
    const bool protection =
        version == 19 || version == 21
        || ((version == 20 || version >= 22) && (guard || pump_supply || pump_return));
    if ((version < 20 && (version >= 18) != monitoring) || (protection && !monitoring))
        return invalid(error, "Проверьте привязки подачи, обратки и версию резервной копии");
    if (monitoring) {
        const auto* supply = cJSON_GetStringValue(get(heating, "supplyMeteoId"));
        const auto* return_pipe = cJSON_GetStringValue(get(heating, "returnMeteoId"));
        const auto* restart = cJSON_GetStringValue(get(heating, "restartRelayId"));
        if (!supply || !return_pipe || !restart
            || (!protection && !*supply && !*return_pipe && !*restart))
            return invalid(error, "Неполные привязки контроллера отопления в резервной копии");
    }
    if (protection
            ? !cJSON_IsObject(guard) || !cJSON_IsString(pump_supply) || !cJSON_IsString(pump_return)
            : guard || pump_supply || pump_return)
        return invalid(error,
                       "Проверьте параметры защиты котла и датчики насоса в резервной копии");
    const auto* meteo = get(incoming_controllers, "meteo");
    const auto* rs485 = get(meteo, "rs485");
    if (version <= 16 && (version == 16) != backup_has_modbus_control(incoming_controllers))
        return invalid(error, "Проверьте управление RS-485 и версию резервной копии");
    if (version < 16 && (version == 15) != backup_has_modbus_extension(meteo))
        return invalid(error, "Проверьте сервер RS-485, датчики Modbus и версию резервной копии");
    if (version < 15 && (version == 14) != backup_has_ntc(meteo))
        return invalid(error, "Проверьте датчики NTC-10K и версию резервной копии");
    if ((version == 11 && !rs485) || (version < 11 && rs485))
        return invalid(error, "Проверьте раздел RS-485 и версию резервной копии");
    if (version < 11) {
        const cJSON* item;
        cJSON_ArrayForEach(item, get(meteo, "items"))
        {
            if (text(get(item, "sensorType"), "modbus_rtu"))
                return invalid(error, "Датчики RS-485 требуют резервную копию версии 11");
        }
    }
    Json upgraded(nullptr, cJSON_Delete);
    if (version == 4) {
        const auto* rows = get(get(incoming_controllers, "thermostats"), "items");
        if (!cJSON_IsArray(rows))
            return invalid(error, "Не указан список термостатов старой конфигурации");
        const cJSON* row;
        cJSON_ArrayForEach(row, rows)
        {
            if (!settings_json_fields(
                    row, {"id", "name", "meteoId", "relayId", "mode", "setpointC", "hysteresisC"}))
                return invalid(error, "Неизвестные поля термостата в конфигурации v4");
        }
    }
    if (version == 5) {
        const auto* rows = get(get(incoming_controllers, "thermostats"), "items");
        if (!cJSON_IsArray(rows))
            return invalid(error, "Не указан список термостатов конфигурации v5");
        const cJSON* row;
        cJSON_ArrayForEach(row, rows)
        {
            if (!settings_json_fields(row,
                                      {"id",
                                       "name",
                                       "meteoId",
                                       "relayId",
                                       "inputId",
                                       "enabled",
                                       "mode",
                                       "setpointC",
                                       "hysteresisC"}))
                return invalid(error, "Неизвестные поля термостата в конфигурации v5");
        }
    }
    if (version == 6) {
        const auto* rows = get(get(incoming_controllers, "thermostats"), "items");
        if (!cJSON_IsArray(rows))
            return invalid(error, "Не указан список термостатов конфигурации v6");
        const cJSON* row;
        cJSON_ArrayForEach(row, rows)
        {
            if (!settings_json_fields(row,
                                      {"id",
                                       "name",
                                       "meteoId",
                                       "relayId",
                                       "inputId",
                                       "enabled",
                                       "mode",
                                       "setpointC",
                                       "hysteresisC",
                                       "minOnSeconds",
                                       "minOffSeconds"}))
                return invalid(error, "Неизвестные поля термостата в конфигурации v6");
            for (const char* name : {"minOnSeconds", "minOffSeconds"}) {
                const auto* value = get(row, name);
                if (!cJSON_IsNumber(value) || !std::isfinite(value->valuedouble)
                    || value->valuedouble < 0 || value->valuedouble > 86400
                    || std::floor(value->valuedouble) != value->valuedouble)
                    return invalid(error, "Некорректное устаревшее время термостата v6");
            }
        }
    }
    if (version < 8) {
        upgraded.reset(upgrade_legacy_controllers(incoming_controllers, version));
        if (!upgraded) {
            error = "Недостаточно памяти";
            return BackupResult::StorageError;
        }
        incoming_controllers = upgraded.get();
    }
    SettingsSnapshot replacement;
    if (!config_backup_record(get(document, "config"), 1, replacement.sections[0], error)
        || !auth_backup_record(get(document, "user"), replacement.sections[1], error))
        return BackupResult::InvalidInput;
    const auto controller_result = controllers_backup_prepare(
        incoming_controllers, 1, 1, 1, 1, replacement.sections[2], error);
    if (controller_result != SocketResult::Ok)
        return controller_result == SocketResult::Conflict ? BackupResult::Conflict
                                                           : BackupResult::InvalidInput;
    if (settings_restore_pending())
        return conflict(error, "Импорт уже сохранён: ожидается перезагрузка");
    SettingsSnapshot current;
    if (settings_store_snapshot(current) != ESP_OK) {
        error = "Не удалось прочитать текущие настройки";
        return BackupResult::StorageError;
    }
    std::uint32_t current_revision, socket_revision, light_revision, meteo_revision,
        thermostat_revision, security_revision, tank_revision, irrigation_revision,
        buttons_revision, leaks_revision, heating_revision, power_revision;
    if (!config_record_revision(current.sections[0], current_revision, error)
        || !controllers_record_revisions(current.sections[2],
                                         socket_revision,
                                         light_revision,
                                         meteo_revision,
                                         thermostat_revision,
                                         error,
                                         &security_revision,
                                         &tank_revision,
                                         &irrigation_revision,
                                         &buttons_revision,
                                         &leaks_revision,
                                         &heating_revision,
                                         &power_revision))
        return BackupResult::StorageError;
    if (base_revision != current_revision || current_revision == UINT32_MAX
        || socket_revision == UINT32_MAX || light_revision == UINT32_MAX
        || meteo_revision == UINT32_MAX || thermostat_revision == UINT32_MAX
        || security_revision == UINT32_MAX || tank_revision == UINT32_MAX
        || irrigation_revision == UINT32_MAX || buttons_revision == UINT32_MAX
        || leaks_revision == UINT32_MAX || heating_revision == UINT32_MAX
        || power_revision == UINT32_MAX)
        return conflict(error, "Настройки уже изменились: обновите страницу перед импортом");
    // Old backups on an installation without Buttons keep the old on-media format.
    const auto next_buttons_revision =
        buttons_revision > 1 || get(incoming_controllers, "buttons") ? buttons_revision + 1 : 1;
    const auto next_leaks_revision =
        leaks_revision > 1 || get(incoming_controllers, "leaks") ? leaks_revision + 1 : 1;
    const auto next_heating_revision =
        heating_revision > 1 || get(incoming_controllers, "heating") ? heating_revision + 1 : 1;
    const auto next_power_revision =
        power_revision > 1 || get(incoming_controllers, "power") ? power_revision + 1 : 1;
    if (!config_backup_record(
            get(document, "config"), current_revision + 1, replacement.sections[0], error)
        || !controllers_backup_record(incoming_controllers,
                                      socket_revision + 1,
                                      light_revision + 1,
                                      meteo_revision + 1,
                                      thermostat_revision + 1,
                                      replacement.sections[2],
                                      error,
                                      security_revision + 1,
                                      tank_revision + 1,
                                      irrigation_revision + 1,
                                      next_buttons_revision,
                                      next_leaks_revision,
                                      next_heating_revision,
                                      next_power_revision))
        return BackupResult::InvalidInput;
    const auto result =
        settings_store_stage(replacement, current.generation, prepare_restore_states);
    if (result != ESP_OK)
        controllers_flush_after_failed_restore();
    if (result == ESP_ERR_INVALID_STATE)
        return conflict(error, "Настройки изменились или импорт уже ожидает перезагрузки");
    if (result == ESP_ERR_INVALID_SIZE)
        return invalid(error, "Настройки превышают допустимый размер Flash-записи");
    if (result != ESP_OK) {
        fcplcn::log::write(fcplcn::log::Level::Error,
                           "backup",
                           "Сохранение резервной копии: %s",
                           esp_err_to_name(result));
        error = "Не удалось атомарно сохранить резервную копию";
        return BackupResult::StorageError;
    }
    if (accountFromFile) {
        SettingsBytes credentials;
        *accountFromFile = settings_store_get(SettingsSection::Auth, credentials) == ESP_OK
                           && credentials == replacement.sections[1];
    }
    fcplcn::log::write(fcplcn::log::Level::Info,
                       "backup",
                       "Резервная копия сохранена для восстановления после перезапуска");
    error.clear();
    return BackupResult::Ok;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Stage factory defaults while preserving the active board and suppressing stale card data.
 * @param[in] request Exact confirmation object with a true "confirm" flag.
 * @param[out] error Diagnostic on failure; cleared on success.
 * @return Restore outcome. Success freezes mutations until reboot.
 * @pre Authentication has succeeded and a reboot worker is reserved.
 * @endcond
 */
BackupResult backup_stage_factory_reset(const cJSON* request, std::string& error)
{
    if (!settings_json_fields(request, {"confirm"}) || !cJSON_IsTrue(get(request, "confirm")))
        return invalid(error, "Подтвердите сброс конфигурации");
    if (settings_restore_pending())
        return conflict(error, "Перезагрузка уже запланирована");

    SettingsSnapshot current;
    if (settings_store_snapshot(current) != ESP_OK) {
        error = "Не удалось прочитать текущие настройки";
        return BackupResult::StorageError;
    }
    if (config_get().hardware.boardId != board_profile_active().id)
        return conflict(error, "Сначала перезагрузите PLC, чтобы применить выбранную модель платы");

    SettingsSnapshot replacement;
    if (config_factory_record(replacement.sections[0]) != ESP_OK
        || auth_factory_record(replacement.sections[1]) != ESP_OK
        || controllers_factory_record(replacement.sections[2]) != ESP_OK) {
        error = "Не удалось подготовить заводские настройки";
        return BackupResult::StorageError;
    }
    const auto result = settings_store_stage(
        replacement, current.generation, prepare_restore_states, SettingsStageMode::FactoryReset);
    if (result != ESP_OK)
        controllers_flush_after_failed_restore();
    if (result == ESP_ERR_INVALID_STATE)
        return conflict(error, "Настройки изменились или уже ожидается перезагрузка");
    if (result != ESP_OK) {
        fcplcn::log::write(
            fcplcn::log::Level::Error, "backup", "Сброс конфигурации: %s", esp_err_to_name(result));
        error = "Не удалось сохранить заводские настройки";
        return BackupResult::StorageError;
    }
    fcplcn::log::write(fcplcn::log::Level::Info,
                       "backup",
                       "Заводская конфигурация сохранена. Ожидается перезагрузка");
    error.clear();
    return BackupResult::Ok;
}
