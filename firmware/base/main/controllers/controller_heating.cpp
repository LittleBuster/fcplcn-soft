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

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
constexpr std::int64_t kRelayFreshnessUs = 300'000;
constexpr char kHeatingLog[] = "heating";

/** @brief A valid relay observation and the end of its usable observation period. */
struct RelayReading {
    std::optional<bool> actual;
    std::uint32_t generation = 0;
    std::int64_t expiresAtUs = 0;
};

/** @brief Temperature and valve evidence from a thermostat in the current controller cycle. */
struct ValveReading {
    RelayReading relay;
    std::optional<double> temperatureC;
    bool demand = false;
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

/** @brief Latest evidence expiry of any ready valve in each heating branch. */
struct ReadyPaths {
    std::int64_t floor = 0;
    std::int64_t air = 0;
};

/** @brief Controller-only timing and confirmed output state, guarded by controller_mutex. */
struct HeatingRuntime {
    std::array<ValveWait, kSocketMaxItems> valves{};
    RelayReading boiler, pump;
    std::uint32_t heatingRevision = 0;
    bool outputsConfirmed = false;
    bool boilerDemand = false;
    bool pumpDemand = false;
    std::string error, inhibit;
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
    result.temperatureC = sample.value;
    result.expiresAtUs = std::min(result.relay.expiresAtUs, sample.expiresAtUs);

    const auto& runtimes_for_thermostats = runtimes[index(ControllerKind::Thermostats)];
    if (row >= runtimes_for_thermostats.size())
        return result;
    const auto& runtime = runtimes_for_thermostats[row];
    result.demand = thermostats.enabled && item.enabled && item.mode == ThermostatMode::Heating
                    && runtime.sensorHealthy && !runtime.inhibited && runtime.thermostatDemand
                    && runtime.sensorSignature == sample.signature;
    result.confirmedOpen = result.demand && now < result.expiresAtUs && runtime.seenRelay
                           && result.relay.actual == true
                           && result.relay.generation == runtime.relayGeneration
                           && runtime.transitionValue && runtime.transitionAtUs >= 0;
    return result;
}

/**
 * @brief Check whether the hold time has elapsed without a known interruption.
 * @param[in] settings Heating assignments and valve-opening delay.
 * @param[in] valve Latest evidence for this valve.
 * @param[in] thermostat Runtime tracking the confirmed thermostat output transition.
 * @param[in] wait Opening interval observed by the heating worker.
 * @param[in] now Monotonic uptime in microseconds.
 * @return True when the relay has stayed confirmed ON for the opening delay.
 */
bool valve_ready(const HeatingSettings& settings,
                 const ValveReading& valve,
                 const Runtime& thermostat,
                 const ValveWait& wait,
                 std::int64_t now)
{
    return valve.confirmedOpen && now < valve.expiresAtUs && wait.sinceUs >= 0
           && now < wait.expiresAtUs && wait.generation == valve.relay.generation
           && wait.transitionAtUs == thermostat.transitionAtUs
           && now - wait.sinceUs
                  >= static_cast<std::int64_t>(settings.valveOpenDelaySeconds) * 1'000'000;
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
    for (std::size_t row = 0; row < count; ++row) {
        const auto slot = valve_slot(settings, thermostats.items[row].id);
        if (slot >= heating.valves.size())
            continue;

        auto& wait = heating.valves[slot];
        const auto valve = read_valve(thermostats, row);
        const auto& runtime = thermostat_runtime[row];
        const auto now = esp_timer_get_time();
        if (!valve.confirmedOpen) {
            wait = {};
            continue;
        }
        if (wait.sinceUs < 0 || now >= wait.expiresAtUs || wait.generation != valve.relay.generation
            || wait.transitionAtUs != runtime.transitionAtUs)
            wait = {now, runtime.transitionAtUs, valve.expiresAtUs, valve.relay.generation};
        else
            wait.expiresAtUs = valve.expiresAtUs;
        if (valve_ready(settings, valve, runtime, wait, now)) {
            auto& expiry = slot < settings.floorThermostatIds.size() ? paths.floor : paths.air;
            expiry = std::max(expiry, valve.expiresAtUs);
        }
    }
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
 * @param[in] expiresAtUs Absolute monotonic expiry in microseconds, used for ON only.
 * @return True on confirmed desired feedback or when an unassigned output can stay OFF.
 */
bool apply_output(std::string_view id,
                  const char* name,
                  RelayReading& last,
                  bool desired,
                  std::int64_t expiresAtUs = 0)
{
    if (id.empty()) {
        last = {};
        return !desired;
    }

    auto current = read_relay(id);
    if (desired
        && (!current.actual.has_value() || current.generation != last.generation
            || current.actual != last.actual || esp_timer_get_time() >= expiresAtUs))
        return false;
    if (current.actual != desired) {
        esp_err_t result;
        if (desired) {
            result = hardware_io_set_relay_until(id, true, expiresAtUs);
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
 * @brief Revoke heating demand and attempt both OFFs, switching the boiler off first.
 * @param[in] config Heating settings whose outputs must be brought to OFF.
 * @param[in] error Diagnostic that initiated shutdown, if any.
 * @return True when every assigned output confirms OFF.
 */
bool safe_off(const Configuration& config, std::string_view error)
{
    heating.valves = {};
    heating.boilerDemand = false;
    heating.pumpDemand = false;
    const auto& settings = config.heating;
    bool confirmed = settings.boilerRelayId.empty() && settings.pumpRelayId.empty();
    if (config.boardId == board_profile_active().id) {
        const bool boilerOff =
            apply_output(settings.boilerRelayId, "Запрос котла", heating.boiler, false);
        const bool pumpOff = apply_output(settings.pumpRelayId, "Насос", heating.pump, false);
        confirmed = boilerOff && pumpOff;
    }
    heating.outputsConfirmed = confirmed;
    if (confirmed)
        report_error(error);
    else {
        std::string message(error);
        if (!message.empty())
            message += ". ";
        message += "Выключение реле отопления не подтверждено";
        report_error(message);
    }
    return confirmed;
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
 * @param[in] pump Confirmed pump feedback and its expiry.
 * @return The latest active branch deadline in monotonic microseconds, or zero.
 */
std::int64_t boiler_permit(const ReadyPaths& paths, const RelayReading& pump)
{
    return std::max(paths.air, pump.actual == true ? std::min(paths.floor, pump.expiresAtUs) : 0);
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
 * @brief Shut down the current configuration before a change, verifying both outputs.
 * @pre Hold controller_mutex.
 * @return True when both assigned outputs confirm OFF.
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
 * @brief Execute a local heating control cycle.
 * @param[in] allow_start Whether the module can energize previously OFF outputs.
 * @pre Hold controller_mutex and step the thermostat controller first.
 */
void heating_step_locked(bool allow_start)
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
    if (!initialized || worker_error != ESP_OK || settings_restore_pending()
        || !state_storage_healthy()) {
        safe_off(config, "Автоматика отопления временно заблокирована");
        return;
    }
    if (config.boardId != board_profile_active().id || settings.boilerRelayId.empty()
        || settings.pumpRelayId == settings.boilerRelayId
        || (!settings.floorThermostatIds.empty() && settings.pumpRelayId.empty())) {
        safe_off(config, "Неверная привязка реле отопления");
        return;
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
    if (boiler.actual == true && now >= boiler_permit(paths, pump)
        && !apply_output(settings.boilerRelayId, "Запрос котла", heating.boiler, false)) {
        safe_off(config, "Реле запроса котла не подтвердило выключение");
        return;
    }

    const bool pumpDemand = now < paths.floor && (allow_start || pump.actual == true);
    if (!apply_output(settings.pumpRelayId, "Насос", heating.pump, pumpDemand, paths.floor)) {
        safe_off(config, "Реле насоса не подтвердило переключение");
        return;
    }

    const bool startingPump = pumpDemand && pump.actual == false;
    if (startingPump) {
        paths = ready_paths(config, thermostats);
        now = esp_timer_get_time();
        if (now >= paths.floor) {
            safe_off(config, "Готовность клапана пола потеряна при запуске насоса");
            return;
        }
    }
    const auto pumpFeedback = read_relay(settings.pumpRelayId);
    if (!matches_output(settings.pumpRelayId, pumpFeedback, heating.pump)) {
        safe_off(config, "Потеряно подтверждение реле насоса");
        return;
    }

    const auto boilerDeadline = boiler_permit(paths, pumpFeedback);
    const bool boilerWasOn = heating.boiler.actual == true;
    const bool boilerDemand = esp_timer_get_time() < boilerDeadline && (allow_start || boilerWasOn);
    if (!apply_output(
            settings.boilerRelayId, "Запрос котла", heating.boiler, boilerDemand, boilerDeadline)) {
        safe_off(config, "Реле запроса котла не подтвердило переключение");
        return;
    }
    if (boilerDemand && !boilerWasOn) {
        const auto currentPaths = ready_paths(config, thermostats);
        const auto currentPump = read_relay(settings.pumpRelayId);
        if (!matches_output(settings.pumpRelayId, currentPump, heating.pump)
            || esp_timer_get_time() >= boiler_permit(currentPaths, currentPump)) {
            safe_off(config, "Готовый контур отопления потерян при запуске котла");
            return;
        }
    }

    heating.pumpDemand = pumpDemand;
    heating.boilerDemand = boilerDemand;
    report_error({});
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
    Json result{cJSON_CreateObject(), cJSON_Delete};
    if (!result || !cJSON_AddNumberToObject(result.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(result.get(), "supported", supported)
        || !cJSON_AddBoolToObject(result.get(), "enabled", config.enabled)
        || !cJSON_AddStringToObject(result.get(), "boilerRelayId", settings.boilerRelayId.c_str())
        || !cJSON_AddStringToObject(result.get(), "pumpRelayId", settings.pumpRelayId.c_str())
        || !cJSON_AddNumberToObject(
            result.get(), "valveOpenDelaySeconds", settings.valveOpenDelaySeconds)
        || !add_assignments(result.get(), "floorThermostatIds", settings.floorThermostatIds)
        || !add_assignments(result.get(), "airThermostatIds", settings.airThermostatIds)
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
                           && valve_ready(settings,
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
