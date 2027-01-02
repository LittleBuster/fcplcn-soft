/** @file controller_irrigation.cpp
 * @brief Weekly local-time schedules with monotonic duration and an optional local tank interlock.
 */
#include "controllers/controller_internal.h"
#include "controller_status_views.h"
#include "controllers/controller_event_log.h"
#include <ctime>
#include <cstdio>

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
constexpr auto kind = ControllerKind::Irrigation;
constexpr char kIrrigationLog[] = "irrigation";

/**
 * @brief Consume a real schedule edge once per local date, even after clock corrections.
 * @param[in,out] history Sparse calendar retained across edits and permission changes.
 * @param local Valid local time in the supported RTC range.
 * @return False when this rule already had its opportunity on the same calendar day.
 */
bool consume_day(std::vector<IrrigationYear>& history, const std::tm& local)
{
    for (auto& year : history) {
        if (year.year != local.tm_year)
            continue;
        if (year.days[local.tm_yday])
            return false;
        year.days.set(local.tm_yday);
        return true;
    }
    history.push_back({local.tm_year, {}});
    history.back().days.set(local.tm_yday);
    return true;
}

#ifdef FCPLCN_SOCKET_CONTROLLER_TESTING
std::int64_t wallSeconds = 0;
#endif
/** @brief Validate one finite integral JSON number within inclusive bounds.
 * @param value Borrowed JSON number.
 * @param lo Minimum accepted value.
 * @param hi Maximum accepted value.
 * @return True for an in-range integer.
 */
bool integer_in(const cJSON* value, int lo, int hi)
{
    return cJSON_IsNumber(value) && value->valuedouble >= lo && value->valuedouble <= hi
           && std::floor(value->valuedouble) == value->valuedouble;
}

/** @brief Confirm a valve closed using a fresh relay reading or an explicit OFF write.
 * @param rule Irrigation rule owning the local relay.
 * @param[in,out] runtime Optional tracker for an existing relay binding.
 * @param[in] reason Cause of a confirmed shutdown.
 * @return True when OFF is confirmed.
 */
bool close_valve(const Item& rule, Runtime* runtime = nullptr, const char* reason = nullptr)
{
    HardwareIoChannelState valve{};
    const bool fresh =
        hardware_io_read_relay(rule.relayId, valve) == ESP_OK && valve.valid && valve.fresh;
    const bool closed =
        (fresh && !valve.value) || hardware_io_set_relay(rule.relayId, false) == ESP_OK;
    if (closed && runtime)
        log_controller_output(kIrrigationLog,
                              rule,
                              *runtime,
                              0,
                              false,
                              "реле крана",
                              rule.relayId,
                              fresh && valve.value,
                              reason);
    return closed;
}

/** @brief Request OFF for valves assigned by a configuration on this board.
 * @param config Irrigation settings owning the outputs.
 * @param[in,out] runtime Optional trackers corresponding to the existing settings.
 * @param[in] reason Cause of the shutdown.
 * @return True when all applicable valves confirm OFF.
 */
bool close_all(const Configuration& config,
               std::vector<Runtime>* runtime = nullptr,
               const char* reason = nullptr)
{
    if (config.boardId != board_profile_active().id)
        return true;
    bool ok = true;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& rule = config.items[i];
        auto* const row = runtime ? &(*runtime)[i] : nullptr;
        if (!close_valve(rule, row, reason)) {
            ok = false;
            if (row)
                log_controller_fault(kIrrigationLog,
                                     rule,
                                     *row,
                                     "Закрытие крана не подтверждено",
                                     fcplcn::log::Level::Error);
        }
    }
    return ok;
}

/**
 * @brief Log starts and stops of an individual rule, independent of shared valve edges.
 * @param[in] rule Scheduled irrigation rule.
 * @param[in,out] runtime Last observed run permission.
 * @param[in] active True only while a confirmed valve serves this rule.
 * @param[in] reason Optional reason for an interrupted run.
 */
void log_irrigation_activity(const Item& rule, Runtime& runtime, bool active, const char* reason)
{
    if (runtime.loggedIrrigationActive == active)
        return;
    runtime.loggedIrrigationActive = active;
    if (active)
        fcplcn::log::write(fcplcn::log::Level::Info,
                           kIrrigationLog,
                           "«%s» (%s): полив начат на %u мин",
                           rule.name.c_str(),
                           rule.id.c_str(),
                           static_cast<unsigned>(rule.durationMinutes));
    else
        fcplcn::log::write(fcplcn::log::Level::Info,
                           kIrrigationLog,
                           "«%s» (%s): полив остановлен%s%s",
                           rule.name.c_str(),
                           rule.id.c_str(),
                           reason ? ", " : "",
                           reason ? reason : "");
}

/** @brief Limit a running valve command to its duration and any required tank observation.
 * @param rule Irrigation schedule and optional source tank.
 * @param runtime Current monotonic stop time and tank sample expiry.
 * @return Latest monotonic instant through which this rule may request its valve open.
 */
std::int64_t valve_deadline(const Item& rule, const Runtime& runtime)
{
    if (rule.tankId.empty())
        return runtime.irrigationStopUs;
    return std::min(runtime.irrigationStopUs, runtime.irrigationWaterExpiry);
}
}  // namespace

/** @brief Read one weekly schedule and its local valve and tank bindings.
 * @param json Borrowed configuration row.
 * @param[out] item Parsed settings.
 * @param backup Whether durable permission must be supplied and restored.
 * @return True for the supported input schema.
 */
bool parse_irrigation_item(const cJSON* json, Item& item, bool backup)
{
    if (!settings_json_fields(json,
                              {"id", "name", "relayId", "days", "startTime", "durationMinutes"},
                              {"tankId", "enabled"})
        || !text_field(json, "id", item.id, kSocketMaxIdBytes)
        || !text_field(json, "name", item.name, kSocketMaxNameBytes)
        || !text_field(json, "relayId", item.relayId, 32)
        || !text_field(json, "tankId", item.tankId, kRemoteItemIdBytes, true))
        return false;
    const auto* duration = cJSON_GetObjectItemCaseSensitive(json, "durationMinutes");
    const auto* days = cJSON_GetObjectItemCaseSensitive(json, "days");
    const auto* permission = cJSON_GetObjectItemCaseSensitive(json, "enabled");
    std::string time;
    if (!integer_in(duration, 1, 1440) || !text_field(json, "startTime", time, 5)
        || time.size() != 5 || time[2] != ':')
        return false;
    for (int i : {0, 1, 3, 4})
        if (time[i] < '0' || time[i] > '9')
            return false;
    const unsigned hour = (time[0] - '0') * 10 + time[1] - '0',
                   minute = (time[3] - '0') * 10 + time[4] - '0';
    if (hour > 23 || minute > 59 || !cJSON_IsArray(days) || cJSON_GetArraySize(days) < 1
        || cJSON_GetArraySize(days) > 7 || ((permission || backup) && !cJSON_IsBool(permission)))
        return false;
    item.daysMask = 0;
    const cJSON* day;
    cJSON_ArrayForEach(day, days)
    {
        if (!integer_in(day, 1, 7))
            return false;
        const auto bit = 1u << (day->valueint - 1);
        if (item.daysMask & bit)
            return false;
        item.daysMask |= bit;
    }
    item.startMinute = hour * 60 + minute;
    item.durationMinutes = duration->valueint;
    item.enabled = backup && cJSON_IsTrue(permission);
    return true;
}

/** @brief Export durable rule settings and confirmed schedule permission.
 * @param item Configured irrigation rule.
 * @return Owned JSON object or nullptr on allocation failure.
 */
cJSON* irrigation_item_json(const Item& item)
{
    Json row(cJSON_CreateObject(), cJSON_Delete);
    char time[8];
    std::snprintf(time,
                  sizeof(time),
                  "%02u:%02u",
                  static_cast<unsigned>(item.startMinute / 60),
                  static_cast<unsigned>(item.startMinute % 60));
    if (!row || !cJSON_AddStringToObject(row.get(), "id", item.id.c_str())
        || !cJSON_AddStringToObject(row.get(), "name", item.name.c_str())
        || !cJSON_AddStringToObject(row.get(), "relayId", item.relayId.c_str())
        || !cJSON_AddStringToObject(row.get(), "tankId", item.tankId.c_str())
        || !cJSON_AddStringToObject(row.get(), "startTime", time)
        || !cJSON_AddNumberToObject(row.get(), "durationMinutes", item.durationMinutes)
        || !cJSON_AddBoolToObject(row.get(), "enabled", item.enabled))
        return nullptr;
    auto* days = cJSON_AddArrayToObject(row.get(), "days");
    if (!days)
        return nullptr;
    for (int i = 0; i < 7; ++i)
        if (item.daysMask & (1u << i)) {
            Json day(cJSON_CreateNumber(i + 1), cJSON_Delete);
            if (!day || !cJSON_AddItemToArray(days, day.get()))
                return nullptr;
            day.release();
        }
    return row.release();
}

/** @brief Cancel all active runs and close irrigation valves during a worker fault or restore.
 */
void irrigation_off_locked()
{
    const auto module = index(kind);
    const auto& config = configurations[module];
    auto& rows = runtimes[module];
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        auto& runtime = rows[i];
        runtime.irrigationStopUs = 0;
        runtime.irrigationStartPending = false;
        runtime.irrigationWater = -1;
        runtime.irrigationWaterExpiry = 0;
        log_irrigation_activity(config.items[i], runtime, false, "безопасный режим");
    }
    close_all(config, &rows, "безопасный режим");
}

/** @brief Start scheduled local runs on a minute transition, then apply valve demand with a fresh
 * water interlock.
 * @param allow_start Allow new schedule starts and ON transitions with stable bindings.
 */
void irrigation_step_locked(bool allow_start)
{
    const auto module = index(kind);
    const auto& config = configurations[module];
    if (config.items.empty() || config.boardId != board_profile_active().id)
        return;
    const auto now = esp_timer_get_time();
#ifdef FCPLCN_SOCKET_CONTROLLER_TESTING
    const std::time_t wall = wallSeconds;
#else
    const std::time_t wall = std::time(nullptr);
#endif
    std::tm local{};
    const bool valid = wall >= 1704067200LL && wall < 4102444800LL && localtime_r(&wall, &local);
    const auto minute = valid ? static_cast<std::int64_t>(wall) / 60 : -1;
    auto& runtime = runtimes[module];
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& rule = config.items[i];
        auto& r = runtime[i];
        const bool scheduled = valid && r.irrigationLastMinute >= 0
                               && minute == r.irrigationLastMinute + 1
                               && local.tm_hour * 60 + local.tm_min == rule.startMinute
                               && (rule.daysMask & (1u << ((local.tm_wday + 6) % 7)));
        const bool remote = remote_item_id(rule.tankId);
        std::uint64_t water_generation = 0;
        r.irrigationWater =
            remote ? remote_tank_water(rule.tankId, now, r.irrigationWaterExpiry, water_generation)
                   : irrigation_tank_water(rule.tankId, r.irrigationWaterExpiry);
        const bool continuous_water = !remote || water_generation == r.irrigationWaterGeneration;
        r.irrigationWaterGeneration = water_generation;
        const bool pending = r.irrigationStartPending && valid && minute == r.irrigationLastMinute;
        HardwareIoChannelState valve{};
        const bool fresh =
            hardware_io_read_relay(rule.relayId, valve) == ESP_OK && valve.valid && valve.fresh;
        if (!config.enabled || !rule.enabled)
            r.error.clear();
        else if (r.inhibited)
            r.error = r.inhibitError;
        else if (!fresh || (pending && valve.generation != r.irrigationRelayGeneration))
            r.error = "Нет подтверждения реле крана";
        else if (!valid)
            r.error = "Не установлено время PLC";
        else if (!rule.tankId.empty() && r.irrigationWater < 0)
            r.error = "Нет подтверждённых данных бака";
        else if (!rule.tankId.empty() && !r.irrigationWater)
            r.error = "В баке нет воды";
        else if (pending && !continuous_water)
            r.error = "Прервано подтверждение уровня воды";
        else
            r.error.clear();
        // A settings write can delay a healthy start within its original window.
        // A failed interlock or a missed window consumes this date even during the write.
        const bool ready = config.enabled && rule.enabled && r.error.empty();
        const bool in_window = local.tm_sec < 3;
        // Consume once at the minute edge. Only this specific pending run may
        // proceed after a save, even if the wall clock rolls back in between.
        const bool due = pending || (scheduled && consume_day(r.irrigationHistory, local));
        r.irrigationStartPending = due && !allow_start && ready && in_window;
        r.irrigationLastMinute = minute;
        if (due && config.enabled && rule.enabled && !r.error.empty())
            fcplcn::log::write(fcplcn::log::Level::Warning,
                               kIrrigationLog,
                               "«%s» (%s): полив по расписанию пропущен: %s",
                               rule.name.c_str(),
                               rule.id.c_str(),
                               r.error.c_str());
        if (!ready)
            r.irrigationStopUs = 0;
        else if (due && allow_start && in_window)
            r.irrigationStopUs = now + 60'000'000LL * rule.durationMinutes;
        else if (now >= r.irrigationStopUs || !continuous_water || !valve.value
                 || valve.generation != r.irrigationRelayGeneration)
            r.irrigationStopUs = 0;
        r.irrigationRelayGeneration = valve.generation;
    }
    // Aggregate demand before touching a shared valve so an idle rule can never
    // cancel another rule's run. Rules on a shared valve have the same water source.
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& id = config.items[i].relayId;
        if (std::any_of(config.items.begin(), config.items.begin() + i, [&](const Item& x) {
                return x.relayId == id;
            }))
            continue;
        std::int64_t until = 0;
        std::uint64_t water_generation = 0;
        std::uint32_t relay_generation = 0;
        for (std::size_t j = i; j < config.items.size(); ++j) {
            if (config.items[j].relayId != id)
                continue;
            const auto deadline = valve_deadline(config.items[j], runtime[j]);
            if (deadline > until) {
                until = deadline;
                water_generation = runtime[j].irrigationWaterGeneration;
                relay_generation = runtime[j].irrigationRelayGeneration;
            }
        }
        HardwareIoChannelState valve{};
        const bool fresh =
            hardware_io_read_relay(id, valve) == ESP_OK && valve.valid && valve.fresh;
        const bool desired = until > esp_timer_get_time();
        const bool same_relay = fresh && valve.generation == relay_generation;
        if (fresh && valve.value == desired && (desired ? same_relay : !until)) {
            log_controller_output(
                kIrrigationLog, config.items[i], runtime[i], 0, desired, "реле крана", id);
            continue;
        }
        const auto& tankId = config.items[i].tankId;
        bool lost_local_water = false;
        if (allow_start && desired && same_relay) {
            const auto result =
                tankId.empty() ? hardware_io_set_relay_guarded(id, until, relay_generation)
                : remote_item_id(tankId)
                    ? open_remote_water_valve(tankId, water_generation, id, relay_generation, until)
                    : open_local_water_valve(tankId, id, relay_generation, until);
            if (result == ESP_OK) {
                log_controller_output(kIrrigationLog,
                                      config.items[i],
                                      runtime[i],
                                      0,
                                      true,
                                      "реле крана",
                                      id,
                                      true,
                                      "полив по расписанию");
                continue;
            }
            // Only loss of the shared water source cancels independent valves.
            lost_local_water =
                !tankId.empty() && !remote_item_id(tankId) && result == ESP_ERR_INVALID_STATE;
        }
        const bool closed = close_valve(config.items[i], &runtime[i], "остановка полива");
        if (!closed || until) {
            for (std::size_t j = 0; j < config.items.size(); ++j) {
                const auto& rule = config.items[j];
                auto& row = runtime[j];
                const bool affected = lost_local_water && rule.tankId == tankId;
                if (affected) {
                    row.irrigationWater = -1;
                    row.irrigationWaterExpiry = 0;
                    row.irrigationStartPending = false;
                }
                // Other valves may already have been processed before this water check.
                const bool same_valve = rule.relayId == id;
                if (!same_valve && !(affected && row.irrigationStopUs))
                    continue;
                const bool stopped =
                    same_valve ? closed : close_valve(rule, &row, "потеря подтверждения воды");
                row.irrigationStopUs = 0;
                row.error = stopped ? "Полив прерван" : "Закрытие крана не подтверждено";
            }
        }
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& rule = config.items[i];
        auto& r = runtime[i];
        log_irrigation_activity(
            rule, r, r.irrigationStopUs > 0, r.error.empty() ? nullptr : r.error.c_str());
        if ((!config.enabled || !rule.enabled) && r.error.empty())
            r.loggedFault.clear();
        else
            log_controller_fault(kIrrigationLog,
                                 rule,
                                 r,
                                 r.error,
                                 r.error == "Закрытие крана не подтверждено"
                                     ? fcplcn::log::Level::Error
                                     : fcplcn::log::Level::Warning);
    }
}

/**
 * @brief Resolve one irrigation rule's physical valve, schedule countdown and cached water state.
 * @param config Owning irrigation module.
 * @param row Valid configuration and runtime row index.
 * @return Typed feedback and the countdown in whole seconds rounded up.
 * @pre Hold controller_mutex.
 */
IrrigationStatus irrigation_item_status_locked(const Configuration& config, std::size_t row)
{
    const auto& rule = config.items[row];
    const auto& runtime = runtimes[index(ControllerKind::Irrigation)][row];
    HardwareIoChannelState valve{};
    const bool fresh =
        initialized && worker_error == ESP_OK && config.boardId == board_profile_active().id
        && hardware_io_read_relay(rule.relayId, valve) == ESP_OK && valve.valid && valve.fresh;
    const auto now = esp_timer_get_time();
    const auto remaining = std::max<std::int64_t>(0, runtime.irrigationStopUs - now);
    IrrigationStatus status;
    if (fresh) {
        status.actual = remaining > 0 && valve.value;
        status.valveActual = valve.value;
    }
    if (runtime.irrigationWater >= 0 && runtime.irrigationWaterExpiry > now)
        status.waterAvailable = runtime.irrigationWater == 1;
    status.remainingSeconds = (remaining + 999'999) / 1'000'000;
    return status;
}

/** @brief Export rule settings, cached tank status and confirmed relay feedback.
 * @return Owned JSON module snapshot or nullptr on allocation failure.
 */
cJSON* irrigation_status_locked()
{
    const auto module = index(kind);
    const auto& config = configurations[module];
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddNumberToObject(root.get(), "commandRevisionVersion", 1)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    auto* relays = ports ? cJSON_AddArrayToObject(ports, "relays") : nullptr;
    if (!items || !relays)
        return nullptr;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        Json id(cJSON_CreateString(board.relays[i].name), cJSON_Delete);
        if (!id || !cJSON_AddItemToArray(relays, id.get()))
            return nullptr;
        id.release();
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& rule = config.items[i];
        const auto& r = runtimes[module][i];
        Json row(irrigation_item_json(rule), cJSON_Delete);
        const auto status = irrigation_item_status_locked(config, i);
        if (!row || !add_optional_bool(row.get(), "actual", status.actual)
            || !add_optional_bool(row.get(), "valveActual", status.valveActual)
            || !add_optional_bool(row.get(), "waterAvailable", status.waterAvailable)
            || !cJSON_AddNumberToObject(row.get(), "remainingSeconds", status.remainingSeconds)
            || !(r.error.empty() ? cJSON_AddNullToObject(row.get(), "error")
                                 : cJSON_AddStringToObject(row.get(), "error", r.error.c_str()))
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return root.release();
}

/** @brief Validate and atomically replace irrigation rules after confirming assigned valves OFF.
 * @param request Revisioned replacement settings.
 * @param[out] error Failure diagnostic.
 * @param[in,out] lock Held controller state lock, released briefly during persistence.
 * @return Confirmed replacement or a validation, claim, I/O or storage refusal.
 */
ControllerResult update_irrigation_locked(const cJSON* request,
                                          std::string& error,
                                          std::unique_lock<std::mutex>& lock)
{
    const auto module = index(ControllerKind::Irrigation);
    const auto& config = configurations[module];
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    if (!settings_json_fields(request, {"baseRevision", "enabled", "items"})
        || !cJSON_IsNumber(revision) || !std::isfinite(revision->valuedouble)
        || revision->valuedouble < 1 || revision->valuedouble > UINT32_MAX
        || std::floor(revision->valuedouble) != revision->valuedouble || !cJSON_IsBool(enabled)
        || !cJSON_IsArray(items) || cJSON_GetArraySize(items) > 16)
        return SocketResult::InvalidInput;
    if (revision->valuedouble != config.revision) {
        error = "Настройки полива уже изменились. Обновите страницу.";
        return SocketResult::Conflict;
    }
    auto next = configurations;
    auto& replacement = next[module];
    replacement = Configuration{};
    replacement.boardId = board_profile_active().id;
    replacement.enabled = cJSON_IsTrue(enabled);
    replacement.revision = config.revision;
    const cJSON* json;
    cJSON_ArrayForEach(json, items)
    {
        Item item;
        if (!parse_irrigation_item(json, item)) {
            error = "Проверьте параметры правила полива";
            return SocketResult::InvalidInput;
        }
        for (const auto& old : config.items)
            if (old.id == item.id)
                item.enabled = old.enabled;
        replacement.items.push_back(std::move(item));
    }
    if (!valid_configuration(replacement, true, ControllerKind::Irrigation)) {
        error = "Проверьте бак, реле, дни, время и продолжительность полива";
        return SocketResult::InvalidInput;
    }
    if (item_count(next) > kSocketMaxItems || resource_conflict(next, true)) {
        error = "Бак удалён или реле занято другой автоматикой";
        return SocketResult::Conflict;
    }
    if (same_configuration(config, replacement)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (config.revision == UINT32_MAX)
        return SocketResult::Conflict;
    ++replacement.revision;
    const auto inhibit = [&] {
        for (auto& runtime : runtimes[module]) {
            runtime.inhibited = true;
            runtime.inhibitError = "Изменение настроек не подтверждено; задан OFF";
            runtime.irrigationStopUs = 0;
        }
        close_all(config, &runtimes[module], "настройки не подтверждены");
        close_all(replacement);
    };
    if (!close_all(config, &runtimes[module], "изменение настроек") || !close_all(replacement)) {
        inhibit();
        return unavailable(error, "Нельзя подтвердить закрытие крана перед изменением правила");
    }
    if (save(next, &lock) != ESP_OK) {
        inhibit();
        error = "Не удалось сохранить правила полива";
        return SocketResult::StorageError;
    }
    std::vector<Runtime> runtime(replacement.items.size());
    for (std::size_t i = 0; i < replacement.items.size(); ++i)
        for (std::size_t j = 0; j < config.items.size(); ++j)
            if (replacement.items[i].id == config.items[j].id) {
                runtime[i].irrigationHistory = std::move(runtimes[module][j].irrigationHistory);
                runtime[i].inhibited = runtimes[module][j].inhibited;
                runtime[i].inhibitError = runtimes[module][j].inhibitError;
            }
    configurations = std::move(next);
    runtimes[module] = std::move(runtime);
    const auto result = apply_relay_recovery_policies();
    if (result != ESP_OK) {
        worker_error = result;
        irrigation_off_locked();
        return unavailable(error, "Защита восстановления реле недоступна");
    }
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Apply a confirmed irrigation permission under both locks.
 * @param[in] i Index of the selected rule.
 * @param[in] enabled Requested schedule permission.
 * @param[out] error Operation diagnostic.
 * @param[in] deadline Absolute monotonic command deadline, or zero.
 * @return Confirmed change or a typed failure.
 */
ControllerResult set_irrigation_enabled_locked(std::size_t i,
                                               bool enabled,
                                               std::string& error,
                                               std::int64_t deadline)
{
    const auto module = index(ControllerKind::Irrigation);
    if (deadline_expired(deadline))
        return expired(error);
    auto& runtime = runtimes[module][i];
    if (configurations[module].boardId != board_profile_active().id)
        return unavailable(error, "Правило относится к другой плате");
    if (enabled && configurations[module].items[i].enabled && !runtime.inhibited
        && state_storage_healthy()) {
        error.clear();
        return SocketResult::Ok;
    }
    const auto& items = configurations[module].items;
    const auto& rule = items[i];
    const bool permissionChanged = rule.enabled != enabled;
    runtime.irrigationStopUs = 0;
    bool sharedDemand = false;
    auto owner = i;
    for (std::size_t j = 0; j < items.size(); ++j) {
        if (items[j].relayId != rule.relayId)
            continue;
        owner = std::min(owner, j);
        if (j != i && valve_deadline(items[j], runtimes[module][j]) > esp_timer_get_time())
            sharedDemand = true;
    }
    log_irrigation_activity(rule, runtime, false, "изменение разрешения");
    if (!sharedDemand
        && !close_valve(items[owner], &runtimes[module][owner], "изменение разрешения")) {
        runtime.inhibited = true;
        runtime.inhibitError = "Закрытие крана не подтверждено";
        log_controller_fault(
            kIrrigationLog, rule, runtime, runtime.inhibitError, fcplcn::log::Level::Error);
        return unavailable(error, runtime.inhibitError.c_str());
    }
    if (deadline_expired(deadline)) {
        runtime.inhibited = true;
        runtime.inhibitError = "Срок команды истёк до сохранения разрешения полива";
        log_controller_fault(kIrrigationLog, rule, runtime, runtime.inhibitError);
        return expired(error);
    }
    // A repeated OFF must still confirm the physical safe state, but a
    // confirmed, unchanged permission need not consume an EEPROM write cycle.
    if (!enabled && !rule.enabled && !runtime.inhibited && state_storage_healthy()) {
        error.clear();
        return SocketResult::Ok;
    }
    auto next = configurations;
    next[module].items[i].enabled = enabled;
    if (save_states(next) != ESP_OK) {
        runtime.inhibited = true;
        runtime.inhibitError = "Не удалось сохранить разрешение полива";
        log_controller_fault(
            kIrrigationLog, rule, runtime, runtime.inhibitError, fcplcn::log::Level::Error);
        error = runtime.inhibitError;
        return SocketResult::StorageError;
    }
    configurations = std::move(next);
    auto history = std::move(runtime.irrigationHistory);
    runtime = Runtime{};
    runtime.irrigationHistory = std::move(history);
    if (permissionChanged) {
        const auto& committed = configurations[module].items[i];
        fcplcn::log::write(fcplcn::log::Level::Info,
                           kIrrigationLog,
                           "«%s» (%s): разрешение полива %s",
                           committed.name.c_str(),
                           committed.id.c_str(),
                           enabled ? "включено" : "выключено");
    }
    error.clear();
    return SocketResult::Ok;
}

/** @brief Persist a row permission without energizing a valve from the command callback.
 * @param id Irrigation rule identifier.
 * @param enabled Schedule permission.
 * @param[out] error Failure diagnostic.
 * @param limited Whether a monotonic delivery deadline is required.
 * @param deadlineMs Absolute delivery deadline in milliseconds.
 * @param baseRevision Expected configuration revision, or zero when unspecified.
 * @return Confirmed permission or a typed failure.
 */
ControllerResult irrigation_enabled_command(std::string_view id,
                                            bool enabled,
                                            std::string& error,
                                            bool limited,
                                            std::int64_t deadlineMs,
                                            std::uint32_t baseRevision = 0)
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return SocketResult::Conflict;
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (limited
        && (deadlineMs <= 0 || deadlineMs > std::numeric_limits<std::int64_t>::max() / 1000))
        return SocketResult::Conflict;
    const auto deadline = limited ? deadlineMs * 1000 : 0;
    if (deadline_expired(deadline))
        return expired(error);
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Контроллер полива недоступен");
    const auto& config = configurations[index(ControllerKind::Irrigation)];
    if (baseRevision != 0 && baseRevision != config.revision) {
        error = "Привязка канала изменилась. Обновите состояние";
        return SocketResult::Conflict;
    }
    for (std::size_t i = 0; i < config.items.size(); ++i)
        if (config.items[i].id == id)
            return set_irrigation_enabled_locked(i, enabled, error, deadline);
    error = "Неизвестное правило полива";
    return SocketResult::NotFound;
}
}  // namespace fcplcn::controllers::detail

/** @endcond */

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set a rule's durable schedule permission.
 * @param id Irrigation rule identifier.
 * @param enabled Schedule permission.
 * @param baseRevision Expected configuration revision, or zero for a legacy request.
 * @param[out] error Failure diagnostic.
 * @return Confirmed permission or a typed failure.
 * @endcond
 */
ControllerResult controller_irrigation_set_enabled(std::string_view id,
                                                   bool enabled,
                                                   std::string& error,
                                                   std::uint32_t baseRevision)
{
    return fcplcn::controllers::detail::irrigation_enabled_command(
        id, enabled, error, false, 0, baseRevision);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set a rule's schedule permission before an absolute delivery deadline.
 * @param id Irrigation rule identifier.
 * @param enabled Schedule permission.
 * @param expiresAtUptimeMs Deadline in milliseconds.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected configuration revision, or zero when unspecified.
 * @return Confirmation or a deadline/configuration/I/O/storage refusal.
 * @endcond
 */
ControllerResult controller_irrigation_set_enabled_until(std::string_view id,
                                                         bool enabled,
                                                         std::int64_t expiresAtUptimeMs,
                                                         std::string& error,
                                                         std::uint32_t baseRevision)
{
    return fcplcn::controllers::detail::irrigation_enabled_command(
        id, enabled, error, true, expiresAtUptimeMs, baseRevision);
}

#ifdef FCPLCN_SOCKET_CONTROLLER_TESTING
/** @brief Set the deterministic wall clock for the next native worker step.
 * @param unixSeconds UTC epoch seconds.
 */
void controller_irrigation_test_clock(std::int64_t unixSeconds)
{
    fcplcn::controllers::detail::wallSeconds = unixSeconds;
}
#endif
