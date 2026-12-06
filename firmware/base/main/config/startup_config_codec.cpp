/**
 * @file startup_config_codec.cpp
 * @brief Translate between an active board's settings bundle and the startup JSON file.
 */
#include "config/startup_config_codec.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <limits>
#include <memory>

#include "config/config.h"
#include "config/model.h"
#include "config/settings_json.h"
#include "controllers/socket_controller.h"
#include "hardware/board_profile.h"
#include "security/auth.h"
#include "util/json_parse.h"

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
constexpr auto kConfig = static_cast<std::size_t>(SettingsSection::Config);
constexpr auto kAuth = static_cast<std::size_t>(SettingsSection::Auth);
constexpr auto kControllers = static_cast<std::size_t>(SettingsSection::Controllers);
constexpr const char* kFormat = "fcplcn-startup";
constexpr std::array<const char*, 12> kRevisionNames{"config",
                                                     "sockets",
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
constexpr std::size_t kRequiredRevisionCount = 10;
using Revisions = std::array<std::uint32_t, kRevisionNames.size()>;

/**
 * @brief Look up a case-sensitive member without transferring ownership.
 * @param[in] object Borrowed JSON object or nullptr.
 * @param[in] name Null-terminated member name.
 * @return Borrowed member or nullptr.
 */
const cJSON* field(const cJSON* object, const char* name)
{
    return cJSON_GetObjectItemCaseSensitive(object, name);
}

/**
 * @brief Move an owned JSON value into an enclosing object.
 * @param[in,out] object Borrowed destination object.
 * @param[in] name Null-terminated field name.
 * @param[in] value Ownership transfers on success; allocation failures release it.
 * @return True when the object accepted the member.
 */
bool add_member(cJSON* object, const char* name, Json value)
{
    if (!value || !cJSON_AddItemToObject(object, name, value.get()))
        return false;
    value.release();
    return true;
}

/**
 * @brief Read an exact unsigned 32-bit JSON number before narrowing.
 * @param[in] value Borrowed candidate node.
 * @param[out] result Validated integer, unchanged on failure.
 * @return True when the complete number is finite, integral, and in range.
 */
bool uint32_field(const cJSON* value, std::uint32_t& result)
{
    if (!cJSON_IsNumber(value) || !std::isfinite(value->valuedouble) || value->valuedouble < 0
        || value->valuedouble > std::numeric_limits<std::uint32_t>::max()
        || std::floor(value->valuedouble) != value->valuedouble)
        return false;
    result = static_cast<std::uint32_t>(value->valuedouble);
    return true;
}

/**
 * @brief Decode the store generation as an exact decimal string.
 * @param[in] value Borrowed JSON string containing a positive generation.
 * @param[out] generation Parsed value, used only after success.
 * @return True when all characters form a representable nonzero generation.
 */
bool generation_field(const cJSON* value, std::uint64_t& generation)
{
    const auto* string = cJSON_GetStringValue(value);
    if (string == nullptr)
        return false;
    const std::string_view text(string);
    const auto end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, generation);
    return parsed.ec == std::errc{} && parsed.ptr == end && generation != 0;
}

/**
 * @brief Read every module revision from the existing record codec.
 * @param[in] snapshot Complete durable configuration.
 * @param[out] revisions Device and controller revisions in startup-file order.
 * @return True for valid sections with decodable revisions.
 */
bool snapshot_revisions(const SettingsSnapshot& snapshot, Revisions& revisions)
{
    std::string error;
    return config_record_revision(snapshot.sections[kConfig], revisions[0], error)
           && controllers_record_revisions(snapshot.sections[kControllers],
                                           revisions[1],
                                           revisions[2],
                                           revisions[3],
                                           revisions[4],
                                           error,
                                           &revisions[5],
                                           &revisions[6],
                                           &revisions[7],
                                           &revisions[8],
                                           &revisions[9],
                                           &revisions[10],
                                           &revisions[11]);
}

/**
 * @brief Read precisely the supported, nonzero revision fields.
 * @param[in] object Borrowed revisions object.
 * @param[out] revisions Device and controller revision values.
 * @return True when every required revision is present exactly once.
 */
bool decode_revisions(const cJSON* object, Revisions& revisions)
{
    if (!settings_json_fields(object,
                              {"config",
                               "sockets",
                               "lights",
                               "meteo",
                               "thermostats",
                               "security",
                               "tanks",
                               "irrigation",
                               "buttons",
                               "leaks"},
                              {"heating", "power"}))
        return false;
    for (std::size_t i = 0; i < revisions.size(); ++i) {
        const auto* entry = field(object, kRevisionNames[i]);
        if (!entry && i >= kRequiredRevisionCount)
            revisions[i] = 1;
        else if (!uint32_field(entry, revisions[i]) || revisions[i] == 0)
            return false;
    }
    return true;
}

/**
 * @brief Serialize the optional state journal identity independently of the visible configuration.
 * @param[in] record Complete controller section owning the journal key.
 * @return Caller-owned object, null for a legacy record, or nullptr on allocation failure.
 */
Json encode_identity(const SettingsBytes& record)
{
    ControllerRecordIdentity identity;
    if (!controllers_record_identity(record, identity))
        return Json(cJSON_CreateNull(), cJSON_Delete);
    static constexpr char digits[] = "0123456789abcdef";
    std::array<char, 2 * identity.key.size() + 1> encoded{};
    for (std::size_t i = 0; i < identity.key.size(); ++i) {
        encoded[2 * i] = digits[identity.key[i] >> 4];
        encoded[2 * i + 1] = digits[identity.key[i] & 15];
    }
    Json result(cJSON_CreateObject(), cJSON_Delete);
    if (!result || !cJSON_AddStringToObject(result.get(), "key", encoded.data())
        || !cJSON_AddNumberToObject(result.get(), "crc32", identity.checksum))
        return Json(nullptr, cJSON_Delete);
    if (!identity.leakLatches.empty()) {
        std::string latches;
        latches.reserve(identity.leakLatches.size());
        for (const auto latched : identity.leakLatches)
            latches.push_back(latched ? '1' : '0');
        if (!cJSON_AddStringToObject(result.get(), "leakLatches", latches.c_str()))
            return Json(nullptr, cJSON_Delete);
    }
    return result;
}

/**
 * @brief Read a journal key and fingerprint without trusting it as an active state identity.
 * @param[in] value Borrowed identity object.
 * @param[out] identity Parsed key and checksum, usable only after success.
 * @return True if the full key and checksum are valid.
 */
bool decode_identity(const cJSON* value, ControllerRecordIdentity& identity)
{
    if (!settings_json_fields(value, {"key", "crc32"}, {"leakLatches"})
        || !uint32_field(field(value, "crc32"), identity.checksum))
        return false;
    const auto* string = cJSON_GetStringValue(field(value, "key"));
    if (string == nullptr || std::strlen(string) != 2 * identity.key.size())
        return false;
    const auto digit = [](char character) {
        if (character >= '0' && character <= '9')
            return character - '0';
        return character >= 'a' && character <= 'f' ? character - 'a' + 10 : -1;
    };
    for (std::size_t i = 0; i < identity.key.size(); ++i) {
        const auto high = digit(string[2 * i]);
        const auto low = digit(string[2 * i + 1]);
        if (high < 0 || low < 0)
            return false;
        identity.key[i] = static_cast<std::uint8_t>(high * 16 + low);
    }
    if (const auto* seed = field(value, "leakLatches")) {
        const auto* flags = cJSON_GetStringValue(seed);
        if (flags == nullptr)
            return false;
        const std::string_view latches(flags);
        if (latches.empty() || latches.size() > kSettingsMaxBlobBytes
            || latches.find_first_not_of("01") != std::string_view::npos)
            return false;
        identity.leakLatches.reserve(latches.size());
        for (const char bit : latches)
            identity.leakLatches.push_back(bit == '1');
    }
    return std::any_of(identity.key.begin(), identity.key.end(), [](auto byte) {
        return byte != 0;
    });
}

/**
 * @brief Print binary64 Modbus scales with enough digits to recover their original representation.
 * @param[in,out] controllers Validated backup JSON owned by the encoder.
 * @return True when each scale will print as a round-trip decimal JSON number.
 */
bool encode_exact_scales(cJSON* controllers)
{
    auto* items = cJSON_GetObjectItemCaseSensitive(
        cJSON_GetObjectItemCaseSensitive(controllers, "meteo"), "items");
    cJSON* item;
    cJSON_ArrayForEach(item, items)
    {
        auto* binding = cJSON_GetObjectItemCaseSensitive(item, "modbus");
        if (!binding)
            continue;
        for (const auto* name : {"temperatureScale", "humidityScale"}) {
            const auto* value = field(binding, name);
            if (!cJSON_IsNumber(value))
                return false;
            char number[32]{};
            const auto length = std::snprintf(number,
                                              sizeof(number),
                                              "%.*g",
                                              std::numeric_limits<double>::max_digits10,
                                              value->valuedouble);
            Json exact(length > 0 && static_cast<std::size_t>(length) < sizeof(number)
                           ? cJSON_CreateRaw(number)
                           : nullptr,
                       cJSON_Delete);
            if (!exact || !cJSON_ReplaceItemInObjectCaseSensitive(binding, name, exact.get()))
                return false;
            exact.release();
        }
    }
    return true;
}

/**
 * @brief Expose only active display settings and remove the hardware section from the file.
 * @param[in,out] config Backup-style JSON object owned by the encoder.
 * @return True if the file section could be prepared.
 */
bool strip_hardware(cJSON* config)
{
    cJSON_DeleteItemFromObjectCaseSensitive(config, "hardware");
    auto* displays = cJSON_GetObjectItemCaseSensitive(config, "display");
    if (displays == nullptr)
        return true;
    Json active(cJSON_DetachItemFromObjectCaseSensitive(displays, board_profile_active().id),
                cJSON_Delete);
    cJSON_DeleteItemFromObjectCaseSensitive(config, "display");
    return !active || add_member(config, "display", std::move(active));
}

/**
 * @brief Restore internally required hardware fields using only trusted device information.
 * @param[in,out] config Owned startup config under reconstruction.
 * @param[in] base Flash fallback, used to retain display assignments for inactive profiles.
 * @return True when the active board and scoped display fields are inserted.
 */
bool scope_hardware(cJSON* config, const SettingsSnapshot& base)
{
    const auto& board = board_profile_active();
    auto* hardware = cJSON_AddObjectToObject(config, "hardware");
    if (!hardware || !cJSON_AddStringToObject(hardware, "boardId", board.id))
        return false;
    Json active(cJSON_DetachItemFromObjectCaseSensitive(config, "display"), cJSON_Delete);
    Json displays(nullptr, cJSON_Delete);
    const auto& fallback_record = base.sections[kConfig];
    if (!fallback_record.empty()) {
        std::string error;
        const Json fallback(config_backup_json(fallback_record, error), cJSON_Delete);
        // A failed conversion of a present record must not clear other profiles' assignments.
        if (!fallback)
            return false;
        displays.reset(cJSON_DetachItemFromObjectCaseSensitive(fallback.get(), "display"));
    }
    if (!displays)
        displays.reset(cJSON_CreateObject());
    if (!displays)
        return false;
    cJSON_DeleteItemFromObjectCaseSensitive(displays.get(), board.id);
    if (active && !add_member(displays.get(), board.id, std::move(active)))
        return false;
    return add_member(config, "display", std::move(displays));
}

/**
 * @brief Parse one bounded startup document and reject anything trailing except JSON whitespace.
 * @param[in] text Borrowed complete file bytes.
 * @return Caller-owned root or nullptr if the document cannot be parsed.
 */
Json parse_startup(std::string_view text)
{
    if (text.empty() || text.size() > kStartupConfigMaxBytes || !supported_json_text(text))
        return Json(nullptr, cJSON_Delete);
    const char* end = nullptr;
    Json root(parse_json(text.data(), text.size(), &end, false), cJSON_Delete);
    if (!root || end == nullptr
        || std::string_view(end, static_cast<std::size_t>(text.data() + text.size() - end))
                   .find_first_not_of(" \t\r\n")
               != std::string_view::npos)
        return Json(nullptr, cJSON_Delete);
    return root;
}
}  // namespace

/**
 * @brief Encode a verified settings bundle as an editable JSON document.
 * @param[in] snapshot Complete settings bundle from the active board.
 * @param[out] json Assigned only after the full document is encoded.
 * @return ESP_OK, INVALID_STATE for missing data, INVALID_RESPONSE for invalid sections,
 * INVALID_SIZE at the file limit, or NO_MEM.
 */
esp_err_t startup_config_encode(const SettingsSnapshot& snapshot, std::string& json)
{
    if (snapshot.generation == 0 || snapshot.sections[kConfig].empty()
        || snapshot.sections[kControllers].empty())
        return ESP_ERR_INVALID_STATE;
    Revisions revisions{};
    if (!snapshot_revisions(snapshot, revisions))
        return ESP_ERR_INVALID_RESPONSE;

    std::string error;
    Json config(config_backup_json(snapshot.sections[kConfig], error), cJSON_Delete);
    Json controllers(controllers_backup_json(snapshot.sections[kControllers], error), cJSON_Delete);
    if (!config || !controllers)
        return ESP_ERR_INVALID_RESPONSE;
    if (!strip_hardware(config.get()) || !encode_exact_scales(controllers.get()))
        return ESP_ERR_NO_MEM;

    Json document(cJSON_CreateObject(), cJSON_Delete);
    const auto generation = std::to_string(snapshot.generation);
    if (!document || !cJSON_AddStringToObject(document.get(), "format", kFormat)
        || !cJSON_AddNumberToObject(document.get(), "version", 2)
        || !cJSON_AddStringToObject(document.get(), "generation", generation.c_str()))
        return ESP_ERR_NO_MEM;
    auto* revision_object = cJSON_AddObjectToObject(document.get(), "revisions");
    if (!revision_object)
        return ESP_ERR_NO_MEM;
    for (std::size_t i = 0; i < revisions.size(); ++i) {
        if (i >= kRequiredRevisionCount && revisions[i] == 1
            && !field(controllers.get(), kRevisionNames[i]))
            continue;
        if (!cJSON_AddNumberToObject(revision_object, kRevisionNames[i], revisions[i]))
            return ESP_ERR_NO_MEM;
    }
    if (!add_member(document.get(), "config", std::move(config))
        || !add_member(document.get(), "controllers", std::move(controllers))
        || !add_member(
            document.get(), "controllerState", encode_identity(snapshot.sections[kControllers])))
        return ESP_ERR_NO_MEM;

    std::unique_ptr<char, decltype(&cJSON_free)> encoded(cJSON_Print(document.get()), cJSON_free);
    if (!encoded)
        return ESP_ERR_NO_MEM;
    const std::string_view contents(encoded.get());
    if (contents.size() >= kStartupConfigMaxBytes)
        return ESP_ERR_INVALID_SIZE;
    json.assign(contents);
    json.push_back('\n');
    return ESP_OK;
}

/**
 * @brief Validate a startup file and reconstruct a complete settings bundle without touching
 * storage.
 * @param[in] json Complete bounded file contents, treated as untrusted.
 * @param[in] base Trusted fallback settings for the local account and other display profiles.
 * @param[out] out Complete result assigned only on success.
 * @return ESP_OK, a schema or binding error, or NO_MEM.
 * @note A stored state key is reused only for an identical reconstructed controller record.
 */
esp_err_t
startup_config_decode(std::string_view json, const SettingsSnapshot& base, SettingsSnapshot& out)
{
    const auto document = parse_startup(json);
    if (!settings_json_fields(
            document.get(),
            {"format", "version", "generation", "revisions", "config", "controllers"},
            {"controllerState", "user"}))
        return ESP_ERR_INVALID_RESPONSE;
    const auto* format = cJSON_GetStringValue(field(document.get(), "format"));
    std::uint32_t version = 0;
    const auto* config = field(document.get(), "config");
    SettingsSnapshot replacement;
    Revisions revisions{};
    if (!format || std::string_view(format) != kFormat
        || !uint32_field(field(document.get(), "version"), version)
        || (version != 1 && version != 2)
        || !generation_field(field(document.get(), "generation"), replacement.generation)
        || !decode_revisions(field(document.get(), "revisions"), revisions)
        || !settings_json_fields(
            config, {"device", "wifi", "ethernet", "linux", "time"}, {"display"}))
        return ESP_ERR_INVALID_RESPONSE;
    const auto* display = field(config, "display");
    if (display && !settings_json_fields(display, {"roomSensorId", "floorSensorId"}))
        return ESP_ERR_INVALID_RESPONSE;

    Json scoped(cJSON_Duplicate(config, true), cJSON_Delete);
    if (!scoped || !scope_hardware(scoped.get(), base))
        return ESP_ERR_NO_MEM;
    std::string error;
    if (!config_backup_record(scoped.get(), revisions[0], replacement.sections[kConfig], error))
        return ESP_ERR_INVALID_RESPONSE;
    const auto* user = field(document.get(), "user");
    if (version == 1) {
        if (!auth_backup_record(user, replacement.sections[kAuth], error))
            return ESP_ERR_INVALID_RESPONSE;
    } else {
        if (user)
            return ESP_ERR_INVALID_RESPONSE;
        replacement.sections[kAuth] = base.sections[kAuth];
    }
    auto& controller_record = replacement.sections[kControllers];
    if (!controllers_backup_record(field(document.get(), "controllers"),
                                   revisions[1],
                                   revisions[2],
                                   revisions[3],
                                   revisions[4],
                                   controller_record,
                                   error,
                                   revisions[5],
                                   revisions[6],
                                   revisions[7],
                                   revisions[8],
                                   revisions[9],
                                   revisions[10],
                                   revisions[11]))
        return ESP_ERR_INVALID_RESPONSE;

    const auto* identity = field(document.get(), "controllerState");
    if (identity && !cJSON_IsNull(identity)) {
        ControllerRecordIdentity previous;
        if (!decode_identity(identity, previous))
            return ESP_ERR_INVALID_RESPONSE;
        // A changed file remains a valid configuration but it cannot revive the old journal.
        controllers_reuse_record_identity(controller_record, previous);
    }
    out = std::move(replacement);
    return ESP_OK;
}
