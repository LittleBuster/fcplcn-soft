/**
 * @file hardware_io.h
 * @brief Profile-based GPIO, expanders and shared I2C services for FCPLCn.
 * @details Public calls serialize access internally. A controller may hold its
 * controller mutex before calling this module; this module never calls back into
 * an owner. RAM recovery intent, confirmed latch and electrical readback are
 * distinct. Only successful write/readback confirms ON; a failed OFF still
 * revokes recovery ON. Recovery policy does not change command deadline meaning.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string_view>

#include "esp_err.h"

struct cJSON;

/// Logical auxiliary I2C bus, resolved through the active board profile.
inline constexpr char kPeripheralI2cBusId[] = "peripherals";

/** @brief One cached channel observation; unavailable data is never assumed OFF. */
struct HardwareIoChannelState {
    bool valid = false;  ///< Configuration and readback passed verification.
    bool fresh = false;  ///< Valid observation is at most 300 ms old.
    bool value = false;  ///< Logical relay ON, or raw input HIGH.
    bool level = false;  ///< Raw electrical GPIO level, before polarity mapping.
    std::int64_t updatedAtUs = -1;  ///< Monotonic sample time in microseconds; -1 if unknown.
    std::uint32_t generation = 0;  ///< Epoch for loss, recovery and transparent repairs.
    esp_err_t error = ESP_ERR_INVALID_STATE;  ///< Driver, freshness or verification error.
    std::uint32_t transitions = 0;  ///< Changes between confirmed levels of this input only.
};

/**
 * @brief Read a relay cache without an I2C transaction or JSON allocation.
 * @param id Profile relay name, for example rly-0/1.
 * @param[out] state Observation; inspect valid/fresh even when ESP_OK is returned.
 * @return ESP_OK for a known channel, or ESP_ERR_NOT_FOUND for an unknown name.
 */
esp_err_t hardware_io_read_relay(std::string_view id, HardwareIoChannelState& state);

/**
 * @brief Read an input cache and expire stale observations.
 * @param id Profile input name, for example in-0/1.
 * @param[out] state Raw HIGH/LOW observation with validity, age and generation.
 * @return ESP_OK for a known channel, or ESP_ERR_NOT_FOUND for an unknown name.
 */
esp_err_t hardware_io_read_input(std::string_view id, HardwareIoChannelState& state);

/**
 * @brief Initialize profile buses, safe pins, expanders and the sampling worker once.
 * @details Call after board activation/safe boot setup and before RTC services.
 * Missing peripherals remain invalid and are retried independently; cold boot
 * starts all relay intents OFF. The active hardware profile must remain immutable.
 * A RESET GPIO of -1 skips the physical reset pulse. The driver still installs
 * and verifies the expander's safe startup state before reporting valid I/O.
 */
void hardware_io_init();

/** @brief Prepare active-profile I2C buses without starting output or sampling services. */
void hardware_io_prepare_i2c();

/**
 * @brief Copy hardware diagnostics and serialize them outside the I2C mutex.
 * @return Owned cJSON object, or nullptr on allocation failure. Delete with cJSON_Delete.
 * @details Stale/invalid channel values are JSON null. Timestamps retain the last
 * successful observation; generation prevents repair from creating button edges.
 */
cJSON* hardware_io_status_json();

/**
 * @brief Request a logical relay state and verify physical write/readback.
 * @param id Profile relay name.
 * @param on Desired logical ON/OFF; electrical polarity comes from the profile.
 * @return ESP_OK only after confirmation; driver/verification error otherwise.
 * @details OFF revokes buffered ON even when I2C fails. Failed ON never queues a
 * later recovery command. Static intent survives expander repair, not an ESP reboot.
 */
esp_err_t hardware_io_set_relay(std::string_view id, bool on);

/**
 * @brief Set a relay only within an absolute monotonic delivery window.
 * @param id Profile relay name.
 * @param on Desired logical state.
 * @param expiresAtUs Deadline in microseconds, checked under the hardware mutex
 * after the prerequisite read and immediately before the relay image is written.
 * @return ESP_OK on confirmation, ESP_ERR_TIMEOUT on expiry, or an I/O error.
 * @details This is command acceptance, not a lease. A rejected expired command
 * does not become recovery intent. I/O-failed OFF still cancels buffered ON.
 */
esp_err_t hardware_io_set_relay_until(std::string_view id, bool on, std::int64_t expiresAtUs);

/** @brief One required electrical level from the observation authorizing ON. */
struct HardwareInputGuard {
    std::string_view id;  ///< Borrowed input identifier.
    std::uint32_t generation;  ///< Required uninterrupted input epoch.
    bool expectedLevel;  ///< Required raw GPIO level.
    std::uint32_t transitions;  ///< Input changes at capture, updated on a mismatch.
    bool mismatch = false;  ///< A valid conflicting observation, retained for the caller.
    /// Optional ordered group. Active contacts must precede all inactive ones.
    std::optional<bool> orderedActiveLevel = std::nullopt;

    /**
     * @brief Verify a fixed contact or a member of an ordered group within a single scan.
     * @param input Fresh channel observation under the driver lock.
     * @param[in,out] inactiveSeen True after the first inactive ordered contact in this scan.
     * @return True if the contact satisfies its constraint and retained its generation.
     */
    bool matches(const HardwareIoChannelState& input, bool& inactiveSeen)
    {
        if (orderedActiveLevel.has_value()) {
            const bool active = input.level == *orderedActiveLevel;
            mismatch |= active && inactiveSeen;
            inactiveSeen |= !active;
        } else {
            mismatch |= input.level != expectedLevel || input.transitions != transitions;
        }
        if (mismatch)
            transitions = input.transitions;
        return !mismatch && input.generation == generation;
    }
};

/**
 * @brief Require matching input levels and epochs under the relay write lock.
 * @param id Profile relay name.
 * @param expiresAtUs Earliest expiry of the command and its authorizing observations.
 * @param relayGeneration Relay epoch observed by the caller.
 * @param[in,out] guards Required levels. Inspect mismatch even on failure and after readback.
 * @param count Number of entries in guards, at least one.
 * @return ESP_OK for confirmed ON, or an expiry, guard or hardware error.
 * @note A mismatch first observed in post-write readback requires immediate OFF by the owner.
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration,
                                        HardwareInputGuard* guards,
                                        std::size_t count);

/** @brief Energize a relay without local contacts only while its observed epoch is current.
 * @param id Logical relay identifier.
 * @param expiresAtUs Latest permissible write time in monotonic microseconds.
 * @param relayGeneration Required output epoch.
 * @return ESP_OK for confirmed ON, otherwise an epoch, expiry or hardware error.
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration);

/** @brief An output whose uninterrupted ON state is required to start another output. */
struct HardwareRelayGuard {
    std::string_view id;  ///< Borrowed relay identifier.
    std::uint32_t generation;  ///< Epoch of the confirmed ON observation.
};

/**
 * @brief Verify the target epoch and all prerequisite outputs under the relay write lock.
 * @param id Logical relay identifier.
 * @param expiresAtUs Earliest monotonic expiry of the observations in microseconds.
 * @param relayGeneration Required target epoch.
 * @param requiredOn Relays that must still be physically ON in their observed epochs.
 * @param count Number of prerequisites, at least one.
 * @return ESP_OK for confirmed ON, otherwise an interlock, deadline or hardware error.
 */
esp_err_t hardware_io_set_relay_interlocked(std::string_view id,
                                            std::int64_t expiresAtUs,
                                            std::uint32_t relayGeneration,
                                            const HardwareRelayGuard* requiredOn,
                                            std::size_t count);

/** @brief Energize a controller-owned relay for a bounded interval handled by the I/O worker.
 * @param[in] id Controller-owned relay assigned to the pulse.
 * @param[in] expiresAtUs Latest monotonic time in microseconds at which ON may start.
 * @param[in] cutUs Requested ON duration in microseconds, at most 60 seconds.
 * @return ESP_OK after verified ON, or an error without deferred ON intent.
 */
esp_err_t
hardware_io_pulse_relay(std::string_view id, std::int64_t expiresAtUs, std::int64_t cutUs);

/** @brief Permission to restore an ON intent after uncertainty or expander repair. */
enum class HardwareRelayRecovery {
    Buffered,  ///< Restore the last confirmed RAM command, for static switches/manual outputs.
    Controller  ///< Revoke ON on fault/stale; an autonomous owner must validate a new ON.
};

/**
 * @brief Register recovery ownership without actuating the output.
 * @param id Profile relay name.
 * @param policy Buffered intent or fresh-controller-decision recovery.
 * @return ESP_OK, an unknown-name/argument error, or ESP_ERR_INVALID_STATE before initialization.
 * @details Register autonomous owners before they can energize outputs. An OFF
 * must precede release/reassignment. No owner callback is made under the I/O lock.
 */
esp_err_t hardware_io_set_relay_recovery(std::string_view id, HardwareRelayRecovery policy);

/**
 * @brief Set and read back a profile status LED.
 * @param id Profile LED name.
 * @param on Logical state, independent of active-low wiring.
 * @return ESP_OK on confirmation, or an unknown-name/GPIO error.
 */
esp_err_t hardware_io_set_led(std::string_view id, bool on);

/** @brief Non-blocking confirmation patterns for the board's GPIO buzzer. */
enum class HardwareBuzzerPattern {
    None,  ///< No pending confirmation.
    TwoShort,  ///< Two 100 ms tones separated by 100 ms of silence.
    OneLong,  ///< One continuous 500 ms tone.
};

/**
 * @brief Request a confirmation from the profile's GPIO buzzer.
 * @param pattern Tone sequence. None and boards without this output are ignored.
 * @note Returns immediately. Only the latest pending pattern is retained. Alarms take priority.
 */
void hardware_io_beep(HardwareBuzzerPattern pattern);

/**
 * @brief Start or stop repeating long tones on the optional board buzzer without blocking.
 * @param active Latched alarm demand. Repeated requests leave the cadence unchanged.
 */
void hardware_io_set_buzzer_alarm(bool active);

/**
 * @brief Queue a bounded asynchronous scan of addresses 0x08..0x77 on all profile buses.
 * @details A running scan is not restarted. Work is interleaved with ordinary I/O,
 * and HTTP callers never wait for the full scan. Read results in the status JSON.
 */
void hardware_io_request_scan();

/**
 * @brief Read a peripheral register range using the shared serialized I2C bus.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param reg First register; the transfer must not wrap past register 255.
 * @param[out] data Caller-owned buffer of at least length bytes.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 * @details No retries or owner callbacks occur here. RTC/peripheral services use
 * this adapter; callers must respect the target's register and ownership contracts.
 */
esp_err_t hardware_i2c_read(std::string_view busId,
                            std::uint8_t address,
                            std::uint8_t reg,
                            std::uint8_t* data,
                            std::size_t length);

/**
 * @brief Write a peripheral register range using the shared serialized I2C bus.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param reg First register; the transfer must not wrap past register 255.
 * @param data Borrowed source buffer, retained only for this call.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 */
esp_err_t hardware_i2c_write(std::string_view busId,
                             std::uint8_t address,
                             std::uint8_t reg,
                             const std::uint8_t* data,
                             std::size_t length);

/**
 * @brief Receive bytes from a peripheral that has no register-address phase.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param[out] data Caller-owned buffer of at least length bytes.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 */
esp_err_t hardware_i2c_receive(std::string_view busId,
                               std::uint8_t address,
                               std::uint8_t* data,
                               std::size_t length);

/**
 * @brief Transmit peripheral bytes as supplied, without a register prefix.
 * @details A profile-owned PCF8575 can only be written by relay commands.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param data Borrowed source buffer, retained only for this call.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 */
esp_err_t hardware_i2c_transmit(std::string_view busId,
                                std::uint8_t address,
                                const std::uint8_t* data,
                                std::size_t length);

/**
 * @brief Send an address-only write-direction probe on a profile I2C bus.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param timeoutMs Requested individual probe wait, 1..20 milliseconds.
 * @return ESP_OK for ACK, ESP_ERR_NOT_FOUND for NACK, or an argument/state/bus error.
 * @details The ESP-IDF wait is rounded up to at least one RTOS tick. Tick periods
 * above 20 ms are unsupported. Acquires the shared mutex for this transaction only. EEPROM
 * ACK polling must release it between probes; no retry is performed here.
 */
esp_err_t
hardware_i2c_probe(std::string_view busId, std::uint8_t address, std::uint32_t timeoutMs = 1);

/**
 * @brief Read one bounded transfer with a 16-bit big-endian memory address.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param offset First byte address; the transfer cannot wrap past 65535.
 * @param[out] data Caller-owned destination of at least length bytes.
 * @param length Transfer size, 1..32 bytes.
 * @return ESP_OK, argument/state error, or a bounded I2C transaction error.
 * @details Uses the same hardware mutex as MCP/RTC operations; no retries occur.
 */
esp_err_t hardware_i2c_memory_read(std::string_view busId,
                                   std::uint8_t address,
                                   std::uint16_t offset,
                                   std::uint8_t* data,
                                   std::size_t length);

/**
 * @brief Write one bounded transfer with a 16-bit big-endian memory address.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param offset First byte address; the transfer cannot wrap past 65535.
 * @param data Borrowed payload, retained only during this call.
 * @param length Transfer size, 1..32 bytes.
 * @return ESP_OK, argument/state error, or a bounded I2C transaction error.
 * @details Uses the shared hardware mutex. Success does not imply record atomicity.
 */
esp_err_t hardware_i2c_memory_write(std::string_view busId,
                                    std::uint8_t address,
                                    std::uint16_t offset,
                                    const std::uint8_t* data,
                                    std::size_t length);

#ifdef FCPLCN_HARDWARE_IO_TESTING
/** @brief Drive one worker iteration with host fake clock/bus adapters. */
void hardware_io_test_step();
#endif
