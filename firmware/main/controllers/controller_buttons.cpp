/**
 * @file controller_buttons.cpp
 * @brief Standalone input debounce, local toggles and ephemeral remote button presses.
 */
#include "controllers/controller_internal.h"
#include "controller_status_views.h"
#include "platform/plc_log.h"
#include "util/json_parse.h"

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

/**
 * @brief Read an integer in the nonzero uint32 range from JSON.
 * @param[in] value Borrowed JSON node, which may be null.
 * @param[out] out Decoded integer on success.
 * @return True when the node contains a finite integer from 1 through UINT32_MAX.
 */
bool number(const cJSON* value, std::uint32_t& out)
{
    if (!cJSON_IsNumber(value) || !std::isfinite(value->valuedouble) || value->valuedouble < 1
        || value->valuedouble > UINT32_MAX || std::floor(value->valuedouble) != value->valuedouble)
        return false;
    out = static_cast<std::uint32_t>(value->valuedouble);
    return true;
}

/**
 * @brief Decode the identifier of a module that a button can control.
 * @param[in] text Module identifier from a binding or target catalogue entry.
 * @param[out] kind Matching module on success.
 * @return True if the identifier matches a supported target module.
 */
bool parse_kind(std::string_view text, ControllerKind& kind)
{
    for (const auto candidate : kTargetKinds)
        if (text == controller_id(candidate)) {
            kind = candidate;
            return true;
        }
    return false;
}

/**
 * @brief Decode the fixed actions of an RS-485 button binding.
 * @param[in] action Action identifier from the binding.
 * @return The corresponding action, or std::nullopt for an unknown identifier.
 */
std::optional<ModbusMeteoControlAction> parse_rs485_action(std::string_view action)
{
    using Action = ModbusMeteoControlAction;
    if (action == "on")
        return Action::On;
    if (action == "off")
        return Action::Off;
    return action == "toggle" ? std::optional{Action::Toggle} : std::nullopt;
}

/**
 * @brief Find the runtime entry still owning an in-flight RS-485 ticket.
 * @param[in] ticket Worker operation identifier. Zero means no operation.
 * @return Borrowed runtime entry, or nullptr if the ticket no longer has an owner.
 * @pre Hold controller_mutex while looking up and using the entry.
 */
Runtime* rs485_ticket_locked(std::uint32_t ticket)
{
    const auto module = index(ControllerKind::Buttons);
    auto& rows = runtimes[module];
    if (ticket == 0 || !initialized || !configurations[module].enabled)
        return nullptr;
    const auto row = std::find_if(rows.begin(), rows.end(), [ticket](const Runtime& value) {
        return value.buttonRs485Ticket == ticket;
    });
    return row == rows.end() ? nullptr : &*row;
}

/**
 * @brief Append a target descriptor to a JSON array.
 * @param[in,out] targets Borrowed array that takes ownership of the appended object.
 * @param[in] target Device and item metadata copied into the object.
 * @return True after appending the complete object, or false on allocation or insertion failure.
 */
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

/**
 * @brief Toggle a local target or apply an explicit state after checking its expected state.
 * @param[in] kind Target module.
 * @param[in] id Identifier of the item within that module.
 * @param[in] expected Required current state for an explicit command. Omit to toggle.
 * @param[in] value Requested state for an explicit command.
 * @param[in] deadline Absolute monotonic deadline in microseconds, or zero to omit a deadline.
 * @param[out] error Diagnostic for a rejected or failed operation.
 * @return Result from the target controller or a rejection before dispatch.
 * @pre Hold controller_mutex and a settings mutation guard.
 */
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

/**
 * @brief Remove queued presses that have reached their delivery deadline.
 * @param[in] now Current monotonic uptime in microseconds.
 * @pre Hold controller_mutex.
 */
void discard_expired_presses(std::int64_t now)
{
    while (!pendingPresses.empty() && now - pendingPresses.front().atUs >= kPressLifetimeUs) {
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "buttons",
                           "Кнопка %s: истёк срок отправки нажатия хабу",
                           pendingPresses.front().buttonId.c_str());
        pendingPresses.pop_front();
    }
}

/**
 * @brief Queue one debounced press for delivery to the hub on the current MQTT connection.
 * @param[in] button Binding and target identifiers copied into the queue.
 * @param[in,out] runtime Button diagnostic, cleared on successful admission.
 * @pre Hold controller_mutex.
 */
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

/**
 * @brief Hand one debounced local button press to the bounded RS-485 worker.
 * @param[in] binding Address, channel and action to queue.
 * @param[in,out] runtime Button status holding the current ticket and diagnostic.
 * @pre Hold controller_mutex.
 * @note A button with a ticket already in flight keeps that operation.
 */
void queue_rs485(const ButtonRs485& binding, Runtime& runtime)
{
    if (runtime.buttonRs485Ticket != 0)
        return;
    if (configurations[index(ControllerKind::Meteo)].rs485Server.enabled) {
        runtime.error = "Переключите RS-485 в режим CLIENT";
        return;
    }
    runtime.buttonRs485Ticket =
        modbus_meteo_queue_control(binding.address, binding.channel, binding.action);
    if (runtime.buttonRs485Ticket == 0)
        runtime.error = "Команда RS-485 не отправлена";
    else
        runtime.error.clear();
}

constexpr std::uint8_t kIllegalCoilAddress = 2;
constexpr std::uint8_t kCoilFailure = 4;
constexpr std::uint8_t kCoilBusy = 6;
constexpr std::uint8_t kIgnoreCoil = 0xff;

struct CoilTarget {
    ControllerKind kind;
    std::size_t row;
};

/**
 * @brief Check the worker's server snapshot against the active settings.
 * @param[in] expected Worker snapshot used for the current request.
 * @return True if the active board's initialized Modbus server is enabled with this mapping.
 * @pre Hold controller_mutex.
 */
bool current_coil_server_locked(const ModbusMeteoServerConfig& expected)
{
    const auto& config = configurations[index(ControllerKind::Meteo)];
    return initialized && config.boardId == board_profile_active().id && config.rs485Server.enabled
           && config.rs485Server == expected;
}

/**
 * @brief Resolve a coil offset through the explicit map and the current named objects.
 * @param[in] server Verified server configuration containing the coil bindings.
 * @param[in] offset Zero-based Modbus coil offset.
 * @return Target module and item index, or std::nullopt if the binding or item is absent.
 * @pre Hold controller_mutex while resolving and using the index.
 */
std::optional<CoilTarget> resolve_coil_locked(const ModbusMeteoServerConfig& server,
                                              std::uint16_t offset)
{
    const auto binding =
        std::find_if(server.controls.begin(), server.controls.end(), [offset](const auto& channel) {
            return channel.channel == static_cast<unsigned>(offset) + 1U;
        });
    if (binding == server.controls.end())
        return std::nullopt;
    const auto kind = modbus_control_kind(binding->kind);
    if (!kind)
        return std::nullopt;
    const auto& rows = configurations[index(*kind)].items;
    const auto row = std::find_if(rows.begin(), rows.end(), [&](const Item& item) {
        return item.id == binding->itemId;
    });
    return row == rows.end()
               ? std::nullopt
               : std::optional{CoilTarget{*kind, static_cast<std::size_t>(row - rows.begin())}};
}

/**
 * @brief Identify switch objects whose coil represents physical relay feedback.
 * @param[in] kind Target module for the coil.
 * @return True for lights and sockets.
 */
bool coil_uses_relay_state(ControllerKind kind)
{
    return kind == ControllerKind::Lights || kind == ControllerKind::Sockets;
}

}  // namespace

/**
 * @brief Test whether the module can be used as a button target.
 * @param[in] kind Candidate target module.
 * @return True for a module in the supported target set.
 */
bool buttons_target_kind(ControllerKind kind)
{
    return std::find(kTargetKinds.begin(), kTargetKinds.end(), kind) != kTargetKinds.end();
}

/**
 * @brief Determine whether the button module needs a persisted settings section.
 * @param[in] config Button configuration to inspect.
 * @return True if the module is enabled, has bindings, or has advanced its revision.
 */
bool has_buttons_settings(const Configuration& config)
{
    // Preserve the local optimistic revision even after the last row is removed.
    return config.enabled || !config.items.empty() || config.revision > 1;
}

/**
 * @brief Detect a controller record requiring the RS-485 actuation extension.
 * @param configs Complete controller settings on one board.
 * @return True when a direct RS-485 button or server coil exists.
 */
bool has_rs485_control_settings(const Configurations& configs)
{
    const auto& buttons = configs[index(ControllerKind::Buttons)].items;
    return !configs[index(ControllerKind::Meteo)].rs485Server.controls.empty()
           || std::any_of(buttons.begin(), buttons.end(), [](const Item& item) {
                  return item.buttonRs485.has_value();
              });
}

/**
 * @brief Decode one button row and its named target or direct RS-485 binding.
 * @param[in] json Borrowed JSON object containing the row.
 * @param[out] item Decoded binding, which may be partially filled on failure.
 * @return True if the row has the expected fields and any RS-485 values are in range.
 * @note Resource claims and references are validated against the configuration separately.
 */
bool parse_buttons_item(const cJSON* json, Item& item)
{
    if (!text_field(json, "id", item.id, kSocketMaxIdBytes)
        || !text_field(json, "name", item.name, kSocketMaxNameBytes)
        || !text_field(json, "inputId", item.inputId, 32))
        return false;
    if (const auto* binding = cJSON_GetObjectItemCaseSensitive(json, "rs485")) {
        std::string action;
        std::uint32_t address, channel;
        if (!settings_json_fields(json, {"id", "name", "inputId", "rs485"})
            || !settings_json_fields(binding, {"address", "channel", "action"})
            || !number(cJSON_GetObjectItemCaseSensitive(binding, "address"), address)
            || address > 247
            || !number(cJSON_GetObjectItemCaseSensitive(binding, "channel"), channel)
            || channel > kModbusMeteoServerChannels || !text_field(binding, "action", action, 6))
            return false;
        const auto selected = parse_rs485_action(action);
        if (!selected)
            return false;
        item.buttonRs485 = ButtonRs485{
            static_cast<std::uint8_t>(address), static_cast<std::uint8_t>(channel), *selected};
        return true;
    }
    std::string kind;
    return settings_json_fields(
               json, {"id", "name", "inputId", "targetDeviceId", "targetKind", "targetItemId"})
           && text_field(json, "targetDeviceId", item.targetDeviceId, kRemoteDeviceIdBytes)
           && text_field(json, "targetItemId", item.targetItemId, kSocketMaxIdBytes)
           && text_field(json, "targetKind", kind, 16) && parse_kind(kind, item.targetKind);
}

/**
 * @brief Serialize one button binding without runtime status.
 * @param[in] item Button settings copied into the JSON object.
 * @return Caller-owned object for cJSON_Delete(), or nullptr on allocation failure.
 */
cJSON* buttons_item_json(const Item& item)
{
    Json row(cJSON_CreateObject(), cJSON_Delete);
    if (!row || !cJSON_AddStringToObject(row.get(), "id", item.id.c_str())
        || !cJSON_AddStringToObject(row.get(), "name", item.name.c_str())
        || !cJSON_AddStringToObject(row.get(), "inputId", item.inputId.c_str()))
        return nullptr;
    if (item.buttonRs485) {
        using Action = ModbusMeteoControlAction;
        const auto& binding = *item.buttonRs485;
        const auto* action = binding.action == Action::On    ? "on"
                             : binding.action == Action::Off ? "off"
                                                             : "toggle";
        auto* rs485 = cJSON_AddObjectToObject(row.get(), "rs485");
        if (!rs485 || !cJSON_AddNumberToObject(rs485, "address", binding.address)
            || !cJSON_AddNumberToObject(rs485, "channel", binding.channel)
            || !cJSON_AddStringToObject(rs485, "action", action))
            return nullptr;
    } else if (!cJSON_AddStringToObject(row.get(), "targetDeviceId", item.targetDeviceId.c_str())
               || !cJSON_AddStringToObject(row.get(), "targetKind", controller_id(item.targetKind))
               || !cJSON_AddStringToObject(row.get(), "targetItemId", item.targetItemId.c_str())) {
        return nullptr;
    }
    return row.release();
}

/**
 * @brief Validate and persist a complete revision-checked button configuration.
 * @param[in] request Borrowed JSON with baseRevision, enabled and items.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in,out] lock Held controller state lock, released briefly during persistence.
 * @return Configuration result. Changed settings are published only after a successful save.
 * @pre Hold controller_mutex and a settings mutation guard.
 */
ControllerResult
update_buttons_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock)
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
    if (save(next, &lock) != ESP_OK) {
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
    for (auto& runtime : nextRuntime)
        runtime.buttonRs485Ticket = 0;
    configurations = std::move(next);
    runtimes[module] = std::move(nextRuntime);
    pendingPresses.clear();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Process debounced presses from fresh, exclusively assigned inputs.
 * @details Apply local actions immediately or queue delivery to the hub or RS-485 worker.
 * @pre Hold controller_mutex and a settings mutation guard.
 */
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
        const char* confirmed = nullptr;
        const char* failure = nullptr;
        if (button.buttonRs485) {
            const bool busy = runtime.buttonRs485Ticket != 0;
            queue_rs485(*button.buttonRs485, runtime);
            confirmed = "команда поставлена в очередь RS-485";
            if (busy)
                failure = "предыдущая команда RS-485 ещё выполняется";
        } else if (button.targetDeviceId.empty()) {
            const auto result = apply_target(
                button.targetKind, button.targetItemId, std::nullopt, false, 0, runtime.error);
            confirmed = "локальная команда подтверждена";
            if (result != SocketResult::Ok && runtime.error.empty())
                failure = "локальная команда не подтверждена";
        } else {
            queue_remote(button, runtime);
            confirmed = "нажатие поставлено в очередь отправки хабу";
        }
        if (!failure && !runtime.error.empty())
            failure = runtime.error.c_str();
        // A target command can replace the whole configuration bundle.
        const auto& confirmedButton = config.items[i];
        fcplcn::log::write(failure ? fcplcn::log::Level::Warning : fcplcn::log::Level::Info,
                           "buttons",
                           "«%s» (%s, вход %s): нажата, %s",
                           confirmedButton.name.c_str(),
                           confirmedButton.id.c_str(),
                           confirmedButton.inputId.c_str(),
                           failure ? failure : confirmed);
    }
}

/**
 * @brief Read one freshly confirmed button contact.
 * @param config Owning buttons module.
 * @param row Valid configuration row index.
 * @return The logical press state, or an empty result without fresh hardware feedback.
 * @pre Hold controller_mutex.
 */
std::optional<bool> button_pressed_locked(const Configuration& config, std::size_t row)
{
    const auto& button = config.items[row];
    HardwareIoChannelState value;
    if (config.boardId != board_profile_active().id
        || hardware_io_read_input(button.inputId, value) != ESP_OK || !value.valid || !value.fresh)
        return std::nullopt;
    return input_contact_closed(button.inputId, value.level);
}

/**
 * @brief Build a coherent snapshot of button bindings, inputs and runtime diagnostics.
 * @param[in] withTargets Include local targets and the remote catalogue while it is fresh.
 * @return Caller-owned object for cJSON_Delete(), or nullptr on allocation failure.
 * @pre Hold controller_mutex.
 */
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
    if (!items || !inputs
        || (board.rs485 && board.rs485->driverImplemented
            && (!cJSON_AddBoolToObject(ports, "rs485Control", true)
                || !cJSON_AddBoolToObject(
                    ports,
                    "rs485Client",
                    !configurations[index(ControllerKind::Meteo)].rs485Server.enabled))))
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
        const auto pressed = button_pressed_locked(config, i);
        Json row(buttons_item_json(button), cJSON_Delete);
        if (!row || !cJSON_AddBoolToObject(row.get(), "available", pressed.has_value())
            || !add_optional_bool(row.get(), "pressed", pressed)
            || !cJSON_AddStringToObject(row.get(), "error", runtimes[module][i].error.c_str())
            || (button.buttonRs485
                && !cJSON_AddBoolToObject(
                    row.get(), "rs485Pending", runtimes[module][i].buttonRs485Ticket != 0))
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return root.release();
}

/**
 * @brief Clear delivery queues, catalogue and counters for a fresh controller runtime.
 * @pre Hold controller_mutex.
 */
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

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Verify that a queued RS-485 button command still belongs to the applied configuration.
 * @param ticket Worker operation identifier.
 * @return True when the current local button still owns the job.
 * @endcond
 */
bool modbus_meteo_control_current(std::uint32_t ticket)
{
    std::lock_guard lock(controller_mutex);
    return !settings_restore_pending() && worker_error == ESP_OK
           && !configurations[index(ControllerKind::Meteo)].rs485Server.enabled
           && rs485_ticket_locked(ticket);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Publish the completion of a current RS-485 button command into the local card status.
 * @param ticket Worker operation identifier.
 * @param error Diagnostic from the completed command, empty on confirmed success.
 * @endcond
 */
void modbus_meteo_control_completed(std::uint32_t ticket, std::string_view error)
{
    std::lock_guard lock(controller_mutex);
    if (auto* runtime = rs485_ticket_locked(ticket)) {
        const auto module = index(ControllerKind::Buttons);
        const auto& item = configurations[module].items[runtime - runtimes[module].data()];
        runtime->buttonRs485Ticket = 0;
        runtime->error = error;
        fcplcn::log::write(error.empty() ? fcplcn::log::Level::Info : fcplcn::log::Level::Warning,
                           "buttons",
                           "«%s» (%s): RS-485 — %s",
                           item.name.c_str(),
                           item.id.c_str(),
                           error.empty() ? "команда подтверждена" : runtime->error.c_str());
    }
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read named control coils using the current relay feedback or operative permission.
 * @param server Worker snapshot for this single request.
 * @param first Zero-based coil offset.
 * @param packed Destination for LSB-first coil bits.
 * @param count Number of consecutive coils to read.
 * @return Zero for success, a Modbus exception, or 0xff for a stale snapshot.
 * @endcond
 */
std::uint8_t modbus_meteo_server_read_coils(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint8_t* packed,
                                            std::size_t count)
{
    std::lock_guard lock(controller_mutex);
    if (!current_coil_server_locked(server))
        return kIgnoreCoil;
    if (settings_restore_pending())
        return kCoilBusy;
    if (worker_error != ESP_OK || !service_error.empty())
        return kCoilFailure;
    if (!packed || count == 0 || count > kModbusMeteoServerChannels
        || first + count > kModbusMeteoServerChannels)
        return kIllegalCoilAddress;
    std::fill_n(packed, (count + 7) / 8, 0);
    for (std::size_t i = 0; i < count; ++i) {
        const auto target = resolve_coil_locked(server, first + i);
        if (!target)
            return kIllegalCoilAddress;
        const auto& config = configurations[index(target->kind)];
        if (!config.enabled || config.boardId != board_profile_active().id)
            return kCoilFailure;
        const auto& item = config.items[target->row];
        bool value = item.enabled;
        if (coil_uses_relay_state(target->kind)) {
            const auto observed = observe(config, item);
            if (!observed.relayReady)
                return kCoilFailure;
            value = observed.relay.value;
        }
        if (value)
            packed[i / 8] |= static_cast<std::uint8_t>(1U << (i % 8));
    }
    return 0;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply one confirmed controller action for an explicitly mapped Modbus coil.
 * @param server Worker snapshot for this single request.
 * @param offset Zero-based coil address.
 * @param value Requested ON/OFF or operative permission.
 * @param deadlineUs Absolute monotonic command deadline in microseconds.
 * @param generation Serial configuration generation when the worker captured the request.
 * @return Zero after confirmed success, a Modbus exception, or 0xff for a stale snapshot.
 * @endcond
 */
std::uint8_t modbus_meteo_server_write_coil(const ModbusMeteoServerConfig& server,
                                            std::uint16_t offset,
                                            bool value,
                                            std::int64_t deadlineUs,
                                            std::uint64_t generation)
{
    SettingsWriteGuard mutation(SettingsWriteGuard::Mode::Try);
    if (!mutation)
        return kCoilBusy;
    std::unique_lock transaction(controller_mutation_mutex, std::try_to_lock);
    if (!transaction)
        return kCoilBusy;
    std::lock_guard lock(controller_mutex);
    // The configuration may change while this request waits for the controller mutex.
    // Check the generation here, including when a serial edit kept the same coil mappings.
    if (!modbus_meteo_generation_current(generation) || !current_coil_server_locked(server)
        || deadline_expired(deadlineUs))
        return kIgnoreCoil;
    if (worker_error != ESP_OK || !service_error.empty())
        return kCoilFailure;
    const auto target = resolve_coil_locked(server, offset);
    if (!target)
        return kIllegalCoilAddress;
    const auto& item = configurations[index(target->kind)].items[target->row];
    const auto current = coil_uses_relay_state(target->kind) ? item.state : item.enabled;
    std::string error;
    const auto result = apply_target(target->kind, item.id, current, value, deadlineUs, error);
    return result == SocketResult::Ok ? 0 : kCoilFailure;
}

/**
 * @brief Publish MQTT connection state and discard data tied to the previous connection.
 * @param[in] connected Whether the current connection can deliver button events.
 * @note Acquires controller_mutex internally.
 */
void controller_buttons_mqtt_connection(bool connected)
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    mqttConnected = connected;
    if (!pendingPresses.empty())
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "buttons",
                           "При смене соединения отменено ожидающих нажатий: %zu",
                           pendingPresses.size());
    pendingPresses.clear();
    remoteTargets.clear();
    catalogueSequence = 0;
    catalogueReceivedUs = 0;
}

/**
 * @brief Dequeue and encode the next unexpired press for MQTT publication.
 * @param[in] bootId Current boot identifier copied into the event.
 * @return Caller-owned event for cJSON_Delete(), or nullptr if no event could be produced.
 * @note Acquires controller_mutex. Encoding failure after dequeuing consumes the press.
 */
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

/**
 * @brief Validate and publish a fresh remote target catalogue from the hub.
 * @param[in] payload Borrowed JSON bytes containing bootId, sequence and targets.
 * @param[in] retained Whether the message was retained by the broker.
 * @param[in] bootId Current boot identifier required in the response.
 * @param[in] expectedSequence Sequence of the outstanding catalogue request.
 * @return True when the catalogue replaces the prior snapshot on the active connection.
 * @note Parses before taking controller_mutex, then checks the connection and response order.
 */
bool controller_buttons_receive_catalogue(std::string_view payload,
                                          bool retained,
                                          std::string_view bootId,
                                          std::uint32_t expectedSequence)
{
    if (retained || bootId.empty() || payload.empty() || payload.size() > kMaxCatalogueBytes
        || !supported_json_text(payload))
        return false;
    const char* end = nullptr;
    Json document(parse_json(payload.data(), payload.size(), &end, false), cJSON_Delete);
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

/**
 * @brief Apply a hub button command before its deadline if the target state is still current.
 * @param[in] kind Target module.
 * @param[in] itemId Target item identifier.
 * @param[in] expected State the hub observed before issuing the command.
 * @param[in] value Requested state, which must differ from expected.
 * @param[in] expiresAtUptimeMs Absolute deadline in this PLC's monotonic uptime milliseconds.
 * @param[out] error Failure diagnostic.
 * @param[in] baseRevision Expected target configuration revision, or zero for a legacy request.
 * @return Result of the serialized target operation or command validation.
 * @note Acquires the settings mutation guard before controller_mutex.
 */
ControllerResult controller_button_set_target_until(ControllerKind kind,
                                                    std::string_view itemId,
                                                    bool expected,
                                                    bool value,
                                                    std::int64_t expiresAtUptimeMs,
                                                    std::string& error,
                                                    std::uint32_t baseRevision)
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
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Автономные контроллеры недоступны");
    if (baseRevision != 0 && baseRevision != configurations[index(kind)].revision) {
        error = "Привязка канала изменилась. Обновите состояние";
        return SocketResult::Conflict;
    }
    return apply_target(kind, itemId, expected, value, expiresAtUptimeMs * 1000, error);
}
