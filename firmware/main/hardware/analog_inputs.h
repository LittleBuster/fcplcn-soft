/**
 * @file analog_inputs.h
 * @brief Independent sampling and diagnostics for the active board's analog inputs.
 */
#pragma once

#include <cstdint>
#include <optional>
#include <string_view>

struct cJSON;

/// Maximum permissible age of an analog sample.
inline constexpr std::int64_t kAnalogInputFreshnessUs = 2'500'000;

/** @brief Valid terminal measurement and its monotonic sample time. */
struct AnalogInputReading {
    float value = 0.0F;  ///< Volts or milliamps according to the board terminal.
    std::int64_t sampledAtUs = -1;  ///< Sample time on the local monotonic clock.

    /**
     * @brief Check whether an observation is within the two-and-a-half-second age limit.
     * @param[in] nowUs Current time on the same monotonic clock, in microseconds.
     * @return True when the sample time is valid and its age is within the limit.
     */
    bool fresh(std::int64_t nowUs) const
    {
        return sampledAtUs >= 0 && nowUs >= sampledAtUs
               && nowUs - sampledAtUs <= kAnalogInputFreshnessUs;
    }
};

/** @brief Start the analog worker once after the hardware I²C buses are initialized. */
void analog_inputs_init();

/** @brief Read a fresh terminal observation by profile ID without waiting for I²C. */
std::optional<AnalogInputReading> analog_input_cached_read(std::string_view id);

/** @brief Build an owned analog observation array without waiting for any conversion. */
cJSON* analog_inputs_status_json();

#ifdef FCPLCN_HARDWARE_IO_TESTING
/** @brief Poll one complete set of observations using the host driver. */
void analog_inputs_test_poll();
#endif
