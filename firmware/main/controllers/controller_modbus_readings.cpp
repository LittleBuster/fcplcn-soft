/**
 * @file controller_modbus_readings.cpp
 * @brief Read-only projection of confirmed controller states into Modbus input registers.
 */
#include "controller_status_views.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {

enum class Metric {
    Enabled,
    Actual,
    State,
    Available,
    InputLevel,
    Fault,
    SensorAvailable,
    TemperatureC,
    SetpointC,
    HysteresisC,
    Mode,
    Inhibited,
    UsingCachedTemperature,
    InputAvailable,
    HoldRemainingSeconds,
    HoldReason,
    Armed,
    Triggered,
    PendingEntry,
    Phase,
    RemainingSeconds,
    ReadyToArm,
    SirenActual,
    SirenAvailable,
    EntryDelaySeconds,
    ExitDelaySeconds,
    ReaderAvailable,
    ReaderPresent,
    Closed,
    Active,
    Latched,
    EntryDelay,
    LevelPct,
    PumpActual,
    ValveActual,
    FillLevel,
    Level1Wet,
    Level2Wet,
    Level3Wet,
    WaterAvailable,
    RemainingMinutes,
    DurationMinutes,
    StartMinute,
    DaysMask,
    Pressed,
    ValveOpen,
    Wet,
};

struct Signal {
    std::string_view id;
    Metric metric;
};

constexpr std::array kPublishedControllers{
    ControllerKind::Sockets,
    ControllerKind::Lights,
    ControllerKind::Thermostats,
    ControllerKind::Security,
    ControllerKind::Tanks,
    ControllerKind::Irrigation,
    ControllerKind::Buttons,
    ControllerKind::Leaks,
};

constexpr Signal kModuleEnabled{"enabled", Metric::Enabled};
constexpr Signal kSwitchSignals[] = {
    {"actual", Metric::Actual},
    {"state", Metric::State},
    {"available", Metric::Available},
    {"inputLevel", Metric::InputLevel},
    {"fault", Metric::Fault},
};
constexpr Signal kThermostatSignals[] = {
    {"enabled", Metric::Enabled},
    {"available", Metric::Available},
    {"state", Metric::State},
    {"actual", Metric::Actual},
    {"sensorAvailable", Metric::SensorAvailable},
    {"temperatureC", Metric::TemperatureC},
    {"setpointC", Metric::SetpointC},
    {"hysteresisC", Metric::HysteresisC},
    {"mode", Metric::Mode},
    {"inhibited", Metric::Inhibited},
    {"usingCachedTemperature", Metric::UsingCachedTemperature},
    {"inputAvailable", Metric::InputAvailable},
    {"inputLevel", Metric::InputLevel},
    {"holdRemainingSeconds", Metric::HoldRemainingSeconds},
    {"holdRemainingMinutes", Metric::RemainingMinutes},
    {"holdReason", Metric::HoldReason},
    {"fault", Metric::Fault},
};
constexpr Signal kSecuritySignals[] = {
    {"armed", Metric::Armed},
    {"triggered", Metric::Triggered},
    {"pendingEntry", Metric::PendingEntry},
    {"inhibited", Metric::Inhibited},
    {"phase", Metric::Phase},
    {"remainingSeconds", Metric::RemainingSeconds},
    {"readyToArm", Metric::ReadyToArm},
    {"sirenActual", Metric::SirenActual},
    {"sirenAvailable", Metric::SirenAvailable},
    {"entryDelaySeconds", Metric::EntryDelaySeconds},
    {"exitDelaySeconds", Metric::ExitDelaySeconds},
    {"readerAvailable", Metric::ReaderAvailable},
    {"readerPresent", Metric::ReaderPresent},
    {"fault", Metric::Fault},
};
constexpr Signal kSecurityZoneSignals[] = {
    {"available", Metric::Available},
    {"inputLevel", Metric::InputLevel},
    {"closed", Metric::Closed},
    {"active", Metric::Active},
    {"latched", Metric::Latched},
    {"entryDelay", Metric::EntryDelay},
    {"fault", Metric::Fault},
};
constexpr Signal kTankSignals[] = {
    {"enabled", Metric::Enabled},
    {"available", Metric::Available},
    {"levelPct", Metric::LevelPct},
    {"pumpActual", Metric::PumpActual},
    {"valveActual", Metric::ValveActual},
    {"fillLevel", Metric::FillLevel},
    {"level1Wet", Metric::Level1Wet},
    {"level2Wet", Metric::Level2Wet},
    {"level3Wet", Metric::Level3Wet},
    {"fault", Metric::Fault},
};
constexpr Signal kIrrigationSignals[] = {
    {"enabled", Metric::Enabled},
    {"actual", Metric::Actual},
    {"valveActual", Metric::ValveActual},
    {"waterAvailable", Metric::WaterAvailable},
    {"remainingSeconds", Metric::RemainingSeconds},
    {"remainingMinutes", Metric::RemainingMinutes},
    {"durationMinutes", Metric::DurationMinutes},
    {"startMinute", Metric::StartMinute},
    {"daysMask", Metric::DaysMask},
    {"fault", Metric::Fault},
};
constexpr Signal kButtonSignals[] = {
    {"available", Metric::Available},
    {"pressed", Metric::Pressed},
    {"fault", Metric::Fault},
};
constexpr Signal kLeakZoneSignals[] = {
    {"latched", Metric::Latched},
    {"available", Metric::Available},
    {"valveOpen", Metric::ValveOpen},
    {"fault", Metric::Fault},
};
constexpr Signal kLeakSensorSignals[] = {
    {"wet", Metric::Wet},
    {"latched", Metric::Latched},
    {"available", Metric::Available},
};

/** @brief Resolve a metric from a single object's allowlist.
 * @param signals Allowed signal descriptors.
 * @param name Exact public metric name.
 * @return Borrowed descriptor or nullptr.
 */
template <std::size_t N>
const Signal* find_signal(const Signal (&signals)[N], std::string_view name)
{
    const auto* end = signals + N;
    const auto* result = std::find_if(signals, end, [name](const Signal& signal) {
        return signal.id == name;
    });
    return result == end ? nullptr : result;
}

/** @brief Validate the object identifier and resolve its compact published metric.
 * @param kind Source controller.
 * @param object Empty for module summary, a stable row ID or a zone/sensor pair.
 * @param metric Requested metric ID.
 * @return Borrowed descriptor or nullptr for an unsupported object/metric pair.
 */
const Signal* binding_signal(ControllerKind kind, std::string_view object, std::string_view metric)
{
    if (object.empty()) {
        if (metric == kModuleEnabled.id)
            return &kModuleEnabled;
        return kind == ControllerKind::Security ? find_signal(kSecuritySignals, metric) : nullptr;
    }

    const auto separator = object.find('/');
    if (separator != std::string_view::npos)
        return kind == ControllerKind::Leaks && valid_id(object.substr(0, separator))
                       && valid_id(object.substr(separator + 1))
                   ? find_signal(kLeakSensorSignals, metric)
                   : nullptr;
    if (!valid_id(object))
        return nullptr;

    switch (kind) {
        case ControllerKind::Sockets:
        case ControllerKind::Lights:
            return find_signal(kSwitchSignals, metric);
        case ControllerKind::Thermostats:
            return find_signal(kThermostatSignals, metric);
        case ControllerKind::Security:
            return find_signal(kSecurityZoneSignals, metric);
        case ControllerKind::Tanks:
            return find_signal(kTankSignals, metric);
        case ControllerKind::Irrigation:
            return find_signal(kIrrigationSignals, metric);
        case ControllerKind::Buttons:
            return find_signal(kButtonSignals, metric);
        case ControllerKind::Leaks:
            return find_signal(kLeakZoneSignals, metric);
        case ControllerKind::Meteo:
        case ControllerKind::Heating:
        case ControllerKind::Power:
            return nullptr;
    }
    return nullptr;
}

/** @brief Encode a confirmed Boolean, or the unavailable register marker.
 * @param value Confirmed Boolean, or an unset observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t bool_word(std::optional<bool> value)
{
    return value ? static_cast<std::uint16_t>(*value) : kModbusMeteoUnavailable;
}

/** @brief Encode a bounded signed register word, reserving 0x8000 for unavailable.
 * @param value Scaled value before rounding.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t number_word(double value)
{
    const double rounded = std::round(value);
    if (!std::isfinite(rounded) || rounded <= std::numeric_limits<std::int16_t>::min()
        || rounded > std::numeric_limits<std::int16_t>::max())
        return kModbusMeteoUnavailable;
    return static_cast<std::uint16_t>(static_cast<std::int16_t>(rounded));
}

/** @brief Project one static switch's saved or confirmed state to a register.
 * @param metric Whitelisted switch metric.
 * @param item Saved static-switch settings.
 * @param status Current typed switch observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t switch_word(Metric metric, const Item& item, const SwitchStatus& status)
{
    switch (metric) {
        case Metric::Actual:
            return bool_word(status.actual);
        case Metric::State:
            return item.state;
        case Metric::Available:
            return status.available;
        case Metric::InputLevel:
            return bool_word(status.inputLevel);
        case Metric::Fault:
            return *status.error != '\0';
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode thermostat settings, feedback and hold codes in their published order.
 * @param metric Whitelisted thermostat metric.
 * @param item Saved thermostat settings.
 * @param runtime Current controller demand and hold reason.
 * @param status Current typed thermostat observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t thermostat_word(Metric metric,
                              const Item& item,
                              const Runtime& runtime,
                              const ThermostatStatus& status)
{
    switch (metric) {
        case Metric::Enabled:
            return item.enabled;
        case Metric::Available:
            return status.available;
        case Metric::State:
            return runtime.thermostatDemand;
        case Metric::Actual:
            return bool_word(status.actual);
        case Metric::SensorAvailable:
            return status.sample.available;
        case Metric::TemperatureC:
            return status.sample.available ? number_word(status.sample.value * 10)
                                           : kModbusMeteoUnavailable;
        case Metric::SetpointC:
            return number_word(item.setpointC * 10);
        case Metric::HysteresisC:
            return number_word(item.hysteresisC * 10);
        case Metric::Mode:
            return item.mode == ThermostatMode::Cooling ? 1 : 0;
        case Metric::Inhibited:
            return runtime.inhibited;
        case Metric::UsingCachedTemperature:
            return status.sample.cached;
        case Metric::InputAvailable:
            return status.inputAvailable;
        case Metric::InputLevel:
            return bool_word(status.inputLevel);
        case Metric::HoldRemainingSeconds:
            return number_word(status.holdRemainingSeconds);
        case Metric::RemainingMinutes:
            return number_word((status.holdRemainingSeconds + 59) / 60);
        case Metric::HoldReason: {
            constexpr std::array<std::string_view, 3> reasons{"", "minimum_on", "minimum_off"};
            const auto code = std::find(reasons.begin(), reasons.end(), runtime.holdReason);
            return code == reasons.end() ? kModbusMeteoUnavailable
                                         : static_cast<std::uint16_t>(code - reasons.begin());
        }
        case Metric::Fault:
            return !status.error.empty();
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode the guard phase, output feedback and configuration.
 * @param metric Whitelisted guard summary metric.
 * @param config Saved guard settings.
 * @param status Current typed guard summary.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t
security_word(Metric metric, const Configuration& config, const SecurityStatus& status)
{
    switch (metric) {
        case Metric::Armed:
            return config.armed;
        case Metric::Triggered:
            return status.triggered;
        case Metric::PendingEntry:
            return status.entering;
        case Metric::Inhibited:
            return status.inhibited;
        case Metric::Phase:
            return static_cast<std::uint16_t>(status.phase);
        case Metric::RemainingSeconds:
            return number_word(status.remainingSeconds);
        case Metric::ReadyToArm:
            return status.armBlock.empty();
        case Metric::SirenActual:
            return bool_word(status.sirenActual);
        case Metric::SirenAvailable:
            return status.sirenActual.has_value();
        case Metric::EntryDelaySeconds:
            return number_word(config.security.entryDelaySeconds);
        case Metric::ExitDelaySeconds:
            return number_word(config.security.exitDelaySeconds);
        case Metric::Fault:
            return *status.error != '\0';
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode one guard zone while distinguishing raw and stable input observations.
 * @param metric Whitelisted guard zone metric.
 * @param item Saved zone settings.
 * @param zone Current typed zone observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t security_zone_word(Metric metric, const Item& item, const SecurityZoneStatus& zone)
{
    switch (metric) {
        case Metric::Available:
            return zone.available;
        case Metric::InputLevel:
            return bool_word(zone.inputLevel);
        case Metric::Closed:
            return bool_word(zone.closed);
        case Metric::Active:
            return bool_word(zone.active);
        case Metric::Latched:
            return zone.latched;
        case Metric::EntryDelay:
            return item.entryDelay;
        case Metric::Fault:
            return *zone.error != '\0';
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode confirmed tank outputs and optional discrete level contacts.
 * @param metric Whitelisted tank metric.
 * @param item Saved tank settings.
 * @param status Current typed tank observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t tank_word(Metric metric, const Item& item, const TankStatus& status)
{
    switch (metric) {
        case Metric::Enabled:
            return item.enabled;
        case Metric::Available:
            return status.available;
        case Metric::LevelPct:
            return status.levelPct ? number_word(*status.levelPct) : kModbusMeteoUnavailable;
        case Metric::PumpActual:
            return bool_word(status.outputs[0]);
        case Metric::ValveActual:
            return bool_word(status.outputs[1]);
        case Metric::FillLevel:
            return number_word(item.fillLevel);
        case Metric::Level1Wet:
            return bool_word(status.levelsWet[0]);
        case Metric::Level2Wet:
            return bool_word(status.levelsWet[1]);
        case Metric::Level3Wet:
            return bool_word(status.levelsWet[2]);
        case Metric::Fault:
            return !status.error.empty();
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode a rule's stored schedule and current cached irrigation feedback.
 * @param metric Whitelisted irrigation metric.
 * @param item Saved rule settings.
 * @param runtime Current rule diagnostic.
 * @param status Current typed rule observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t irrigation_word(Metric metric,
                              const Item& item,
                              const Runtime& runtime,
                              const IrrigationStatus& status)
{
    switch (metric) {
        case Metric::Enabled:
            return item.enabled;
        case Metric::Actual:
            return bool_word(status.actual);
        case Metric::ValveActual:
            return bool_word(status.valveActual);
        case Metric::WaterAvailable:
            return bool_word(status.waterAvailable);
        case Metric::RemainingSeconds:
            return number_word(status.remainingSeconds);
        case Metric::RemainingMinutes:
            return number_word((status.remainingSeconds + 59) / 60);
        case Metric::DurationMinutes:
            return number_word(item.durationMinutes);
        case Metric::StartMinute:
            return item.startMinute < 24 * 60 ? item.startMinute : kModbusMeteoUnavailable;
        case Metric::DaysMask:
            return item.daysMask & 0x7f;
        case Metric::Fault:
            return !runtime.error.empty();
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode a physical button contact and the outcome of its last action.
 * @param metric Whitelisted button metric.
 * @param runtime Current button action diagnostic.
 * @param pressed Confirmed press state or an unset observation.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t button_word(Metric metric, const Runtime& runtime, std::optional<bool> pressed)
{
    switch (metric) {
        case Metric::Available:
            return pressed.has_value();
        case Metric::Pressed:
            return bool_word(pressed);
        case Metric::Fault:
            return !runtime.error.empty();
        default:
            return kModbusMeteoUnavailable;
    }
}

/** @brief Encode a leak zone or one of its nested sensors.
 * @param metric Whitelisted zone or sensor metric.
 * @param item Saved zone and sensor latches.
 * @param status Current typed zone observation.
 * @param sensor Optional index of the mapped sensor.
 * @return Encoded register value, or the unavailable marker.
 */
std::uint16_t leak_word(Metric metric,
                        const Item& item,
                        const LeakStatus& status,
                        std::optional<std::size_t> sensor)
{
    if (sensor) {
        switch (metric) {
            case Metric::Wet:
                return bool_word(status.wet[*sensor]);
            case Metric::Latched:
                return item.leakSensors[*sensor].latched;
            case Metric::Available:
                return status.wet[*sensor].has_value();
            default:
                return kModbusMeteoUnavailable;
        }
    }
    switch (metric) {
        case Metric::Latched:
            return status.latched;
        case Metric::Available:
            return status.available;
        case Metric::ValveOpen:
            return bool_word(status.valveOpen);
        case Metric::Fault:
            return *status.error != '\0';
        default:
            return kModbusMeteoUnavailable;
    }
}

struct RegisterRead {
    std::size_t row;
    Metric metric;
    std::uint16_t* output;
    std::optional<std::size_t> sensor;
};

/** @brief Fill selected registers from one source row observation.
 * @param first First selected register.
 * @param last End of the selected register range.
 * @param encode Projection of the sampled item into the requested word.
 */
template <class Encode>
void project(const RegisterRead* first, const RegisterRead* last, Encode encode)
{
    for (; first != last; ++first)
        *first->output = encode(*first);
}

/** @brief Read only the requested guard summary fields, with one sample per source.
 * @param config Saved guard settings.
 * @param first First selected register.
 * @param last End of the selected register range.
 * @param nowUs Monotonic time of the prepared zone samples.
 */
void project_security_summary(const Configuration& config,
                              const RegisterRead* first,
                              const RegisterRead* last,
                              std::int64_t nowUs)
{
    std::optional<SecurityStatus> status;
    std::optional<IbuttonReading> reader;
    bool readerAvailable = false;
    project(first, last, [&](const RegisterRead& read) -> std::uint16_t {
        if (read.metric == Metric::ReaderPresent || read.metric == Metric::ReaderAvailable) {
            if (!reader) {
                reader = ibutton_read();
                readerAvailable = security_reader_status_fresh(*reader);
            }
            if (read.metric == Metric::ReaderAvailable)
                return readerAvailable;
            return readerAvailable ? bool_word(reader->present) : kModbusMeteoUnavailable;
        }
        if (!status)
            status = security_summary_locked(nowUs);
        return security_word(read.metric, config, *status);
    });
}

/** @brief Sample and encode one requested item once for all its mapped registers.
 * @param kind Mapped controller kind.
 * @param config Saved controller settings.
 * @param first First register for the selected item.
 * @param last End of this item’s selected register range.
 */
void project_item(ControllerKind kind,
                  const Configuration& config,
                  const RegisterRead* first,
                  const RegisterRead* last)
{
    const auto row = first->row;
    const auto& item = config.items[row];
    const auto& runtime = runtimes[index(kind)][row];
    switch (kind) {
        case ControllerKind::Sockets:
        case ControllerKind::Lights: {
            const auto status = switch_status_locked(config, row, runtime);
            project(first, last, [&](const RegisterRead& read) {
                return switch_word(read.metric, item, status);
            });
            break;
        }
        case ControllerKind::Thermostats: {
            const auto status = thermostat_status_locked(config, row);
            project(first, last, [&](const RegisterRead& read) {
                return thermostat_word(read.metric, item, runtime, status);
            });
            break;
        }
        case ControllerKind::Security: {
            const auto zone = security_zone_status_locked(row);
            project(first, last, [&](const RegisterRead& read) {
                return security_zone_word(read.metric, item, zone);
            });
            break;
        }
        case ControllerKind::Tanks: {
            const auto status = tank_status_locked(config, row);
            project(first, last, [&](const RegisterRead& read) {
                return tank_word(read.metric, item, status);
            });
            break;
        }
        case ControllerKind::Irrigation: {
            const auto status = irrigation_item_status_locked(config, row);
            project(first, last, [&](const RegisterRead& read) {
                return irrigation_word(read.metric, item, runtime, status);
            });
            break;
        }
        case ControllerKind::Buttons: {
            const auto pressed = button_pressed_locked(config, row);
            project(first, last, [&](const RegisterRead& read) {
                return button_word(read.metric, runtime, pressed);
            });
            break;
        }
        case ControllerKind::Leaks: {
            const auto status = leak_status_locked(config, row);
            project(first, last, [&](const RegisterRead& read) {
                return leak_word(read.metric, item, status, read.sensor);
            });
            break;
        }
        case ControllerKind::Meteo:
        case ControllerKind::Heating:
        case ControllerKind::Power:
            break;
    }
}

/** @brief Find the configured item and, when requested, a nested leak sensor.
 * @param config Saved module settings.
 * @param id Mapped row or zone/sensor identifier.
 * @param metric Validated metric selected by the binding.
 * @param output Destination register.
 * @return Bound read or an empty result if the item or sensor was removed.
 */
std::optional<RegisterRead>
item_read(const Configuration& config, std::string_view id, Metric metric, std::uint16_t* output)
{
    const auto separator = id.find('/');
    const auto row = std::find_if(config.items.begin(), config.items.end(), [&](const Item& item) {
        return item.id == id.substr(0, separator);
    });
    if (row == config.items.end())
        return std::nullopt;
    RegisterRead read{static_cast<std::size_t>(row - config.items.begin()), metric, output, {}};
    if (separator != std::string_view::npos) {
        const auto sensor = std::find_if(
            row->leakSensors.begin(), row->leakSensors.end(), [&](const LeakSensor& leak) {
                return leak.id == id.substr(separator + 1);
            });
        if (sensor == row->leakSensors.end())
            return std::nullopt;
        read.sensor = static_cast<std::size_t>(sensor - row->leakSensors.begin());
    }
    return read;
}

}  // namespace

/** @brief Validate a stored controller mapping against the register catalogue.
 * @param channel Candidate controller mapping.
 * @return True for an allowed source, object identifier and metric.
 * @note Object existence is checked during reads, so removing an item cannot retarget its register.
 */
bool valid_modbus_controller_binding(const ModbusMeteoServerChannel& channel)
{
    if (channel.source != ModbusMeteoSource::Controller)
        return false;
    for (const auto kind : kPublishedControllers)
        if (channel.controller == controller_id(kind))
            return binding_signal(kind, channel.itemId, channel.statusMetric) != nullptr;
    return false;
}

/** @brief Return registered controller readings without dispatching any output command.
 * @param server Saved server mappings.
 * @param first Zero-based register offset.
 * @param[out] values Buffer prefilled with unavailable markers by the caller.
 * @param count Number of consecutive registers requested.
 * @pre The caller holds controller_mutex.
 * @note Only mapped rows are sampled, at most once per register request.
 */
void read_modbus_controller_channels_locked(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint16_t* values,
                                            std::size_t count)
{
    for (const auto kind : kPublishedControllers) {
        const auto* source = controller_id(kind);
        const auto& config = configurations[index(kind)];
        // Module settings have a dedicated row key after the last item.
        const auto summary = config.items.size();
        std::array<RegisterRead, kModbusMeteoServerChannels> reads{};
        auto* next = reads.data();
        for (const auto& channel : server.channels) {
            const auto position = static_cast<std::size_t>(channel.channel - 1);
            if (channel.source != ModbusMeteoSource::Controller || channel.controller != source
                || position < first || position - first >= count)
                continue;
            const auto* signal = binding_signal(kind, channel.itemId, channel.statusMetric);
            if (!signal)
                continue;
            auto* output = values + (position - first);
            if (channel.itemId.empty() && signal->metric == Metric::Enabled) {
                *output = config.enabled;
                continue;
            }
            const auto read = channel.itemId.empty()
                                  ? std::optional{RegisterRead{summary, signal->metric, output, {}}}
                                  : item_read(config, channel.itemId, signal->metric, output);
            if (read && next != reads.data() + reads.size())
                *next++ = *read;
        }
        if (next == reads.data())
            continue;
        const auto now = esp_timer_get_time();
        if (kind == ControllerKind::Security)
            refresh_security_status_locked(now);
        std::sort(reads.data(), next, [](const RegisterRead& left, const RegisterRead& right) {
            return left.row < right.row;
        });
        for (const auto* group = reads.data(); group != next;) {
            const auto* end = std::find_if(group + 1,
                                           static_cast<const RegisterRead*>(next),
                                           [group](const RegisterRead& read) {
                                               return read.row != group->row;
                                           });
            if (group->row == summary)
                project_security_summary(config, group, end, now);
            else
                project_item(kind, config, group, end);
            group = end;
        }
    }
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
