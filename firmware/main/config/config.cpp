/**
 * @file config.cpp
 * @brief Validated configuration loading, redaction and optimistic persistence.
 * @details Patches are applied to a copy and become active RAM settings only after a durable save.
 * A known saved hardware ID survives network recovery defaults; an unknown explicit ID
 * fails closed before any GPIO mapping is activated. Revisions never wrap.
 */
#include "config/config.h"
#include "util/controller_item_id.h"
#include "util/json_parse.h"
#include "platform/operation_context.h"
#include "platform/plc_log.h"
#include "product_identity.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <vector>
#include "esp_mac.h"
#include "nvs.h"
#include "config/settings_json.h"

namespace {
using fcplcn::log::Level;
using fcplcn::log::write;
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
std::mutex mutex;
DeviceConfig current;
std::string identity;
enum class ConfigInput { Patch, Stored, FixedBoot, Backup };
constexpr char kSetupApPending[] = "setupApPending";

/**
 * @brief Read an optional object section from a configuration patch.
 * @param[in] parent Borrowed patch object.
 * @param[in] key Case-sensitive section name.
 * @param[out] out Borrowed object, or nullptr for an omitted section.
 * @param[out] error Failure diagnostic when a present section is not an object.
 * @return True for an omitted or correctly typed section.
 */
bool section(const cJSON* parent, const char* key, const cJSON*& out, std::string& error)
{
    out = cJSON_GetObjectItemCaseSensitive(parent, key);
    if (out != nullptr && !cJSON_IsObject(out)) {
        error = std::string(key) + ": ожидается объект";
        return false;
    }
    return true;
}

/**
 * @brief Apply an optional boolean member to a candidate configuration.
 * @param[in] obj Borrowed section object.
 * @param[in] key Case-sensitive member name.
 * @param[in,out] target Replaced only when a present member is a JSON boolean.
 * @param[out] error Failure diagnostic for a wrong member type.
 * @return True for an omitted or valid member; false leaves target unchanged.
 */
bool boolean(const cJSON* obj, const char* key, bool& target, std::string& error)
{
    const cJSON* item = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (item == nullptr)
        return true;
    if (!cJSON_IsBool(item)) {
        error = std::string(key) + ": ожидается true/false";
        return false;
    }
    target = cJSON_IsTrue(item);
    return true;
}

/**
 * @brief Apply an optional bounded string member to a candidate configuration.
 * @param[in] obj Borrowed section object.
 * @param[in] key Case-sensitive member name.
 * @param[in,out] target Replaced only after the present value passes type and length checks.
 * @param[in] max Maximum accepted byte count, excluding the trailing NUL.
 * @param[out] error Failure diagnostic for an invalid or oversized string.
 * @return True for an omitted or valid member; false leaves target unchanged.
 * @pre The complete raw JSON has passed supported_json_text() before parsing.
 */
bool string(
    const cJSON* obj, const char* key, std::string& target, std::size_t max, std::string& error)
{
    const cJSON* item = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (item == nullptr)
        return true;
    if (!cJSON_IsString(item) || item->valuestring == nullptr
        || std::strlen(item->valuestring) > max) {
        error = std::string(key) + ": неверная или слишком длинная строка";
        return false;
    }
    target = item->valuestring;
    return true;
}

/**
 * @brief Apply an optional finite integer member within a closed range.
 * @param[in] obj Borrowed section object.
 * @param[in] key Case-sensitive member name.
 * @param[in,out] target Replaced only after successful validation.
 * @param[in] minimum Inclusive lower bound.
 * @param[in] maximum Inclusive upper bound.
 * @param[out] error Failure diagnostic for type, fractional or range errors.
 * @return True for an omitted or valid member; false leaves target unchanged.
 */
bool integer(
    const cJSON* obj, const char* key, int& target, int minimum, int maximum, std::string& error)
{
    const cJSON* item = cJSON_GetObjectItemCaseSensitive(obj, key);
    if (item == nullptr)
        return true;
    if (!cJSON_IsNumber(item) || !std::isfinite(item->valuedouble)
        || std::floor(item->valuedouble) != item->valuedouble || item->valuedouble < minimum
        || item->valuedouble > maximum) {
        error = std::string(key) + ": неверное число";
        return false;
    }
    target = static_cast<int>(item->valuedouble);
    return true;
}

/**
 * @brief Apply a hardware section and normalize its board identifier through the registry.
 * @param[in] json Borrowed configuration patch.
 * @param[in,out] hardware Candidate hardware settings; may be partially changed on failure.
 * @param[out] error Diagnostic for an invalid section or unknown board identifier.
 * @return True when the resulting candidate references a known canonical board.
 * @note Changes only the candidate; active GPIO mapping and persistent settings are untouched.
 */
bool patch_hardware(const cJSON* json, HardwareConfig& hardware, std::string& error)
{
    const cJSON* section_json = nullptr;
    if (!section(json, "hardware", section_json, error)
        || (section_json != nullptr
            && !string(section_json, "boardId", hardware.boardId, 64, error)))
        return false;
    const auto canonical_id = board_profile_canonical_id(hardware.boardId);
    if (canonical_id.empty()) {
        error = "Неизвестный аппаратный профиль платы";
        return false;
    }
    hardware.boardId = canonical_id;
    return true;
}

/**
 * @brief Merge the two display assignments supported by a Meteo dashboard profile.
 * @param[in] json Borrowed assignments object.
 * @param[in] boardId Canonical board ID for the assignments.
 * @param[in,out] displays Candidate profile map.
 * @param[in] input Configuration source. Backups must contain the complete field pair.
 * @param[out] error Validation diagnostic on failure.
 * @return True on success. A profile with two empty assignments has no stored entry.
 */
bool patch_display_assignments(const cJSON* json,
                               const char* boardId,
                               ProfileDisplayConfigs& displays,
                               ConfigInput input,
                               std::string& error)
{
    const auto* board = board_profile_find(boardId);
    if (!board || std::string_view(boardId) != board->id
        || board->displayUi != BoardDisplayUi::MeteoDashboard) {
        error = "Профиль платы не поддерживает настройку датчиков экрана";
        return false;
    }

    const bool fields_supported =
        input == ConfigInput::Backup
            ? settings_json_fields(json, {"roomSensorId", "floorSensorId"})
            : settings_json_fields(json, {}, {"roomSensorId", "floorSensorId"});
    if (!fields_supported) {
        error = "Неизвестные, повторяющиеся или неполные настройки экрана";
        return false;
    }

    auto& config = displays[boardId];
    if (!string(json, "roomSensorId", config.roomSensorId, fcplcn::kControllerItemIdBytes, error)
        || !string(
            json, "floorSensorId", config.floorSensorId, fcplcn::kControllerItemIdBytes, error))
        return false;
    if (config.roomSensorId.empty() && config.floorSensorId.empty())
        displays.erase(boardId);
    return true;
}

/**
 * @brief Decode profile-scoped assignments, importing the previous Waveshare-only format.
 * @param[in] json Borrowed display settings or nullptr for an omitted section.
 * @param[in,out] displays Candidate profile map. Unmentioned profiles retain their settings.
 * @param[in] input Configuration source, limiting unscoped migration to stored settings/backups.
 * @param[out] error Validation diagnostic on failure.
 * @return True for an omitted or supported settings object.
 */
bool patch_display(const cJSON* json,
                   ProfileDisplayConfigs& displays,
                   ConfigInput input,
                   std::string& error)
{
    if (!json)
        return true;
    for (const auto* sibling = json->next; sibling; sibling = sibling->next) {
        if (sibling->string && std::strcmp(sibling->string, "display") == 0) {
            error = "Раздел настроек экрана указан несколько раз";
            return false;
        }
    }
    if (input != ConfigInput::Patch
        && (cJSON_GetObjectItemCaseSensitive(json, "roomSensorId")
            || cJSON_GetObjectItemCaseSensitive(json, "floorSensorId")))
        return patch_display_assignments(
            json, kWaveshareLcd4BoardProfileId, displays, input, error);
    for (const auto* entry = json->child; entry; entry = entry->next) {
        if (!entry->string || cJSON_GetObjectItemCaseSensitive(json, entry->string) != entry) {
            error = "Повторяющийся или неизвестный профиль в настройках экрана";
            return false;
        }
        if (!patch_display_assignments(entry, entry->string, displays, input, error))
            return false;
    }
    return true;
}

/**
 * @brief Merge supported optional sections and validate the resulting complete candidate.
 * @param[in] json Borrowed configuration patch object.
 * @param[in,out] c Candidate copy; may be partially changed if a later field fails.
 * @param[in] input Configuration source, controlling allowed display layouts.
 * @param[out] error First validation diagnostic; cleared by complete successful validation.
 * @return True when the merged configuration is supported.
 * @note Performs no persistence, revision increment or live network/hardware apply.
 */
bool patch_config(const cJSON* json, DeviceConfig& c, ConfigInput input, std::string& error)
{
    const cJSON *device = nullptr, *display = nullptr, *wifi = nullptr, *ap = nullptr,
                *sta = nullptr, *eth = nullptr, *linux = nullptr, *time = nullptr;
    if (!cJSON_IsObject(json)
        || (input != ConfigInput::FixedBoot && !patch_hardware(json, c.hardware, error))
        || !section(json, "device", device, error) || !section(json, "display", display, error)
        || !section(json, "wifi", wifi, error) || !section(json, "ethernet", eth, error)
        || !section(json, "linux", linux, error) || !section(json, "time", time, error))
        return false;
    if (device != nullptr && !string(device, "name", c.device.name, 64, error))
        return false;
    if (!patch_display(display, c.display, input, error))
        return false;
    if (wifi != nullptr) {
        if (!boolean(wifi, "enabled", c.wifi.enabled, error) || !section(wifi, "ap", ap, error)
            || !section(wifi, "sta", sta, error))
            return false;
        if (ap != nullptr
            && (!boolean(ap, "enabled", c.wifi.ap.enabled, error)
                || !string(ap, "ssid", c.wifi.ap.ssid, 32, error)
                || !string(ap, "password", c.wifi.ap.password, 63, error)
                || !integer(ap, "channel", c.wifi.ap.channel, 1, 11, error)
                || !string(ap, "ip", c.wifi.ap.ip, 15, error)
                || !string(ap, "netmask", c.wifi.ap.netmask, 15, error)))
            return false;
        if (sta != nullptr
            && (!boolean(sta, "enabled", c.wifi.sta.enabled, error)
                || !string(sta, "ssid", c.wifi.sta.ssid, 32, error)
                || !string(sta, "password", c.wifi.sta.password, 63, error)))
            return false;
    }
    if (eth != nullptr
        && (!boolean(eth, "enabled", c.ethernet.enabled, error)
            || !boolean(eth, "dhcp", c.ethernet.dhcp, error)
            || !string(eth, "ip", c.ethernet.ip, 15, error)
            || !string(eth, "netmask", c.ethernet.netmask, 15, error)
            || !string(eth, "gateway", c.ethernet.gateway, 15, error)
            || !string(eth, "dns", c.ethernet.dns, 15, error)))
        return false;
    if (linux != nullptr
        && (!string(linux, "host", c.linux.host, 253, error)
            || !integer(linux, "port", c.linux.port, 1, 65535, error)
            || !string(linux, "username", c.linux.username, 128, error)
            || !string(linux, "password", c.linux.password, 128, error)))
        return false;
    if (time != nullptr
        && (!string(time, "timezone", c.time.timezone, kMaxTimezoneBytes, error)
            || !boolean(time, "ntpEnabled", c.time.ntpEnabled, error)
            || !string(time, "ntpServer", c.time.ntpServer, 253, error)))
        return false;
    return validate_config(c, error);
}

/**
 * @brief Serialize a complete configuration with canonical board identity.
 * @param[in] c Borrowed settings snapshot; not modified.
 * @param[in] secrets Whether to include Wi-Fi and MQTT password values.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr for an unknown board or allocation
 * failure.
 * @note passwordSet indicators are emitted in both forms; the secret form must not be logged.
 */
cJSON* serialize(const DeviceConfig& c, bool secrets)
{
    const auto board_id = board_profile_canonical_id(c.hardware.boardId);
    if (board_id.empty())
        return nullptr;
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root)
        return nullptr;
    if (!cJSON_AddNumberToObject(root.get(), "schemaVersion", 1)
        || !cJSON_AddNumberToObject(root.get(), "revision", c.revision))
        return nullptr;
    auto* device = cJSON_AddObjectToObject(root.get(), "device");
    if (!device || !cJSON_AddStringToObject(device, "name", c.device.name.c_str()))
        return nullptr;
    auto* hardware = cJSON_AddObjectToObject(root.get(), "hardware");
    if (!hardware || !cJSON_AddStringToObject(hardware, "boardId", board_id.data()))
        return nullptr;
    auto* display = cJSON_AddObjectToObject(root.get(), "display");
    if (!display)
        return nullptr;
    for (const auto& [id, settings] : c.display) {
        auto* profile = cJSON_AddObjectToObject(display, id.c_str());
        if (!profile
            || !cJSON_AddStringToObject(profile, "roomSensorId", settings.roomSensorId.c_str())
            || !cJSON_AddStringToObject(profile, "floorSensorId", settings.floorSensorId.c_str()))
            return nullptr;
    }
    auto* wifi = cJSON_AddObjectToObject(root.get(), "wifi");
    if (!wifi || !cJSON_AddBoolToObject(wifi, "enabled", c.wifi.enabled))
        return nullptr;
    auto* ap = cJSON_AddObjectToObject(wifi, "ap");
    if (!ap || !cJSON_AddBoolToObject(ap, "enabled", c.wifi.ap.enabled)
        || !cJSON_AddStringToObject(ap, "ssid", c.wifi.ap.ssid.c_str())
        || !cJSON_AddNumberToObject(ap, "channel", c.wifi.ap.channel)
        || !cJSON_AddStringToObject(ap, "ip", c.wifi.ap.ip.c_str())
        || !cJSON_AddStringToObject(ap, "netmask", c.wifi.ap.netmask.c_str())
        || !cJSON_AddBoolToObject(ap, "passwordSet", !c.wifi.ap.password.empty())
        || (secrets && !cJSON_AddStringToObject(ap, "password", c.wifi.ap.password.c_str())))
        return nullptr;
    auto* sta = cJSON_AddObjectToObject(wifi, "sta");
    if (!sta || !cJSON_AddBoolToObject(sta, "enabled", c.wifi.sta.enabled)
        || !cJSON_AddStringToObject(sta, "ssid", c.wifi.sta.ssid.c_str())
        || !cJSON_AddBoolToObject(sta, "passwordSet", !c.wifi.sta.password.empty())
        || (secrets && !cJSON_AddStringToObject(sta, "password", c.wifi.sta.password.c_str())))
        return nullptr;
    auto* eth = cJSON_AddObjectToObject(root.get(), "ethernet");
    if (!eth || !cJSON_AddBoolToObject(eth, "enabled", c.ethernet.enabled)
        || !cJSON_AddBoolToObject(eth, "dhcp", c.ethernet.dhcp)
        || !cJSON_AddStringToObject(eth, "ip", c.ethernet.ip.c_str())
        || !cJSON_AddStringToObject(eth, "netmask", c.ethernet.netmask.c_str())
        || !cJSON_AddStringToObject(eth, "gateway", c.ethernet.gateway.c_str())
        || !cJSON_AddStringToObject(eth, "dns", c.ethernet.dns.c_str()))
        return nullptr;
    auto* linux = cJSON_AddObjectToObject(root.get(), "linux");
    if (!linux || !cJSON_AddStringToObject(linux, "host", c.linux.host.c_str())
        || !cJSON_AddNumberToObject(linux, "port", c.linux.port)
        || !cJSON_AddStringToObject(linux, "username", c.linux.username.c_str())
        || !cJSON_AddBoolToObject(linux, "passwordSet", !c.linux.password.empty())
        || (secrets && !cJSON_AddStringToObject(linux, "password", c.linux.password.c_str())))
        return nullptr;
    auto* time = cJSON_AddObjectToObject(root.get(), "time");
    if (!time || !cJSON_AddStringToObject(time, "timezone", c.time.timezone.c_str())
        || !cJSON_AddBoolToObject(time, "ntpEnabled", c.time.ntpEnabled)
        || !cJSON_AddStringToObject(time, "ntpServer", c.time.ntpServer.c_str()))
        return nullptr;
    return root.release();
}

/**
 * @brief Encode a settings snapshot as compact JSON including its secrets.
 * @param[in] c Borrowed complete configuration.
 * @param[in] setupApPending Save the one-shot AP marker in the internal configuration.
 * @return Owned compact JSON text, or an empty string if serialization/allocation fails.
 * @note Releases temporary cJSON allocations; the returned text contains credentials.
 */
std::string compact(const DeviceConfig& c, bool setupApPending = false)
{
    Json json(serialize(c, true), cJSON_Delete);
    if (setupApPending && (!json || !cJSON_AddBoolToObject(json.get(), kSetupApPending, true)))
        return {};
    char* text = json ? cJSON_PrintUnformatted(json.get()) : nullptr;
    std::string result = text ? text : "";
    cJSON_free(text);
    return result;
}

/**
 * @brief Durably replace the configuration section of the atomic settings bundle.
 * @param[in] c Borrowed configuration snapshot including its revision and secrets.
 * @param[in] forceNvs True for an authoritative hardware selector change.
 * @param[in] setupApPending True only when saving a just-selected board before restart.
 * @return ESP_OK, ESP_ERR_NO_MEM for encoding failure, or the store error.
 * @pre The caller serializes configuration access; runtime mutations hold SettingsWriteGuard.
 * @note Used during startup before concurrent mutations as well. It does not publish RAM state.
 */
esp_err_t save(const DeviceConfig& c, bool forceNvs = false, bool setupApPending = false)
{
    const std::string text = compact(c, setupApPending);
    if (text.empty())
        return ESP_ERR_NO_MEM;
    const SettingsBytes bytes(text.begin(), text.end());
    return forceNvs ? settings_store_set_nvs(SettingsSection::Config, bytes)
                    : settings_store_set(SettingsSection::Config, bytes);
}

/**
 * @brief Parse one settings section after checking the raw JSON text.
 * @param[in] record Borrowed complete JSON section bytes.
 * @return Owned parsed JSON or nullptr for invalid text.
 */
Json parse_record(const SettingsBytes& record)
{
    const std::string text(record.begin(), record.end());
    return Json(supported_json_text(text) ? parse_json(text.c_str(), text.size() + 1, nullptr, true)
                                          : nullptr,
                cJSON_Delete);
}

/**
 * @brief Check the device settings envelope and read its revision.
 * @param[in] json Parsed settings object.
 * @param[out] number Nonzero revision on success.
 * @return True for a supported schema and revision.
 */
bool stored_revision(const cJSON* json, std::uint32_t& number)
{
    const auto* schema = cJSON_GetObjectItemCaseSensitive(json, "schemaVersion");
    const auto* revision = cJSON_GetObjectItemCaseSensitive(json, "revision");
    if (!cJSON_IsNumber(schema) || schema->valuedouble != 1 || !cJSON_IsNumber(revision)
        || !std::isfinite(revision->valuedouble)
        || std::floor(revision->valuedouble) != revision->valuedouble || revision->valuedouble < 1
        || revision->valuedouble > UINT32_MAX)
        return false;
    number = static_cast<std::uint32_t>(revision->valuedouble);
    return true;
}

/**
 * @brief Decode one settings record without mutating storage or runtime.
 * @param[in] json Parsed settings object.
 * @param[in,out] config Candidate defaults to patch.
 * @param[in] input Configuration source and profile policy.
 * @param[out] error Diagnostic on failure.
 * @return True for a supported record and valid settings.
 */
bool decode_record(const cJSON* json, DeviceConfig& config, ConfigInput input, std::string& error)
{
    std::uint32_t revision = 0;
    if (!stored_revision(json, revision) || !patch_config(json, config, input, error)) {
        if (error.empty())
            error = "Некорректная сохранённая конфигурация";
        return false;
    }
    config.revision = revision;
    return true;
}

/**
 * @brief Derive the default AP name and optional device identifier from the Wi-Fi MAC.
 * @param[in,out] config Candidate receiving the AP name.
 * @param[out] deviceId Optional target for the technical identifier.
 * @return ESP_OK or the MAC read error.
 */
esp_err_t device_defaults(DeviceConfig& config, std::string* deviceId = nullptr)
{
    std::uint8_t mac[6]{};
    const auto result = esp_read_mac(mac, ESP_MAC_WIFI_STA);
    if (result != ESP_OK)
        return result;
    char ssid[32];
    std::snprintf(ssid, sizeof(ssid), FCPLCN_PRODUCT_NAME "-%02X%02X%02X", mac[3], mac[4], mac[5]);
    config.wifi.ap.ssid = ssid;
    if (deviceId) {
        char id[32];
        std::snprintf(id,
                      sizeof(id),
                      "fcplcn-%02x%02x%02x%02x%02x%02x",
                      mac[0],
                      mac[1],
                      mac[2],
                      mac[3],
                      mac[4],
                      mac[5]);
        *deviceId = id;
    }
    return ESP_OK;
}

/**
 * @brief Bring up an AP for first-run service access while keeping valid network settings.
 * @param[in,out] config Candidate boot settings.
 * @param[in] defaults Default AP settings for this device.
 */
void enable_first_ap(DeviceConfig& config, const ApConfig& defaults)
{
    config.wifi.enabled = true;
    config.wifi.ap.enabled = true;
    if (config.wifi.ap.ssid.empty())
        config.wifi.ap.ssid = defaults.ssid;
    std::string error;
    if (!validate_config(config, error)) {
        config.wifi.ap = defaults;
        // A preconfigured static Ethernet address may occupy the setup AP's subnet.
        if (!validate_config(config, error))
            config.ethernet.enabled = false;
    }
}

/**
 * @brief Require the portable device-settings backup envelope and fixed section layouts.
 * @param[in] json Borrowed complete device-settings object without runtime metadata.
 * @return True only when every required field exists and unknown/duplicate fields are absent.
 * @note Legacy backups may omit display assignments. Their layout and values are checked
 * by the display codec during decode.
 */
bool backup_schema(const cJSON* json)
{
    const auto get = [](const cJSON* parent, const char* key) {
        return cJSON_GetObjectItemCaseSensitive(parent, key);
    };
    const auto* wifi = get(json, "wifi");
    return settings_json_fields(
               json, {"device", "hardware", "wifi", "ethernet", "linux", "time"}, {"display"})
           && settings_json_fields(get(json, "device"), {"name"})
           && settings_json_fields(get(json, "hardware"), {"boardId"})
           && settings_json_fields(wifi, {"enabled", "ap", "sta"})
           && settings_json_fields(get(wifi, "ap"),
                                   {"enabled", "ssid", "password", "channel", "ip", "netmask"})
           && settings_json_fields(get(wifi, "sta"), {"enabled", "ssid", "password"})
           && settings_json_fields(get(json, "ethernet"),
                                   {"enabled", "dhcp", "ip", "netmask", "gateway", "dns"})
           && settings_json_fields(get(json, "linux"), {"host", "port", "username", "password"})
           && settings_json_fields(get(json, "time"), {"timezone", "ntpEnabled", "ntpServer"});
}

/**
 * @brief Extract the trusted NVS selector from one parsed record.
 * @param[in] config Parsed internal settings object.
 * @param[out] boardId Canonical ID on success.
 * @return ESP_OK, NVS_NOT_FOUND for valid legacy settings or INVALID_ARG for invalid metadata.
 */
esp_err_t saved_board_id(const cJSON* config, std::string& boardId)
{
    if (!cJSON_IsObject(config))
        return ESP_ERR_INVALID_ARG;
    const auto* hardware = cJSON_GetObjectItemCaseSensitive(config, "hardware");
    if (!hardware) {
        std::uint32_t revision = 0;
        return stored_revision(config, revision) ? ESP_ERR_NVS_NOT_FOUND : ESP_ERR_INVALID_ARG;
    }
    if (!settings_json_fields(hardware, {"boardId"}))
        return ESP_ERR_INVALID_ARG;
    for (const auto* sibling = hardware->next; sibling; sibling = sibling->next) {
        if (sibling->string && std::strcmp(sibling->string, "hardware") == 0)
            return ESP_ERR_INVALID_ARG;
    }
    HardwareConfig selector;
    std::string error;
    if (!patch_hardware(config, selector, error))
        return ESP_ERR_INVALID_ARG;
    boardId = std::move(selector.boardId);
    return ESP_OK;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Encode default settings and the MAC-based access point for the active board.
 * @param[out] record Owned device section on success.
 * @return ESP_OK or a MAC read or memory allocation error.
 * @endcond
 */
esp_err_t config_factory_record(SettingsBytes& record)
{
    DeviceConfig defaults;
    defaults.hardware.boardId = board_profile_active().id;
    const auto result = device_defaults(defaults);
    if (result != ESP_OK)
        return result;
    const auto encoded = compact(defaults);
    if (encoded.empty())
        return ESP_ERR_NO_MEM;
    record.assign(encoded.begin(), encoded.end());
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Resolve bootstrap hardware from internal metadata before any card or profile GPIO access.
 * @param[out] boardId ID of a compiled board profile on success.
 * @param[out] firstAp Optional flag for first normal startup with the AP enabled.
 * @param[in] otaTrial Check that a fixed OTA image agrees with the installed board.
 * @return ESP_OK, NVS_NOT_FOUND when first-run selection is needed, or a startup error.
 * @endcond
 */
esp_err_t config_boot_board(std::string& boardId, bool* firstAp, bool otaTrial)
{
    boardId.clear();
    if (firstAp)
        *firstAp = false;
    SettingsBytes record;
    const auto result = settings_store_boot_config(record);
    if (result != ESP_OK && result != ESP_ERR_NVS_NOT_FOUND)
        return result;
    auto root = parse_record(record);
    if (firstAp)
        *firstAp = result == ESP_ERR_NVS_NOT_FOUND
                   || cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root.get(), kSetupApPending));
    std::string storedBoard;
    const auto saved = result == ESP_OK ? saved_board_id(root.get(), storedBoard) : result;
    if (!kFixedBoardProfileId.empty()) {
        const bool compatible = saved == ESP_ERR_NVS_NOT_FOUND
                                || (saved == ESP_OK && storedBoard == kFixedBoardProfileId);
        if (otaTrial && !compatible)
            return ESP_ERR_INVALID_STATE;
        boardId = kFixedBoardProfileId;
        return ESP_OK;
    }
    boardId = std::move(storedBoard);
    return saved;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Persist an unconfigured device's first model before restarting.
 * @param[in] boardId Exact canonical model selected by the user.
 * @return ESP_OK, validation or storage error.
 * @endcond
 */
esp_err_t config_select_first_board(std::string_view boardId)
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard lock(mutex);
    std::string existing;
    const auto status = config_boot_board(existing);
    if (status != ESP_ERR_NVS_NOT_FOUND)
        return status == ESP_OK ? ESP_ERR_INVALID_STATE : status;
    if (board_profile_canonical_id(boardId) != boardId || boardId.empty())
        return ESP_ERR_INVALID_ARG;
    DeviceConfig defaults;
    const auto mac = device_defaults(defaults);
    if (mac != ESP_OK)
        return mac;
    defaults.hardware.boardId = boardId;
    SettingsBytes record;
    const auto stored = settings_store_boot_config(record);
    if (stored != ESP_OK && stored != ESP_ERR_NVS_NOT_FOUND)
        return stored;
    auto next = defaults;
    if (stored == ESP_OK) {
        std::string error;
        if (!decode_record(parse_record(record).get(), next, ConfigInput::Stored, error)) {
            write(Level::Warning,
                  "config",
                  "При выборе модели применены настройки сети по умолчанию");
            next = defaults;
        }
    }
    enable_first_ap(next, defaults.wifi.ap);
    return save(next, true, true);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Consume the pending first-start marker in NVS before applying microSD settings.
 * @return ESP_OK or a storage, payload or MAC error.
 * @endcond
 */
esp_err_t config_prepare_first_ap()
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard lock(mutex);
    SettingsBytes record;
    const auto stored = settings_store_get(SettingsSection::Config, record);
    if (stored != ESP_OK && stored != ESP_ERR_NVS_NOT_FOUND)
        return stored;
    DeviceConfig next;
    next.hardware.boardId = board_profile_active().id;
    if (stored == ESP_ERR_NVS_NOT_FOUND) {
        const auto mac = device_defaults(next);
        if (mac != ESP_OK)
            return mac;
    } else {
        std::string error;
        if (!decode_record(parse_record(record).get(), next, ConfigInput::FixedBoot, error))
            return ESP_ERR_INVALID_ARG;
    }
    return save(next, true);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Load settings and derive the immutable MAC-based device identifier.
 * @param[in] firstAp Enable AP in the first startup session even with a preconfigured card.
 * @param[out] loadedConfig Optional indication that settings were loaded or initialized
 * successfully.
 * @return ESP_OK, a MAC/storage error, or ESP_ERR_INVALID_ARG for an unknown saved board.
 * @pre NVS and settings_store_init() are initialized; call before hardware/network startup.
 * @note Serialized internally. Missing settings are saved; corrupt network settings use
 * recovery defaults while retaining a recognized board identity. No NVS erasure occurs.
 * @endcond
 */
esp_err_t config_init(bool firstAp, bool* loadedConfig)
{
    if (loadedConfig)
        *loadedConfig = false;
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard<std::mutex> lock(mutex);
    DeviceConfig defaults;
    const auto mac_result = device_defaults(defaults, &identity);
    if (mac_result != ESP_OK)
        return mac_result;
    current = defaults;
    SettingsBytes bytes;
    const auto read_result = settings_store_get(SettingsSection::Config, bytes);
    if (read_result == ESP_ERR_NVS_NOT_FOUND) {
        const auto result = save(current);
        if (loadedConfig)
            *loadedConfig = result == ESP_OK;
        return result;
    }
    if (read_result != ESP_OK)
        return read_result;
    auto json = parse_record(bytes);
    std::string error;
    DeviceConfig loaded = current;
    const auto input = kFixedBoardProfileId.empty() ? ConfigInput::Stored : ConfigInput::FixedBoot;
    if (input == ConfigInput::Stored && json
        && !patch_hardware(json.get(), loaded.hardware, error)) {
        write(Level::Error, "config", "Сохранён неизвестный аппаратный профиль");
        return ESP_ERR_INVALID_ARG;
    }
    current.hardware = loaded.hardware;
    if (decode_record(json.get(), loaded, input, error)) {
        if (firstAp)
            enable_first_ap(loaded, defaults.wifi.ap);
        current = std::move(loaded);
        if (loadedConfig)
            *loadedConfig = true;
    } else {
        write(Level::Error,
              "config",
              "Ошибка сохранённой конфигурации, применены настройки восстановления");
    }
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy the current settings, including secrets.
 * @return Independent value snapshot. Thread-safe; do not expose or log its secrets.
 * @endcond
 */
DeviceConfig config_get()
{
    std::lock_guard<std::mutex> lock(mutex);
    return current;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy screen settings for a canonical board ID under the settings mutex.
 * @param[in] boardId Board profile ID.
 * @return Owned assignments or empty defaults for an unset profile.
 * @endcond
 */
DisplayConfig display_config_get(std::string_view boardId)
{
    std::lock_guard<std::mutex> lock(mutex);
    const auto profile = current.display.find(boardId);
    return profile != current.display.end() ? profile->second : DisplayConfig{};
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Build the redacted public configuration.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on allocation failure.
 * @note Thread-safe; passwordSet indicators replace password values.
 * @endcond
 */
cJSON* config_public_json()
{
    std::lock_guard<std::mutex> lock(mutex);
    return serialize(current, false);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Expose only startup source and save policy, without contents of either medium.
 * @return Owned status JSON or nullptr on allocation failure.
 * @endcond
 */
cJSON* config_storage_json()
{
    const auto name = [](SettingsSaveTarget target) {
        if (target == SettingsSaveTarget::Sd)
            return "sd";
        return target == SettingsSaveTarget::Nvs ? "nvs" : "auto";
    };
    const auto status = settings_store_storage_status();
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddStringToObject(root.get(), "target", name(status.target))
        || !cJSON_AddStringToObject(root.get(), "effectiveTarget", name(status.effectiveTarget))
        || !cJSON_AddStringToObject(root.get(), "source", name(status.source))
        || !cJSON_AddBoolToObject(root.get(), "sdAvailable", status.sdAvailable))
        return nullptr;
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate the save-medium request before changing any persistence.
 * @param[in] request Exact target and optional saveCurrent fields.
 * @return ESP_OK or an input, availability or persistence error.
 * @endcond
 */
esp_err_t config_storage_select(const cJSON* request)
{
    if (!settings_json_fields(request, {"target"}, {"saveCurrent"}))
        return ESP_ERR_INVALID_ARG;
    const auto* target = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(request, "target"));
    const auto* save = cJSON_GetObjectItemCaseSensitive(request, "saveCurrent");
    if (!target || (save && !cJSON_IsBool(save)))
        return ESP_ERR_INVALID_ARG;
    SettingsSaveTarget mode;
    if (std::string_view(target) == "auto")
        mode = SettingsSaveTarget::Auto;
    else if (std::string_view(target) == "sd")
        mode = SettingsSaveTarget::Sd;
    else if (std::string_view(target) == "nvs")
        mode = SettingsSaveTarget::Nvs;
    else
        return ESP_ERR_INVALID_ARG;
    return settings_store_set_target(mode, cJSON_IsTrue(save));
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Persist a partial settings patch using its baseRevision.
 * @param[in] patch Borrowed JSON containing baseRevision and changed sections.
 * @param[out] error Failure diagnostic.
 * @param[out] network_changed True only when a successful change needs a deferred network apply.
 * @param[out] commit Optional revision and reboot flag captured before releasing the mutex.
 * @return ESP_OK, INVALID_ARG for validation, INVALID_STATE for CAS/freeze/exhaustion,
 * or a persistence/allocation error. Failure leaves RAM and durable settings unchanged.
 * @note Thread-safe; takes a SettingsWriteGuard before the configuration mutex.
 * @endcond
 */
esp_err_t
config_update(const cJSON* patch, std::string& error, bool& network_changed, ConfigCommit* commit)
{
    SettingsWriteGuard mutation;
    if (!mutation) {
        network_changed = false;
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return ESP_ERR_INVALID_STATE;
    }
    std::lock_guard<std::mutex> lock(mutex);
    network_changed = false;
    if (!operation_permitted()) {
        error = "Срок запроса истёк или соединение сменилось";
        return ESP_ERR_INVALID_STATE;
    }
    const cJSON* rev = cJSON_GetObjectItemCaseSensitive(patch, "baseRevision");
    if (!cJSON_IsNumber(rev) || rev->valuedouble != current.revision) {
        error = "Настройки уже изменились: обновите страницу";
        return ESP_ERR_INVALID_STATE;
    }
    DeviceConfig next = current;
    if (!kFixedBoardProfileId.empty()) {
        HardwareConfig requested;
        if (!patch_hardware(patch, requested, error))
            return ESP_ERR_INVALID_ARG;
        if (requested.boardId != kFixedBoardProfileId) {
            error = "Модель платы задана при сборке прошивки.";
            return ESP_ERR_INVALID_STATE;
        }
    }
    if (!patch_config(patch, next, ConfigInput::Patch, error)) {
        if (error.empty())
            error = "Неверная конфигурация";
        return ESP_ERR_INVALID_ARG;
    }
    const auto next_record = compact(next);
    const auto current_record = compact(current);
    if (next_record.empty() || current_record.empty()) {
        error = "Недостаточно памяти";
        return ESP_ERR_NO_MEM;
    }
    const bool profile_pending = next.hardware.boardId != board_profile_active().id;
    if (next_record != current_record) {
        if (next.revision == UINT32_MAX) {
            error = "Исчерпана ревизия конфигурации";
            return ESP_ERR_INVALID_STATE;
        }
        ++next.revision;
        const bool force_nvs = profile_pending || next.hardware.boardId != current.hardware.boardId;
        const esp_err_t result = save(next, force_nvs);
        if (result != ESP_OK) {
            write(Level::Error,
                  "config",
                  "Не удалось сохранить настройки, код %d",
                  static_cast<int>(result));
            error = "Не удалось сохранить настройки в выбранном хранилище";
            return result;
        }
        // Profile selection takes effect at startup, never by live interface apply.
        network_changed =
            !profile_pending
            && (cJSON_HasObjectItem(patch, "wifi") || cJSON_HasObjectItem(patch, "ethernet")
                || cJSON_HasObjectItem(patch, "linux"));
        if (next.hardware.boardId != current.hardware.boardId)
            write(Level::Info,
                  "config",
                  "Выбран профиль %s%s",
                  next.hardware.boardId.c_str(),
                  profile_pending ? ", применяется после перезапуска" : "");
        write(Level::Info,
              "config",
              "Настройки сохранены, ревизия %u",
              static_cast<unsigned>(next.revision));
        current = std::move(next);
    }
    if (commit != nullptr)
        *commit = {current.revision, profile_pending};
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Restore Wi-Fi/AP and Ethernet recovery defaults while preserving other settings.
 * @return ESP_OK or a freeze, exhausted-revision or storage error; no mutation on failure.
 * @note Thread-safe. The caller requests network apply after a successful save.
 * @endcond
 */
esp_err_t config_reset_networks()
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard<std::mutex> lock(mutex);
    if (current.revision == UINT32_MAX)
        return ESP_ERR_INVALID_STATE;
    DeviceConfig next = current;
    const std::string ssid = next.wifi.ap.ssid.empty() ? "FCPLCn-Recovery" : next.wifi.ap.ssid;
    next.wifi = WifiConfig{};
    next.wifi.ap.ssid = ssid;
    next.ethernet = EthernetConfig{};
    next.revision++;
    esp_err_t err = save(next);
    if (err == ESP_OK) {
        current = std::move(next);
        write(Level::Warning, "config", "Восстановлены параметры Wi-Fi и Ethernet");
    }
    return err;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Obtain the immutable hardware-derived identifier.
 * @return Borrowed reference with process lifetime after config_init().
 * @pre Initialization has completed and is not running concurrently.
 * @endcond
 */
const std::string& device_id()
{
    return identity;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Convert a stored device section to a complete backup, including secrets.
 * @param[in] record Borrowed serialized device section.
 * @param[out] error Failure diagnostic.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on invalid record/allocation failure.
 * @note Pure codec; no module locks or persistent mutation.
 * @endcond
 */
cJSON* config_backup_json(const SettingsBytes& record, std::string& error)
{
    DeviceConfig config;
    if (!decode_record(parse_record(record).get(), config, ConfigInput::Stored, error))
        return nullptr;
    Json json(serialize(config, true), cJSON_Delete);
    if (!json)
        return nullptr;
    cJSON_DeleteItemFromObjectCaseSensitive(json.get(), "schemaVersion");
    cJSON_DeleteItemFromObjectCaseSensitive(json.get(), "revision");
    auto* wifi = cJSON_GetObjectItemCaseSensitive(json.get(), "wifi");
    cJSON_DeleteItemFromObjectCaseSensitive(cJSON_GetObjectItemCaseSensitive(wifi, "ap"),
                                            "passwordSet");
    cJSON_DeleteItemFromObjectCaseSensitive(cJSON_GetObjectItemCaseSensitive(wifi, "sta"),
                                            "passwordSet");
    cJSON_DeleteItemFromObjectCaseSensitive(cJSON_GetObjectItemCaseSensitive(json.get(), "linux"),
                                            "passwordSet");
    if (!backup_schema(json.get()))
        return nullptr;
    return json.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode a complete device backup section.
 * @param[in] json Borrowed complete settings object; unknown/missing fields are rejected.
 * @param[in] revision Nonzero revision to assign to the encoded record.
 * @param[out] record Encoded bytes on success; caller retains ownership.
 * @param[out] error Failure diagnostic.
 * @return True on successful validation/encoding. Pure, thread-safe codec.
 * @endcond
 */
bool config_backup_record(const cJSON* json,
                          std::uint32_t revision,
                          SettingsBytes& record,
                          std::string& error)
{
    if (!backup_schema(json) || revision == 0) {
        error = "Неполная или неизвестная схема настроек устройства";
        return false;
    }
    DeviceConfig config;
    config.revision = revision;
    if (!patch_config(json, config, ConfigInput::Backup, error))
        return false;
    const auto text = compact(config);
    if (text.empty()) {
        error = "Недостаточно памяти";
        return false;
    }
    record.assign(text.begin(), text.end());
    return true;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the revision of a fully validated stored device section.
 * @param[in] record Borrowed serialized section.
 * @param[out] revision Decoded revision on success.
 * @param[out] error Failure diagnostic.
 * @return True on success; no locks or persistent mutation.
 * @endcond
 */
bool config_record_revision(const SettingsBytes& record,
                            std::uint32_t& revision,
                            std::string& error)
{
    DeviceConfig config;
    if (!decode_record(parse_record(record).get(), config, ConfigInput::Stored, error))
        return false;
    revision = config.revision;
    return true;
}
