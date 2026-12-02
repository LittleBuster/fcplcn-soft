/**
 * @file controller_modbus_readings.cpp
 * @brief Read-only projection of confirmed controller states into Modbus input registers.
 */
#include "controller_internal.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <initializer_list>
#include <limits>

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {

enum class Encoding {
    Boolean,
    Integer,
    Tenths,
    Fault,
    Phase,
    Mode,
    HoldReason,
    Reader,
    LevelContact,
    StartMinute,
    DaysMask,
    RemainingMinutes,
    WetAvailable,
};

struct Signal {
    std::string_view id;
    Encoding encoding = Encoding::Boolean;
    int arrayIndex = 0;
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

constexpr Signal kModuleEnabled{"enabled"};
constexpr Signal kSwitchSignals[] = {
    {"actual"},
    {"state"},
    {"available"},
    {"inputLevel"},
    {"fault", Encoding::Fault},
};
constexpr Signal kThermostatSignals[] = {
    {"enabled"},
    {"available"},
    {"state"},
    {"actual"},
    {"sensorAvailable"},
    {"temperatureC", Encoding::Tenths},
    {"setpointC", Encoding::Tenths},
    {"hysteresisC", Encoding::Tenths},
    {"mode", Encoding::Mode},
    {"inhibited"},
    {"usingCachedTemperature"},
    {"inputAvailable"},
    {"inputLevel"},
    {"holdRemainingSeconds", Encoding::Integer},
    {"holdReason", Encoding::HoldReason},
    {"fault", Encoding::Fault},
};
constexpr Signal kSecuritySignals[] = {
    {"armed"},
    {"triggered"},
    {"pendingEntry"},
    {"inhibited"},
    {"phase", Encoding::Phase},
    {"remainingSeconds", Encoding::Integer},
    {"readyToArm"},
    {"sirenActual"},
    {"sirenAvailable"},
    {"entryDelaySeconds", Encoding::Integer},
    {"exitDelaySeconds", Encoding::Integer},
    {"readerAvailable", Encoding::Reader},
    {"readerPresent", Encoding::Reader},
    {"fault", Encoding::Fault},
};
constexpr Signal kSecurityZoneSignals[] = {
    {"available"},
    {"inputLevel"},
    {"closed"},
    {"active"},
    {"latched"},
    {"entryDelay"},
    {"fault", Encoding::Fault},
};
constexpr Signal kTankSignals[] = {
    {"enabled"},
    {"available"},
    {"levelPct", Encoding::Integer},
    {"pumpActual"},
    {"valveActual"},
    {"fillLevel", Encoding::Integer},
    {"level1Wet", Encoding::LevelContact, 0},
    {"level2Wet", Encoding::LevelContact, 1},
    {"level3Wet", Encoding::LevelContact, 2},
    {"fault", Encoding::Fault},
};
constexpr Signal kIrrigationSignals[] = {
    {"enabled"},
    {"actual"},
    {"valveActual"},
    {"waterAvailable"},
    {"remainingSeconds", Encoding::Integer},
    {"remainingMinutes", Encoding::RemainingMinutes},
    {"durationMinutes", Encoding::Integer},
    {"startMinute", Encoding::StartMinute},
    {"daysMask", Encoding::DaysMask},
    {"fault", Encoding::Fault},
};
constexpr Signal kButtonSignals[] = {
    {"available"},
    {"pressed"},
    {"fault", Encoding::Fault},
};
constexpr Signal kLeakZoneSignals[] = {
    {"latched"},
    {"available"},
    {"valveOpen"},
    {"fault", Encoding::Fault},
};
constexpr Signal kLeakSensorSignals[] = {
    {"wet"},
    {"latched"},
    {"available", Encoding::WetAvailable},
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
            return nullptr;
    }
    return nullptr;
}

/** @brief Resolve one stable ID inside a confirmed status array.
 * @param rows Borrowed status array.
 * @param id Stable item or sensor ID.
 * @return Borrowed row or nullptr if missing.
 */
const cJSON* find_row(const cJSON* rows, std::string_view id)
{
    const cJSON* row;
    cJSON_ArrayForEach(row, rows)
    {
        const auto* row_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(row, "id"));
        if (row_id && id == row_id)
            return row;
    }
    return nullptr;
}

/** @brief Follow a mapping to the module, item or nested leak sensor.
 * @param root Borrowed status snapshot.
 * @param id Empty, a row ID or a zone/sensor pair.
 * @return Borrowed readable object or nullptr if the target is missing.
 */
const cJSON* mapped_object(const cJSON* root, std::string_view id)
{
    if (id.empty())
        return root;
    const auto separator = id.find('/');
    const auto* row =
        find_row(cJSON_GetObjectItemCaseSensitive(root, "items"), id.substr(0, separator));
    if (!row || separator == std::string_view::npos)
        return row;
    return find_row(cJSON_GetObjectItemCaseSensitive(row, "sensors"), id.substr(separator + 1));
}

/** @brief Convert a definite Boolean without confusing missing data with false.
 * @param value Borrowed JSON feedback value.
 * @return 0, 1 or the unavailable register marker.
 */
std::uint16_t bool_word(const cJSON* value)
{
    return cJSON_IsBool(value) ? cJSON_IsTrue(value) : kModbusMeteoUnavailable;
}

/** @brief Encode a bounded signed register word, reserving 0x8000 for unavailable.
 * @param value Proposed scaled value.
 * @return Encoded word or the unavailable marker.
 */
std::uint16_t number_word(double value)
{
    const double rounded = std::round(value);
    if (!std::isfinite(rounded) || rounded <= std::numeric_limits<std::int16_t>::min()
        || rounded > std::numeric_limits<std::int16_t>::max())
        return kModbusMeteoUnavailable;
    return static_cast<std::uint16_t>(static_cast<std::int16_t>(rounded));
}

/** @brief Encode enum symbols in their documented register order.
 * @param value Borrowed string status.
 * @param choices Ordered code table.
 * @return Numeric code or the unavailable marker.
 */
std::uint16_t enum_word(const cJSON* value, std::initializer_list<std::string_view> choices)
{
    const auto* text = cJSON_GetStringValue(value);
    if (!text)
        return kModbusMeteoUnavailable;
    const auto match = std::find(choices.begin(), choices.end(), text);
    return match == choices.end() ? kModbusMeteoUnavailable
                                  : static_cast<std::uint16_t>(match - choices.begin());
}

/** @brief Encode the irrigation clock's configured local start time.
 * @param value Borrowed HH:MM setting.
 * @return Minutes after midnight or the unavailable marker.
 */
std::uint16_t start_minute_word(const cJSON* value)
{
    const auto* text = cJSON_GetStringValue(value);
    const std::string_view time = text ? text : "";
    if (time.size() != 5 || time[2] != ':')
        return kModbusMeteoUnavailable;
    for (const char digit : {time[0], time[1], time[3], time[4]})
        if (digit < '0' || digit > '9')
            return kModbusMeteoUnavailable;
    const int hours = (time[0] - '0') * 10 + time[1] - '0';
    const int minutes = (time[3] - '0') * 10 + time[4] - '0';
    return hours < 24 && minutes < 60 ? hours * 60 + minutes : kModbusMeteoUnavailable;
}

/** @brief Convert ISO weekday numbers into the documented Monday-first mask.
 * @param days Borrowed array from the configured irrigation schedule.
 * @return Seven-bit weekday mask or the unavailable marker.
 */
std::uint16_t days_mask_word(const cJSON* days)
{
    if (!cJSON_IsArray(days))
        return kModbusMeteoUnavailable;
    std::uint16_t mask = 0;
    const cJSON* day;
    cJSON_ArrayForEach(day, days)
    {
        if (!cJSON_IsNumber(day) || day->valueint < 1 || day->valueint > 7
            || day->valuedouble != day->valueint)
            return kModbusMeteoUnavailable;
        mask |= std::uint16_t{1} << (day->valueint - 1);
    }
    return mask;
}

/** @brief Convert a whitelisted status field into its documented register form.
 * @param row Borrowed source object.
 * @param signal Allowed status metric.
 * @return Encoded register or the unavailable marker.
 */
std::uint16_t signal_word(const cJSON* row, const Signal& signal)
{
    const auto field = [row](const char* name) {
        return cJSON_GetObjectItemCaseSensitive(row, name);
    };
    const auto* value = field(signal.id.data());
    switch (signal.encoding) {
        case Encoding::Boolean:
            return bool_word(value);
        case Encoding::Integer:
        case Encoding::Tenths:
            return cJSON_IsNumber(value)
                       ? number_word(value->valuedouble
                                     * (signal.encoding == Encoding::Tenths ? 10 : 1))
                       : kModbusMeteoUnavailable;
        case Encoding::Fault: {
            const auto* error = field("error");
            if (const auto* text = cJSON_GetStringValue(error))
                return *text != '\0';
            return cJSON_IsNull(error) ? 0 : kModbusMeteoUnavailable;
        }
        case Encoding::Phase:
            return enum_word(value, {"disarmed", "exit_delay", "armed", "entry_delay", "alarm"});
        case Encoding::Mode:
            return enum_word(value, {"heating", "cooling"});
        case Encoding::HoldReason:
            return enum_word(value, {"", "minimum_on", "minimum_off"});
        case Encoding::Reader: {
            const auto* reader = field("reader");
            const auto* available = cJSON_GetObjectItemCaseSensitive(reader, "available");
            if (signal.id == "readerAvailable")
                return bool_word(available);
            return cJSON_IsTrue(available)
                       ? bool_word(cJSON_GetObjectItemCaseSensitive(reader, "present"))
                       : kModbusMeteoUnavailable;
        }
        case Encoding::LevelContact:
            return bool_word(cJSON_GetArrayItem(field("levelsWet"), signal.arrayIndex));
        case Encoding::StartMinute:
            return start_minute_word(field("startTime"));
        case Encoding::DaysMask:
            return days_mask_word(field("days"));
        case Encoding::RemainingMinutes: {
            const auto* seconds = field("remainingSeconds");
            return cJSON_IsNumber(seconds) ? number_word(std::ceil(seconds->valuedouble / 60))
                                           : kModbusMeteoUnavailable;
        }
        case Encoding::WetAvailable:
            return cJSON_IsBool(field("wet"));
    }
    return kModbusMeteoUnavailable;
}

/** @brief Obtain one controller's status without unrelated auxiliary catalogues.
 * @param kind Published controller kind.
 * @return Owned status object or nullptr.
 * @pre The caller holds controller_mutex.
 */
cJSON* modbus_status_locked(ControllerKind kind)
{
    if (kind == ControllerKind::Buttons)
        return buttons_status_locked(false);
    if (kind == ControllerKind::Security)
        return security_status_locked(false);
    return status_locked(kind);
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
 * @note Only requested modules are read, and one bounded snapshot is retained at a time.
 */
void read_modbus_controller_channels_locked(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint16_t* values,
                                            std::size_t count)
{
    for (const auto kind : kPublishedControllers) {
        const auto* source = controller_id(kind);
        Json snapshot(nullptr, cJSON_Delete);
        for (const auto& channel : server.channels) {
            const auto position = static_cast<std::size_t>(channel.channel - 1);
            if (channel.source != ModbusMeteoSource::Controller || channel.controller != source
                || position < first || position - first >= count)
                continue;
            const auto* signal = binding_signal(kind, channel.itemId, channel.statusMetric);
            if (!signal)
                continue;
            if (!snapshot) {
                snapshot.reset(modbus_status_locked(kind));
                if (!snapshot)
                    break;
            }
            if (const auto* row = mapped_object(snapshot.get(), channel.itemId))
                values[position - first] = signal_word(row, *signal);
        }
    }
}

}  // namespace fcplcn::controllers::detail

/** @endcond */
