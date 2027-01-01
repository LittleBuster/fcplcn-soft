/**
 * @file controller_status_views.h
 * @brief Typed controller observations shared by JSON status and Modbus register reads.
 * @details Read views under controller_mutex. Missing physical feedback is represented by
 * std::nullopt, separately from a confirmed false or zero. Copy borrowed error strings before
 * releasing the lock.
 */
#pragma once

#include "controller_internal.h"
#include "sensors/ibutton.h"

namespace fcplcn::controllers::detail {

/** @brief Observed state of a light or socket, independent of its saved target. */
struct SwitchStatus {
    bool available = false;  ///< The enabled module has fresh feedback for this relay.
    std::optional<bool> actual,  ///< Confirmed relay state.
        inputLevel;  ///< Fresh input value when a button is assigned.
    const char* error = "";  ///< Borrowed diagnostic, empty when no fault is reported.
};

/**
 * @brief Compare switch feedback with the saved target and active input claims.
 * @param[in] config Light or socket configuration.
 * @param[in] row Index of the configured switch.
 * @param[in] runtime Runtime state for the same row.
 * @return Observed switch levels, availability and the most relevant diagnostic.
 * @pre Hold controller_mutex.
 */
SwitchStatus
switch_status_locked(const Configuration& config, std::size_t row, const Runtime& runtime);

/** @brief Temperature, control readiness and optional button feedback for one thermostat. */
struct ThermostatStatus {
    TemperatureSample sample;  ///< Temperature sample with freshness rechecked at read time.
    bool available = false;  ///< Local regulation can use the current sample and relay.
    bool inputAvailable = false;  ///< No button is required, or its input is usable.
    std::optional<bool> actual,  ///< Confirmed thermostat relay state.
        inputLevel;  ///< Fresh value of the assigned button input.
    std::int64_t holdRemainingSeconds = 0;  ///< Time left in the hold interval, rounded up.
    std::string inputError,  ///< Diagnostic specific to the optional button.
        error;  ///< Regulation or output diagnostic.
};

/**
 * @brief Check regulation and button availability independently.
 * @param[in] config Thermostat configuration.
 * @param[in] row Index shared by the thermostat configuration and runtime.
 * @return Current regulation feedback without changing the control loop.
 * @pre Hold controller_mutex.
 */
ThermostatStatus thermostat_status_locked(const Configuration& config, std::size_t row);

/** @brief Discrete water-level estimate with independent pump and valve confirmation. */
struct TankStatus {
    bool available = false;  ///< The current readings match the accepted sample generation.
    std::array<std::optional<bool>, 3> levelsWet;  ///< Wet contacts in configured level order.
    std::array<std::optional<bool>, 2> outputs;  ///< Pump at index 0 and fill valve at index 1.
    std::optional<long> levelPct;  ///< Rounded percentage of configured contacts reporting water.
    std::string error;  ///< Level input or runtime diagnostic.
};

/**
 * @brief Check tank feedback against the last stable set of water-level readings.
 * @param[in] config Tank module configuration.
 * @param[in] row Index of the tank and its runtime state.
 * @return Estimated level when available and any independently confirmed outputs.
 * @pre Hold controller_mutex.
 */
TankStatus tank_status_locked(const Configuration& config, std::size_t row);

/** @brief State of a timed irrigation rule and the physical valve it uses. */
struct IrrigationStatus {
    std::optional<bool> actual,  ///< Rule has time remaining and the valve is energized.
        valveActual,  ///< Relay state independent of the rule deadline.
        waterAvailable;  ///< Last water availability observation while still fresh.
    std::int64_t remainingSeconds = 0;  ///< Time to the stop deadline, rounded up.
};

/**
 * @brief Relate an irrigation rule's remaining time to its valve and water source.
 * @param[in] config Irrigation configuration.
 * @param[in] row Index of the configured rule.
 * @return Timer state and fresh observations for this rule.
 * @pre Hold controller_mutex.
 */
IrrigationStatus irrigation_item_status_locked(const Configuration& config, std::size_t row);

std::optional<bool> button_pressed_locked(const Configuration& config, std::size_t row);

/** @brief Live leak readings and the independent retained alarm of one shutoff zone. */
struct LeakStatus {
    bool available = false;  ///< The enabled zone has all required sensor and relay feedback.
    bool latched = false;  ///< At least one configured sensor retains a leak alarm.
    std::optional<bool> valveOpen;  ///< Confirmed state of the valve relay.
    std::array<std::optional<bool>, kLeakMaxSensors> wet;  ///< Contacts by sensor index.
    const char* error = "";  ///< Borrowed hardware, persistence or dry-state diagnostic.
};

/**
 * @brief Collect water shutoff feedback and retained alarms without resetting them.
 * @param[in] config Leak protection configuration.
 * @param[in] row Index of the shutoff zone.
 * @return Zone status with separate readings for each configured contact.
 * @pre Hold controller_mutex.
 */
LeakStatus leak_status_locked(const Configuration& config, std::size_t row);

/** @brief Public Modbus phase codes in register order. */
enum class SecurityPhase : std::uint16_t { Disarmed, ExitDelay, Armed, EntryDelay, Alarm };

/** @brief Aggregate arming state, active delay and siren feedback for the guard module. */
struct SecurityStatus {
    SecurityPhase phase = SecurityPhase::Disarmed;  ///< Phase exposed by the register map.
    bool triggered = false;  ///< A stored or pending alarm is present.
    bool entering = false;  ///< An armed system is within its entry grace period.
    bool inhibited = false;  ///< A pending disarm inhibits guard actions.
    std::int64_t remainingSeconds = 0;  ///< Entry or exit delay remaining, rounded up.
    std::optional<bool> sirenActual;  ///< Confirmed siren relay state.
    std::string armBlock;  ///< Reason arming is blocked, empty when permitted.
    const char* error = "";  ///< Borrowed storage, output or service diagnostic.
};

/** @brief Physical input, debounced trigger and retained alarm for one guard zone. */
struct SecurityZoneStatus {
    bool available = false;  ///< The zone sample is available and stable.
    bool latched = false;  ///< The current armed cycle retains an alarm for this zone.
    std::optional<bool> inputLevel,  ///< Physical input level before contact interpretation.
        closed,  ///< Contact closure after applying the board wiring.
        active;  ///< Stable trigger state after applying the zone settings.
    const char* error = "";  ///< Borrowed input diagnostic.
};

/**
 * @brief Sample and debounce the guard zones before reading their status.
 * @param[in] nowUs Monotonic uptime in microseconds shared by the status batch.
 * @pre Hold controller_mutex.
 */
void refresh_security_status_locked(std::int64_t nowUs);

/**
 * @brief Resolve the phase, countdown and arming restrictions for the sampled zones.
 * @param[in] nowUs Monotonic uptime in microseconds used for the zone refresh.
 * @return Guard summary with independent siren feedback.
 * @pre Hold controller_mutex and call refresh_security_status_locked() first.
 */
SecurityStatus security_summary_locked(std::int64_t nowUs);

/**
 * @brief Read an individual guard zone from the refreshed observations.
 * @param[in] row Index into the configured guard zones.
 * @return Feedback with an absent trigger value until the input is stable.
 * @pre Hold controller_mutex and call refresh_security_status_locked() first.
 */
SecurityZoneStatus security_zone_status_locked(std::size_t row);

/**
 * @brief Apply the guard module's freshness limit to an iButton observation.
 * @param[in] reading Reader sample to inspect.
 * @param[in] nowUs Current monotonic uptime in microseconds.
 * @return True when the reader's presence observation is still valid.
 */
bool security_reader_status_fresh(const IbuttonReading& reading, std::int64_t nowUs);

/**
 * @brief Serialize an optional logical value without losing a confirmed false state.
 * @param[in,out] object JSON object that takes ownership of the new field.
 * @param[in] key Name of the field to append.
 * @param[in] value Confirmed boolean or an absent observation to encode as JSON null.
 * @return The attached node, or nullptr if cJSON could not add it.
 */
inline cJSON* add_optional_bool(cJSON* object, const char* key, std::optional<bool> value)
{
    return value ? cJSON_AddBoolToObject(object, key, *value) : cJSON_AddNullToObject(object, key);
}

}  // namespace fcplcn::controllers::detail
