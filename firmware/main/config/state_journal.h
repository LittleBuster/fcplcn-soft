/**
 * @file state_journal.h
 * @brief Power-loss-safe state memory journal for frequently changing controller states.
 * @details Two slots preserve the previous committed record while a replacement is written.
 * The caller supplies an opaque configuration identity so states cannot cross configurations.
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

#include "esp_err.h"

/// Opaque identity of the durable controller configuration owning a state snapshot.
using StateJournalKey = std::array<std::uint8_t, 16>;
/// Owned, versioned state payload; its schema belongs to the controller service.
using StateJournalPayload = std::vector<std::uint8_t>;
/// Maximum opaque state bytes in each independently committed journal slot.
inline constexpr std::size_t kStateJournalMaxPayloadBytes = 128;
/// Standard allocation of two journal slots; remaining state memory capacity is unassigned.
inline constexpr std::size_t kStateJournalReservedBytes = 512;
/// Compact allocation of two 128-byte journal slots on a 256-byte EEPROM.
inline constexpr std::size_t kStateJournalCompactReservedBytes = 256;

/** @brief Diagnostics from the latest journal operation, without exposing its payload. */
struct StateJournalStatus {
    esp_err_t lastError = ESP_ERR_INVALID_STATE;  ///< Last load/save result.
    std::uint64_t generation = 0;  ///< Last successfully loaded or saved generation.
    bool valid = false;  ///< Whether the latest operation confirmed a matching record.
    std::size_t payloadBytes = 0;  ///< Last confirmed payload size, or zero on failure.
};

/**
 * @brief Load the newest complete state memory snapshot belonging to one configuration.
 * @param[in] key Identity of the durable configuration whose states are requested.
 * @param[out] payload Replaced on success; unchanged for missing, corrupt or unreadable records.
 * @param[out] extension Optional auxiliary flags, zero for absent or checksum-invalid extensions.
 * Unchanged on read failure.
 * @param[in] reservedBytes Standard 512-byte or compact 256-byte journal layout.
 * @return ESP_OK, NOT_FOUND for blank/unrelated valid slots, INVALID_RESPONSE for corruption,
 * INVALID_ARG for an unsupported layout, or a state memory transport error.
 * @note Thread-safe. An intact matching slot survives corruption of the alternate slot.
 */
esp_err_t state_journal_load(const StateJournalKey& key,
                             StateJournalPayload& payload,
                             std::uint16_t* extension = nullptr,
                             std::size_t reservedBytes = kStateJournalReservedBytes);

/**
 * @brief Commit a verified state snapshot while preserving the prior authoritative slot.
 * @param[in] key Identity of the configuration owning the replacement payload.
 * @param[in] payload Nonempty opaque state bytes, up to 128 for the standard layout or 70 for
 * the compact layout.
 * @param[in] protectedKey Optional current durable configuration identity to preserve while
 * staging a different configuration before its flash commit; borrowed only during the call.
 * @param[in] extension Optional auxiliary flags, committed with the payload outside its legacy CRC.
 * @param[in] reservedBytes Standard 512-byte or compact 256-byte journal layout.
 * @return ESP_OK after payload and commit verification, or an argument, generation or I/O error.
 * @note Thread-safe. Failed commit verification is ambiguous: the caller must restore its prior
 * payload or retain a safe fault policy before acknowledging a failed state transaction.
 */
esp_err_t state_journal_save(const StateJournalKey& key,
                             const StateJournalPayload& payload,
                             const StateJournalKey* protectedKey = nullptr,
                             std::uint16_t extension = 0,
                             std::size_t reservedBytes = kStateJournalReservedBytes);

/**
 * @brief Copy the last journal operation's diagnostic snapshot.
 * @return Owned error, generation, validity and payload size. Thread-safe and free of I2C traffic.
 */
StateJournalStatus state_journal_status();
