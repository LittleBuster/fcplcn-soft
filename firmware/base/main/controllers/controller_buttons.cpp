/**
 * @file controller_buttons.cpp
 * @brief Standalone input debounce, local toggles and ephemeral remote button presses.
 */
#include "controllers/controller_internal.h"

#include <cctype>
#include <deque>
#include <optional>

namespace fcplcn::controllers::detail {
namespace {

constexpr std::array kTargetKinds{ControllerKind::Lights,
                                  ControllerKind::Sockets,
                                  ControllerKind::Thermostats,
                                  ControllerKind::Tanks,
                                  ControllerKind::Irrigation};
constexpr std::size_t kMaxCatalogueEntries = 64;
constexpr std::size_t kMaxCatalogueBytes = 32 * 1024;
constexpr std::size_t kMaxPresses = kSocketMaxItems;
constexpr std::int64_t kPressLifetimeUs = 1'000'000;
constexpr std::int64_t kCatalogueLifetimeUs = 45'000'000;

struct Target {
    std::string deviceId, name, itemId, itemName;
    ControllerKind kind;
};

struct Press {
    std::int64_t atUs;
    std::uint32_t sequence;
    std::string buttonId, deviceId, itemId;
    ControllerKind kind;
};

// All delivery state, like the debounce cache, is protected by controller_mutex.
std::vector<Target> remoteTargets;
std::deque<Press> pendingPresses;
bool mqttConnected = false;
std::uint32_t catalogueSequence = 0;
std::uint32_t pressSequence = 0;
std::int64_t catalogueReceivedUs = 0;

bool number(const cJSON* value, std::uint32_t& out)
{
    if (!cJSON_IsNumber(value) || !std::isfinite(value->valuedouble) || value->valuedouble < 1
        || value->valuedouble > UINT32_MAX || std::floor(value->valuedouble) != value->valuedouble)
        return false;
    out = static_cast<std::uint32_t>(value->valuedouble);
    return true;
}

bool parse_kind(std::string_view text, ControllerKind& kind)
{
    for (const auto candidate : kTargetKinds)
        if (text == controller_id(candidate)) {
            kind = candidate;
            return true;
        }
    return false;
}

bool add_target(cJSON* targets, const Target& target)
{
    Json row(cJSON_CreateObject(), cJSON_Delete);
    if (!row || !cJSON_AddStringToObject(row.get(), "deviceId", target.deviceId.c_str())
        || !cJSON_AddStringToObject(row.get(), "name", target.name.c_str())
        || !cJSON_AddStringToObject(row.get(), "kind", controller_id(target.kind))
        || !cJSON_AddStringToObject(row.get(), "itemId", target.itemId.c_str())
        || !cJSON_AddStringToObject(row.get(), "itemName", target.itemName.c_str())
        || !cJSON_AddItemToArray(targets, row.get()))
        return false;
    row.release();
    return true;
}

ControllerResult apply_target(ControllerKind kind,
                              std::string_view id,
                              std::optional<bool> expected,
                              bool value,
                              std::int64_t deadline,
                              std::string& error)
{
    if (deadline_expired(deadline))
        return expired(error);
    const auto& target = configurations[index(kind)];
    if (!target.enabled) {
        error = "Целевой контроллер выключен";
        return SocketResult::Disabled;
    }
    if (target.boardId != board_profile_active().id)
        return unavailable(error, "Целевой контроллер недоступен");
    for (std::size_t i = 0; i < target.items.size(); ++i) {
        const auto& item = target.items[i];
        if (item.id != id)
            continue;
        const bool current = kind == ControllerKind::Lights || kind == ControllerKind::Sockets
                                 ? item.state
                                 : item.enabled;
        if (expected && *expected != current) {
            error = "Состояние изменилось до выполнения команды кнопки";
            return SocketResult::Conflict;
        }
        const bool desired = expected ? value : !current;
        switch (kind) {
            case ControllerKind::Lights:
            case ControllerKind::Sockets:
                return set_state_locked(kind, i, desired, error, deadline);
            case ControllerKind::Thermostats:
                return set_thermostat_enabled_locked(i, desired, error, deadline);
            case ControllerKind::Tanks:
                return set_tank_enabled_locked(i, desired, error, deadline);
            case ControllerKind::Irrigation:
                return set_irrigation_enabled_locked(i, desired, error, deadline);
            default:
                break;
        }
    }
    error = "Назначенное устройство удалено";
    return SocketResult::NotFound;
}

void discard_expired_presses(std::int64_t now)
{
    while (!pendingPresses.empty() && now - pendingPresses.front().atUs >= kPressLifetimeUs)
        pendingPresses.pop_front();
}

void queue_remote(const Item& button, Runtime& runtime)
{
    if (!mqttConnected) {
        runtime.error = "Хаб недоступен";
        return;
    }
    const auto now = esp_timer_get_time();
    discard_expired_presses(now);
    if (pendingPresses.size() == kMaxPresses || pressSequence == UINT32_MAX) {
        runtime.error = "Удалённое нажатие не отправлено";
        return;
    }
    pendingPresses.push_back({now,
                              ++pressSequence,
                              button.id,
                              button.targetDeviceId,
                              button.targetItemId,
                              button.targetKind});
    runtime.error.clear();
}

}  // namespace

bool buttons_target_kind(ControllerKind kind)
{
    return std::find(kTargetKinds.begin(), kTargetKinds.end(), kind) != kTargetKinds.end();
}

bool has_buttons_settings(const Configuration& config)
{
    // Preserve the local optimistic revision even after the last row is removed.
    return config.enabled || !config.items.empty() || config.revision > 1;
}

bool parse_buttons_item(const cJSON* json, Item& item)
{
    std::string kind;
    return settings_json_fields(
               json, {"id", "name", "inputId", "targetDeviceId", "targetKind", "targetItemId"})
           && text_field(json, "id", item.id, kSocketMaxIdBytes)
           && text_field(json, "name", item.name, kSocketMaxNameBytes)
           && text_field(json, "inputId", item.inputId, 32)
           && text_field(json, "targetDeviceId", item.targetDeviceId, kRemoteDeviceIdBytes)
           && text_field(json, "targetItemId", item.targetItemId, kSocketMaxIdBytes)
           && text_field(json, "targetKind", kind, 16) && parse_kind(kind, item.targetKind);
}

cJSON* buttons_item_json(const Item& item)
{
    Json row(cJSON_CreateObject(), cJSON_Delete);
    if (!row || !cJSON_AddStringToObject(row.get(), "id", item.id.c_str())
        || !cJSON_AddStringToObject(row.get(), "name", item.name.c_str())
        || !cJSON_AddStringToObject(row.get(), "inputId", item.inputId.c_str())
        || !cJSON_AddStringToObject(row.get(), "targetDeviceId", item.targetDeviceId.c_str())
        || !cJSON_AddStringToObject(row.get(), "targetKind", controller_id(item.targetKind))
        || !cJSON_AddStringToObject(row.get(), "targetItemId", item.targetItemId.c_str()))
        return nullptr;
    return row.release();
}

ControllerResult update_buttons_locked(const cJSON* request, std::string& error)
{
    const auto module = index(ControllerKind::Buttons);
    const auto& before = configurations[module];
    auto next = configurations;
    auto& candidate = next[module];
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    std::uint32_t revision;
    if (!settings_json_fields(request, {"baseRevision", "enabled", "items"})
        || !number(cJSON_GetObjectItemCaseSensitive(request, "baseRevision"), revision)
        || !cJSON_IsBool(enabled) || !cJSON_IsArray(items)
        || cJSON_GetArraySize(items) > static_cast<int>(kSocketMaxItems)) {
        error = "Укажите версию, режим и не более 16 кнопок";
        return SocketResult::InvalidInput;
    }
    if (revision != before.revision) {
        error = "Настройки кнопок изменились. Обновите страницу";
        return SocketResult::Conflict;
    }
    candidate = {};
    candidate.revision = revision;
    candidate.enabled = cJSON_IsTrue(enabled);
    candidate.boardId = board_profile_active().id;
    const cJSON* row;
    cJSON_ArrayForEach(row, items)
    {
        Item item;
        if (!parse_buttons_item(row, item)) {
            error = "Некорректная настройка кнопки";
            return SocketResult::InvalidInput;
        }
        candidate.items.push_back(std::move(item));
    }
    if (!valid_configuration(candidate, true, ControllerKind::Buttons)) {
        error = "Проверьте имя, цифровой вход и назначение кнопки";
        return SocketResult::InvalidInput;
    }
    if (resource_conflict(next, true)) {
        error = "Цифровой вход уже занят другим элементом";
        return SocketResult::Conflict;
    }
    if (same_configuration(before, candidate)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (revision == UINT32_MAX) {
        error = "Исчерпан счётчик настроек кнопок";
        return SocketResult::Conflict;
    }
    ++candidate.revision;
    if (save(next) != ESP_OK) {
        error = "Не удалось сохранить настройки кнопок";
        return SocketResult::StorageError;
    }
    std::vector<Runtime> nextRuntime(candidate.items.size());
    if (before.enabled && candidate.enabled)
        for (std::size_t i = 0; i < candidate.items.size(); ++i)
            for (std::size_t j = 0; j < before.items.size(); ++j)
                if (same_binding(candidate.items[i], before.items[j])) {
                    nextRuntime[i] = runtimes[module][j];
                    break;
                }
    configurations = std::move(next);
    runtimes[module] = std::move(nextRuntime);
    pendingPresses.clear();
    error.clear();
    return SocketResult::Ok;
}

void buttons_step_locked()
{
    const auto module = index(ControllerKind::Buttons);
    const auto& config = configurations[module];
    if (!config.enabled || config.boardId != board_profile_active().id)
        return;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& button = config.items[i];
        auto& runtime = runtimes[module][i];
        HardwareIoChannelState input;
        if (claim_count(configurations, ResourceKind::Input, button.inputId) != 1
            || hardware_io_read_input(button.inputId, input) != ESP_OK || !input.valid
            || !input.fresh) {
            runtime.baseline = false;
            continue;
        }
        if (!button_press(runtime, input, button.inputId))
            continue;
        if (button.targetDeviceId.empty())
            apply_target(
                button.targetKind, button.targetItemId, std::nullopt, false, 0, runtime.error);
        else
            queue_remote(button, runtime);
    }
}

cJSON* buttons_status_locked(bool withTargets)
{
    const auto module = index(ControllerKind::Buttons);
    const auto& config = configurations[module];
    const auto& board = board_profile_active();
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    auto* inputs = ports ? cJSON_AddArrayToObject(ports, "inputs") : nullptr;
    if (!items || !inputs)
        return nullptr;
    for (std::size_t i = 0; i < board.inputCount; ++i) {
        Json id(cJSON_CreateString(board.inputs[i].name), cJSON_Delete);
        if (!id || !cJSON_AddItemToArray(inputs, id.get()))
            return nullptr;
        id.release();
    }
    if (withTargets) {
        auto* targets = cJSON_AddArrayToObject(root.get(), "targets");
        if (!targets)
            return nullptr;
        for (const auto kind : kTargetKinds)
            for (const auto& item : configurations[index(kind)].items)
                if (!add_target(targets, {"", "Этот ПЛК", item.id, item.name, kind}))
                    return nullptr;
        if (esp_timer_get_time() - catalogueReceivedUs < kCatalogueLifetimeUs)
            for (const auto& target : remoteTargets)
                if (!add_target(targets, target))
                    return nullptr;
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& button = config.items[i];
        HardwareIoChannelState value;
        const bool available = config.boardId == board.id
                               && hardware_io_read_input(button.inputId, value) == ESP_OK
                               && value.valid && value.fresh;
        Json row(buttons_item_json(button), cJSON_Delete);
        if (!row || !cJSON_AddBoolToObject(row.get(), "available", available)
            || !(available
                     ? cJSON_AddBoolToObject(
                           row.get(), "pressed", input_contact_closed(button.inputId, value.level))
                     : cJSON_AddNullToObject(row.get(), "pressed"))
            || !cJSON_AddStringToObject(row.get(), "error", runtimes[module][i].error.c_str())
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return root.release();
}

void reset_buttons_delivery()
{
    mqttConnected = false;
    remoteTargets.clear();
    pendingPresses.clear();
    catalogueSequence = 0;
    catalogueReceivedUs = 0;
    pressSequence = 0;
}

}  // namespace fcplcn::controllers::detail

using namespace fcplcn::controllers::detail;

void controller_buttons_mqtt_connection(bool connected)
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    mqttConnected = connected;
    pendingPresses.clear();
    remoteTargets.clear();
    catalogueSequence = 0;
    catalogueReceivedUs = 0;
}

cJSON* controller_buttons_take_press(std::string_view bootId)
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!mqttConnected || settings_restore_pending()) {
        pendingPresses.clear();
        return nullptr;
    }
    discard_expired_presses(esp_timer_get_time());
    if (pendingPresses.empty() || bootId.empty() || bootId.size() > 128)
        return nullptr;
    const auto press = std::move(pendingPresses.front());
    pendingPresses.pop_front();
    const std::string boot(bootId);
    Json event(cJSON_CreateObject(), cJSON_Delete);
    if (!event || !cJSON_AddStringToObject(event.get(), "bootId", boot.c_str())
        || !cJSON_AddNumberToObject(event.get(), "sequence", press.sequence)
        || !cJSON_AddNumberToObject(event.get(), "uptimeMs", static_cast<double>(press.atUs / 1000))
        || !cJSON_AddStringToObject(event.get(), "id", press.buttonId.c_str())
        || !cJSON_AddStringToObject(event.get(), "targetDeviceId", press.deviceId.c_str())
        || !cJSON_AddStringToObject(event.get(), "targetKind", controller_id(press.kind))
        || !cJSON_AddStringToObject(event.get(), "targetItemId", press.itemId.c_str()))
        return nullptr;
    return event.release();
}

bool controller_buttons_receive_catalogue(std::string_view payload,
                                          bool retained,
                                          std::string_view bootId,
                                          std::uint32_t expectedSequence)
{
    if (retained || bootId.empty() || payload.empty() || payload.size() > kMaxCatalogueBytes
        || !supported_json_text(payload))
        return false;
    const char* end = nullptr;
    Json document(cJSON_ParseWithLengthOpts(payload.data(), payload.size(), &end, false),
                  cJSON_Delete);
    if (!document || !settings_json_fields(document.get(), {"bootId", "sequence", "targets"}))
        return false;
    if (!std::all_of(end, payload.data() + payload.size(), [](unsigned char c) {
            return std::isspace(c);
        }))
        return false;
    std::string boot;
    std::uint32_t sequence;
    const auto* targets = cJSON_GetObjectItemCaseSensitive(document.get(), "targets");
    if (!text_field(document.get(), "bootId", boot, 128) || boot != bootId
        || !number(cJSON_GetObjectItemCaseSensitive(document.get(), "sequence"), sequence)
        || sequence != expectedSequence || !cJSON_IsArray(targets)
        || cJSON_GetArraySize(targets) > static_cast<int>(kMaxCatalogueEntries))
        return false;
    std::vector<Target> next;
    const cJSON* row;
    cJSON_ArrayForEach(row, targets)
    {
        Target item;
        std::string kind;
        if (!settings_json_fields(row, {"deviceId", "name", "kind", "itemId", "itemName"})
            || !text_field(row, "deviceId", item.deviceId, kRemoteDeviceIdBytes)
            || !remote_device_id(item.deviceId)
            || !text_field(row, "name", item.name, kSocketMaxNameBytes) || !valid_name(item.name)
            || !text_field(row, "kind", kind, 16) || !parse_kind(kind, item.kind)
            || !text_field(row, "itemId", item.itemId, kSocketMaxIdBytes) || !valid_id(item.itemId)
            || !text_field(row, "itemName", item.itemName, kSocketMaxNameBytes)
            || !valid_name(item.itemName)
            || std::any_of(next.begin(), next.end(), [&](const Target& previous) {
                   return previous.deviceId == item.deviceId && previous.kind == item.kind
                          && previous.itemId == item.itemId;
               }))
            return false;
        next.push_back(std::move(item));
    }
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!mqttConnected || sequence <= catalogueSequence)
        return false;
    catalogueSequence = sequence;
    catalogueReceivedUs = esp_timer_get_time();
    remoteTargets = std::move(next);
    return true;
}

ControllerResult controller_button_set_target_until(ControllerKind kind,
                                                    std::string_view itemId,
                                                    bool expected,
                                                    bool value,
                                                    std::int64_t expiresAtUptimeMs,
                                                    std::string& error)
{
    if (!buttons_target_kind(kind) || !valid_id(itemId) || expected == value) {
        error = "Некорректное действие кнопки";
        return SocketResult::InvalidInput;
    }
    if (expiresAtUptimeMs <= 0 || expiresAtUptimeMs > INT64_MAX / 1000)
        return expired(error);
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Автономные контроллеры недоступны");
    return apply_target(kind, itemId, expected, value, expiresAtUptimeMs * 1000, error);
}
