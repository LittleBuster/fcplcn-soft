/**
 * @file test_platform.h
 * @brief Host test controls for storage and hardware fixture for startup, migration and restore.
 */
#pragma once
#include <cstdint>
#include "hardware/hardware_io.h"
#include <string>
#include <vector>

namespace backup_test {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/** @brief Freeze committed NVS and external memory until the next hardware reboot. */
void cut_power();
/** @brief Count all external-memory operations, including attempts while disconnected. */
unsigned memory_accesses();
/** @brief Count successful NVS opens, including read-only access. */
unsigned nvs_opens();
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
 * @brief Set whether the hardware can confirm a relay state.
 * @param index Index of the selected channel.
 * @param valid Whether the simulated reading is trustworthy.
 */
void relay_valid(unsigned index, bool valid);
/** @brief Inject a persistence failure when the controller commits state. */
void fail_commit();
/** @brief Inject a rejected relay write. */
void fail_write();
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
/** @brief Time out the next read of the journal's guard-zone extension. */
void timeout_guard_extension();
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
/**
 * @brief Select the simulated board identity for restore tests.
 * @param suffix Suffix identifying the simulated board.
 */
void set_mac_suffix(unsigned suffix);
/**
 * @brief Insert bytes into test storage without configuration validation.
 * @param space Storage namespace to open.
 * @param key Name of the requested entry.
 * @param bytes Binary payload for this operation.
 */
void raw_put(const std::string& space,
             const std::string& key,
             const std::vector<unsigned char>& bytes);
/**
 * @brief Read the exact stored bytes for migration checks.
 * @param space Storage namespace to open.
 * @param key Name of the requested entry.
 * @return Raw bytes from the selected settings entry.
 */
std::vector<unsigned char> raw_get(const std::string& space, const std::string& key);
/**
 * @brief Check the presence of a raw namespace entry.
 * @param space Storage namespace to open.
 * @param key Name of the requested entry.
 * @return True if the selected entry exists in the underlying store.
 */
bool raw_has(const std::string& space, const std::string& key);
/** @brief Discard uncommitted changes to simulated storage. */
void clear_pending();
}  // namespace backup_test
