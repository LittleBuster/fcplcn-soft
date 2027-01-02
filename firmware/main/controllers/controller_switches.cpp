/**
 * @file controller_switches.cpp
 * @brief Autonomous button sampling, switch restoration and worker scheduling.
 */
#include "controllers/controller_internal.h"
#include "controllers/controller_event_log.h"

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
 * @brief Restore the pre-command level even if the request expired during persistence.
 * @param[in] id Relay still owned by the switch transaction.
 * @param[in] previous Level to restore under the existing controller lock.
 * @return Driver confirmation or the rollback error.
 */
static esp_err_t restore_switch_relay(std::string_view id, bool previous)
{
    const OperationContext local{};
    const ScopedOperationContext rollback_scope(local);
    return hardware_io_set_relay(id, previous);
}

/**
 * @brief Read fresh physical snapshots for a switch row on the active board.
 * @param[in] config Owning module configuration.
 * @param[in] item Relay binding and optional button input.
 * @return Relay/input snapshots with readiness flags; an absent optional input is ready.
 * @note Hardware reads use their own lock; a mismatched board leaves the relay unavailable.
 */
Observation observe(const Configuration& config, const Item& item)
{
    Observation observation;
    if (config.boardId != board_profile_active().id)
        return observation;
    observation.relayReady = hardware_io_read_relay(item.relayId, observation.relay) == ESP_OK
                             && observation.relay.valid && observation.relay.fresh;
    if (!item.inputId.empty())
        observation.inputReady = hardware_io_read_input(item.inputId, observation.input) == ESP_OK
                                 && observation.input.valid && observation.input.fresh;
    return observation;
}

/**
 * @brief Return a common unavailable result with a caller-visible diagnostic.
 * @param[out] error Replaced failure text.
 * @param[in] message Borrowed diagnostic copied into error.
 * @return SocketResult::Unavailable.
 */
SocketResult unavailable(std::string& error, const char* message)
{
    error = message;
    return SocketResult::Unavailable;
}

/**
 * @brief Report that a command missed its monotonic delivery deadline.
 * @param[out] error Replaced deadline-expired diagnostic.
 * @return SocketResult::Conflict; no hardware or storage access is performed.
 */
SocketResult expired(std::string& error)
{
    error = "Истёк срок выполнения команды";
    return SocketResult::Conflict;
}

/**
 * @brief Test an optional absolute ESP uptime deadline in microseconds.
 * @param[in] deadlineUs Nonzero absolute deadline; zero means unlimited delivery time.
 * @return True when the current monotonic time has reached or passed the deadline.
 */
bool deadline_expired(std::int64_t deadlineUs)
{
    return !operation_permitted() || (deadlineUs != 0 && esp_timer_get_time() >= deadlineUs);
}

/**
 * @brief Execute a serialized static-switch transaction while the controller lock is held.
 * @details Order: fresh observation, deadline-aware write/readback, state memory journal
 * commit, then RAM/ACK. Failure retains the last durable state and requests its
 * physical rollback. The hardware service never queues a failed new ON.
 * @param[in] kind Static-switch module (Sockets or Lights).
 * @param[in] item_index Existing row index in that module and its runtime vector.
 * @param[in] on Requested confirmed logical relay state.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in] deadlineUs Optional absolute uptime delivery deadline in microseconds; zero is
 * unlimited.
 * @param[in] localPress True when a debounced physical input requested the change.
 * @return Command confirmation or disabled/unavailable/expiry/storage failure.
 * @pre The caller holds controller_mutex and an outer settings write guard.
 */
SocketResult set_state_locked(ControllerKind kind,
                              std::size_t item_index,
                              bool on,
                              std::string& error,
                              std::int64_t deadlineUs,
                              bool localPress)
{
    if (deadline_expired(deadlineUs))
        return expired(error);
    const auto module = index(kind);
    auto& config = configurations[module];
    auto& item = config.items[item_index];
    auto& transient = runtimes[module][item_index];
    const auto* tag = controller_log_module(kind);
    const auto* source = localPress ? "кнопка" : "команда";
    if (!config.enabled) {
        error = "Модуль выключен";
        return SocketResult::Disabled;
    }
    if (worker_error != ESP_OK || config.boardId != board_profile_active().id)
        return unavailable(error, "Контроллер недоступен для активной платы");
    const auto observation = observe(config, item);
    if (deadline_expired(deadlineUs))
        return expired(error);
    if (!observation.relayReady) {
        log_controller_fault(tag, item, transient, "Нет свежих данных назначенного реле");
        return unavailable(error, "Нет свежих данных назначенного реле");
    }
    const bool previous = item.state;
    if (deadline_expired(deadlineUs))
        return expired(error);
    const bool changed = observation.relay.value != on;
    if (changed) {
        const auto result = deadlineUs != 0
                                ? hardware_io_set_relay_until(item.relayId, on, deadlineUs)
                                : hardware_io_set_relay(item.relayId, on);
        if (deadlineUs != 0 && result == ESP_ERR_TIMEOUT)
            return expired(error);
        if (result != ESP_OK) {
            transient.error = "Реле не подтвердило новое состояние";
            log_controller_fault(tag, item, transient, transient.error, fcplcn::log::Level::Error);
            transient.lastAttemptUs = -1;
            return unavailable(error, transient.error.c_str());
        }
    }
    if (previous == on && state_storage_healthy()) {
        log_controller_output(tag, item, transient, 0, on, "реле", item.relayId, changed, source);
        log_controller_fault(tag, item, transient, {});
        transient.error.clear();
        error.clear();
        return SocketResult::Ok;
    }
    Configurations next = configurations;
    next[module].items[item_index].state = on;
    if (save_states(next) != ESP_OK) {
        // Physical readback precedes persistence; RAM/ACK follows persistence.
        // Failed persistence rolls hardware back to the last durable state.
        const auto restored = restore_switch_relay(item.relayId, previous);
        transient.error = "Не удалось сохранить состояние в памяти состояний";
        log_controller_fault(tag,
                             item,
                             transient,
                             restored == ESP_OK
                                 ? "Сохранение не подтверждено, прежнее реле восстановлено"
                                 : "Сохранение и возврат реле не подтверждены",
                             fcplcn::log::Level::Error);
        transient.lastAttemptUs = -1;
        error = transient.error;
        return SocketResult::StorageError;
    }
    item.state = on;
    log_controller_output(tag, item, transient, 0, on, "реле", item.relayId, changed, source);
    log_controller_fault(tag, item, transient, {});
    transient.error.clear();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Establish input generation and release state without synthesizing a button press.
 * @param[in,out] transient Row debounce state to reset from this observation.
 * @param[in] input Valid fresh snapshot whose value is normalized to logical release.
 * @note A held contact at boot/recovery stays disarmed until its release is observed.
 */
void baseline(Runtime& transient, const HardwareIoChannelState& input)
{
    transient.baseline = true;
    // value is normalized to release; level still contains the physical HIGH/LOW.
    // A held contact at boot/recovery is never interpreted as a new press.
    transient.armed = input.value;
    transient.lowSamples = 0;
    transient.inputTransitions = input.transitions;
    transient.highSinceUs = input.value ? input.updatedAtUs : -1;
    transient.lockoutUntilUs = 0;
    transient.lastInputUs = input.updatedAtUs;
    transient.inputGeneration = input.generation;
}

/**
 * @brief Consume one contact press from distinct fresh samples using profile polarity.
 * @details First/recovered closed contact is only a baseline. An armed release->press toggles
 * after three consecutive distinct pressed observations, then locks out for 300 ms.
 * Rearming requires released contact over
 * at least two observations and 50 ms. A failed action still consumes the press;
 * held contact and release never repeat it. Shared by switches and thermostat flags.
 * @param[in,out] transient Row debounce state updated even when a press is rejected or consumed.
 * @param[in] rawInput Valid fresh physical input observation, including acquisition timestamp and
 * generation.
 * @param[in] inputId Known input identifier used to obtain the board's contact polarity.
 * @return True only once after three distinct pressed samples outside the lockout period.
 * @pre The caller serializes access to transient and has rejected unavailable input snapshots.
 */
bool button_press(Runtime& transient,
                  const HardwareIoChannelState& rawInput,
                  std::string_view inputId)
{
    auto input = rawInput;
    input.value = !input_contact_closed(inputId, rawInput.level);
    if (!transient.baseline || transient.inputGeneration != input.generation
        || input.updatedAtUs < transient.lastInputUs) {
        baseline(transient, input);
        return false;
    }
    if (input.updatedAtUs <= transient.lastInputUs)
        return false;
    transient.lastInputUs = input.updatedAtUs;
    // The driver can observe a complete bounce between worker steps. Count the
    // current sample as the first of a new interval, even if its level is unchanged.
    if (transient.inputTransitions != input.transitions) {
        transient.inputTransitions = input.transitions;
        transient.lowSamples = 0;
        transient.highSinceUs = -1;
    }
    const auto now = esp_timer_get_time();
    if (input.value) {
        transient.lowSamples = 0;
        if (!transient.armed) {
            if (transient.highSinceUs < 0)
                transient.highSinceUs = input.updatedAtUs;
            else if (now >= transient.lockoutUntilUs
                     && input.updatedAtUs - transient.highSinceUs >= kDebounceUs)
                transient.armed = true;
        }
        return false;
    }
    transient.highSinceUs = -1;
    if (!transient.armed || now < transient.lockoutUntilUs) {
        transient.lowSamples = 0;
        return false;
    }
    if (++transient.lowSamples < kPressConfirmSamples)
        return false;
    transient.lowSamples = 0;
    transient.armed = false;
    transient.lockoutUntilUs = now + kPressLockoutUs;
    return true;
}

/**
 * @brief Keep safety outputs OFF after a full import has been committed.
 * @param reason Runtime diagnostic while ordinary controller writes are paused.
 * @pre Hold controller_mutex. This path does not acquire a settings writer or persist state.
 */
void settings_safety_off_locked(std::string_view reason)
{
    heating_off_locked();
    leaks_off_locked();
    tanks_off_locked(reason);
    irrigation_off_locked();
    const auto module = index(ControllerKind::Thermostats);
    const auto& config = configurations[module];
    if (config.boardId != board_profile_active().id)
        return;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        auto& runtime = runtimes[module][i];
        runtime.thermostatDemand = false;
        runtime.sensorHealthy = false;
        runtime.error = reason;
        HardwareIoChannelState relay;
        if (hardware_io_read_relay(config.items[i].relayId, relay) != ESP_OK || !relay.valid
            || !relay.fresh || relay.value) {
            if (hardware_io_set_relay(config.items[i].relayId, false) != ESP_OK)
                runtime.error += "; выключение не подтверждено";
        }
    }
}

/**
 * @brief Advance saved switches, button edges and autonomous thermostats once.
 * @details Continue protective control on the current bindings during persistence. Defer new
 * ON writes and changes to saved states. Once an import is durable, force safety OFF until reboot.
 * @note Called by the dedicated worker and the host-test hook; networking is not required.
 */
void worker_step()
{
    SettingsWriteGuard mutation(SettingsWriteGuard::Mode::Try);
    std::unique_lock transaction(controller_mutation_mutex, std::defer_lock);
    if (mutation)
        static_cast<void>(transaction.try_lock());
    std::lock_guard lock(controller_mutex);
    if (!initialized)
        return;
    consume_staging_error_locked();
    power_step_locked();
    if (settings_restore_pending()) {
        if (worker_error == ESP_OK)
            security_step_locked(false);
        settings_safety_off_locked("Импорт сохранён: безопасный OFF до перезагрузки");
        return;
    }
    if (worker_error != ESP_OK) {
        heating_off_locked();
        leaks_off_locked();
        irrigation_off_locked();
        return;
    }
    if (!mutation || controller_save_active) {
        security_step_locked(false);
        leaks_step_locked(false);
        tanks_step_locked(false);
        irrigation_step_locked(false);
        thermostats_step_locked(false);
        heating_step_locked(false);
        // Never wait on the settings writer before driving safety outputs.
        preserve_pending_alarms();
        return;
    }
    if (!transaction)
        return;
    for (std::size_t module = 0; module < kRelayControllerCount; ++module) {
        auto& config = configurations[module];
        auto& runtime = runtimes[module];
        const auto kind = static_cast<ControllerKind>(module);
        const auto* tag = controller_log_module(kind);
        if (config.boardId != board_profile_active().id)
            continue;
        for (std::size_t i = 0; i < config.items.size(); ++i) {
            auto& item = config.items[i];
            auto& transient = runtime[i];
            auto observation = observe(config, item);
            if (!observation.relayReady) {
                log_controller_fault(tag, item, transient, "Нет свежих данных назначенного реле");
                transient.baseline = false;
                transient.lastAttemptUs = -1;
                continue;
            }
            if (!transient.seenRelay || transient.relayGeneration != observation.relay.generation) {
                transient.baseline = false;
                transient.seenRelay = true;
                transient.relayGeneration = observation.relay.generation;
                transient.lastAttemptUs = -1;
            }
            const auto now = esp_timer_get_time();
            if (observation.relay.value != item.state) {
                log_controller_output(tag,
                                      item,
                                      transient,
                                      0,
                                      observation.relay.value,
                                      "реле",
                                      item.relayId,
                                      false,
                                      "изменение обратной связи");
                transient.baseline = false;
                if (transient.lastAttemptUs < 0 || now - transient.lastAttemptUs >= kRetryUs) {
                    transient.lastAttemptUs = now;
                    if (hardware_io_set_relay(item.relayId, item.state) != ESP_OK) {
                        transient.error = "Реле не подтвердило сохранённое состояние";
                        log_controller_fault(
                            tag, item, transient, transient.error, fcplcn::log::Level::Error);
                        continue;
                    }
                    observation = observe(config, item);
                    if (observation.relayReady && observation.relay.value == item.state)
                        log_controller_output(tag,
                                              item,
                                              transient,
                                              0,
                                              item.state,
                                              "реле",
                                              item.relayId,
                                              false,
                                              "восстановление сохранённого состояния");
                }
                if (!observation.relayReady || observation.relay.value != item.state)
                    continue;
            }
            log_controller_output(
                tag, item, transient, 0, observation.relay.value, "реле", item.relayId);
            if (state_storage_healthy()) {
                // Fresh feedback now matches the durable state, including after an automatic retry.
                transient.error.clear();
                log_controller_fault(
                    tag, item, transient, observation.inputReady ? "" : "Нет свежих данных кнопки");
            }
            // Conflicting legacy inputs retain config/state but must not toggle
            // multiple consumers. Relay/manual restoration remains available.
            if (!config.enabled || item.inputId.empty() || !observation.inputReady
                || claim_count(configurations, ResourceKind::Input, item.inputId) > 1) {
                transient.baseline = false;
                continue;
            }
            if (!button_press(transient, observation.input, item.inputId))
                continue;
            std::string error;
            set_state_locked(kind, i, !item.state, error, 0, true);
        }
    }
    leaks_step_locked();
    tanks_step_locked();
    irrigation_step_locked();
    meteo_log_step_locked();
    thermostats_step_locked();
    heating_step_locked();
    security_step_locked();
    buttons_step_locked();
    // Let safety shutdowns run first. The next cycle must collect fresh control inputs.
    recheck_state_storage_locked();
}

/**
 * @brief Run autonomous controller steps in the dedicated FreeRTOS task.
 * @note The unused FreeRTOS task argument is ignored. Each step is followed by a 20 ms delay;
 * I/O and storage work occur in this task rather than the HTTP or MQTT callback.
 */
void worker(void*)
{
    const auto watchdog = runtime_task_start(RuntimeTask::Controllers);
    if (watchdog != ESP_OK)
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "controllers",
                           "Не удалось подключить контроль задачи автоматики: %s",
                           esp_err_to_name(watchdog));
    while (true) {
        worker_step();
        runtime_task_heartbeat();
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

/**
 * @brief Request previous relay levels for already-applied static-switch changes.
 * @param[in,out] changes Transaction journal, traversed in reverse application order.
 * @note Rollback is best effort; hardware failures are not converted into a confirmed physical
 * state. The caller retains the previous durable configuration and reports the transaction failure.
 */
void rollback(std::vector<RelayChange>& changes)
{
    for (auto it = changes.rbegin(); it != changes.rend(); ++it) {
        if (it->changed)
            restore_switch_relay(it->id, it->previous);
    }
}

/**
 * @brief Push immutable-per-claim recovery metadata after init or a config commit.
 * @details Thermostat relays remain Controller-owned even when disabled. Their
 * OFF/reassignment is confirmed before persistence, and policy release follows
 * commit. No policy changes occur on a failed config save. Lock order stays
 * controller -> hardware; the driver never calls an owner in reverse.
 * @return ESP_OK when every active-board relay policy was applied, or the first hardware error.
 * @pre The caller holds controller_mutex and applies only committed controller bindings.
 */
esp_err_t apply_relay_recovery_policies()
{
    const auto& board = board_profile_active();
    const auto& thermostats = configurations[index(ControllerKind::Thermostats)].items;
    const auto& heating = configurations[index(ControllerKind::Heating)].heating;
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto* id = board.relays[i].name;
        const auto& tanks = configurations[index(ControllerKind::Tanks)].items;
        const auto& rules = configurations[index(ControllerKind::Irrigation)].items;
        const auto& leaks = configurations[index(ControllerKind::Leaks)].items;
        const bool controlled =
            std::any_of(leaks.begin(),
                        leaks.end(),
                        [&](const auto& item) {
                            return item.relayId == id;
                        })
            || std::any_of(rules.begin(),
                           rules.end(),
                           [&](const auto& rule) {
                               return rule.relayId == id;
                           })
            || std::any_of(tanks.begin(),
                           tanks.end(),
                           [&](const auto& item) {
                               return item.pumpRelayId == id || item.valveRelayId == id;
                           })
            || id == heating.boilerRelayId || id == heating.pumpRelayId
            || id == heating.restartRelayId
            || id == configurations[index(ControllerKind::Security)].security.sirenRelayId
            || std::any_of(thermostats.begin(), thermostats.end(), [&](const auto& item) {
                   return item.relayId == id;
               });
        const auto error = hardware_io_set_relay_recovery(
            id, controlled ? HardwareRelayRecovery::Controller : HardwareRelayRecovery::Buffered);
        if (error != ESP_OK)
            return error;
    }
    return ESP_OK;
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
