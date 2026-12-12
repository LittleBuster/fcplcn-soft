/**
 * @file plc_log.h
 * @brief Task-context event logging API shared by all PLC layers.
 */
#pragma once

#include <atomic>
#include <cstdarg>

namespace fcplcn::log {

/** @brief Severity recorded with each PLC event. */
enum class Level {
    Info,  ///< An ordinary event or state transition.
    Warning,  ///< A condition that degrades service or may require attention.
    Error,  ///< A failure reported by a module.
};
/** @brief Task-context consumer of a severity, module, format and borrowed arguments. */
using Sink = void (*)(Level, const char*, const char*, std::va_list);

namespace detail {
/** @brief Active sink published atomically for concurrent event producers. */
inline std::atomic<Sink> sink{nullptr};
}  // namespace detail

/**
 * @brief Install the system logger or a host-test sink before publishing messages.
 * @param[in] sink Consumer function, or nullptr to suppress logging.
 */
inline void install_sink(Sink sink)
{
    detail::sink.store(sink, std::memory_order_release);
}

/**
 * @brief Copy a printf-style event to the configured task-context sink.
 * @param[in] level Event severity.
 * @param[in] module Short module name.
 * @param[in] format Trusted format string. Pass external text as an argument.
 * @note Producers may hold a module mutex. The firmware sink never waits for USB or microSD.
 */
[[gnu::format(printf, 3, 4)]] inline void
write(Level level, const char* module, const char* format, ...)
{
    const auto sink = detail::sink.load(std::memory_order_acquire);
    if (!sink)
        return;
    std::va_list arguments;
    va_start(arguments, format);
    sink(level, module, format, arguments);
    va_end(arguments);
}

}  // namespace fcplcn::log
