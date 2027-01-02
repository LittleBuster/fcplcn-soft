/**
 * @file controller_heating.cpp
 * @brief Boiler and circulation pump sequencing from confirmed local thermostat relay feedback.
 * @details A timed open valve is an estimate based on its control relay. No physical valve
 * feedback or boiler flame feedback is inferred from this module's outputs.
 */
#include "controllers/controller_internal.h"
#include "controllers/controller_status_views.h"
#include "config/settings_store.h"
#include "platform/plc_log.h"
#include "nvs.h"
#include <limits>

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
constexpr std::int64_t kRelayFreshnessUs = 300'000;
constexpr char kHeatingLog[] = "heating";
constexpr char kProtectionNvsKey[] = "boiler_alert";
constexpr std::uint8_t kAlarmMarker = 1;
constexpr std::uint8_t kAttemptMarker = 3;
constexpr std::int64_t kProtectionRetryUs = 1'000'000;

/** @brief A valid relay observation and the end of its usable observation period. */
struct RelayReading {
    std::optional<bool> actual;
    std::uint32_t generation = 0;
    std::int64_t expiresAtUs = 0;
};

/** @brief Temperature and valve evidence from a thermostat in the current controller cycle. */
struct ValveReading {
    RelayReading relay;
    TemperatureGuard temperature{};
    std::optional<double> temperatureC;
    bool demand = false;
    bool healthy = false;
    bool confirmedOpen = false;
    std::int64_t expiresAtUs = 0;
};

/** @brief Continuous valve energization observed in one thermostat and hardware epoch. */
struct ValveWait {
    std::int64_t sinceUs = -1;
    std::int64_t transitionAtUs = -1;
    std::int64_t expiresAtUs = 0;
    std::uint32_t generation = 0;
};

/** @brief One ready valve and, for a boiler fed by the floor, its running pump. */
struct HeatPermit {
    std::int64_t expiresAtUs = 0;
    TemperatureGuard temperature{};
    HardwareRelayGuard valve{};
    HardwareRelayGuard pump{};
};

/** @brief Latest ready paths and full evidence needed to authorize normal pump run-on. */
struct ReadyPaths {
    HeatPermit floor, air;
    std::int64_t floorHealthyUntilUs = 0;
    std::int64_t floorOpeningUntilUs = 0;
    std::array<std::uint32_t, kSocketMaxItems> floorGenerations{};
    bool floorDemand = false;
};

/** @brief Pump run-on is valid only after an uninterrupted, properly serviced floor demand. */
struct FloorPumpTiming {
    std::int64_t offAtUs = 0;
    std::int64_t evidenceUntilUs = 0;
    std::int64_t openingUntilUs = 0;
    std::uint32_t thermostatRevision = 0;
    std::array<std::uint32_t, kSocketMaxItems> generations{};
    bool wasFloorDriven = false;
};

/** @brief Debounced heat-loss evidence and the confirmed FLASH safety marker. */
struct BoilerProtectionRuntime {
    std::int64_t coldSinceUs = -1;
    std::int64_t evidenceUntilUs = 0;
    std::int64_t cutUntilUs = 0;
    std::int64_t nextClearAttemptUs = 0;
    std::uint32_t revision = 0, boilerGeneration = 0;
    std::uint32_t powerRevision = 0;
    std::array<std::uint32_t, 3> powerGenerations{};
    std::uint64_t remotePowerGeneration = 0;
    std::string source;
    std::optional<std::uint8_t> marker;
    const char* state = "off";
    const char* restartOutcome = "idle";
    bool alarm = false, attempted = false, clearPending = false;
    bool recovered = false, pulseConfirmed = false;
};

/** @brief Controller-only timing and confirmed output state, guarded by controller_mutex. */
struct HeatingRuntime {
    std::array<ValveWait, kSocketMaxItems> valves{};
    RelayReading boiler, pump;
    std::uint32_t heatingRevision = 0;
    bool outputsConfirmed = false;
    bool boilerDemand = false;
    bool pumpDemand = false;
    FloorPumpTiming floorPump;
    std::string error, inhibit;
    BoilerProtectionRuntime protection;
};

HeatingRuntime heating;

/**
 * @brief Return a known relay value only within the GPIO observation window.
 * @param[in] id Profile relay identifier, empty when unassigned.
 * @return Logical state, its hardware epoch and monotonic deadline, or an unknown observation.
 */
RelayReading read_relay(std::string_view id)
{
    HardwareIoChannelState state;
    if (id.empty() || hardware_io_read_relay(id, state) != ESP_OK || !state.valid || !state.fresh)
        return {};
    const auto now = esp_timer_get_time();
    if (state.updatedAtUs < 0 || state.updatedAtUs > now
        || now - state.updatedAtUs >= kRelayFreshnessUs)
        return {};
    return {state.value, state.generation, state.updatedAtUs + kRelayFreshnessUs};
}

/**
 * @brief Read the private incident marker independently of portable configuration.
 * @return Confirmed empty, alarm, or consumed marker; nullopt on NVS failure/corruption.
 * @pre Settings NVS initialized. The caller holds controller_mutex.
 */
std::optional<std::uint8_t> read_protection_marker()
{
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READONLY, &handle);
    if (result == ESP_ERR_NVS_NOT_FOUND)
        return 0;
    if (result != ESP_OK)
        return std::nullopt;
    std::uint8_t value = 0;
    std::size_t count = sizeof(value);
    result = nvs_get_blob(handle, kProtectionNvsKey, &value, &count);
    nvs_close(handle);
    if (result == ESP_ERR_NVS_NOT_FOUND)
        return 0;
    if (result == ESP_OK && count == sizeof(value)
        && (value == 0 || value == kAlarmMarker || value == kAttemptMarker))
        return value;
    return std::nullopt;
}

/**
 * @brief Confirm a durable marker update before allowing a physical restart cut.
 * @param marker Empty incident, alarm, or alarm with its one restart attempt consumed.
 * @return True only after commit and matching readback.
 * @pre Hold controller_mutex and the settings mutation gate.
 */
bool persist_protection_marker(std::uint8_t marker)
{
    auto& stored = heating.protection.marker;
    if (stored == marker)
        return true;
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READWRITE, &handle);
    if (result == ESP_OK) {
        result = nvs_set_blob(handle, kProtectionNvsKey, &marker, sizeof(marker));
        if (result == ESP_OK)
            result = nvs_commit(handle);
        nvs_close(handle);
    }
    if (result == ESP_OK && read_protection_marker() == marker) {
        stored = marker;
        return true;
    }
    stored.reset();
    fcplcn::log::write(fcplcn::log::Level::Error,
                       kHeatingLog,
                       "Не удалось подтвердить память защиты котла. Перезапуск заблокирован");
    return false;
}

/**
 * @brief Clear the previous restart attempt after confirming the state of the current incident.
 * @param now Current monotonic time in microseconds.
 */
void retry_protection_clear(std::int64_t now)
{
    auto& protection = heating.protection;
    if (!protection.clearPending || now < protection.nextClearAttemptUs)
        return;
    protection.nextClearAttemptUs = now + kProtectionRetryUs;
    if (persist_protection_marker(protection.alarm ? kAlarmMarker : 0)) {
        protection.attempted = false;
        protection.clearPending = false;
        protection.nextClearAttemptUs = 0;
    }
}

/**
 * @brief Resolve a compatible local, fresh and uncached pipe sensor measurement.
 * @param id Saved local Meteo item ID, or empty for an unassigned probe.
 * @return A fresh measurement with its source signature and deadline, or unavailable.
 * @pre Hold controller_mutex.
 */
TemperatureSample probe_temperature(std::string_view id)
{
    if (!id.empty() && valid_heating_probe(configurations, id)) {
        auto sample = temperature_sample(id);
        if (sample.available && !sample.cached && esp_timer_get_time() < sample.expiresAtUs)
            return sample;
    }
    return {};
}

/**
 * @brief Report a local supply or return temperature for the selected Heating probe.
 * @param[in,out] object Owned status object to extend.
 * @param[in] field JSON field name for the probe value.
 * @param[in] id Local saved Meteo identifier, or empty for an unassigned probe.
 * @param[in] sameBoard Whether these settings belong to the active board.
 * @return Added number for a fresh measurement, JSON null when unavailable, or nullptr on OOM.
 * @pre Hold controller_mutex. The probe is read independently of Heating outputs and enable state.
 */
cJSON* add_probe_temperature(cJSON* object, const char* field, std::string_view id, bool sameBoard)
{
    const auto sample = sameBoard ? probe_temperature(id) : TemperatureSample{};
    return sample.available ? cJSON_AddNumberToObject(object, field, sample.value)
                            : cJSON_AddNullToObject(object, field);
}

/**
 * @brief Add the measured surface temperature of each configured floor circuit.
 * @param[in,out] object Owned Heating status object to extend.
 * @param[in] settings Heating assignments whose floor order is used for the rows.
 * @param[in] sameBoard Whether these settings belong to the active board.
 * @return True when the array and all its rows were added.
 * @pre Hold controller_mutex.
 */
bool add_floor_temperatures(cJSON* object, const HeatingSettings& settings, bool sameBoard)
{
    auto* readings = cJSON_AddArrayToObject(object, "floorTemperatures");
    if (!readings)
        return false;
    const auto& thermostats = configurations[index(ControllerKind::Thermostats)].items;
    for (const auto& id : settings.floorThermostatIds) {
        const auto thermostat =
            std::find_if(thermostats.begin(), thermostats.end(), [&](const auto& item) {
                return item.id == id;
            });
        const auto& name = thermostat == thermostats.end() ? id : thermostat->name;
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "id", id.c_str())
            || !cJSON_AddStringToObject(row.get(), "name", name.c_str())
            || !add_probe_temperature(
                row.get(), "temperatureC", settings.floor_probe(id), sameBoard)
            || !cJSON_AddItemToArray(readings, row.get()))
            return false;
        row.release();
    }
    return true;
}

/**
 * @brief Confirm a valve, a current source and successful regulation in the same epoch.
 * @param[in] thermostats Current local thermostat configuration.
 * @param[in] row Index in the local thermostat configuration and runtime.
 * @return Relay and sensor observations, current demand and confirmation of valve energization.
 */
ValveReading read_valve(const Configuration& thermostats, std::size_t row)
{
    const auto& item = thermostats.items[row];
    ValveReading result;
    if (thermostats.boardId != board_profile_active().id)
        return result;

    result.relay = read_relay(item.relayId);
    const auto sample = temperature_sample(item.meteoId);
    const auto now = esp_timer_get_time();
    if (!sample.available || sample.cached || now >= sample.expiresAtUs)
        return result;
    result.temperature = {item.meteoId, sample.remoteSequence};
    result.temperatureC = sample.value;
    result.expiresAtUs = std::min(result.relay.expiresAtUs, sample.expiresAtUs);

    const auto& runtimes_for_thermostats = runtimes[index(ControllerKind::Thermostats)];
    if (row >= runtimes_for_thermostats.size())
        return result;
    const auto& runtime = runtimes_for_thermostats[row];
    const bool regulating = thermostats.enabled && item.enabled
                            && item.mode == ThermostatMode::Heating && runtime.sensorHealthy
                            && !runtime.inhibited && runtime.sensorSignature == sample.signature;
    result.demand = regulating && runtime.thermostatDemand;
    result.healthy = regulating && now < result.expiresAtUs && runtime.seenRelay
                     && result.relay.actual == runtime.thermostatDemand
                     && result.relay.generation == runtime.relayGeneration
                     && runtime.transitionValue == runtime.thermostatDemand
                     && runtime.transitionAtUs >= 0;
    result.confirmedOpen = result.healthy && result.demand;
    return result;
}

/**
 * @brief Check whether the hold time has elapsed without a known interruption.
 * @param[in] opening_delay_seconds Effective floor start or radiator valve-opening delay.
 * @param[in] valve Latest evidence for this valve.
 * @param[in] thermostat Runtime tracking the confirmed thermostat output transition.
 * @param[in] wait Opening interval observed by the heating worker.
 * @param[in] now Monotonic uptime in microseconds.
 * @return True when the relay has stayed confirmed ON for the opening delay.
 */
bool valve_ready(std::uint16_t opening_delay_seconds,
                 const ValveReading& valve,
                 const Runtime& thermostat,
                 const ValveWait& wait,
                 std::int64_t now)
{
    return valve.confirmedOpen && now < valve.expiresAtUs && wait.sinceUs >= 0
           && now < wait.expiresAtUs && wait.generation == valve.relay.generation
           && wait.transitionAtUs == thermostat.transitionAtUs
           && now - wait.sinceUs >= static_cast<std::int64_t>(opening_delay_seconds) * 1'000'000;
}

/**
 * @brief Use one opening wait for each branch, inheriting the older shared setting when unset.
 * @param settings Current Heating timing settings.
 * @param slot Position in the ordered floor and radiator assignments.
 * @return Valve preparation time in seconds.
 */
std::uint16_t valve_delay(const HeatingSettings& settings, std::size_t slot)
{
    return slot < settings.floorThermostatIds.size()
               ? settings.pumpOnDelaySeconds.value_or(settings.valveOpenDelaySeconds)
               : settings.valveOpenDelaySeconds;
}

/**
 * @brief Locate timing by assigned thermostat ID so display edits and reorder preserve the hold.
 * @param[in] settings Current heating assignments, ordered floor then radiators.
 * @param[in] id Local thermostat identifier.
 * @return Stable index within the current assignments or kSocketMaxItems when unassigned.
 */
std::size_t valve_slot(const HeatingSettings& settings, std::string_view id)
{
    const auto& floor = settings.floorThermostatIds;
    const auto floor_id = std::find(floor.begin(), floor.end(), id);
    if (floor_id != floor.end())
        return static_cast<std::size_t>(floor_id - floor.begin());
    const auto& air = settings.airThermostatIds;
    const auto air_id = std::find(air.begin(), air.end(), id);
    if (air_id != air.end())
        return floor.size() + static_cast<std::size_t>(air_id - air.begin());
    return kSocketMaxItems;
}

/**
 * @brief Collect ready branches and reset timing when an assignment loses evidence.
 * @param[in] config Current heating configuration.
 * @param[in] thermostats Current local thermostat configuration.
 * @return Each branch's latest ready-path expiry in monotonic microseconds, or zero.
 */
ReadyPaths ready_paths(const Configuration& config, const Configuration& thermostats)
{
    ReadyPaths paths;
    const auto& settings = config.heating;
    const auto& thermostat_runtime = runtimes[index(ControllerKind::Thermostats)];
    const auto count = std::min(thermostats.items.size(), thermostat_runtime.size());
    const auto floor_count = settings.floorThermostatIds.size();
    std::size_t floor_observed = 0;
    if (floor_count)
        paths.floorHealthyUntilUs = std::numeric_limits<std::int64_t>::max();
    for (std::size_t row = 0; row < count; ++row) {
        const auto slot = valve_slot(settings, thermostats.items[row].id);
        if (slot >= heating.valves.size())
            continue;

        auto& wait = heating.valves[slot];
        const auto valve = read_valve(thermostats, row);
        const auto& runtime = thermostat_runtime[row];
        const auto now = esp_timer_get_time();
        const bool floor = slot < floor_count;
        if (floor) {
            ++floor_observed;
            paths.floorHealthyUntilUs =
                std::min(paths.floorHealthyUntilUs, valve.healthy ? valve.expiresAtUs : 0);
            paths.floorGenerations[slot] = valve.relay.generation;
            paths.floorDemand |= valve.demand;
        }
        if (!valve.confirmedOpen) {
            wait = {};
            continue;
        }
        if (wait.sinceUs < 0 || now >= wait.expiresAtUs || wait.generation != valve.relay.generation
            || wait.transitionAtUs != runtime.transitionAtUs)
            wait = {now, runtime.transitionAtUs, valve.expiresAtUs, valve.relay.generation};
        else
            wait.expiresAtUs = valve.expiresAtUs;
        if (valve_ready(valve_delay(settings, slot), valve, runtime, wait, now)) {
            auto& path = floor ? paths.floor : paths.air;
            if (valve.expiresAtUs > path.expiresAtUs)
                path = {valve.expiresAtUs,
                        valve.temperature,
                        {thermostats.items[row].relayId, valve.relay.generation}};
        } else if (floor)
            paths.floorOpeningUntilUs = std::max(paths.floorOpeningUntilUs, valve.expiresAtUs);
    }
    if (floor_observed != floor_count)
        paths.floorHealthyUntilUs = 0;
    return paths;
}

/**
 * @brief Update the exposed fault and log its changes once.
 * @param[in] error Current diagnostic, or empty when the fault has cleared.
 */
void report_error(std::string_view error)
{
    if (heating.error == error)
        return;
    if (error.empty())
        fcplcn::log::write(fcplcn::log::Level::Info, kHeatingLog, "Работа отопления восстановлена");
    else
        fcplcn::log::write(fcplcn::log::Level::Error,
                           kHeatingLog,
                           "%.*s",
                           static_cast<int>(error.size()),
                           error.data());
    heating.error = error;
}

/**
 * @brief Set and read back an output within the prerequisites' deadline for an ON command.
 * @param[in] id Profile relay identifier, empty when unassigned.
 * @param[in] name Human-readable output role for event logging.
 * @param[in,out] last Last confirmed observation, updated on success.
 * @param[in] desired Requested logical output value.
 * @param[in] permit Supporting relays and absolute monotonic expiry, used for ON only.
 * @return True on confirmed desired feedback or when an unassigned output can stay OFF.
 */
bool apply_output(std::string_view id,
                  const char* name,
                  RelayReading& last,
                  bool desired,
                  const HeatPermit& permit = {})
{
    if (id.empty()) {
        last = {};
        return !desired;
    }

    auto current = read_relay(id);
    if (desired
        && (!current.actual.has_value() || current.generation != last.generation
            || current.actual != last.actual || esp_timer_get_time() >= permit.expiresAtUs))
        return false;
    if (current.actual != desired) {
        esp_err_t result;
        if (desired) {
            // A pump run-on without an open valve can only keep an existing ON.
            if (permit.valve.id.empty())
                return false;
            const std::array requiredOn{permit.valve, permit.pump};
            result = set_temperature_relay(id,
                                           permit.expiresAtUs,
                                           last.generation,
                                           permit.temperature,
                                           requiredOn.data(),
                                           permit.pump.id.empty() ? 1 : 2);
        } else {
            // An expired request must never prevent safety OFF.
            const OperationContext safetyContext{};
            const ScopedOperationContext safety(safetyContext);
            result = hardware_io_set_relay(id, false);
        }
        if (result != ESP_OK)
            return false;
        current = read_relay(id);
        if (current.actual != desired || (desired && current.generation != last.generation))
            return false;
        fcplcn::log::write(fcplcn::log::Level::Info,
                           kHeatingLog,
                           "%s (%.*s): %s",
                           name,
                           static_cast<int>(id.size()),
                           id.data(),
                           desired ? "реле включено" : "реле выключено");
    }
    last = current;
    return true;
}

/**
 * @brief Revoke heating demand and de-energize all assigned relays, starting with the boiler.
 * @param[in] config Heating settings whose outputs must be brought to OFF.
 * @param[in] error Diagnostic that initiated shutdown, if any.
 * @return True when every assigned output confirms OFF.
 */
bool safe_off(const Configuration& config, std::string_view error)
{
    auto& protection = heating.protection;
    const bool pulseElapsed =
        protection.pulseConfirmed && esp_timer_get_time() >= protection.cutUntilUs;
    heating.valves = {};
    heating.floorPump = {};
    heating.boilerDemand = false;
    heating.pumpDemand = false;
    const auto& settings = config.heating;
    bool confirmed = settings.boilerRelayId.empty() && settings.pumpRelayId.empty();
    bool restartOff = settings.restartRelayId.empty();
    if (config.boardId == board_profile_active().id) {
        const bool boilerOff =
            apply_output(settings.boilerRelayId, "Запрос котла", heating.boiler, false);
        const bool pumpOff = apply_output(settings.pumpRelayId, "Насос", heating.pump, false);
        RelayReading restart;
        restartOff = apply_output(settings.restartRelayId, "Перезапуск котла", restart, false);
        confirmed = boilerOff && pumpOff;
    }
    if (protection.cutUntilUs != 0) {
        protection.cutUntilUs = restartOff ? 0 : esp_timer_get_time();
        if (protection.pulseConfirmed) {
            protection.restartOutcome = !restartOff    ? "unconfirmed"
                                        : pulseElapsed ? "relay-cycle-confirmed"
                                                       : "interrupted";
            protection.pulseConfirmed = false;
        }
    }
    heating.outputsConfirmed = confirmed;
    if (confirmed && restartOff)
        report_error(error);
    else {
        std::string message(error);
        if (!message.empty())
            message += ". ";
        message += confirmed ? "Выключение реле перезапуска котла не подтверждено"
                             : "Выключение реле отопления не подтверждено";
        report_error(message);
    }
    return confirmed && restartOff;
}

/**
 * @brief Detect expander reset, unavailable feedback, or an unexpected output change.
 * @param[in] id Profile relay identifier, empty when unassigned.
 * @param[in] observed Current feedback from hardware.
 * @param[in] expected Last confirmed commanded value and hardware epoch.
 * @return True if feedback matches the last confirmation or the output is unassigned.
 */
bool matches_output(std::string_view id, const RelayReading& observed, const RelayReading& expected)
{
    return id.empty()
           || (observed.actual.has_value() && observed.actual == expected.actual
               && observed.generation == expected.generation);
}

/**
 * @brief Radiators can request the boiler independently of the floor pump.
 * @param[in] paths Deadline for each branch's best ready valve.
 * @param[in] pumpId Profile relay assigned to the floor pump.
 * @param[in] pump Confirmed pump feedback and its expiry.
 * @return The longest-lived active branch, preferring the independent radiator on ties.
 */
HeatPermit boiler_permit(const ReadyPaths& paths, std::string_view pumpId, const RelayReading& pump)
{
    const auto floorExpiry = std::min(paths.floor.expiresAtUs, pump.expiresAtUs);
    if (pump.actual == true && floorExpiry > paths.air.expiresAtUs) {
        auto permit = paths.floor;
        permit.expiresAtUs = floorExpiry;
        permit.pump = {pumpId, pump.generation};
        return permit;
    }
    return paths.air;
}

/**
 * @brief Continue a previously running floor pump briefly after a normal end of demand.
 * @param settings Current Heating timing configuration.
 * @param paths Fresh valve observations and readiness per branch.
 * @param pump Latest confirmed circulation relay feedback.
 * @param thermostat_revision Current thermostat configuration epoch.
 * @param now Current monotonic time.
 * @param allow_start Whether the module can energize previously OFF outputs.
 * @return Permission to start or continue pump operation. Run-on never authorizes a start.
 * @pre Hold controller_mutex and confirm the pump's current feedback first.
 */
HeatPermit pump_permit(const HeatingSettings& settings,
                       const ReadyPaths& paths,
                       const RelayReading& pump,
                       std::uint32_t thermostat_revision,
                       std::int64_t now,
                       bool allow_start)
{
    auto& timing = heating.floorPump;
    const bool ready = now < paths.floor.expiresAtUs;
    const bool regular = ready && (allow_start || pump.actual == true);
    auto permit = regular ? paths.floor : HeatPermit{};
    if (!ready && !paths.floorDemand && settings.pumpOffDelaySeconds && pump.actual == true
        && now < timing.evidenceUntilUs && now < paths.floorHealthyUntilUs
        && timing.thermostatRevision == thermostat_revision
        && timing.generations == paths.floorGenerations) {
        if (timing.wasFloorDriven)
            timing.offAtUs =
                now + static_cast<std::int64_t>(settings.pumpOffDelaySeconds) * 1'000'000;
        if (now < timing.offAtUs)
            permit.expiresAtUs =
                std::min({timing.offAtUs, paths.floorHealthyUntilUs, pump.expiresAtUs});
    }
    if (regular || now >= permit.expiresAtUs)
        timing.offAtUs = 0;
    timing.wasFloorDriven = regular;
    timing.evidenceUntilUs = now < permit.expiresAtUs ? paths.floorHealthyUntilUs : 0;
    timing.openingUntilUs = !ready ? paths.floorOpeningUntilUs : 0;
    timing.thermostatRevision = thermostat_revision;
    timing.generations = paths.floorGenerations;
    return permit;
}

/**
 * @brief Get immediate confirmation of the selected power line, or no added constraint.
 * @param guard Current boiler protection settings.
 * @return Presence, expiry and epochs of the selected local or remote line.
 * @pre Hold controller_mutex.
 */
PowerLineEvidence boiler_power_evidence(const BoilerProtectionSettings& guard)
{
    if (guard.powerLineId.empty())
        return {PowerLineState::Present, std::numeric_limits<std::int64_t>::max()};
    return remote_item_id(guard.powerLineId) ? remote_power_evidence(guard.powerLineId)
                                             : power_line_evidence_locked(guard.powerLineId);
}

/**
 * @brief Report why the configured power interlock prevents evaluation.
 * @param power Most recent line evidence.
 * @param now Current monotonic time.
 * @return A stable API status string when blocked, or nullptr when freshly powered.
 */
const char* power_interlock_state(const PowerLineEvidence& power, std::int64_t now)
{
    if (power.state == PowerLineState::Unavailable || now >= power.expiresAtUs)
        return "power-unavailable";
    return power.state == PowerLineState::Off ? "power-off" : nullptr;
}

/**
 * @brief Consume the restart attempt, then cut power only after revalidating evidence.
 * @param config Current Heating configuration, held stable by the settings gate.
 * @param request Last fresh feedback of the boiler request relay.
 * @param initial_power Fresh power-line admission before the durable attempt marker.
 * @pre Hold controller_mutex and the settings mutation gate.
 */
void try_restart_boiler(const Configuration& config,
                        const RelayReading& request,
                        const PowerLineEvidence& initial_power)
{
    const auto& settings = config.heating;
    const auto& guard = settings.boilerProtection;
    auto& protection = heating.protection;
    protection.attempted = true;
    protection.restartOutcome = "unconfirmed";
    if (!persist_protection_marker(kAttemptMarker))
        return;
    const auto confirmed = read_relay(settings.boilerRelayId);
    const auto sample = probe_temperature(settings.supplyMeteoId);
    if (!heating.boilerDemand || confirmed.actual != true
        || confirmed.generation != request.generation || !sample.available
        || sample.value > guard.targetC - guard.deltaC)
        return;
    if (power_interlock_state(boiler_power_evidence(guard), esp_timer_get_time())
        || !safe_off(config, {}))
        return;
    const auto current_power = boiler_power_evidence(guard);
    const auto now = esp_timer_get_time();
    const auto until = std::min({request.expiresAtUs,
                                 confirmed.expiresAtUs,
                                 sample.expiresAtUs,
                                 initial_power.expiresAtUs,
                                 current_power.expiresAtUs});
    if (power_interlock_state(current_power, now) || now >= until
        || current_power.revision != initial_power.revision
        || current_power.generations != initial_power.generations
        || current_power.remoteGeneration != initial_power.remoteGeneration)
        return;
    const auto cutUs = static_cast<std::int64_t>(guard.restartOffSeconds) * 1'000'000;
    // The hardware worker independently expires ON even if settings block this task.
    protection.cutUntilUs = esp_timer_get_time() + cutUs;
    const auto result = remote_item_id(guard.powerLineId)
                            ? pulse_remote_boiler_relay(guard.powerLineId,
                                                        current_power.remoteGeneration,
                                                        settings.restartRelayId,
                                                        until,
                                                        cutUs)
                            : hardware_io_pulse_relay(settings.restartRelayId, until, cutUs);
    if (result != ESP_OK) {
        safe_off(config, "Реле перезапуска котла не подтвердило отключение питания");
        return;
    }
    protection.pulseConfirmed = true;
    protection.restartOutcome = "pulsing";
    fcplcn::log::write(fcplcn::log::Level::Warning, kHeatingLog, "Выполняется перезапуск котла");
}

/**
 * @brief Update debounce, hysteretic incident latch and the once-per-incident response.
 * @param config Current Heating configuration.
 * @param sample Latest compatible local boiler supply observation.
 * @param allow_commit Whether this step can persist state or start a restart.
 * @pre Hold controller_mutex. For a commit, also hold the settings mutation gate.
 */
void update_protection(const Configuration& config,
                       const TemperatureSample& sample,
                       bool allow_commit)
{
    auto& protection = heating.protection;
    const auto& settings = config.heating;
    const auto& guard = settings.boilerProtection;
    if (guard.targetC == 0) {
        protection.state = "off";
        protection.coldSinceUs = -1;
        return;
    }
    const auto power = boiler_power_evidence(guard);
    const auto now = esp_timer_get_time();
    if (const auto* interlock = power_interlock_state(power, now)) {
        protection.state = interlock;
        protection.coldSinceUs = -1;
        return;
    }
    const bool fresh = sample.available && now < sample.expiresAtUs;
    if (protection.alarm && fresh && sample.value >= guard.targetC) {
        protection.alarm = false;
        protection.recovered = true;
        protection.clearPending = true;
        protection.coldSinceUs = -1;
        fcplcn::log::write(
            fcplcn::log::Level::Info, kHeatingLog, "Температура подачи восстановилась");
    }
    const auto request = heating.boilerDemand ? read_relay(settings.boilerRelayId) : RelayReading{};
    const bool requesting = heating.boilerDemand && request.actual == true
                            && request.generation == heating.boiler.generation;
    const bool cold = fresh && sample.value <= guard.targetC - guard.deltaC;
    const auto delayUs = static_cast<std::int64_t>(guard.delaySeconds) * 1'000'000;
    if (!requesting || !cold)
        protection.coldSinceUs = -1;
    else {
        if (protection.coldSinceUs < 0 || now >= protection.evidenceUntilUs
            || protection.revision != config.revision
            || protection.boilerGeneration != request.generation
            || protection.powerRevision != power.revision
            || protection.powerGenerations != power.generations
            || protection.remotePowerGeneration != power.remoteGeneration
            || protection.source != sample.signature) {
            protection.coldSinceUs = now;
            protection.revision = config.revision;
            protection.boilerGeneration = request.generation;
            protection.powerRevision = power.revision;
            protection.powerGenerations = power.generations;
            protection.remotePowerGeneration = power.remoteGeneration;
            protection.source = sample.signature;
        }
        protection.evidenceUntilUs =
            std::min({sample.expiresAtUs, request.expiresAtUs, power.expiresAtUs});
        if (!protection.alarm && now - protection.coldSinceUs >= delayUs) {
            protection.alarm = true;
            protection.recovered = false;
            protection.restartOutcome = "idle";
            fcplcn::log::write(fcplcn::log::Level::Warning,
                               kHeatingLog,
                               "Котёл не прогрел подачу. Температура %.1f °C, задано %.1f °C",
                               sample.value,
                               guard.targetC);
        }
    }

    if (protection.alarm && allow_commit && !protection.clearPending && protection.marker) {
        if (guard.restart && !protection.attempted && requesting && cold
            && protection.coldSinceUs >= 0 && now - protection.coldSinceUs >= delayUs
            && read_relay(settings.restartRelayId).actual == false)
            try_restart_boiler(config, request, power);
        else if (*protection.marker == 0)
            persist_protection_marker(kAlarmMarker);
    }
    protection.state = protection.alarm ? "alarm"
                       : !fresh         ? "sensor-unavailable"
                       : !requesting    ? "idle"
                       : cold           ? "waiting"
                                        : "normal";
}

/**
 * @brief Serialize an ordered list of thermostat IDs as a JSON array property.
 * @param[in,out] object JSON parent that receives the new array.
 * @param[in] key Array property name.
 * @param[in] ids Thermostat assignments in display order.
 * @return True if all values have been appended.
 */
bool add_assignments(cJSON* object, const char* key, const std::vector<std::string>& ids)
{
    auto* array = cJSON_AddArrayToObject(object, key);
    if (!array)
        return false;
    for (const auto& id : ids) {
        Json value{cJSON_CreateString(id.c_str()), cJSON_Delete};
        if (!value || !cJSON_AddItemToArray(array, value.get()))
            return false;
        value.release();
    }
    return true;
}
}  // namespace

/**
 * @brief Shut down the current configuration before a change, verifying assigned relays.
 * @pre Hold controller_mutex.
 * @return True when all assigned relays confirm OFF.
 */
bool heating_off_locked()
{
    return safe_off(configurations[index(ControllerKind::Heating)], heating.inhibit);
}

/**
 * @brief Read the current configuration transaction fault latch.
 * @pre Hold controller_mutex.
 * @return True when the module requires an explicit confirmed save before rearming.
 */
bool heating_inhibited_locked()
{
    return !heating.inhibit.empty();
}

/**
 * @brief Prevent rearming after an uncertain configuration or shutdown transaction.
 * @param[in] reason Fault to latch, or empty after a successful verified transaction.
 * @pre Hold controller_mutex.
 */
void heating_set_inhibit_locked(std::string_view reason)
{
    heating.inhibit = reason;
    if (reason.empty())
        report_error({});
    else
        safe_off(configurations[index(ControllerKind::Heating)], heating.inhibit);
}

/**
 * @brief Execute ordinary heating control without starting a restart.
 * @param[in] allow_start Whether the module can energize previously OFF outputs.
 * @pre Hold controller_mutex and step the thermostat controller first.
 */
static void run_heating_cycle(bool allow_start)
{
    const auto& config = configurations[index(ControllerKind::Heating)];
    const auto& settings = config.heating;
    if (!heating.inhibit.empty()) {
        safe_off(config, heating.inhibit);
        return;
    }
    if (!config.enabled) {
        safe_off(config, {});
        return;
    }
    if (!initialized || worker_error != ESP_OK || settings_restore_pending()) {
        safe_off(config, "Автоматика отопления временно заблокирована");
        return;
    }
    if (config.boardId != board_profile_active().id || settings.boilerRelayId.empty()
        || settings.pumpRelayId == settings.boilerRelayId
        || (!settings.floorThermostatIds.empty() && settings.pumpRelayId.empty())) {
        safe_off(config, "Неверная привязка реле отопления");
        return;
    }
    if (!settings.restartRelayId.empty() && read_relay(settings.restartRelayId).actual == true) {
        RelayReading restart;
        if (!apply_output(settings.restartRelayId, "Перезапуск котла", restart, false)) {
            safe_off(config, "Реле перезапуска котла неожиданно включено");
            return;
        }
    }

    const auto boiler = read_relay(settings.boilerRelayId);
    const auto pump = read_relay(settings.pumpRelayId);
    if (!heating.outputsConfirmed || heating.heatingRevision != config.revision
        || !matches_output(settings.boilerRelayId, boiler, heating.boiler)
        || !matches_output(settings.pumpRelayId, pump, heating.pump)) {
        const bool lostFeedback =
            heating.outputsConfirmed && heating.heatingRevision == config.revision;
        safe_off(config, lostFeedback ? "Потеряно подтверждение реле отопления" : "");
        heating.heatingRevision = config.revision;
        return;
    }

    const auto& thermostats = configurations[index(ControllerKind::Thermostats)];
    auto paths = ready_paths(config, thermostats);
    auto now = esp_timer_get_time();
    // Withdraw an existing boiler request before changing a pump that no longer serves it.
    if (boiler.actual == true && now >= boiler_permit(paths, settings.pumpRelayId, pump).expiresAtUs
        && !apply_output(settings.boilerRelayId, "Запрос котла", heating.boiler, false)) {
        safe_off(config, "Реле запроса котла не подтвердило выключение");
        return;
    }

    now = esp_timer_get_time();
    const auto pumpPermit =
        pump_permit(settings, paths, pump, thermostats.revision, now, allow_start);
    const bool pumpDemand = now < pumpPermit.expiresAtUs;
    if (!apply_output(settings.pumpRelayId, "Насос", heating.pump, pumpDemand, pumpPermit)) {
        safe_off(config, "Реле насоса не подтвердило переключение");
        return;
    }

    const bool startingPump = pumpDemand && pump.actual == false;
    if (startingPump) {
        paths = ready_paths(config, thermostats);
        now = esp_timer_get_time();
        if (now >= paths.floor.expiresAtUs) {
            safe_off(config, "Готовность клапана пола потеряна при запуске насоса");
            return;
        }
    }
    const auto pumpFeedback = read_relay(settings.pumpRelayId);
    if (!matches_output(settings.pumpRelayId, pumpFeedback, heating.pump)) {
        safe_off(config, "Потеряно подтверждение реле насоса");
        return;
    }

    const auto boilerPermit = boiler_permit(paths, settings.pumpRelayId, pumpFeedback);
    const bool boilerWasOn = heating.boiler.actual == true;
    const bool boilerDemand =
        esp_timer_get_time() < boilerPermit.expiresAtUs && (allow_start || boilerWasOn);
    if (!apply_output(
            settings.boilerRelayId, "Запрос котла", heating.boiler, boilerDemand, boilerPermit)) {
        safe_off(config, "Реле запроса котла не подтвердило переключение");
        return;
    }
    if (boilerDemand && !boilerWasOn) {
        const auto currentPaths = ready_paths(config, thermostats);
        const auto currentPump = read_relay(settings.pumpRelayId);
        if (!matches_output(settings.pumpRelayId, currentPump, heating.pump)
            || esp_timer_get_time()
                   >= boiler_permit(currentPaths, settings.pumpRelayId, currentPump).expiresAtUs) {
            safe_off(config, "Готовый контур отопления потерян при запуске котла");
            return;
        }
    }

    heating.pumpDemand = pumpDemand;
    heating.boilerDemand = boilerDemand;
    report_error({});
}

/**
 * @brief Rebuild the runtime guard from the controller's local durable incident marker.
 * @pre Hold controller_mutex at initialization after loading controller settings.
 */
void heating_protection_load_locked()
{
    auto& protection = heating.protection;
    protection = {};
    protection.marker = read_protection_marker();
    protection.alarm = protection.marker.value_or(0) != 0;
    protection.attempted = protection.marker == kAttemptMarker;
    if (protection.attempted)
        protection.restartOutcome = "unconfirmed";
    const auto& guard = configurations[index(ControllerKind::Heating)].heating.boilerProtection;
    if (guard.restart)
        protection.cutUntilUs = std::max<std::int64_t>(1, esp_timer_get_time());
    if (guard.targetC != 0)
        protection.state = protection.alarm ? "alarm" : "idle";
}

/**
 * @brief Reset an incident after explicit changes to the boiler protection criteria.
 * @pre Hold controller_mutex and the settings mutation gate after committing the configuration.
 */
void heating_protection_reset_locked()
{
    auto& protection = heating.protection;
    protection.alarm = false;
    protection.recovered = false;
    protection.restartOutcome = "idle";
    protection.coldSinceUs = -1;
    protection.clearPending = true;
    retry_protection_clear(esp_timer_get_time());
    protection.state =
        configurations[index(ControllerKind::Heating)].heating.boilerProtection.targetC == 0
            ? "off"
            : "idle";
}

/**
 * @brief Advance heat control or a bounded restart, then evaluate boiler protection.
 * @param allow_start Whether the settings gate permits new actuator or persistence actions.
 * @pre Hold controller_mutex and, when allow_start is true, the settings mutation gate.
 */
void heating_step_locked(bool allow_start)
{
    const auto& config = configurations[index(ControllerKind::Heating)];
    const auto& settings = config.heating;
    const auto& guard = settings.boilerProtection;
    const auto sample = guard.targetC != 0 && config.boardId == board_profile_active().id
                            ? probe_temperature(settings.supplyMeteoId)
                            : TemperatureSample{};
    const auto cutUntil = heating.protection.cutUntilUs;
    const bool outage = std::exchange(heating_storage_shutdown_pending, false);
    if (config.enabled && (outage || !state_storage_healthy()))
        safe_off(config, "Автоматика отопления временно заблокирована");
    else if (cutUntil == 0)
        run_heating_cycle(allow_start);
    else {
        const auto now = esp_timer_get_time();
        if (now >= cutUntil || !config.enabled || !heating.inhibit.empty() || !sample.available
            || now >= sample.expiresAtUs || sample.value >= guard.targetC
            || read_relay(settings.restartRelayId).actual != true
            || read_relay(settings.boilerRelayId).actual != false
            || (!settings.pumpRelayId.empty() && read_relay(settings.pumpRelayId).actual != false))
            safe_off(config, {});
    }
    update_protection(config, sample, allow_start);
    if (allow_start)
        retry_protection_clear(esp_timer_get_time());
}

/**
 * @brief Report compact Heating telemetry for alarms and the read-only hub dashboard.
 * @return Owned object with alarm, output status and measured temperatures, or nullptr on OOM.
 * @pre Hold controller_mutex.
 */
cJSON* heating_alarm_status_locked()
{
    const auto& config = configurations[index(ControllerKind::Heating)];
    const auto& settings = config.heating;
    const auto& guard = settings.boilerProtection;
    const bool sameBoard = config.boardId == board_profile_active().id;
    const auto boiler = sameBoard ? read_relay(settings.boilerRelayId) : RelayReading{};
    const auto pump = sameBoard ? read_relay(settings.pumpRelayId) : RelayReading{};
    Json snapshot(cJSON_CreateObject(), cJSON_Delete);
    if (!snapshot
        || !cJSON_AddBoolToObject(
            snapshot.get(), "alarm", guard.targetC != 0 && heating.protection.alarm)
        || !cJSON_AddBoolToObject(snapshot.get(), "notify", guard.notify)
        || !cJSON_AddBoolToObject(snapshot.get(), "enabled", config.enabled)
        || !cJSON_AddNumberToObject(snapshot.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(snapshot.get(), "sceneControl", true)
        || !cJSON_AddBoolToObject(
            snapshot.get(), "boilerAssigned", sameBoard && !settings.boilerRelayId.empty())
        || !cJSON_AddBoolToObject(snapshot.get(), "pumpAssigned", !settings.pumpRelayId.empty())
        || !add_optional_bool(snapshot.get(), "boilerActual", boiler.actual)
        || !add_optional_bool(snapshot.get(), "pumpActual", pump.actual)
        || !add_probe_temperature(
            snapshot.get(), "supplyTemperatureC", settings.supplyMeteoId, sameBoard)
        || !add_probe_temperature(
            snapshot.get(), "returnTemperatureC", settings.returnMeteoId, sameBoard)
        || !add_probe_temperature(
            snapshot.get(), "pumpSupplyTemperatureC", settings.pumpSupplyMeteoId, sameBoard)
        || !add_probe_temperature(
            snapshot.get(), "pumpReturnTemperatureC", settings.pumpReturnMeteoId, sameBoard)
        || !add_floor_temperatures(snapshot.get(), settings, sameBoard))
        return nullptr;
    if (sameBoard && guard.targetC != 0) {
        auto* protection = cJSON_AddObjectToObject(snapshot.get(), "protection");
        if (!protection || !cJSON_AddNumberToObject(protection, "targetC", guard.targetC)
            || !cJSON_AddNumberToObject(protection, "thresholdC", guard.targetC - guard.deltaC)
            || !cJSON_AddBoolToObject(protection, "recovered", heating.protection.recovered)
            || !cJSON_AddBoolToObject(protection, "restartEnabled", guard.restart)
            || !cJSON_AddStringToObject(
                protection, "restartOutcome", heating.protection.restartOutcome))
            return nullptr;
    }
    return snapshot.release();
}

/**
 * @brief Project current configuration, evidence and output feedback without making writes.
 * @pre Hold controller_mutex.
 * @return Newly allocated JSON status object, or nullptr if allocation fails.
 */
cJSON* heating_status_locked()
{
    const auto& config = configurations[index(ControllerKind::Heating)];
    const auto& settings = config.heating;
    const auto& thermostats = configurations[index(ControllerKind::Thermostats)];
    const auto& thermostat_runtime = runtimes[index(ControllerKind::Thermostats)];
    const auto& board = board_profile_active();
    const bool sameBoard = config.boardId == board.id;
    const bool supported = board.relayCount > 0;
    const bool timingCurrent = config.enabled && heating.inhibit.empty() && heating.outputsConfirmed
                               && heating.heatingRevision == config.revision;
    const auto boiler = sameBoard ? read_relay(settings.boilerRelayId) : RelayReading{};
    const auto pump = sameBoard ? read_relay(settings.pumpRelayId) : RelayReading{};
    const auto now = esp_timer_get_time();
    const auto& timing = heating.floorPump;
    const bool current_pump_timing = timingCurrent
                                     && timing.thermostatRevision == thermostats.revision
                                     && matches_output(settings.pumpRelayId, pump, heating.pump);
    const char* pump_delay_state = nullptr;
    if (current_pump_timing && pump.actual == true && now < timing.offAtUs
        && now < timing.evidenceUntilUs)
        pump_delay_state = "waiting-off";
    else if (current_pump_timing && pump.actual == false && now < timing.openingUntilUs)
        pump_delay_state = "waiting-on";
    const auto& protection = heating.protection;
    const auto& guard = settings.boilerProtection;
    const auto restart =
        sameBoard && guard.restart ? read_relay(settings.restartRelayId) : RelayReading{};
    const bool pulsing = protection.cutUntilUs > esp_timer_get_time() && restart.actual == true;
    const auto* interlock = guard.targetC != 0 ? power_interlock_state(boiler_power_evidence(guard),
                                                                       esp_timer_get_time())
                                               : nullptr;
    const bool restart_available = guard.restart && protection.marker && !protection.clearPending
                                   && (pulsing || (!interlock && restart.actual == false));
    const char* restart_state = pulsing                               ? "pulsing"
                                : guard.restart && !restart_available ? "unavailable"
                                : protection.attempted                ? "attempted"
                                                                      : "idle";
    Json result{cJSON_CreateObject(), cJSON_Delete};
    if (!result || !cJSON_AddNumberToObject(result.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(result.get(), "supported", supported)
        || !cJSON_AddBoolToObject(result.get(), "enabled", config.enabled)
        || !cJSON_AddStringToObject(result.get(), "boilerRelayId", settings.boilerRelayId.c_str())
        || !cJSON_AddStringToObject(result.get(), "pumpRelayId", settings.pumpRelayId.c_str())
        || !cJSON_AddStringToObject(result.get(), "restartRelayId", settings.restartRelayId.c_str())
        || !cJSON_AddStringToObject(result.get(), "supplyMeteoId", settings.supplyMeteoId.c_str())
        || !cJSON_AddStringToObject(result.get(), "returnMeteoId", settings.returnMeteoId.c_str())
        || !cJSON_AddStringToObject(
            result.get(), "pumpSupplyMeteoId", settings.pumpSupplyMeteoId.c_str())
        || !cJSON_AddStringToObject(
            result.get(), "pumpReturnMeteoId", settings.pumpReturnMeteoId.c_str())
        || !add_probe_temperature(
            result.get(), "supplyTemperatureC", settings.supplyMeteoId, sameBoard)
        || !add_probe_temperature(
            result.get(), "returnTemperatureC", settings.returnMeteoId, sameBoard)
        || !add_probe_temperature(
            result.get(), "pumpSupplyTemperatureC", settings.pumpSupplyMeteoId, sameBoard)
        || !add_probe_temperature(
            result.get(), "pumpReturnTemperatureC", settings.pumpReturnMeteoId, sameBoard)
        || !add_boiler_protection_settings(result.get(), guard, true)
        || !cJSON_AddStringToObject(
            result.get(), "boilerProtectionState", interlock ? interlock : protection.state)
        || !cJSON_AddBoolToObject(
            result.get(), "boilerProtectionAlarm", guard.targetC != 0 && protection.alarm)
        || !cJSON_AddBoolToObject(
            result.get(), "boilerProtectionRestartAvailable", restart_available)
        || !cJSON_AddStringToObject(result.get(), "boilerProtectionRestartState", restart_state)
        || !cJSON_AddStringToObject(
            result.get(), "boilerProtectionRestartOutcome", protection.restartOutcome)
        || !cJSON_AddBoolToObject(
            result.get(), "boilerProtectionRecovered", guard.targetC != 0 && protection.recovered)
        || !cJSON_AddNumberToObject(
            result.get(), "valveOpenDelaySeconds", settings.valveOpenDelaySeconds)
        || !add_pump_delay_settings(result.get(), settings)
        || !(pump_delay_state
                 ? cJSON_AddStringToObject(result.get(), "pumpDelayState", pump_delay_state)
                 : cJSON_AddNullToObject(result.get(), "pumpDelayState"))
        || !add_assignments(result.get(), "floorThermostatIds", settings.floorThermostatIds)
        || !add_assignments(result.get(), "airThermostatIds", settings.airThermostatIds)
        || !add_floor_probe_settings(result.get(), settings)
        || !add_floor_temperatures(result.get(), settings, sameBoard)
        || !add_optional_bool(result.get(), "boilerActual", boiler.actual)
        || !add_optional_bool(result.get(), "pumpActual", pump.actual)
        || !cJSON_AddBoolToObject(result.get(), "boilerDemand", heating.boilerDemand)
        || !cJSON_AddBoolToObject(result.get(), "pumpDemand", heating.pumpDemand)
        || !(heating.error.empty()
                 ? cJSON_AddNullToObject(result.get(), "error")
                 : cJSON_AddStringToObject(result.get(), "error", heating.error.c_str())))
        return nullptr;
    auto* rows = cJSON_AddArrayToObject(result.get(), "thermostats");
    if (!rows)
        return nullptr;
    for (std::size_t row = 0; row < thermostats.items.size(); ++row) {
        const auto& item = thermostats.items[row];
        const auto valve = read_valve(thermostats, row);
        const auto slot = valve_slot(settings, item.id);
        const bool ready = timingCurrent && slot < heating.valves.size()
                           && row < thermostat_runtime.size()
                           && valve_ready(valve_delay(settings, slot),
                                          valve,
                                          thermostat_runtime[row],
                                          heating.valves[slot],
                                          esp_timer_get_time());
        Json json{cJSON_CreateObject(), cJSON_Delete};
        if (!json || !cJSON_AddStringToObject(json.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(json.get(), "name", item.name.c_str())
            || !cJSON_AddStringToObject(json.get(), "mode", mode_id(item.mode))
            || !(valve.temperatureC
                     ? cJSON_AddNumberToObject(json.get(), "temperatureC", *valve.temperatureC)
                     : cJSON_AddNullToObject(json.get(), "temperatureC"))
            || !cJSON_AddNumberToObject(json.get(), "setpointC", item.setpointC)
            || !add_optional_bool(json.get(), "valveActual", valve.relay.actual)
            || !cJSON_AddBoolToObject(json.get(), "demand", valve.demand)
            || !cJSON_AddBoolToObject(json.get(), "ready", ready)
            || !cJSON_AddItemToArray(rows, json.get()))
            return nullptr;
        json.release();
    }
    return result.release();
}
}  // namespace fcplcn::controllers::detail

/** @endcond */
