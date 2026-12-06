/**
 * @file controller_event_log.h
 * @brief Deduplicate named controller diagnostics and confirmed output edges.
 */
#pragma once

#include "controllers/controller_internal.h"
#include "platform/plc_log.h"

namespace fcplcn::controllers::detail {

/**
 * @brief Return the stable log tag for a controller family.
 * @param[in] kind Valid controller family.
 * @return Static module tag.
 */
inline const char* controller_log_module(ControllerKind kind)
{
    constexpr std::array names{"sockets",
                               "lights",
                               "meteo",
                               "thermostats",
                               "security",
                               "tanks",
                               "irrigation",
                               "buttons",
                               "leaks",
                               "heating",
                               "power"};
    static_assert(names.size() == kControllerCount);
    return names[index(kind)];
}

/**
 * @brief Log only a changed per-row fault or its recovery.
 * @param[in] module Static module tag.
 * @param[in] item Row owning the fault.
 * @param[in,out] runtime Last reported fault for this row.
 * @param[in] fault Current diagnostic or empty after recovery.
 * @param[in] level Severity of a nonempty diagnostic.
 */
inline void log_controller_fault(const char* module,
                                 const Item& item,
                                 Runtime& runtime,
                                 std::string_view fault,
                                 fcplcn::log::Level level = fcplcn::log::Level::Warning)
{
    if (runtime.loggedFault == fault)
        return;
    runtime.loggedFault = fault;
    if (fault.empty())
        fcplcn::log::write(fcplcn::log::Level::Info,
                           module,
                           "«%s» (%s): работа восстановлена",
                           item.name.c_str(),
                           item.id.c_str());
    else
        fcplcn::log::write(level,
                           module,
                           "«%s» (%s): %s",
                           item.name.c_str(),
                           item.id.c_str(),
                           runtime.loggedFault.c_str());
}

/**
 * @brief Record fresh output feedback, including physical edges confirmed by a write.
 * @param[in] module Static module tag.
 * @param[in] item Row owning the relay.
 * @param[in,out] runtime Volatile last confirmed values.
 * @param[in] channel Slot for the primary relay (0) or secondary relay (1).
 * @param[in] on Confirmed relay value.
 * @param[in] description Human-readable label for the relay's role.
 * @param[in] relay Stable hardware port name.
 * @param[in] changed True if the caller confirmed a transition from a fresh previous value.
 * @param[in] reason Optional cause of the transition.
 */
inline void log_controller_output(const char* module,
                                  const Item& item,
                                  Runtime& runtime,
                                  unsigned channel,
                                  bool on,
                                  const char* description,
                                  const std::string& relay,
                                  bool changed = false,
                                  const char* reason = nullptr)
{
    auto& previous = runtime.loggedOutputs[channel];
    if (changed || (previous != on && (previous >= 0 || on))) {
        fcplcn::log::write(fcplcn::log::Level::Info,
                           module,
                           "«%s» (%s): %s %s — %s%s%s",
                           item.name.c_str(),
                           item.id.c_str(),
                           description,
                           relay.c_str(),
                           on ? "включено" : "выключено",
                           reason ? ", " : "",
                           reason ? reason : "");
    }
    previous = on;
}

}  // namespace fcplcn::controllers::detail
