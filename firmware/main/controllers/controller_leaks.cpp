/**
 * @file controller_leaks.cpp
 * @brief Autonomous, fail-closed water leak protection with explicit valve commands.
 * @details Energized relay opens a normally closed valve. Fresh wet inputs close immediately;
 * dry recovery never restores a previous open permission. A scene can request opening only
 * while every local zone is dry and no alarm is latched. Clearing an alarm remains manual.
 */
#include "controllers/controller_internal.h"
#include "controller_status_views.h"
#include "controllers/controller_event_log.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
bool leak_latch_commit_pending = false;

namespace {
constexpr std::int64_t kInputFreshUs = 300'000;
constexpr char kLeakLog[] = "leaks";

/**
 * @brief Read one local contact and interpret its configured wet polarity.
 * @param[in] sensor Sensor input binding and contact polarity.
 * @param[out] input Latest input snapshot returned by the hardware driver.
 * @param[out] wet Wet state, assigned only when the observation is usable.
 * @return True for a valid, fresh observation within the input age limit.
 */
bool leak_input(const LeakSensor& sensor, HardwareIoChannelState& input, bool& wet)
{
    const auto now = esp_timer_get_time();
    if (hardware_io_read_input(sensor.inputId, input) != ESP_OK || !input.valid || !input.fresh
        || input.updatedAtUs < 0 || input.updatedAtUs > now
        || now - input.updatedAtUs >= kInputFreshUs)
        return false;
    const bool closed = input_contact_closed(sensor.inputId, input.value);
    wet = sensor.normallyClosed ? !closed : closed;
    return true;
}

/**
 * @brief Read confirmed valve relay feedback, independently of desired state.
 * @param[in] item Zone containing the valve relay binding.
 * @param[out] relay Relay snapshot returned by the hardware driver.
 * @return True when the relay observation is valid and fresh.
 */
bool leak_relay(const Item& item, HardwareIoChannelState& relay)
{
    return hardware_io_read_relay(item.relayId, relay) == ESP_OK && relay.valid && relay.fresh;
}

/**
 * @brief Revoke RAM permission before requesting and confirming physical OFF.
 * @param[in] item Zone and its valve relay binding.
 * @param[in,out] runtime Relay permission and last logged feedback.
 * @return True when a fresh OFF has been confirmed.
 */
bool leak_close(const Item& item, Runtime& runtime)
{
    runtime.leakOpen = false;
    // Safety rollback is independent of the delivery window that authorized ON.
    const OperationContext safetyContext{};
    ScopedOperationContext safety(safetyContext);
    HardwareIoChannelState relay;
    const bool ready = leak_relay(item, relay);
    const bool wasOpen = ready && relay.value;
    if (!ready || wasOpen) {
        if (hardware_io_set_relay(item.relayId, false) != ESP_OK)
            return false;
    }
    if (!leak_relay(item, relay) || relay.value)
        return false;
    runtime.seenRelay = true;
    runtime.relayGeneration = relay.generation;
    log_controller_output(kLeakLog, item, runtime, 0, false, "реле клапана", item.relayId, wasOpen);
    return true;
}

/**
 * @brief Check that every input is still dry in the confirmed dry observation epoch.
 * @param[in] item Zone and its sensor bindings.
 * @param[in] runtime Debounced dry state and captured input generations.
 * @return True when the dry sample and debounce thresholds hold and all inputs still agree.
 */
bool leak_dry(const Item& item, const Runtime& runtime)
{
    if (runtime.leakDrySamples < kPressConfirmSamples || runtime.leakDrySinceUs < 0
        || esp_timer_get_time() - runtime.leakDrySinceUs < kDebounceUs)
        return false;
    for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
        HardwareIoChannelState input;
        bool wet = false;
        if (!leak_input(item.leakSensors[n], input, wet) || wet
            || runtime.leakGeneration[n] != input.generation)
            return false;
    }
    return true;
}

/**
 * @brief Find the reason an automatic opening is barred by any local zone.
 * @param[in] config Current leak protection configuration.
 * @return A constant diagnostic, or nullptr if all zones are confirmed dry and alarm-free.
 * @pre Hold controller_mutex so the worker cannot change latches during this check.
 */
const char* automatic_open_refusal(const Configuration& config)
{
    const auto& states = runtimes[index(ControllerKind::Leaks)];
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& zone = config.items[i];
        if (std::any_of(zone.leakSensors.begin(), zone.leakSensors.end(), [](const auto& sensor) {
                return sensor.latched;
            }))
            return "Зафиксирована протечка. Откройте кран вручную после проверки";
        if (states[i].leakLatchDirty || !leak_dry(zone, states[i]))
            return "Для автоматического открытия нужны свежие сухие датчики во всех зонах PLC";
    }
    return nullptr;
}

/**
 * @brief Accept only exact unsigned 32-bit configuration revisions greater than zero.
 * @param[in] revision Optional borrowed JSON value.
 * @return True when the value is a valid configuration revision.
 */
bool leak_revision(const cJSON* revision)
{
    return cJSON_IsNumber(revision) && std::isfinite(revision->valuedouble)
           && revision->valuedouble >= 1 && revision->valuedouble <= UINT32_MAX
           && std::floor(revision->valuedouble) == revision->valuedouble;
}

/**
 * @brief Report a rejected opening and the observed relay shutdown result.
 * @param[in] item Leak protection zone.
 * @param[in,out] runtime Zone's last reported fault.
 * @param[out] error Operation diagnostic.
 * @param[in] reason Reason opening was rejected.
 * @param[in] closed True only when the relay was confirmed OFF.
 * @param[in] result Failure category that the transport must report.
 * @return The supplied failure category.
 */
ControllerResult valve_failure(const Item& item,
                               Runtime& runtime,
                               std::string& error,
                               std::string_view reason,
                               bool closed,
                               ControllerResult result = SocketResult::Unavailable)
{
    error = reason;
    error += closed ? ". Реле клапана отключено" : ". Закрытие клапана не подтверждено";
    log_controller_fault(kLeakLog,
                         item,
                         runtime,
                         error,
                         closed && result != SocketResult::StorageError
                             ? fcplcn::log::Level::Warning
                             : fcplcn::log::Level::Error);
    return result;
}

/**
 * @brief Apply an explicit valve command under both mutation and controller locks.
 * @param[in] request Exact id/open object with baseRevision for opening and optional management
 * automatic flag.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in] limited Whether the command has a delivery deadline.
 * @param[in] deadlineMs Absolute monotonic uptime deadline in milliseconds, if limited.
 * @return Confirmed operation or a validation, configuration, hardware or storage error.
 */
ControllerResult
valve_command(const cJSON* request, std::string& error, bool limited, std::int64_t deadlineMs)
{
    std::string id;
    const auto* desired = cJSON_GetObjectItemCaseSensitive(request, "open");
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* automaticField = cJSON_GetObjectItemCaseSensitive(request, "automatic");
    if (!settings_json_fields(request, {"id", "open"}, {"baseRevision", "automatic"})
        || !text_field(request, "id", id, kSocketMaxIdBytes) || id.empty()
        || !cJSON_IsBool(desired)) {
        error = "Укажите ID клапана и open true/false";
        return SocketResult::InvalidInput;
    }
    const bool open = cJSON_IsTrue(desired);
    if (automaticField && (!limited || !open || !cJSON_IsBool(automaticField))) {
        error = "Поле automatic true/false разрешено только в сервисной команде открытия";
        return SocketResult::InvalidInput;
    }
    const bool automatic = cJSON_IsTrue(automaticField);
    if ((open || revision) && !leak_revision(revision)) {
        error = "Укажите корректную ревизию baseRevision";
        return SocketResult::InvalidInput;
    }
    SettingsWriteGuard mutation(open ? SettingsWriteGuard::Mode::Wait
                                     : SettingsWriteGuard::Mode::Try);
    // A staged restore forbids changing saved latches. Closing the old binding is
    // still a safety action and needs no state write.
    if (!mutation && open) {
        error = "Импорт сохранён: открытие запрещено до перезагрузки";
        return SocketResult::Conflict;
    }
    std::unique_lock transaction(controller_mutation_mutex, std::defer_lock);
    if (open)
        transaction.lock();
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (limited && (deadlineMs <= 0 || deadlineMs > INT64_MAX / 1000))
        return SocketResult::Conflict;
    const auto deadline = limited ? deadlineMs * 1000 : 0;
    if (deadline_expired(deadline))
        return expired(error);
    const auto module = index(ControllerKind::Leaks);
    auto& config = configurations[module];
    if (open && revision->valuedouble != config.revision) {
        error = "Настройки зоны изменились. Обновите состояние и подтвердите открытие заново";
        return SocketResult::Conflict;
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        auto& item = config.items[i];
        if (item.id != id)
            continue;
        auto& runtime = runtimes[module][i];
        if (!open) {
            if (!leak_close(item, runtime)) {
                log_controller_fault(kLeakLog,
                                     item,
                                     runtime,
                                     "Закрытие клапана не подтверждено",
                                     fcplcn::log::Level::Error);
                return unavailable(error, "Закрытие клапана не подтверждено");
            }
            error.clear();
            return SocketResult::Ok;
        }
        if (!initialized || worker_error != ESP_OK || !config.enabled
            || config.boardId != board_profile_active().id || settings_restore_pending()
            || !state_storage_healthy() || leak_latch_commit_pending || runtime.leakLatchDirty
            || !leak_dry(item, runtime)) {
            return valve_failure(
                item,
                runtime,
                error,
                "Открытие возможно только при свежих подтверждённых сухих входах и активной защите",
                leak_close(item, runtime));
        }
        HardwareIoChannelState relay;
        if (!leak_relay(item, relay) || !runtime.seenRelay
            || relay.generation != runtime.relayGeneration) {
            runtime.leakDrySamples = 0;
            runtime.leakDrySinceUs = -1;
            return valve_failure(item,
                                 runtime,
                                 error,
                                 "Состояние клапана изменилось; требуется новая проверка входов",
                                 leak_close(item, runtime));
        }
        if (automatic) {
            if (const auto* reason = automatic_open_refusal(config)) {
                error = reason;
                return SocketResult::Conflict;
            }
        }
        if (deadline_expired(deadline))
            return expired(error);
        const bool changedOutput = !relay.value;
        const auto written = deadline ? hardware_io_set_relay_until(item.relayId, true, deadline)
                                      : hardware_io_set_relay(item.relayId, true);
        if (written != ESP_OK || !leak_relay(item, relay) || !relay.value
            || !leak_dry(item, runtime) || deadline_expired(deadline)) {
            return valve_failure(item,
                                 runtime,
                                 error,
                                 "Открытие клапана не подтверждено",
                                 leak_close(item, runtime));
        }
        bool changed = false;
        if (automatic) {
            if (const auto* reason = automatic_open_refusal(config))
                return valve_failure(item, runtime, error, reason, leak_close(item, runtime));
            if (!leak_relay(item, relay) || !relay.value
                || relay.generation != runtime.relayGeneration || deadline_expired(deadline)) {
                return valve_failure(item,
                                     runtime,
                                     error,
                                     "Открытие клапана не подтверждено",
                                     leak_close(item, runtime));
            }
        } else {
            auto next = configurations;
            for (auto& sensor : next[module].items[i].leakSensors) {
                changed |= sensor.latched;
                sensor.latched = false;
            }
            if (changed && save_states(next) != ESP_OK) {
                const bool closed = leak_close(item, runtime);
                runtime.leakLatchDirty = true;
                return valve_failure(item,
                                     runtime,
                                     error,
                                     "Не удалось сохранить сброс протечки",
                                     closed,
                                     SocketResult::StorageError);
            }
            // Committing the latch may wait for state-memory I/O. It grants no
            // extension to input freshness or to the human command's deadline.
            if (!leak_dry(item, runtime) || !leak_relay(item, relay) || !relay.value
                || relay.generation != runtime.relayGeneration || deadline_expired(deadline)) {
                const bool closed = leak_close(item, runtime);
                for (auto& sensor : item.leakSensors) {
                    HardwareIoChannelState input;
                    bool wet = false;
                    if (leak_input(sensor, input, wet) && wet && !sensor.latched) {
                        sensor.latched = true;
                        runtime.leakLatchDirty = true;
                    }
                }
                // Restore the previous latch after closing; no failed operation may
                // erase the reason the water was shut off.
                const OperationContext safetyContext{};
                ScopedOperationContext safety(safetyContext);
                if (changed || runtime.leakLatchDirty)
                    runtime.leakLatchDirty = save_states(configurations) != ESP_OK;
                return valve_failure(item,
                                     runtime,
                                     error,
                                     "Проверка безопасности после сохранения не пройдена",
                                     closed && leak_relay(item, relay) && !relay.value);
            }
            configurations = std::move(next);
        }
        runtime.leakOpen = true;
        runtime.seenRelay = true;
        runtime.relayGeneration = relay.generation;
        runtime.error.clear();
        error.clear();
        const auto& committed = configurations[module].items[i];
        log_controller_output(kLeakLog,
                              committed,
                              runtime,
                              0,
                              true,
                              "реле клапана",
                              committed.relayId,
                              changedOutput,
                              automatic ? "открытие сценарием" : "ручное открытие");
        log_controller_fault(kLeakLog, committed, runtime, {});
        if (changed)
            fcplcn::log::write(fcplcn::log::Level::Info,
                               kLeakLog,
                               "«%s» (%s): сохранённая тревога сброшена",
                               committed.name.c_str(),
                               committed.id.c_str());
        return SocketResult::Ok;
    }
    error = "Неизвестный клапан защиты от протечки";
    return SocketResult::NotFound;
}
}  // namespace

/**
 * @brief Detect whether the leak protection settings require the newer binary format.
 * @param[in] config Leak protection module configuration to inspect.
 * @return True when enabled, when zones exist, or when the configuration was edited.
 */
bool has_leaks_settings(const Configuration& config)
{
    return config.enabled || !config.items.empty() || config.revision > 1;
}

/**
 * @brief Parse portable leak protection settings without accepting alarm or valve state.
 * @param[in] json Borrowed zone object with bindings and contact polarity.
 * @param[out] item Zone settings populated during parsing; a failed parse may leave partial data.
 * @return True when the zone shape, bounded fields and sensor declarations are valid.
 */
bool parse_leak_item(const cJSON* json, Item& item)
{
    if (!settings_json_fields(json, {"id", "name", "relayId", "sensors"})
        || !text_field(json, "id", item.id, kSocketMaxIdBytes)
        || !text_field(json, "name", item.name, kSocketMaxNameBytes)
        || !text_field(json, "relayId", item.relayId, 32))
        return false;
    const auto* sensors = cJSON_GetObjectItemCaseSensitive(json, "sensors");
    if (!cJSON_IsArray(sensors) || cJSON_GetArraySize(sensors) < 1
        || cJSON_GetArraySize(sensors) > static_cast<int>(kLeakMaxSensors))
        return false;
    const cJSON* entry;
    cJSON_ArrayForEach(entry, sensors)
    {
        LeakSensor sensor;
        std::string contact;
        if (!settings_json_fields(entry, {"id", "name", "inputId", "contact"})
            || !text_field(entry, "id", sensor.id, kSocketMaxIdBytes)
            || !text_field(entry, "name", sensor.name, kSocketMaxNameBytes)
            || !text_field(entry, "inputId", sensor.inputId, 32)
            || !text_field(entry, "contact", contact, 2) || (contact != "no" && contact != "nc"))
            return false;
        sensor.normallyClosed = contact == "nc";
        item.leakSensors.push_back(std::move(sensor));
    }
    return true;
}

/**
 * @brief Serialize portable settings without RAM valve permission or operative latches.
 * @param[in] item Zone settings and sensor bindings to serialize.
 * @return Owned zone JSON object, or nullptr if allocation fails.
 */
cJSON* leak_item_json(const Item& item)
{
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddStringToObject(root.get(), "id", item.id.c_str())
        || !cJSON_AddStringToObject(root.get(), "name", item.name.c_str())
        || !cJSON_AddStringToObject(root.get(), "relayId", item.relayId.c_str()))
        return nullptr;
    auto* sensors = cJSON_AddArrayToObject(root.get(), "sensors");
    if (!sensors)
        return nullptr;
    for (const auto& sensor : item.leakSensors) {
        Json value(cJSON_CreateObject(), cJSON_Delete);
        if (!value || !cJSON_AddStringToObject(value.get(), "id", sensor.id.c_str())
            || !cJSON_AddStringToObject(value.get(), "name", sensor.name.c_str())
            || !cJSON_AddStringToObject(value.get(), "inputId", sensor.inputId.c_str())
            || !cJSON_AddStringToObject(value.get(), "contact", sensor.normallyClosed ? "nc" : "no")
            || !cJSON_AddItemToArray(sensors, value.get()))
            return nullptr;
        value.release();
    }
    return root.release();
}

/** @brief Immediately revoke all human open permissions and request confirmed OFF. */
void leaks_off_locked()
{
    const auto module = index(ControllerKind::Leaks);
    for (std::size_t i = 0; i < configurations[module].items.size(); ++i) {
        auto& runtime = runtimes[module][i];
        runtime.leakDrySamples = 0;
        runtime.leakDrySinceUs = -1;
        const auto& item = configurations[module].items[i];
        if (!leak_close(item, runtime)) {
            runtime.error = "Закрытие клапана не подтверждено";
            log_controller_fault(kLeakLog, item, runtime, runtime.error, fcplcn::log::Level::Error);
        }
    }
}

/**
 * @brief Persist leak alarms under the published settings identity, independent of RPC deadlines.
 * @return True when the snapshot has been confirmed. Failed writes leave the worker a retry.
 * @pre Hold controller_mutex and the settings writer guard.
 */
bool flush_leak_state_locked()
{
    const OperationContext localOperation{};
    const ScopedOperationContext localScope(localOperation);
    const auto saved = save_states(configurations);
    if (saved == ESP_OK)
        leak_latch_commit_pending = false;
    for (auto& runtime : runtimes[index(ControllerKind::Leaks)]) {
        if (saved == ESP_OK)
            runtime.leakLatchDirty = false;
        else if (runtime.leakLatchDirty)
            runtime.error = "Протечка зафиксирована; сохранение в памяти не подтверждено";
    }
    return saved == ESP_OK;
}

/** @brief Run local leak protection, including while the settings writer is waiting on storage.
 * @param allow_commit True when the current operative journal identity is writable.
 */
void leaks_step_locked(bool allow_commit)
{
    const auto module = index(ControllerKind::Leaks);
    auto& config = configurations[module];
    const auto now = esp_timer_get_time();
    bool persist = false;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        auto& item = config.items[i];
        auto& runtime = runtimes[module][i];
        if (allow_commit && leak_latch_commit_pending
            && std::any_of(
                item.leakSensors.begin(), item.leakSensors.end(), [](const auto& sensor) {
                    return sensor.latched;
                }))
            runtime.leakLatchDirty = true;
        bool ready = true, wetAny = false, newSample = true, newEpoch = false;
        std::array<HardwareIoChannelState, kLeakMaxSensors> inputs{};
        for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
            auto& sensor = item.leakSensors[n];
            bool wet = false;
            const bool valid = leak_input(sensor, inputs[n], wet);
            ready &= valid;
            if (!valid)
                continue;
            const auto bit = static_cast<std::uint16_t>(1u << n);
            const bool known = (runtime.loggedLeakKnown & bit) != 0;
            const bool previous = (runtime.loggedLeakWet & bit) != 0;
            if (previous != wet && (known || wet))
                fcplcn::log::write(wet ? fcplcn::log::Level::Error : fcplcn::log::Level::Info,
                                   kLeakLog,
                                   "«%s» (%s): датчик «%s» (%s) — %s",
                                   item.name.c_str(),
                                   item.id.c_str(),
                                   sensor.name.c_str(),
                                   sensor.inputId.c_str(),
                                   wet ? "обнаружена вода" : "сухо");
            runtime.loggedLeakKnown |= bit;
            if (wet)
                runtime.loggedLeakWet |= bit;
            else
                runtime.loggedLeakWet &= ~bit;
            wetAny |= wet;
            if (wet && !sensor.latched) {
                sensor.latched = true;
                runtime.leakLatchDirty = true;
            }
            newEpoch |= inputs[n].generation != runtime.leakGeneration[n];
            newSample &= inputs[n].updatedAtUs > runtime.leakSampleAt[n];
        }
        HardwareIoChannelState relay;
        const bool outputReady = leak_relay(item, relay);
        const bool changedOutput = !runtime.seenRelay || !outputReady
                                   || runtime.relayGeneration != relay.generation
                                   || relay.value != runtime.leakOpen;
        const bool resetDry = newEpoch || !ready || wetAny || changedOutput;
        if (resetDry) {
            runtime.leakDrySamples = 0;
            runtime.leakDrySinceUs = -1;
        }
        if (ready && !wetAny && newSample) {
            if (runtime.leakDrySinceUs < 0)
                runtime.leakDrySinceUs = now;
            runtime.leakDrySamples = std::min(runtime.leakDrySamples + 1, kPressConfirmSamples);
        }
        for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
            runtime.leakGeneration[n] = inputs[n].generation;
            // Separately polled banks need not advance on the same worker tick.
            if (resetDry || newSample)
                runtime.leakSampleAt[n] = inputs[n].updatedAtUs;
        }
        const bool allowed = config.enabled && config.boardId == board_profile_active().id
                             && worker_error == ESP_OK && !settings_restore_pending() && ready
                             && !wetAny && !newEpoch && outputReady && !changedOutput
                             && state_storage_healthy() && !runtime.leakLatchDirty;
        if (!allowed || !runtime.leakOpen) {
            if (!leak_close(item, runtime))
                runtime.error = "Закрытие клапана не подтверждено";
            else if (!ready)
                runtime.error = "Нет свежих данных датчиков протечки. Реле клапана отключено";
            else if (wetAny)
                runtime.error = "Обнаружена протечка. Реле клапана отключено";
            else if (!config.enabled)
                runtime.error.clear();
            else if (changedOutput || newEpoch)
                runtime.error = "Состояние оборудования изменилось. Реле клапана отключено";
            else if (state_storage_healthy())
                runtime.error.clear();
        }
        if (allow_commit && runtime.leakLatchDirty
            && (runtime.lastAttemptUs < 0 || now - runtime.lastAttemptUs >= kRetryUs)) {
            persist = true;
            runtime.lastAttemptUs = now;
        }
    }
    if (allow_commit)
        leak_latch_commit_pending = false;
    // Safety OFF happens before the state-memory transaction, including on failure.
    if (persist)
        flush_leak_state_locked();
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        auto& runtime = runtimes[module][i];
        if (!config.enabled && runtime.error.empty()) {
            runtime.loggedFault.clear();
            continue;
        }
        const bool storageFault = runtime.leakLatchDirty && !state_storage_healthy();
        const auto* fault = storageFault
                                ? "Протечка зафиксирована; сохранение в памяти не подтверждено"
                                : runtime.error.c_str();
        const auto level = storageFault || runtime.error == "Закрытие клапана не подтверждено"
                               ? fcplcn::log::Level::Error
                               : fcplcn::log::Level::Warning;
        log_controller_fault(kLeakLog, item, runtime, fault, level);
    }
}

/**
 * @brief Keep leaks observed against the old settings when the new settings reuse the same input.
 * @param[in,out] replacement Configuration to publish after the settings write.
 * @pre Hold the controller mutex. Flush carried flags after publishing and before acknowledging.
 */
void carry_leak_latches(Configurations& replacement)
{
    const auto module = index(ControllerKind::Leaks);
    if (replacement[module].boardId != configurations[module].boardId)
        return;
    for (auto& item : replacement[module].items)
        for (auto& sensor : item.leakSensors)
            for (const auto& previous : configurations[module].items)
                for (const auto& observed : previous.leakSensors)
                    if (observed.inputId == sensor.inputId && observed.latched && !sensor.latched) {
                        sensor.latched = true;
                        leak_latch_commit_pending = true;
                    }
}

/**
 * @brief Read a zone's valve feedback and leak contacts with storage/latch diagnostics.
 * @param config Owning leak-protection module.
 * @param row Valid configuration and runtime row index.
 * @return Typed physical observations and retained alarm state.
 * @pre Hold controller_mutex.
 */
LeakStatus leak_status_locked(const Configuration& config, std::size_t row)
{
    const auto& item = config.items[row];
    const auto& runtime = runtimes[index(ControllerKind::Leaks)][row];
    LeakStatus status;
    bool ready = true, wet_any = false;
    for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
        const auto& sensor = item.leakSensors[n];
        HardwareIoChannelState input;
        bool wet = false;
        const bool valid = leak_input(sensor, input, wet);
        ready &= valid;
        wet_any |= valid && wet;
        status.latched |= sensor.latched;
        if (valid)
            status.wet[n] = wet;
    }
    HardwareIoChannelState relay;
    const bool output_ready = leak_relay(item, relay);
    status.available = initialized && config.enabled && worker_error == ESP_OK
                       && config.boardId == board_profile_active().id && !settings_restore_pending()
                       && ready && output_ready;
    if (output_ready)
        status.valveOpen = relay.value;
    status.error = runtime.error.c_str();
    if (!output_ready)
        status.error = "Нет подтверждения состояния клапана";
    else if (relay.value && !runtime.leakOpen)
        status.error = "Закрытие клапана не подтверждено";
    else if (!ready)
        status.error = "Нет свежих данных датчиков протечки";
    else if (!state_storage_healthy() || runtime.leakLatchDirty)
        status.error = "Сохранение состояний защиты не подтверждено";
    else if (config.enabled && !wet_any && !leak_dry(item, runtime))
        status.error = "Ожидается подтверждение сухих входов";
    return status;
}

/**
 * @brief Return physical observations and per-sensor retained alarms without mutating I/O.
 * @return Owned status JSON, or nullptr if it cannot be constructed.
 */
cJSON* leaks_status_locked()
{
    const auto module = index(ControllerKind::Leaks);
    const auto& config = configurations[module];
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    // An empty fallback after a storage fault is not evidence that no zones were configured.
    if ((!initialized || worker_error != ESP_OK || (config.items.empty() && !service_error.empty()))
        && !cJSON_AddStringToObject(root.get(),
                                    "error",
                                    service_error.empty() ? "Защита от протечек недоступна"
                                                          : service_error.c_str()))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    auto* relays = ports ? cJSON_AddArrayToObject(ports, "relays") : nullptr;
    auto* inputs = ports ? cJSON_AddArrayToObject(ports, "inputs") : nullptr;
    if (!items || !relays || !inputs)
        return nullptr;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        Json relay(cJSON_CreateString(board.relays[i].name), cJSON_Delete);
        if (!relay || !cJSON_AddItemToArray(relays, relay.get()))
            return nullptr;
        relay.release();
    }
    for (std::size_t i = 0; i < board.inputCount; ++i) {
        Json input(cJSON_CreateString(board.inputs[i].name), cJSON_Delete);
        if (!input || !cJSON_AddItemToArray(inputs, input.get()))
            return nullptr;
        input.release();
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        const auto status = leak_status_locked(config, i);
        Json row(leak_item_json(item), cJSON_Delete);
        auto* sensors = row ? cJSON_GetObjectItemCaseSensitive(row.get(), "sensors") : nullptr;
        if (!sensors)
            return nullptr;
        for (std::size_t n = 0; n < item.leakSensors.size(); ++n) {
            auto* value = cJSON_GetArrayItem(sensors, n);
            if (!add_optional_bool(value, "wet", status.wet[n])
                || !cJSON_AddBoolToObject(value, "latched", item.leakSensors[n].latched))
                return nullptr;
        }
        if (!cJSON_AddBoolToObject(row.get(), "latched", status.latched)
            || !cJSON_AddBoolToObject(row.get(), "available", status.available)
            || !add_optional_bool(row.get(), "valveOpen", status.valveOpen)
            || !(*status.error == '\0' ? cJSON_AddNullToObject(row.get(), "error")
                                       : cJSON_AddStringToObject(row.get(), "error", status.error))
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return root.release();
}

/**
 * @brief Commit validated wiring only after closing previous and replacement valve outputs.
 * @param[in] request Configuration revision, module permission and full wiring document.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in,out] lock Held controller state lock, released briefly during persistence.
 * @return Operation outcome after checking configuration, relay feedback and storage.
 */
ControllerResult
update_leaks_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock)
{
    const auto module = index(ControllerKind::Leaks);
    const auto& config = configurations[module];
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    if (!settings_json_fields(request, {"baseRevision", "enabled", "items"})
        || !leak_revision(revision) || !cJSON_IsBool(enabled) || !cJSON_IsArray(items)
        || cJSON_GetArraySize(items) > static_cast<int>(kSocketMaxItems))
        return SocketResult::InvalidInput;
    if (revision->valuedouble != config.revision)
        return SocketResult::Conflict;
    auto next = configurations;
    auto& replacement = next[module];
    replacement = Configuration{};
    replacement.revision = config.revision;
    replacement.boardId = board_profile_active().id;
    replacement.enabled = cJSON_IsTrue(enabled);
    const cJSON* json;
    cJSON_ArrayForEach(json, items)
    {
        Item item;
        if (!parse_leak_item(json, item))
            return SocketResult::InvalidInput;
        // Renaming/reordering never clears an alarm from the same physical contact.
        for (auto& sensor : item.leakSensors)
            for (const auto& old : config.items)
                for (const auto& saved : old.leakSensors)
                    if (sensor.inputId == saved.inputId)
                        sensor.latched |= saved.latched;
        replacement.items.push_back(std::move(item));
    }
    if (!valid_configuration(replacement, true, ControllerKind::Leaks))
        return SocketResult::InvalidInput;
    if (item_count(next) > kSocketMaxItems || resource_conflict(next, true)) {
        error = "Реле или вход датчика уже используются";
        return SocketResult::Conflict;
    }
    if (same_configuration(config, replacement)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (config.revision == UINT32_MAX)
        return SocketResult::Conflict;
    ++replacement.revision;
    leaks_off_locked();
    bool closed = true;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        HardwareIoChannelState relay;
        closed &= leak_relay(config.items[i], relay) && !relay.value;
    }
    for (const auto& item : replacement.items) {
        Runtime unused;
        closed &= leak_close(item, unused);
    }
    if (!closed)
        return unavailable(error, "Закрытие клапанов перед изменением настроек не подтверждено");
    if (save(next, &lock) != ESP_OK) {
        error = "Не удалось сохранить защиту от протечки. Реле клапанов отключены";
        return SocketResult::StorageError;
    }
    configurations = std::move(next);
    runtimes[module].assign(configurations[module].items.size(), Runtime{});
    const auto result = apply_relay_recovery_policies();
    if (result != ESP_OK) {
        worker_error = result;
        leaks_off_locked();
        return unavailable(error, "Защита восстановления клапанов недоступна");
    }
    error.clear();
    return SocketResult::Ok;
}
}  // namespace fcplcn::controllers::detail

/** @endcond */

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Execute an explicit local human valve command.
 * @param[in] request Exact id/open object with mandatory baseRevision for opening.
 * @param[out] error Failure diagnostic, cleared on success.
 * @return Confirmed operation or a validation, configuration, hardware or storage error.
 * @endcond
 */
ControllerResult controller_leak_set_valve(const cJSON* request, std::string& error)
{
    return fcplcn::controllers::detail::valve_command(request, error, false, 0);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Execute an explicit management valve command before its delivery expiry.
 * @param[in] request Exact id/open object with baseRevision and optional automatic flag for
 * opening.
 * @param[in] expiresAtUptimeMs Absolute monotonic uptime deadline in milliseconds.
 * @param[out] error Failure diagnostic, cleared on success.
 * @return Confirmed operation or a validation, configuration, hardware or storage error.
 * @endcond
 */
ControllerResult controller_leak_set_valve_until(const cJSON* request,
                                                 std::int64_t expiresAtUptimeMs,
                                                 std::string& error)
{
    return fcplcn::controllers::detail::valve_command(request, error, true, expiresAtUptimeMs);
}
