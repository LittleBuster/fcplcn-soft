/**
 * @file socket_controller.cpp
 * @brief Public controller commands and backwards-compatible Sockets facade.
 * @details Dedicated modules implement model validation, storage, switches, Meteo,
 * thermostats and status. This file owns only API orchestration and test adapters.
 */
#include "controllers/controller_internal.h"
#include "controllers/controller_event_log.h"
#include "controllers/security_sync.h"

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

using namespace fcplcn::controllers::detail;

namespace {
esp_err_t startup_configuration_result = ESP_ERR_INVALID_STATE;  // Guarded by controller_mutex.

/**
 * @brief Bind hardware actions to all controller modules, including currently disabled owners.
 * @pre Hold controller_mutex throughout capture or comparison.
 * @return Controller revisions in fixed slot order, separated to preserve field boundaries.
 */
std::string relay_config_locked()
{
    constexpr auto max_bytes = kControllerCount * 11 - 1;  // Ten decimal digits per uint32_t.
    static_assert(max_bytes <= kRelayConfigMaxBytes);
    std::string token;
    token.reserve(max_bytes);
    for (const auto& module : configurations) {
        if (!token.empty())
            token += '.';
        token += std::to_string(module.revision);
    }
    return token;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Load shared controller storage, register relay recovery policies and start one worker.
 * @param[out] configurationResult Optional status of loading or initializing the configuration.
 * @return ESP_OK, a recovery-policy error or a worker-allocation error.
 * @details Requires initialized NVS, hardware services and an active board profile.
 * Missing/corrupt controller storage remains diagnostic and starts disabled; cold
 * boot never restores a thermostat ON demand. Call once before serving commands.
 * @endcond
 */
esp_err_t controllers_init(esp_err_t* configurationResult)
{
    if (configurationResult)
        *configurationResult = ESP_ERR_INVALID_STATE;
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (initialized) {
        if (configurationResult)
            *configurationResult = startup_configuration_result;
        return worker_error;
    }
    configurations = defaults();
    bool board_mismatch = false;
    auto result = load(configurations, board_mismatch);
    if (result == ESP_ERR_NVS_NOT_FOUND)
        result = save(configurations);
    startup_configuration_result = result;
    if (configurationResult)
        *configurationResult = result;
    if (result != ESP_OK) {
        service_error = board_mismatch
                            ? "Сохранённые контроллеры относятся к другой аппаратной плате"
                            : "Настройки контроллеров повреждены или недоступны; модули выключены";
        fcplcn::log::write(fcplcn::log::Level::Error,
                           "controllers",
                           "%s (%s)",
                           service_error.c_str(),
                           esp_err_to_name(result));
    }
    for (std::size_t module = 0; module < kControllerCount; ++module)
        runtimes[module].assign(configurations[module].items.size(), Runtime{});
    heating_protection_load_locked();
    power_reset_locked();
    heating_set_inhibit_locked({});
    heating_off_locked();
    leaks_off_locked();
    worker_error = apply_relay_recovery_policies();
    if (worker_error != ESP_OK) {
        service_error = "Защита восстановления реле недоступна; контроллеры не запущены";
    } else {
        apply_meteo_config();
        apply_security_config();
        if (xTaskCreate(worker, "fcplcn_controls", 8192, nullptr, 3, nullptr) != pdPASS) {
            worker_error = ESP_ERR_NO_MEM;
            service_error = "Не удалось запустить автономные контроллеры";
        }
    }
    initialized = true;
    return worker_error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set and persist a Sockets/Lights item; other kinds reject manual demand writes.
 * @param kind Sockets or Lights.
 * @param id Configured item ID.
 * @param on Logical target state.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected switch module revision, or zero for a legacy request.
 * @return Confirmation, disabled/not-found result, or I/O/storage error.
 * @endcond
 */
ControllerResult controller_set_state(ControllerKind kind,
                                      std::string_view id,
                                      bool on,
                                      std::string& error,
                                      std::uint32_t baseRevision)
{
    if (!valid_kind(kind)) {
        error = "Неизвестный контроллер";
        return SocketResult::NotFound;
    }
    if (kind == ControllerKind::Meteo || kind == ControllerKind::Thermostats
        || kind == ControllerKind::Security || kind == ControllerKind::Tanks
        || kind == ControllerKind::Irrigation || kind == ControllerKind::Leaks
        || kind == ControllerKind::Heating || kind == ControllerKind::Power) {
        error = "Этот контроллер не поддерживает ручное SET";
        return SocketResult::InvalidInput;
    }
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!initialized)
        return unavailable(error, "Контроллер ещё не запущен");
    const auto& config = configurations[index(kind)];
    if (baseRevision != 0 && baseRevision != config.revision) {
        error = "Привязка канала изменилась. Обновите состояние";
        return SocketResult::Conflict;
    }
    for (std::size_t i = 0; i < config.items.size(); ++i)
        if (id == config.items[i].id)
            return set_state_locked(kind, i, on, error);
    error = "Неизвестный элемент контроллера";
    return SocketResult::NotFound;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Execute a switch SET within an absolute delivery deadline.
 * @param kind Sockets or Lights.
 * @param id Configured item ID.
 * @param on Logical target state.
 * @param expiresAtUptimeMs Monotonic deadline in milliseconds, not a state lease.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected switch module revision, or zero for a legacy request.
 * @return Conflict on expiry; otherwise the normal switch SET result.
 * @details Checks expiry after lock waits, observations and immediately before
 * hardware actuation. An expired ON is never queued for a later recovery.
 * @endcond
 */
ControllerResult controller_set_state_until(ControllerKind kind,
                                            std::string_view id,
                                            bool on,
                                            std::int64_t expiresAtUptimeMs,
                                            std::string& error,
                                            std::uint32_t baseRevision)
{
    if (!valid_kind(kind)) {
        error = "Неизвестный контроллер";
        return SocketResult::NotFound;
    }
    if (kind == ControllerKind::Meteo || kind == ControllerKind::Thermostats
        || kind == ControllerKind::Security || kind == ControllerKind::Tanks
        || kind == ControllerKind::Irrigation || kind == ControllerKind::Leaks
        || kind == ControllerKind::Heating || kind == ControllerKind::Power) {
        error = "Этот контроллер не поддерживает ручное SET";
        return SocketResult::InvalidInput;
    }
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (expiresAtUptimeMs <= 0)
        return expired(error);
    if (expiresAtUptimeMs > std::numeric_limits<std::int64_t>::max() / 1000) {
        error = "Некорректный срок выполнения команды";
        return SocketResult::InvalidInput;
    }
    const auto deadlineUs = expiresAtUptimeMs * 1000;
    if (deadline_expired(deadlineUs))
        return expired(error);
    if (!initialized)
        return unavailable(error, "Контроллер ещё не запущен");
    const auto& config = configurations[index(kind)];
    if (baseRevision != 0 && baseRevision != config.revision) {
        error = "Привязка канала изменилась. Обновите состояние";
        return SocketResult::Conflict;
    }
    for (std::size_t i = 0; i < config.items.size(); ++i)
        if (id == config.items[i].id)
            return set_state_locked(kind, i, on, error, deadlineUs);
    error = "Неизвестный элемент контроллера";
    return SocketResult::NotFound;
}

// namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Confirm a thermostat's durable operative flag without writing its heat/cool demand.
 * @param id Configured thermostat ID.
 * @param enabled Permission for autonomous regulation; master OFF still prevents output ON.
 * @param baseRevision Expected configuration revision, or zero for a legacy request.
 * @param[out] error Failure diagnostic.
 * @return Confirmation or I/O/storage failure; config revision is unchanged.
 * @details I/O/storage failure inhibits output OFF in RAM, retaining the last
 * confirmed flag. Only an explicit successful flag command clears that inhibit;
 * config editing and a held button cannot clear it. Input/sensor faults do not
 * constitute a manual relay override or an enabled-flag lease.
 * @endcond
 */
ControllerResult controller_thermostat_set_enabled(std::string_view id,
                                                   bool enabled,
                                                   std::string& error,
                                                   std::uint32_t baseRevision)
{
    return thermostat_enabled_command(id, enabled, error, false, 0, baseRevision);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Change an operative flag only if accepted before a monotonic deadline.
 * @param id Configured thermostat ID.
 * @param enabled New durable operative flag.
 * @param expiresAtUptimeMs Delivery deadline in milliseconds; not a regulation lease.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected configuration revision, or zero when unspecified.
 * @return Conflict on expiry, or the normal operative-flag command result.
 * @details A timely NVS operation may finish after the deadline. If expiry occurs
 * after a safety OFF but before storage acceptance, the flag stays unchanged and
 * RAM inhibit holds OFF. This API never directly energizes the relay.
 * @endcond
 */
ControllerResult controller_thermostat_set_enabled_until(std::string_view id,
                                                         bool enabled,
                                                         std::int64_t expiresAtUptimeMs,
                                                         std::string& error,
                                                         std::uint32_t baseRevision)
{
    return thermostat_enabled_command(id, enabled, error, true, expiresAtUptimeMs, baseRevision);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Capture the current controller revisions before sampling relay levels.
 * @return Opaque token to return unchanged with a manual relay request.
 * @endcond
 */
std::string controllers_relay_config()
{
    std::lock_guard lock(controller_mutex);
    return relay_config_locked();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Route a raw relay request through its owner while holding the ownership lock.
 * @param relayId Profile relay name.
 * @param on Logical target state.
 * @param[out] error Failure diagnostic.
 * @param relayConfig Token from the displayed hardware snapshot, empty for legacy callers.
 * @return Conflict on changed assignments or protected ownership, otherwise the write result.
 * @details Thermostat-owned relays reject manual writes even when disabled.
 * Unowned manual outputs have RAM recovery intent but no durable controller state.
 * @endcond
 */
ControllerResult controllers_set_relay(std::string_view relayId,
                                       bool on,
                                       std::string& error,
                                       std::string_view relayConfig)
{
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!operation_permitted())
        return expired(error);
    if (!initialized)
        return unavailable(error, "Контроллеры ещё не запущены");
    if (!relayConfig.empty() && relayConfig != relay_config_locked()) {
        error = "Настройки изменились. Проверьте назначение реле перед повтором.";
        return SocketResult::Conflict;
    }
    if (relayId == configurations[index(ControllerKind::Security)].security.sirenRelayId) {
        error = "Реле принадлежит сирене охраны: ручное управление запрещено";
        return SocketResult::Conflict;
    }
    const auto& heating = configurations[index(ControllerKind::Heating)].heating;
    if (relayId == heating.boilerRelayId || relayId == heating.pumpRelayId
        || relayId == heating.restartRelayId) {
        error = "Реле принадлежит автоматике отопления";
        return SocketResult::Conflict;
    }
    for (const auto& item : configurations[index(ControllerKind::Leaks)].items)
        if (relayId == item.relayId) {
            error = "Реле принадлежит защите от протечки: используйте явную команду клапана";
            return SocketResult::Conflict;
        }
    for (const auto& rule : configurations[index(ControllerKind::Irrigation)].items)
        if (rule.relayId == relayId) {
            error = "Реле принадлежит автоматике полива";
            return SocketResult::Conflict;
        }
    for (const auto& item : configurations[index(ControllerKind::Tanks)].items)
        if (relayId == item.pumpRelayId || relayId == item.valveRelayId) {
            error = "Реле принадлежит автоматике бака";
            return SocketResult::Conflict;
        }
    for (const auto& item : configurations[index(ControllerKind::Thermostats)].items)
        if (relayId == item.relayId) {
            error = "Реле принадлежит термостату: ручное управление запрещено";
            return SocketResult::Conflict;
        }
    for (std::size_t module = 0; module < kRelayControllerCount; ++module)
        for (std::size_t i = 0; i < configurations[module].items.size(); ++i)
            if (relayId == configurations[module].items[i].relayId)
                return set_state_locked(static_cast<ControllerKind>(module), i, on, error);
    const auto result = hardware_io_set_relay(relayId, on);
    if (result == ESP_OK) {
        fcplcn::log::write(fcplcn::log::Level::Info,
                           "io",
                           "Ручная команда для реле %.*s: %s подтверждено",
                           static_cast<int>(relayId.size()),
                           relayId.data(),
                           on ? "включение" : "отключение");
        error.clear();
        return SocketResult::Ok;
    }
    if (result == ESP_ERR_NOT_FOUND || result == ESP_ERR_INVALID_ARG) {
        error = "Неизвестное реле";
        return SocketResult::NotFound;
    }
    return unavailable(error, "Реле не подтвердило новое состояние");
}

namespace {

/**
 * @brief Apply heating assignments with confirmed de-energized outputs before saving.
 * @param request Exact settings document with the last observed revision.
 * @param[out] error Operation diagnostic.
 * @param[in,out] lock Shared controller lock, temporarily released by the settings writer.
 * @param mode_only Whether the request is limited to changing the operating mode without
 * replacing assignments or acknowledging an existing fault.
 * @return Confirmed persistent settings or a validation, I/O or storage error.
 */
ControllerResult update_heating(const cJSON* request,
                                std::string& error,
                                std::unique_lock<std::mutex>& lock,
                                bool mode_only = false)
{
    const auto module = index(ControllerKind::Heating);
    const auto& config = configurations[module];
    std::uint32_t revision = 0;
    if (!settings_json_optional_revision(request, revision) || revision == 0) {
        error = "Укажите ревизию настроек отопления";
        return SocketResult::InvalidInput;
    }
    if (revision != config.revision) {
        error = "Настройки отопления изменились. Обновите страницу";
        return SocketResult::Conflict;
    }
    auto next = configurations;
    auto& replacement = next[module];
    if (mode_only) {
        const auto* value = cJSON_GetObjectItemCaseSensitive(request, "value");
        if (!settings_json_fields(request, {"value", "baseRevision"}) || !cJSON_IsBool(value)) {
            error = "Укажите режим отопления true/false и ревизию настроек";
            return SocketResult::InvalidInput;
        }
        if (config.boardId != board_profile_active().id || config.heating.boilerRelayId.empty()) {
            error = "Назначьте реле запроса котла в настройках отопления";
            return SocketResult::Conflict;
        }
        replacement.enabled = cJSON_IsTrue(value);
        if (!valid_configuration(replacement, true, ControllerKind::Heating)) {
            error = "Проверьте назначение контуров отопления и реле";
            return SocketResult::Conflict;
        }
        if (replacement.enabled && heating_inhibited_locked()) {
            error = "Возобновление отопления заблокировано. Проверьте и сохраните настройки";
            return SocketResult::Conflict;
        }
    } else {
        replacement.boardId = board_profile_active().id;
        if (!parse_heating_update(request, replacement, error))
            return SocketResult::InvalidInput;
    }
    if (!valid_heating_thermostats(next)) {
        error = "Выберите существующие термостаты в режиме нагрева";
        return SocketResult::Conflict;
    }
    const auto& power_line = replacement.heating.boilerProtection.powerLineId;
    const auto& lines = next[index(ControllerKind::Power)].items;
    if (!power_line.empty() && power_line != config.heating.boilerProtection.powerLineId
        && (remote_item_id(power_line)
                ? !known_remote_power_line(power_line)
                : std::none_of(lines.begin(), lines.end(), [&](const auto& line) {
                      return line.id == power_line;
                  }))) {
        error = "Выберите существующую линию в «Электричестве»";
        return SocketResult::Conflict;
    }
    const auto valid_probe = [&](const std::string& id, const std::string& previous) {
        return id.empty() || id == previous || valid_heating_probe(next, id);
    };
    if (!valid_probe(replacement.heating.supplyMeteoId, config.heating.supplyMeteoId)
        || !valid_probe(replacement.heating.returnMeteoId, config.heating.returnMeteoId)
        || !valid_probe(replacement.heating.pumpSupplyMeteoId, config.heating.pumpSupplyMeteoId)
        || !valid_probe(replacement.heating.pumpReturnMeteoId, config.heating.pumpReturnMeteoId)) {
        error = "Для подачи и обратки выберите местный датчик DS18B20 или NTC-10K";
        return SocketResult::Conflict;
    }
    for (const auto& probe : replacement.heating.floorProbes) {
        if (probe.meteoId != config.heating.floor_probe(probe.thermostatId)
            && !valid_heating_probe(next, probe.meteoId)) {
            error = "Для температуры пола выберите местный датчик DS18B20 или NTC-10K";
            return SocketResult::Conflict;
        }
    }
    if (item_count(next) > kSocketMaxItems || resource_conflict(next, true)) {
        error = "Реле отопления уже назначено другой автоматике";
        return SocketResult::Conflict;
    }
    const bool unchanged = same_configuration(config, replacement);
    if (unchanged && !heating_inhibited_locked() && (!mode_only || replacement.enabled)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (!unchanged && revision == UINT32_MAX) {
        error = "Исчерпан счётчик версий настроек отопления";
        return SocketResult::Conflict;
    }
    if (!heating_off_locked()) {
        error = "Отключение реле отопления перед изменением настроек не подтверждено";
        heating_set_inhibit_locked(error);
        return SocketResult::Unavailable;
    }
    if (unchanged) {
        if (!mode_only)
            heating_set_inhibit_locked({});
        error.clear();
        return SocketResult::Ok;
    }
    for (const auto* relay : {&replacement.heating.boilerRelayId,
                              &replacement.heating.pumpRelayId,
                              &replacement.heating.restartRelayId}) {
        if (relay->empty()
            || (config.boardId == replacement.boardId
                && (*relay == config.heating.boilerRelayId || *relay == config.heating.pumpRelayId
                    || *relay == config.heating.restartRelayId)))
            continue;
        if (hardware_io_set_relay(*relay, false) != ESP_OK) {
            error = "Отключение назначаемого реле отопления не подтверждено";
            heating_set_inhibit_locked(error);
            return SocketResult::Unavailable;
        }
    }
    const auto& old_guard = config.heating.boilerProtection;
    const auto& new_guard = replacement.heating.boilerProtection;
    const bool reset_protection =
        old_guard.targetC != new_guard.targetC || old_guard.deltaC != new_guard.deltaC
        || old_guard.delaySeconds != new_guard.delaySeconds
        || config.heating.supplyMeteoId != replacement.heating.supplyMeteoId;
    if (mode_only && !operation_permitted()) {
        if (!replacement.enabled && config.enabled)
            heating_set_inhibit_locked("Отопление остановлено. Сохранение режима не подтверждено");
        return expired(error);
    }
    ++replacement.revision;
    if (save(next, &lock) != ESP_OK) {
        error = "Не удалось сохранить настройки отопления";
        heating_set_inhibit_locked(error);
        return SocketResult::StorageError;
    }
    configurations = std::move(next);
    // The dedicated command never changes ownership or acknowledges faults and incidents.
    if (mode_only) {
        fcplcn::log::write(fcplcn::log::Level::Info,
                           "heating",
                           "Сценарий: автоматика отопления %s",
                           configurations[module].enabled ? "разрешена" : "приостановлена");
        error.clear();
        return SocketResult::Ok;
    }
    if (reset_protection)
        heating_protection_reset_locked();
    const auto policy_error = apply_relay_recovery_policies();
    if (policy_error != ESP_OK) {
        worker_error = policy_error;
        error = "Настройки сохранены, защита восстановления реле отопления недоступна";
        heating_set_inhibit_locked(error);
        heating_off_locked();
        return SocketResult::Unavailable;
    }
    heating_set_inhibit_locked({});
    service_error.clear();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Commit alarms detected while the settings writer had released the controller lock.
 * @param result Result after publishing or rejecting the settings change.
 * @param[out] error Additional diagnostic when the settings were saved but a latch was not.
 * @return Original result or a storage error for unconfirmed alarm evidence.
 * @pre Hold controller_mutex and the settings writer guard with the final configuration active.
 */
ControllerResult finish_settings_write(ControllerResult result, std::string& error)
{
    const bool security_saved = flush_security_state_locked();
    const bool leaks_saved = !leak_latch_commit_pending || flush_leak_state_locked();
    if (result == SocketResult::Ok && (!security_saved || !leaks_saved)) {
        error =
            !security_saved
                ? "Настройки сохранены, но запись тревоги охраны в память состояний не подтверждена"
                : "Настройки сохранены, но запись блокировки протечки не подтверждена";
        return SocketResult::StorageError;
    }
    return result;
}

}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Save a revision-checked heating permission without writing an ON output.
 * @param[in] request Borrowed exact value/baseRevision object.
 * @param[out] error Failure diagnostic.
 * @return Confirmed settings or a validation, conflict, storage or output error.
 * @endcond
 */
ControllerResult controller_heating_set_enabled(const cJSON* request, std::string& error)
{
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::unique_lock lock(controller_mutex);
    if (!operation_permitted())
        return expired(error);
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Автономные контроллеры недоступны");
    const auto& config = configurations[index(ControllerKind::Heating)];
    const auto beforeRevision = config.revision;
    const auto result = update_heating(request, error, lock, true);
    if (config.revision != beforeRevision || result == SocketResult::StorageError)
        return finish_settings_write(result, error);
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and persist a revision-checked module configuration.
 * @param kind Module to edit.
 * @param request Borrowed JSON with baseRevision, enabled and items; never mutated.
 * @param[out] error Human-readable failure diagnostic.
 * @return Operation result; claims conflict before any GPIO or NVS mutation.
 * @details New thermostat rows start disabled. Existing IDs preserve the latest
 * confirmed enabled flag and RAM inhibit, so stale web drafts cannot overwrite a
 * button command. Thermostat relay/mode/source changes and removal require OFF;
 * failed storage saves retain settings and never roll output back to ON.
 * @endcond
 */
ControllerResult controller_update(ControllerKind kind, const cJSON* request, std::string& error)
{
    if (!valid_kind(kind)) {
        error = "Неизвестный контроллер";
        return SocketResult::NotFound;
    }
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::unique_lock lock(controller_mutex);
    if (!operation_permitted())
        return expired(error);
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Автономные контроллеры недоступны");
    const auto module = index(kind);
    const auto* tag = controller_log_module(kind);
    const auto& config = configurations[module];
    const auto beforeRevision = config.revision;
    const auto report = [&](ControllerResult result) {
        if (config.revision != beforeRevision || result == SocketResult::StorageError)
            result = finish_settings_write(result, error);
        if (result == SocketResult::Ok && config.revision != beforeRevision)
            fcplcn::log::write(fcplcn::log::Level::Info,
                               tag,
                               "Настройки сохранены, ревизия %lu, модуль %s, элементов %u",
                               static_cast<unsigned long>(config.revision),
                               config.enabled ? "включён" : "выключен",
                               static_cast<unsigned>(config.items.size()));
        else if (result == SocketResult::StorageError || result == SocketResult::Unavailable)
            fcplcn::log::write(fcplcn::log::Level::Error,
                               tag,
                               "Применение настроек не подтверждено: %s",
                               error.c_str());
        return result;
    };
    if (kind == ControllerKind::Leaks)
        return report(update_leaks_locked(request, error, lock));
    if (kind == ControllerKind::Heating)
        return report(update_heating(request, error, lock));
    if (kind == ControllerKind::Power)
        return report(update_power_locked(request, error, lock));
    if (kind == ControllerKind::Irrigation)
        return report(update_irrigation_locked(request, error, lock));
    if (kind == ControllerKind::Tanks)
        return report(update_tanks_locked(request, error, lock));
    if (kind == ControllerKind::Meteo)
        return report(update_meteo_locked(request, error, lock));
    if (kind == ControllerKind::Security)
        return report(update_security_locked(request, error, lock));
    if (kind == ControllerKind::Thermostats)
        return report(update_thermostats_locked(request, error, lock));
    if (kind == ControllerKind::Buttons)
        return report(update_buttons_locked(request, error, lock));
    const auto* revision = cJSON_GetObjectItemCaseSensitive(request, "baseRevision");
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    if (!cJSON_IsObject(request) || !cJSON_IsNumber(revision)
        || !std::isfinite(revision->valuedouble) || revision->valuedouble < 1
        || revision->valuedouble > UINT32_MAX
        || std::floor(revision->valuedouble) != revision->valuedouble || !cJSON_IsBool(enabled)
        || !cJSON_IsArray(items) || cJSON_GetArraySize(items) > static_cast<int>(kSocketMaxItems)) {
        error = "Укажите baseRevision, enabled и не более 16 элементов";
        return SocketResult::InvalidInput;
    }
    if (static_cast<std::uint32_t>(revision->valuedouble) != config.revision) {
        error = "Настройки контроллера изменились. Обновите страницу";
        return SocketResult::Conflict;
    }
    Configurations next = configurations;
    auto& replacement = next[module];
    replacement = Configuration{};
    replacement.revision = config.revision;
    replacement.enabled = cJSON_IsTrue(enabled);
    replacement.boardId = board_profile_active().id;
    const cJSON* object;
    cJSON_ArrayForEach(object, items)
    {
        Item item;
        if (!cJSON_IsObject(object) || !text_field(object, "id", item.id, kSocketMaxIdBytes)
            || !text_field(object, "name", item.name, kSocketMaxNameBytes)
            || !text_field(object, "relayId", item.relayId, 32)
            || !text_field(object, "inputId", item.inputId, 32, true)) {
            error = "Некорректные поля элемента";
            return SocketResult::InvalidInput;
        }
        if (replacement.enabled && config.boardId == replacement.boardId)
            for (const auto& previous : config.items)
                if (same_binding(previous, item))
                    item.state = previous.state;
        replacement.items.push_back(std::move(item));
    }
    if (!valid_configuration(replacement, true)) {
        error = "Проверьте имена, ID и доступные порты";
        return SocketResult::InvalidInput;
    }
    // Check while holding the common lock and BEFORE any GPIO or NVS changes.
    if (item_count(next) > kSocketMaxItems || resource_conflict(next, true)) {
        error = "Реле или вход уже назначены другому элементу; назначения должны быть уникальны";
        return SocketResult::Conflict;
    }
    if (same_configuration(config, replacement)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (replacement.revision == UINT32_MAX) {
        error = "Исчерпан счётчик версий настроек";
        return SocketResult::Conflict;
    }
    ++replacement.revision;
    bool binding_change = config.enabled != replacement.enabled
                          || config.boardId != replacement.boardId
                          || config.items.size() != replacement.items.size();
    for (const auto& previous : config.items) {
        bool found = false;
        for (const auto& item : replacement.items)
            found = found || same_binding(previous, item);
        binding_change = binding_change || !found;
    }
    std::vector<RelayChange> changes;
    if (binding_change) {
        if (config.boardId == replacement.boardId)
            for (const auto& previous : config.items)
                changes.push_back({previous.relayId, false, false, false});
        for (const auto& item : replacement.items) {
            auto found =
                std::find_if(changes.begin(), changes.end(), [&](const RelayChange& change) {
                    return change.id == item.relayId;
                });
            if (found == changes.end())
                changes.push_back({item.relayId, item.state, false, false});
            else
                found->target = item.state;
        }
        for (auto& change : changes) {
            HardwareIoChannelState observed;
            if (hardware_io_read_relay(change.id, observed) != ESP_OK || !observed.valid
                || !observed.fresh) {
                rollback(changes);
                return report(
                    unavailable(error, "Нельзя подтвердить безопасное состояние назначаемых реле"));
            }
            change.previous = observed.value;
            if (observed.value == change.target)
                continue;
            change.changed = true;
            if (hardware_io_set_relay(change.id, change.target) != ESP_OK) {
                rollback(changes);
                return report(unavailable(error, "Реле не подтвердило безопасное переназначение"));
            }
        }
    }
    if (save(next, &lock) != ESP_OK) {
        rollback(changes);
        error = "Не удалось сохранить настройки контроллеров";
        service_error = error;
        return report(SocketResult::StorageError);
    }
    std::vector<Runtime> next_runtime(replacement.items.size());
    if (config.enabled == replacement.enabled && config.boardId == replacement.boardId)
        for (std::size_t i = 0; i < replacement.items.size(); ++i)
            for (std::size_t j = 0; j < config.items.size(); ++j)
                if (same_binding(replacement.items[i], config.items[j]))
                    next_runtime[i] = runtimes[module][j];
    for (const auto& change : changes) {
        if (!change.changed)
            continue;
        const auto owns = [&](const Item& item) {
            return item.relayId == change.id;
        };
        const auto assigned =
            std::find_if(replacement.items.begin(), replacement.items.end(), owns);
        const auto previous = std::find_if(config.items.begin(), config.items.end(), owns);
        if (assigned == replacement.items.end() && previous == config.items.end())
            continue;
        const auto& item = assigned != replacement.items.end() ? *assigned : *previous;
        fcplcn::log::write(fcplcn::log::Level::Info,
                           tag,
                           "«%s» (%s): реле %s — %s, применение настроек",
                           item.name.c_str(),
                           item.id.c_str(),
                           change.id.c_str(),
                           change.target ? "включено" : "выключено");
        if (assigned != replacement.items.end())
            next_runtime[assigned - replacement.items.begin()].loggedOutputs[0] = change.target;
    }
    configurations = std::move(next);
    runtimes[module] = std::move(next_runtime);
    service_error.clear();
    error.clear();
    return report(SocketResult::Ok);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy one module's config, confirmed state and cached diagnostics under one lock.
 * @param kind Module to inspect.
 * @param includeCatalogues Include settings catalogues and OneWire inventories.
 * @return Owned JSON snapshot, or nullptr for an invalid kind/allocation failure.
 * @endcond
 */
cJSON* controller_status_json(ControllerKind kind, bool includeCatalogues)
{
    if (!valid_kind(kind))
        return nullptr;
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (kind == ControllerKind::Buttons)
        return buttons_status_locked(includeCatalogues);
    if (kind == ControllerKind::Power)
        return power_status_locked(includeCatalogues);
    Json result(kind == ControllerKind::Meteo ? meteo_status_locked(includeCatalogues)
                                              : status_locked(kind),
                cJSON_Delete);
    if (result && kind == ControllerKind::Irrigation && includeCatalogues
        && !add_remote_tanks(result.get()))
        return nullptr;
    if (result && kind == ControllerKind::Thermostats && includeCatalogues
        && !add_remote_meteo(result.get()))
        return nullptr;
    if (result && kind == ControllerKind::Heating && includeCatalogues
        && !add_remote_power_lines(result.get()))
        return nullptr;
    if (result && kind == ControllerKind::Meteo && includeCatalogues
        && !add_modbus_controller_catalog_locked(result.get()))
        return nullptr;
    return result.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read compact Heating alarm, output and measured-temperature telemetry under the lock.
 * @return Owned JSON object, or nullptr on allocation failure.
 * @note Output feedback and probe temperatures are null when missing or stale.
 * @endcond
 */
cJSON* heating_alarm_status_json()
{
    std::lock_guard lock(controller_mutex);
    return heating_alarm_status_locked();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy port assignments under the controller lock without accessing hardware.
 * @return Owned array for cJSON_Delete(), or nullptr on allocation failure.
 * @endcond
 */
cJSON* controllers_resources_json()
{
    std::lock_guard lock(controller_mutex);
    return resources_locked(true);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Capture all module snapshots and the resource-owner catalog atomically.
 * @return Owned JSON object, or nullptr on allocation failure.
 * @details Disabled rows keep their claims. Sensors are shared only by distinct
 * OneWire ROMs on the same Meteo bus; legacy input conflicts remain visible.
 * @endcond
 */
cJSON* controllers_status_json()
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root)
        return nullptr;
    for (std::size_t module = 0; module < kControllerCount; ++module) {
        const auto kind = static_cast<ControllerKind>(module);
        Json snapshot(kind == ControllerKind::Buttons ? buttons_status_locked(false)
                                                      : status_locked(kind),
                      cJSON_Delete);
        if (!snapshot || !cJSON_AddItemToObject(root.get(), controller_id(kind), snapshot.get()))
            return nullptr;
        snapshot.release();
    }
    Json resources(resources_locked(), cJSON_Delete);
    if (!resources || !cJSON_AddItemToObject(root.get(), "resources", resources.get()))
        return nullptr;
    resources.release();
    Json storage(state_storage_json_locked(), cJSON_Delete);
    if (!storage || !cJSON_AddItemToObject(root.get(), "stateStorage", storage.get()))
        return nullptr;
    storage.release();
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Queue/poll a OneWire discovery without changing saved Meteo configuration.
 * @param portId Profile sensor-port name.
 * @param refresh Request a new scan instead of polling the cached job.
 * @param[out] result Owned JSON result on success; nullptr on failure.
 * @param[out] error Failure diagnostic.
 * @param itemId Optional sole DHT22 owner allowed to probe OneWire before a type edit.
 * @param baseRevision Current Meteo config revision required for that DHT22-owner probe.
 * @return Confirmation, unknown port, ownership/revision conflict or driver failure.
 * @endcond
 */
ControllerResult controller_meteo_scan(std::string_view portId,
                                       bool refresh,
                                       cJSON*& result,
                                       std::string& error,
                                       std::string_view itemId,
                                       std::uint32_t baseRevision)
{
    result = nullptr;
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!operation_permitted())
        return expired(error);
    if (!initialized)
        return unavailable(error, "Контроллер ещё не запущен");
    if (!known_sensor_port(portId)) {
        error = "Неизвестный sensor-порт";
        return SocketResult::NotFound;
    }
    if (configurations[index(ControllerKind::Security)].security.readerPortId == portId) {
        error = "Порт занят считывателем iButton охраны";
        return SocketResult::Conflict;
    }
    const auto& config = configurations[index(ControllerKind::Meteo)];
    for (const auto& item : config.items)
        if (item.portId == portId && item.sensorType != SensorProtocol::OneWire) {
            // Explicit probe for the sole saved owner permits DHT->OneWire editing
            // before a ROM is known. It never changes or persists the DHT config.
            if (claim_count(configurations, ResourceKind::Sensor, portId) != 1 || itemId != item.id
                || baseRevision != config.revision) {
                error =
                    "Порт занят DHT22; поиск допустим только его владельцу с актуальной ревизией";
                return SocketResult::Conflict;
            }
        }
    MeteoScanSnapshot scan;
    const auto status = meteo_sensors_request_scan(portId, refresh, scan);
    if (status != ESP_OK)
        return unavailable(error, "Не удалось запланировать поиск DS18B20");
    Json json(cJSON_CreateObject(), cJSON_Delete);
    if (!json || !cJSON_AddBoolToObject(json.get(), "ok", true)
        || !cJSON_AddStringToObject(json.get(), "portId", std::string(portId).c_str())
        || !cJSON_AddBoolToObject(json.get(), "busy", scan.busy)
        || !cJSON_AddBoolToObject(json.get(), "complete", scan.complete)
        || !cJSON_AddStringToObject(json.get(), "error", scan.error.c_str()))
        return unavailable(error, "Недостаточно памяти");
    auto* devices = cJSON_AddArrayToObject(json.get(), "devices");
    if (!devices)
        return unavailable(error, "Недостаточно памяти");
    const auto now = esp_timer_get_time() / 1000;
    for (const auto& device : scan.devices) {
        Json value(device_reading_json(device, true, now), cJSON_Delete);
        if (!value || !cJSON_AddItemToArray(devices, value.get()))
            return unavailable(error, "Недостаточно памяти");
        value.release();
    }
    result = json.release();
    error.clear();
    return SocketResult::Ok;
}

// Existing sockets integrations continue to call the same signatures.
/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compatibility initialization of the whole engine. @return controllers_init() result.
 * @endcond
 */
esp_err_t socket_controller_init()
{
    return controllers_init();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Capture Sockets only. @return Owned JSON snapshot, or nullptr on allocation failure.
 * @endcond
 */
cJSON* socket_controller_status_json()
{
    return controller_status_json(ControllerKind::Sockets);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compatibility configuration update for Sockets.
 * @param request Borrowed revision-checked config JSON.
 * @param[out] error Failure diagnostic.
 * @return controller_update() result for Sockets.
 * @endcond
 */
SocketResult socket_controller_update(const cJSON* request, std::string& error)
{
    return controller_update(ControllerKind::Sockets, request, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compatibility durable Sockets SET.
 * @param id Configured socket ID.
 * @param on Logical target state.
 * @param[out] error Failure diagnostic.
 * @return controller_set_state() result for Sockets.
 * @endcond
 */
SocketResult socket_controller_set_state(std::string_view id, bool on, std::string& error)
{
    return controller_set_state(ControllerKind::Sockets, id, on, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compatibility Sockets SET with delivery expiry.
 * @param id Configured socket ID.
 * @param on Logical target state.
 * @param expiresAtUptimeMs Absolute monotonic delivery deadline in milliseconds.
 * @param[out] error Failure diagnostic.
 * @return controller_set_state_until() result for Sockets.
 * @endcond
 */
SocketResult socket_controller_set_state_until(std::string_view id,
                                               bool on,
                                               std::int64_t expiresAtUptimeMs,
                                               std::string& error)
{
    return controller_set_state_until(ControllerKind::Sockets, id, on, expiresAtUptimeMs, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Compatibility raw-relay gateway; ownership is checked across all modules.
 * @param relayId Profile relay name.
 * @param on Logical target state.
 * @param[out] error Failure diagnostic.
 * @return controllers_set_relay() result.
 * @endcond
 */
SocketResult socket_controller_set_relay(std::string_view relayId, bool on, std::string& error)
{
    return controllers_set_relay(relayId, on, error);
}

#ifdef FCPLCN_SOCKET_CONTROLLER_TESTING
/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Run one ordinary worker iteration against host fakes.
 * @endcond
 */
void socket_controller_test_step()
{
    worker_step();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Reset RAM for a simulated host reboot; fake tasks must be stopped and NVS is retained.
 * @endcond
 */
void socket_controller_test_reset()
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    configurations = defaults();
    for (auto& runtime : runtimes)
        runtime.clear();
    initialized = false;
    worker_error = ESP_OK;
    startup_configuration_result = ESP_ERR_INVALID_STATE;
    leak_latch_commit_pending = false;
    service_error.clear();
    reset_state_storage();
    reset_security_runtime();
    reset_buttons_delivery();
    security_sync_test_reset();
}
#endif
