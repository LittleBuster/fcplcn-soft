/**
 * @file test_platform.h
 * @brief Host test controls for simulated relay and input channels, time and state persistence.
 */
#pragma once
#include <cstdint>
#include "hardware/hardware_io.h"
#include <string>
#include <string_view>
#include <vector>

namespace socket_test {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/** @brief Reset volatile I/O state without erasing persisted configuration. */
void reboot_hardware();
/**
 * @brief Move the fixture clock forward to exercise timed transitions.
 * @param us Duration in microseconds.
 * @param sample Whether to update the simulated input samples.
 */
void advance(std::int64_t us, bool sample = true);
/**
 * @brief Supply an input level and its validity to the controller.
 * @param index Index of the selected channel.
 * @param value Logical input level to report.
 * @param valid Whether the simulated reading is trustworthy.
 */
void input(unsigned index, bool value, bool valid = true);
/**
 * @brief Publish a fresh sample while the next discrete input read waits for the I/O lock.
 * @param us Simulated wait in microseconds.
 * @param level Electrical level returned by the read.
 */
void sample_on_input_read(std::int64_t us, bool level);
/**
 * @brief Set whether the hardware can confirm a relay state.
 * @param index Index of the selected channel.
 * @param valid Whether the simulated reading is trustworthy.
 */
void relay_valid(unsigned index, bool valid);
/** @brief Inject a persistence failure when the controller commits state. */
void fail_commit();
/** @brief Inject a rejected relay write. */
void fail_write();
/** @brief Fail a relay deactivation request. */
void fail_off_write();
/** @brief Apply a relay change before reporting a write failure. */
void fail_write_after_apply();
/**
 * @brief Change the hardware level independently of the cached controller state.
 * @param index Index of the selected channel.
 * @param value Sample or setting supplied to the fixture.
 */
void physical_relay(unsigned index, bool value);
/**
 * @brief Inject a delay while reading a relay.
 * @param us Duration in microseconds.
 */
void advance_on_relay_read(std::int64_t us);
/**
 * @brief Install a callback for the next observed relay read.
 * @param id Identifier of the selected device or channel.
 * @param hook Callback invoked by the simulated read.
 */
void on_relay_read(std::string_view id, void (*hook)());
/**
 * @brief Inject a delay while changing a relay.
 * @param us Duration in microseconds.
 */
void advance_on_relay_write(std::int64_t us);
/**
 * @brief Simulate a slow persistence operation.
 * @param us Duration in microseconds.
 */
void advance_on_commit(std::int64_t us);
/** @brief Damage persisted state to exercise recovery at startup. */
void corrupt_storage();
/** @brief Return whether the controller requests repeating buzzer pulses. */
bool buzzer_alarm();
/**
 * @brief Inspect the physical level of one simulated relay.
 * @param index Index of the selected channel.
 * @return Current level of the modeled relay.
 */
bool relay(unsigned index);
/**
 * @brief Inspect the recovery policy assigned to a relay.
 * @param index Index of the selected channel.
 * @return Recovery policy applied to the simulated output.
 */
HardwareRelayRecovery recovery_policy(unsigned index);
/**
 * @brief Count changes to relay recovery policy.
 * @return Number of recovery policy changes requested.
 */
unsigned recovery_policy_calls();
/**
 * @brief Count storage commits observed by the controller fixture.
 * @return Number of recorded persistence operations.
 */
unsigned commits();
/**
 * @brief Count writes committed to emulated NVS.
 * @return Number of commits to simulated NVS.
 */
unsigned nvs_commits();
/**
 * @brief Count writes committed to simulated FRAM.
 * @return Number of commits to simulated FRAM.
 */
unsigned fram_commits();
/** @brief Inject a FRAM persistence error. */
void fail_fram_commit();
/**
 * @brief Delay the selected number of state reads until timeout.
 * @param count Number of entries to process.
 */
void timeout_state_reads(unsigned count);
/**
 * @brief Attach or detach the simulated external memory.
 * @param value Sample or setting supplied to the fixture.
 */
void set_fram_present(bool value);
/** @brief Damage a stored FRAM record for integrity checks. */
void corrupt_fram();
/** @brief Replace persistent FRAM contents with erased bytes. */
void erase_fram();
/**
 * @brief Read the sequence of recorded platform events.
 * @return Events recorded in execution order.
 */
std::vector<std::string> events();
}  // namespace socket_test
