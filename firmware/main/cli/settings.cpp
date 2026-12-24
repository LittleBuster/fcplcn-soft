/** @file settings.cpp @brief Device, network, display and clock configuration over USB. */
#include "cli/settings.h"

#include <charconv>
#include <cstring>
#include "config/config.h"
#include "hardware/board_profile.h"
#include "network/management_routes.h"
#include "network/network.h"
#include "system/firmware_update.h"
#include "time/time_service.h"

namespace fcplcn::cli {
namespace {
/** @brief Look up a setting by exact key without creating a missing field.
 * @param obj Borrowed parent object, possibly null.
 * @param key Null-terminated configuration key.
 * @return Borrowed field or nullptr.
 */
cJSON* field(const cJSON* obj, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(obj, key);
}

/** @brief Translate the CLI hub mode into the persisted configuration section.
 * @param mode Borrowed CLI section name.
 * @return Static key or a pointer into mode, valid while mode remains unchanged.
 */
const char* section_key(const std::string& mode)
{
    return mode == "hub" ? "linux" : mode.c_str();
}

/** @brief Overwrite an existing staged password before releasing its JSON storage.
 * @param obj Borrowed object that may contain a password string.
 */
void wipe_password(cJSON* obj)
{
    char* value = cJSON_GetStringValue(field(obj, "password"));
    if (value) {
        volatile char* bytes = value;
        while (*bytes)
            *bytes++ = 0;
    }
}

/** @brief Insert or replace a draft setting, consuming the new value even on failure.
 * @param obj Borrowed target object.
 * @param key Exact configuration key.
 * @param value Owned new field, possibly null on allocation failure.
 * @return True when the object owns the new value.
 */
bool put(cJSON* obj, const char* key, cJSON* value)
{
    Json item(value, cJSON_Delete);
    if (!obj || !item)
        return false;
    if (auto* old = field(obj, key); old && std::strcmp(key, "password") == 0) {
        std::swap(old->valuestring, item->valuestring);
        volatile char* bytes = item->valuestring;
        while (bytes && *bytes)
            *bytes++ = 0;
        return true;
    }
    if (!(field(obj, key) ? cJSON_ReplaceItemInObjectCaseSensitive(obj, key, item.get())
                          : cJSON_AddItemToObject(obj, key, item.get())))
        return false;
    item.release();
    return true;
}

/** @brief Stage a positive decimal integer only if the entire token is valid.
 * @param obj Borrowed target object.
 * @param key Exact configuration key.
 * @param text Decimal argument without a sign.
 * @param limit Inclusive upper bound.
 * @return True after storing a value in range.
 */
bool number(cJSON* obj, const char* key, const std::string& text, int limit)
{
    unsigned value = 0;
    const auto* end = text.data() + text.size();
    const auto result = std::from_chars(text.data(), end, value);
    return result.ec == std::errc{} && result.ptr == end && value > 0
           && value <= static_cast<unsigned>(limit) && put(obj, key, cJSON_CreateNumber(value));
}

/** @brief Stage a switch from the exact tokens on and off.
 * @param obj Borrowed target object.
 * @param key Exact configuration key.
 * @param value Switch argument.
 * @return True when a recognized value was stored.
 */
bool flag(cJSON* obj, const char* key, const std::string& value)
{
    return (value == "on" || value == "off") && put(obj, key, cJSON_CreateBool(value == "on"));
}

/** @brief Show the saved device, board, screen and time sections.
 * @param config Borrowed public configuration snapshot.
 * @param out Console receiving the selected settings.
 */
void saved_system(cJSON* config, Output& out)
{
    for (const auto* key : {"device", "hardware", "display", "time"}) {
        out.line(key);
        out.json(field(config, key));
    }
}
}  // namespace

/** @brief Show selected public configuration and corresponding service diagnostics.
 * @param section Lowercase argument after show.
 * @param out Console receiving the selected sections.
 * @return False for an unknown argument so another handler may process it.
 */
bool show_settings(const std::string& section, Output& out)
{
    if (section == "config-storage") {
        out.json(Json(config_storage_json(), cJSON_Delete).get());
    } else if (section == "profiles") {
        Json profiles(board_profiles_json(), cJSON_Delete);
        const cJSON* profile = nullptr;
        cJSON_ArrayForEach(profile, profiles.get())
        {
            for (const auto* key : {"boardId", "boardName"}) {
                if (auto* text = cJSON_GetStringValue(field(profile, key))) {
                    out.print(text);
                    out.print("  ");
                }
            }
            out.line();
        }
        if (!kFixedBoardProfileId.empty())
            out.line("Профиль зафиксирован в этой прошивке.");
    } else if (section == "system" || section == "version") {
        Json status(device_status_snapshot_json(), cJSON_Delete);
        for (auto* key : {"product",
                          "device",
                          "firmwareVersion",
                          "uptimeSec",
                          "hardware",
                          "system",
                          "time",
                          "revision"}) {
            out.line(key);
            out.json(field(status.get(), key));
            if (section == "version" && std::strcmp(key, "firmwareVersion") == 0)
                break;
        }
        if (section == "system") {
            saved_system(Json(config_public_json(), cJSON_Delete).get(), out);
            show_settings("config-storage", out);
        }
    } else if (section == "running-config" || section == "display") {
        Json config(config_public_json(), cJSON_Delete);
        out.json(section == "display" ? field(config.get(), "display") : config.get());
    } else if (section == "network" || section == "wifi" || section == "ethernet"
               || section == "hub") {
        Json config(config_public_json(), cJSON_Delete);
        Json status(network_status_json(), cJSON_Delete);
        for (const auto* key : {"wifi", "ethernet", "linux"}) {
            if (section != "network" && std::string_view(section_key(section)) != key)
                continue;
            out.line(key);
            out.line("  Настройки");
            out.json(field(config.get(), key));
            out.line("  Состояние");
            out.json(field(status.get(), key));
        }
    } else {
        return false;
    }
    return true;
}

/** @brief Select the settings backend and optionally save the current configuration there.
 * @param args Command tokens including storage, target and optional save.
 * @param out Console receiving usage, diagnostics or the resulting storage status.
 */
void select_storage(const Args& args, Output& out)
{
    if ((args.size() != 2 && !(args.size() == 3 && args[2] == "save"))
        || (args[1] != "auto" && args[1] != "sd" && args[1] != "nvs")) {
        out.help("storage auto|sd|nvs [save]", "Выбор хранилища, save записывает копию");
        return;
    }
    Json request(cJSON_CreateObject(), cJSON_Delete);
    if (firmware_update_busy() || !request
        || !cJSON_AddStringToObject(request.get(), "target", args[1].c_str())
        || !cJSON_AddBoolToObject(request.get(), "saveCurrent", args.size() == 3)
        || config_storage_select(request.get()) != ESP_OK)
        out.line("Ошибка записи. Проверьте доступность хранилища и статус обновления.");
    show_settings("config-storage", out);
}

/** @brief Cancel pending secret entry and wipe draft passwords before releasing the patch. */
void Settings::reset()
{
    password_target_ = nullptr;
    auto* wifi = field(patch_.get(), "wifi");
    wipe_password(field(wifi, "ap"));
    wipe_password(field(wifi, "sta"));
    wipe_password(field(patch_.get(), "linux"));
    patch_.reset();
    mode_.clear();
}

/** @brief Start a draft for the selected mode using the current public configuration revision.
 * @param section Supported mode selected by the command dispatcher.
 * @param out Console receiving profile and allocation errors.
 * @return True when a patch with the board identity and base revision is ready.
 */
bool Settings::begin(const std::string& section, Output& out)
{
    reset();
    if (section == "ethernet" && !board_profile_active().w5500.present) {
        out.line("В этом профиле нет Ethernet.");
        return false;
    }
    Json config(config_public_json(), cJSON_Delete);
    auto* revision = field(config.get(), "revision");
    if (!cJSON_IsNumber(revision) || !field(config.get(), "hardware")
        || !cJSON_AddNumberToObject(config.get(), "baseRevision", revision->valuedouble)) {
        out.line("Не удалось получить настройки.");
        return false;
    }
    // The fixed-profile validator needs hardware.boardId even for a network edit.
    for (auto* key :
         {"revision", "schemaVersion", "device", "display", "time", "wifi", "ethernet", "linux"}) {
        if (section == "system"
            && (std::strcmp(key, "device") == 0 || std::strcmp(key, "display") == 0
                || std::strcmp(key, "time") == 0))
            continue;
        if (std::string_view(section_key(section)) != key)
            cJSON_DeleteItemFromObjectCaseSensitive(config.get(), key);
    }
    mode_ = section;
    patch_ = std::move(config);
    return true;
}

/** @brief Print commands supported in the active settings mode.
 * @param out Console receiving syntax and descriptions.
 */
void Settings::help(Help& out) const
{
    if (mode_ == "wifi") {
        out.help("enable | disable", "Радиомодуль Wi-Fi");
        out.help("sta|ap enable|disable", "Клиент DHCP или точка доступа");
        out.help("sta|ap ssid <имя>", "Имя сети, пробелы в кавычках");
        out.help("sta|ap password", "Ввести пароль без эха");
        out.help("sta|ap open", "Убрать пароль сети");
        out.help("ap channel <1..11>", "Канал точки доступа");
        out.help("ap ip <IPv4>", "Адрес точки доступа");
        out.help("ap netmask <маска>", "Маска сети точки доступа");
    } else if (mode_ == "ethernet") {
        out.help("enable | disable", "Интерфейс Ethernet");
        out.help("dhcp on|off", "Автоматический адрес");
        out.help("ip|netmask|gateway|dns <IPv4>", "Статические параметры при dhcp off");
    } else if (mode_ == "hub") {
        out.help("host <адрес> | disable", "Локальный MQTT-брокер или отключение");
        out.help("port <1..65535>", "Порт MQTT");
        out.help("username <логин> | no username", "Логин брокера");
        out.help("password | no password", "Сменить или убрать пароль брокера");
    } else {
        out.help("name <имя>", "Имя устройства");
        out.help("timezone <POSIX>", "Часовой пояс, например UTC-3 для Москвы");
        out.help("ntp on|off | ntp server <адрес>", "Синхронизация часов");
        out.help("display room|floor <ID|none>", "Датчики экрана, если поддерживается");
        out.help("board <ID>", "Профиль платы, после apply нужен reboot");
    }
}

/** @brief Print the pending patch using the console's secret redaction.
 * @param out Console receiving the draft.
 */
void Settings::show(Output& out) const
{
    out.json(patch_.get());
}

/** @brief Consume one hidden response and stage a validated Wi-Fi or broker password.
 * @param value Secret line without the line terminator. The caller owns its storage.
 * @param out Console receiving only length or allocation errors.
 * @pre A password prompt is pending.
 */
void Settings::password(const std::string& value, Output& out)
{
    auto* obj = password_target_;
    password_target_ = nullptr;
    if (value.empty() || value.size() > (mode_ == "wifi" ? 63u : 128u)
        || (mode_ == "wifi" && value.size() < 8)) {
        out.line(mode_ == "wifi" ? "Нужно 8–63 байта." : "Нужно 1–128 байт.");
        return;
    }
    if (!put(obj, "password", cJSON_CreateString(value.c_str())))
        out.line("Недостаточно памяти.");
    else
        put(obj, "passwordSet", cJSON_CreateTrue());
}

/** @brief Stage a mode-specific edit or request a separate hidden password line.
 * @param args Nonempty token list including the setting command.
 * @param out Console receiving profile-specific diagnostics.
 * @return True if handled, false for unrecognized syntax or a failed edit.
 */
bool Settings::set(const Args& args, Output& out)
{
    auto* obj = field(patch_.get(), section_key(mode_));
    const auto& cmd = args.front();
    const auto n = args.size();
    const auto& value = args.back();
    const auto text = [&](cJSON* target, const char* key) {
        return put(target, key, cJSON_CreateString(value.c_str()));
    };
    if ((mode_ == "wifi" || mode_ == "ethernet") && n == 1 && (cmd == "enable" || cmd == "disable"))
        return put(obj, "enabled", cJSON_CreateBool(cmd == "enable"));
    if (mode_ == "wifi") {
        if ((cmd != "ap" && cmd != "sta") || n < 2)
            return false;
        obj = field(obj, cmd.c_str());
        if (n == 2 && (value == "enable" || value == "disable"))
            return put(obj, "enabled", cJSON_CreateBool(value == "enable"));
        if (n == 3 && args[1] == "ssid")
            return text(obj, "ssid");
        if (cmd == "ap" && n == 3) {
            if (args[1] == "channel")
                return number(obj, "channel", value, 11);
            if (args[1] == "ip" || args[1] == "netmask")
                return text(obj, args[1].c_str());
        }
    } else if (mode_ == "ethernet" && n == 2) {
        if (cmd == "dhcp")
            return flag(obj, "dhcp", value);
        if (cmd == "ip" || cmd == "netmask" || cmd == "gateway" || cmd == "dns")
            return text(obj, cmd.c_str());
    } else if (mode_ == "hub") {
        if (n == 1 && cmd == "disable")
            return put(obj, "host", cJSON_CreateString(""));
        if (n == 2 && cmd == "no" && value == "username")
            return put(obj, "username", cJSON_CreateString(""));
        if (n == 2 && (cmd == "username" || cmd == "host"))
            return text(obj, cmd.c_str());
        if (n == 2 && cmd == "port")
            return number(obj, "port", value, 65535);
    } else if (mode_ == "system") {
        auto* time = field(patch_.get(), "time");
        if (n == 2 && cmd == "name")
            return text(field(patch_.get(), "device"), "name");
        if (n == 2 && cmd == "timezone")
            return text(time, "timezone");
        if (n == 2 && cmd == "ntp")
            return flag(time, "ntpEnabled", value);
        if (n == 3 && cmd == "ntp" && args[1] == "server")
            return text(time, "ntpServer");
        if (n == 2 && cmd == "board") {
            if (!kFixedBoardProfileId.empty()) {
                out.line("Профиль зафиксирован в этой прошивке.");
                return true;
            }
            return board_profile_find(value) && text(field(patch_.get(), "hardware"), "boardId");
        }
        if (n == 3 && cmd == "display" && (args[1] == "room" || args[1] == "floor")) {
            const auto& board = board_profile_active();
            if (board.displayUi != BoardDisplayUi::MeteoDashboard) {
                out.line("Этот профиль не поддерживает выбор датчиков экрана.");
                return true;
            }
            auto* display = field(patch_.get(), "display");
            auto* profile = field(display, board.id);
            if (!profile)
                profile = cJSON_AddObjectToObject(display, board.id);
            return put(profile,
                       args[1] == "room" ? "roomSensorId" : "floorSensorId",
                       cJSON_CreateString(value == "none" ? "" : value.c_str()));
        }
    }
    if ((mode_ == "wifi" && n == 2 && value == "password")
        || (mode_ == "hub" && n == 1 && cmd == "password")) {
        password_target_ = obj;
        return obj != nullptr;
    }
    if ((mode_ == "wifi" && n == 2 && value == "open")
        || (mode_ == "hub" && n == 2 && cmd == "no" && value == "password")) {
        return put(obj, "password", cJSON_CreateString(""))
               && put(obj, "passwordSet", cJSON_CreateFalse());
    }
    return false;
}

/** @brief Validate and persist the draft, then schedule affected runtime services.
 * @param out Console receiving validation, storage or restart diagnostics.
 * @return True on a confirmed configuration commit. The caller manages draft lifetime.
 */
bool Settings::apply(Output& out)
{
    std::string error;
    bool network = false;
    ConfigCommit commit;
    if (firmware_update_busy()) {
        out.line("Дождитесь завершения обновления прошивки.");
        return false;
    }
    if (config_update(patch_.get(), error, network, &commit) != ESP_OK) {
        out.line(error.empty() ? "Ошибка сохранения настроек." : error);
        return false;
    }
    if (commit.rebootRequired)
        out.line("Для активации профиля выполните reboot.");
    if (mode_ == "system")
        time_service_schedule_apply();
    if (network)
        network_schedule_apply();
    return true;
}
}  // namespace fcplcn::cli
