/**
 * @file controller_status_views.h
 * @brief Typed controller observations shared by JSON status and Modbus register reads.
 * @details Read views under controller_mutex. Missing physical feedback is represented by
 * std::nullopt, separately from a confirmed false or zero.
 */
#pragma once

#include "controller_internal.h"
#include "sensors/ibutton.h"

namespace fcplcn::controllers::detail {

struct SwitchStatus {
    bool available = false;
    std::optional<bool> actual, inputLevel;
    const char* error = "";
};

SwitchStatus
switch_status_locked(const Configuration& config, std::size_t row, const Runtime& runtime);

struct ThermostatStatus {
    TemperatureSample sample;
    bool available = false;
    bool inputAvailable = false;
    std::optional<bool> actual, inputLevel;
    std::int64_t holdRemainingSeconds = 0;
    std::string inputError, error;
};

ThermostatStatus thermostat_status_locked(const Configuration& config, std::size_t row);

struct TankStatus {
    bool available = false;
    std::array<std::optional<bool>, 3> levelsWet;
    std::array<std::optional<bool>, 2> outputs;
    std::optional<long> levelPct;
    std::string error;
};

TankStatus tank_status_locked(const Configuration& config, std::size_t row);

struct IrrigationStatus {
    std::optional<bool> actual, valveActual, waterAvailable;
    std::int64_t remainingSeconds = 0;
};

IrrigationStatus irrigation_item_status_locked(const Configuration& config, std::size_t row);

std::optional<bool> button_pressed_locked(const Configuration& config, std::size_t row);

struct LeakStatus {
    bool available = false;
    bool latched = false;
    std::optional<bool> valveOpen;
    std::array<std::optional<bool>, kLeakMaxSensors> wet;
    const char* error = "";
};

LeakStatus leak_status_locked(const Configuration& config, std::size_t row);

/** @brief Public Modbus phase codes in register order. */
enum class SecurityPhase : std::uint16_t { Disarmed, ExitDelay, Armed, EntryDelay, Alarm };

struct SecurityStatus {
    SecurityPhase phase = SecurityPhase::Disarmed;
    bool triggered = false;
    bool entering = false;
    bool inhibited = false;
    std::int64_t remainingSeconds = 0;
    std::optional<bool> sirenActual;
    std::string armBlock;
    const char* error = "";
};

struct SecurityZoneStatus {
    bool available = false;
    bool latched = false;
    std::optional<bool> inputLevel, closed, active;
    const char* error = "";
};

void refresh_security_status_locked(std::int64_t nowUs);
SecurityStatus security_summary_locked(std::int64_t nowUs);
SecurityZoneStatus security_zone_status_locked(std::size_t row);
bool security_reader_status_fresh(const IbuttonReading& reading, std::int64_t nowUs);

/** @brief Serialize an optional logical value without losing a confirmed false state. */
inline cJSON* add_optional_bool(cJSON* object, const char* key, std::optional<bool> value)
{
    return value ? cJSON_AddBoolToObject(object, key, *value) : cJSON_AddNullToObject(object, key);
}

}  // namespace fcplcn::controllers::detail
