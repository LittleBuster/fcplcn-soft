/**
 * @file controller_states.cpp
 * @brief state-memory operative states bound to the exact durable controller configuration.
 * @details The startup configuration owns a unique identity. The external journal or the
 * NVS operative record keeps user switch states, thermostat, tank and irrigation permissions,
 * and the current guard cycle's alarm state. Derived relay demand is always RAM-only.
 */
#include "controllers/controller_internal.h"
#include "hardware/state_memory.h"
#include "platform/plc_log.h"

#include <atomic>

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
bool leak_storage_shutdown_pending = false;
bool heating_storage_shutdown_pending = false;

namespace {
StateJournalKey active_key{};
bool active_key_valid = false;
bool fallback_preserved = false;
bool guard_recovery_pending = false;
std::size_t archived_payload_bytes = 0;
std::uint8_t active_version = 0;
std::string storage_error;
bool storage_available = false;
esp_err_t storage_result = ESP_ERR_INVALID_STATE;
// Restore preparation holds the store writer lock and must never take controller_mutex.
// Leave its error pending until a controller owner can apply the shutdown policy.
std::atomic<esp_err_t> staging_error{ESP_OK};
// No background recovery from an unknown startup snapshot. Only an established
// identity with previously confirmed operative flags may resume after a readback.
std::int64_t next_storage_check_us = -1;
constexpr std::uint8_t kPackedStateFlag = 0x80;
constexpr std::size_t kStateKeyOffset = 10;
constexpr char kNvsOperativeKey[] = "op_flags";
constexpr char kNvsAlarmKey[] = "op_alarm";
constexpr char kNvsLeakKey[] = "op_leaks";
// Cache only confirmed emergency writes for this active configuration. A guard
// fault can have no zone bits, so absence and a zero mask are distinct.
std::optional<std::uint16_t> saved_alarm, saved_leaks;
static_assert(kLeakMaxSensors <= 16);
constexpr char kNvsFallbackOperativeKey[] = "op_fallback";
constexpr std::array<const char*, 2> kNvsCardArchives{"op_card0", "op_card1"};
constexpr char kNvsCardIdentityKey[] = "op_card_key";
using CardIdentity = std::array<std::uint8_t, StateJournalKey{}.size() + 1>;

// During a card rename either identity can win a reboot. A single CRC-protected
// marker covers both, with leak bits mapped by physical contact, never by row.
std::optional<CardIdentity> next_alarm_owner;
std::array<std::uint16_t, kLeakMaxSensors> next_leak_bits{};
std::optional<CardIdentity> internal_owner;
std::int64_t next_marker_retry_us = 0;

/**
 * @brief Keep each protective shutdown pending until its own control step observes the fault.
 * @param message Current storage diagnostic, empty after a successful operation.
 * @pre Hold controller_mutex. Probes record the outage without driving any outputs.
 */
void report_storage_error(std::string_view message)
{
    // A write or another probe may succeed before the worker runs, or even
    // between its valve and heating steps. Neither operation cancels an OFF.
    if (initialized && storage_error.empty() && !message.empty()) {
        leak_storage_shutdown_pending = true;
        heating_storage_shutdown_pending = true;
    }
    storage_error = message;
}

/** @brief Keep the previous key across power loss between NVS registration and SD rename. */
struct CardIdentities {
    std::array<CardIdentity, 2> keys{};  ///< Stable indexes select distinct operative archives.
    std::uint8_t newest = 0;  ///< Index of the latest startup file candidate.
};

static_assert(sizeof(CardIdentities) == 2 * sizeof(CardIdentity) + 1);
constexpr std::uint8_t kNvsOperativeVersion = 1;
constexpr std::size_t kOperativeVersionOffset = StateJournalKey{}.size();
constexpr std::size_t kOperativeOwnerVersionOffset = kOperativeVersionOffset + 1;
constexpr std::size_t kOperativeLatchedOffset = kOperativeOwnerVersionOffset + 1;
constexpr std::size_t kOperativeHeaderBytes = kOperativeLatchedOffset + sizeof(std::uint16_t);
constexpr std::size_t kOperativeCrcBytes = sizeof(std::uint32_t);
using OperativeRecord =
    std::array<std::uint8_t,
               kOperativeHeaderBytes + kStateJournalMaxPayloadBytes + kOperativeCrcBytes>;

/**
 * @brief Size of the journal allocation supported by the active memory.
 * @return Reserved bytes, or zero when no state memory is fitted.
 */
std::size_t state_journal_capacity()
{
    const auto& memory = board_profile_active().stateMemory;
    return memory ? std::min(memory->capacityBytes, kStateJournalReservedBytes) : 0;
}

/**
 * @brief Append one group of state flags, least significant bit first in each byte.
 * @param[in,out] payload Journal payload being assembled.
 * @param count Number of flags in the group.
 * @param flag_at Read the indexed logical flag.
 */
template <typename FlagAt>
void append_state_flags(StateJournalPayload& payload, std::size_t count, FlagAt flag_at)
{
    const auto start = payload.size();
    payload.resize(start + (count + 7) / 8, 0);
    for (std::size_t i = 0; i < count; ++i)
        if (flag_at(i))
            payload[start + i / 8] |= static_cast<std::uint8_t>(1U << (i % 8));
}

/**
 * @brief Read one group of packed or legacy byte-sized state flags.
 * @param payload Complete journal payload.
 * @param[in,out] position Cursor advanced past the group on success.
 * @param count Number of flags expected for the owning configuration.
 * @param packed Whether each stored flag uses a bit rather than a byte.
 * @param set_flag Apply the decoded flag to a temporary configuration.
 * @return True for a complete group with canonical flag values and padding.
 */
template <typename SetFlag>
bool read_state_flags(const StateJournalPayload& payload,
                      std::size_t& position,
                      std::size_t count,
                      bool packed,
                      SetFlag set_flag)
{
    const auto bytes = packed ? (count + 7) / 8 : count;
    if (position > payload.size() || bytes > payload.size() - position
        || (packed && count % 8 && (payload[position + bytes - 1] >> (count % 8)) != 0))
        return false;
    for (std::size_t i = 0; i < count; ++i) {
        const auto value =
            packed ? (payload[position + i / 8] >> (i % 8)) & 1 : payload[position + i];
        if (value > 1)
            return false;
        set_flag(i, value != 0);
    }
    position += bytes;
    return true;
}

/**
 * @brief Read and validate an identity-tagged NVS operative record.
 * @param[in] key Identity of the loaded controller configuration.
 * @param[in] recordVersion Version of that controller record.
 * @param[in] storageKey NVS key owning the live or fallback record.
 * @param[out] payload Confirmed encoded operative states.
 * @param[out] latched Confirmed guard-cycle bits.
 * @return ESP_OK, ESP_ERR_NOT_FOUND for an absent or unrelated snapshot, or corruption/I/O error.
 * @pre Hold the controller mutex; NVS must be initialized.
 */
esp_err_t read_nvs_operatives(const StateJournalKey& key,
                              std::uint8_t recordVersion,
                              const char* storageKey,
                              StateJournalPayload& payload,
                              std::uint16_t& latched)
{
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READONLY, &handle);
    if (result != ESP_OK)
        return result == ESP_ERR_NVS_NOT_FOUND ? ESP_ERR_NOT_FOUND : result;
    OperativeRecord record{};
    std::size_t length = record.size();
    result = nvs_get_blob(handle, storageKey, record.data(), &length);
    nvs_close(handle);
    if (result == ESP_ERR_NVS_NOT_FOUND)
        return ESP_ERR_NOT_FOUND;
    if (result != ESP_OK)
        return result == ESP_ERR_NVS_INVALID_LENGTH ? ESP_ERR_INVALID_RESPONSE : result;
    if (length < key.size() || length > record.size())
        return ESP_ERR_INVALID_RESPONSE;
    if (!std::equal(key.begin(), key.end(), record.begin()))
        return ESP_ERR_NOT_FOUND;
    if (length <= kOperativeHeaderBytes + kOperativeCrcBytes
        || record[kOperativeVersionOffset] != kNvsOperativeVersion
        || record[kOperativeOwnerVersionOffset] != recordVersion)
        return ESP_ERR_INVALID_RESPONSE;

    const auto checksum_offset = length - kOperativeCrcBytes;
    std::uint32_t checksum = 0;
    for (unsigned index = 0; index < kOperativeCrcBytes; ++index)
        checksum |= static_cast<std::uint32_t>(record[checksum_offset + index]) << (8 * index);
    if (crc32(record.data(), checksum_offset) != checksum)
        return ESP_ERR_INVALID_RESPONSE;
    latched = static_cast<std::uint16_t>(record[kOperativeLatchedOffset]
                                         | (record[kOperativeLatchedOffset + 1] << 8));
    payload.assign(record.begin() + kOperativeHeaderBytes, record.begin() + checksum_offset);
    return ESP_OK;
}

/**
 * @brief Commit operative flags separately in NVS without touching startup configuration.
 * @param[in] key Identity of the owning controller configuration.
 * @param[in] recordVersion Version of the owning controller configuration.
 * @param[in] storageKey NVS key owning the live or fallback record.
 * @param[in] payload Encoded confirmed states.
 * @param[in] latched Confirmed guard-cycle bits.
 * @return ESP_OK after committing the bounded record, or an NVS or size error.
 * @pre Hold the controller mutex and write guard, or have excluded all setting writers.
 */
esp_err_t save_nvs_operatives(const StateJournalKey& key,
                              std::uint8_t recordVersion,
                              const char* storageKey,
                              const StateJournalPayload& payload,
                              std::uint16_t latched)
{
    if (payload.empty() || payload.size() > kStateJournalMaxPayloadBytes)
        return ESP_ERR_INVALID_SIZE;
    OperativeRecord record{};
    std::copy(key.begin(), key.end(), record.begin());
    record[kOperativeVersionOffset] = kNvsOperativeVersion;
    record[kOperativeOwnerVersionOffset] = recordVersion;
    record[kOperativeLatchedOffset] = static_cast<std::uint8_t>(latched);
    record[kOperativeLatchedOffset + 1] = static_cast<std::uint8_t>(latched >> 8);
    std::copy(payload.begin(), payload.end(), record.begin() + kOperativeHeaderBytes);
    const auto checksum_offset = kOperativeHeaderBytes + payload.size();
    const auto checksum = crc32(record.data(), checksum_offset);
    for (unsigned index = 0; index < kOperativeCrcBytes; ++index)
        record[checksum_offset + index] = static_cast<std::uint8_t>(checksum >> (8 * index));

    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK)
        return result;
    result = nvs_set_blob(handle, storageKey, record.data(), checksum_offset + kOperativeCrcBytes);
    if (result == ESP_OK)
        result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

/**
 * @brief Read confirmed states from the profile's usual operative store.
 * @param[in] key Identity of the owning controller record.
 * @param[in] recordVersion Version of the owning controller record.
 * @param[out] payload Confirmed encoded operative states.
 * @param[out] latched Confirmed guard-cycle bits.
 * @return ESP_OK, NOT_FOUND, or an integrity or transport error.
 */
esp_err_t read_primary_states(const StateJournalKey& key,
                              std::uint8_t recordVersion,
                              StateJournalPayload& payload,
                              std::uint16_t& latched)
{
    return board_profile_active().stateMemory
               ? state_journal_load(key, payload, &latched, state_journal_capacity())
               : read_nvs_operatives(key, recordVersion, kNvsOperativeKey, payload, latched);
}

/**
 * @brief Preserve confirmed flags before the other medium reuses the operative store.
 * @param[in] key Identity of the inactive configuration.
 * @param version Version of the controller record owning the flags.
 * @param[in] archive NVS archive dedicated to that medium.
 * @return ESP_OK if protection is confirmed or there are no confirmed flags to copy, or an
 * I/O error. An absent primary record leaves a previous fallback copy untouched.
 * @pre Hold the controller mutex and write guard, or have excluded all setting writers.
 */
esp_err_t preserve_states(const StateJournalKey& key, std::uint8_t version, const char* archive)
{
    StateJournalPayload payload;
    std::uint16_t latched = 0;
    const auto result = read_primary_states(key, version, payload, latched);
    if (result == ESP_ERR_NOT_FOUND || result == ESP_ERR_INVALID_RESPONSE)
        return ESP_OK;  // There is no confirmed primary record to replace the fallback copy.
    if (result != ESP_OK)
        return result;
    StateJournalPayload archived;
    std::uint16_t archived_latched = 0;
    if (read_nvs_operatives(key, version, archive, archived, archived_latched) == ESP_OK
        && archived == payload && archived_latched == latched)
        return ESP_OK;
    return save_nvs_operatives(key, version, archive, payload, latched);
}

/**
 * @brief Read the two most recent card identities from NVS.
 * @param[out] identities Each entry holds a controller key and its one-byte format version.
 * @return ESP_OK, NVS_NOT_FOUND on devices without a registered card or a storage error.
 */
esp_err_t read_card_identities(CardIdentities& identities)
{
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READONLY, &handle);
    if (result != ESP_OK)
        return result;
    std::size_t length = sizeof(identities);
    result = nvs_get_blob(handle, kNvsCardIdentityKey, &identities, &length);
    nvs_close(handle);
    if (result != ESP_OK)
        return result;
    if (length != sizeof(identities) || identities.newest >= identities.keys.size())
        return ESP_ERR_INVALID_RESPONSE;
    return ESP_OK;
}

/**
 * @brief Commit the card identities before handing the journal to another configuration.
 * @param[in] identities New or restored card registration.
 * @return ESP_OK or an NVS error.
 */
esp_err_t write_card_identities(const CardIdentities& identities)
{
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK)
        return result;
    result = nvs_set_blob(handle, kNvsCardIdentityKey, &identities, sizeof(identities));
    if (result == ESP_OK)
        result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

/**
 * @brief Archive the last card's flags even when the file is no longer accessible.
 * @param[in] active Key retained by the journal, or null before replacing a configuration.
 * @return ESP_OK when no archive is needed or the latest confirmed state is protected.
 */
esp_err_t preserve_card_states(const StateJournalKey* active)
{
    CardIdentities identities{};
    const auto result = read_card_identities(identities);
    if (result != ESP_OK)
        return result == ESP_ERR_NVS_NOT_FOUND ? ESP_OK : result;
    for (std::size_t index = 0; index < identities.keys.size(); ++index) {
        const auto& identity = identities.keys[index];
        if (identity == CardIdentity{})
            continue;
        StateJournalKey key{};
        std::copy_n(identity.begin(), key.size(), key.begin());
        if (active && key == *active)
            continue;
        const auto saved = preserve_states(key, identity.back(), kNvsCardArchives[index]);
        if (saved != ESP_OK)
            return saved;
    }
    return ESP_OK;
}

/**
 * @brief Protect both durable configurations before an operative or configuration write.
 * @param[in] fallback Durable internal controller section, possibly empty or legacy.
 * @param[in] active Identity already protected by the journal transaction.
 * @return ESP_OK or a storage error that must prevent the destructive write.
 */
esp_err_t preserve_inactive_states(const SettingsBytes& fallback, const StateJournalKey* active)
{
    StateJournalKey key{};
    if (state_record_key(fallback, key) && (!active || key != *active)) {
        const auto result = preserve_states(key, fallback[8], kNvsFallbackOperativeKey);
        if (result != ESP_OK)
            return result;
    }
    return preserve_card_states(active);
}

/** @brief One alarm mask owned by an exact controller key and format version. */
struct AlarmEntry {
    CardIdentity owner{};
    std::uint8_t low = 0;
    std::uint8_t high = 0;
};

/**
 * @brief Preserve independent alarm evidence across both storage media.
 * @details At most two registered SD identities, one internal fallback, the active
 * identity and a candidate being written can be live at once. Zero owner means free.
 */
struct AlarmTable {
    std::array<AlarmEntry, 5> entries{};
    std::array<std::uint8_t, 4> checksum{};
};

static_assert(sizeof(AlarmTable) == 5 * (CardIdentity{}.size() + 2) + 4);

/**
 * @brief Calculate a checksum over the complete fixed-size table in storage order.
 * @param[in] table Emergency records, excluding their trailing checksum.
 * @return Little-endian CRC32.
 */
std::array<std::uint8_t, 4> alarm_crc(const AlarmTable& table)
{
    const auto value = crc32(reinterpret_cast<const std::uint8_t*>(&table), sizeof(table.entries));
    return {static_cast<std::uint8_t>(value),
            static_cast<std::uint8_t>(value >> 8),
            static_cast<std::uint8_t>(value >> 16),
            static_cast<std::uint8_t>(value >> 24)};
}

/**
 * @brief Load a guard or leak table without accepting partially written evidence.
 * @param handle Open settings namespace.
 * @param name Dedicated record key.
 * @param[out] table Verified table or empty on first use.
 * @return ESP_OK, an NVS error, or ESP_ERR_INVALID_RESPONSE for invalid data.
 */
esp_err_t load_alarm_table(nvs_handle_t handle, const char* name, AlarmTable& table)
{
    std::size_t size = sizeof(table);
    const auto result = nvs_get_blob(handle, name, &table, &size);
    if (result == ESP_ERR_NVS_NOT_FOUND) {
        table = {};
        return ESP_OK;
    }
    if (result != ESP_OK)
        return result;
    return size == sizeof(table) && alarm_crc(table) == table.checksum ? ESP_OK
                                                                       : ESP_ERR_INVALID_RESPONSE;
}

/**
 * @brief Compose the exact identity used by both the card archives and alarm records.
 * @param key Unique controller key.
 * @param version Controller encoding version.
 * @return Combined owner.
 */
CardIdentity alarm_owner(const StateJournalKey& key, std::uint8_t version)
{
    CardIdentity owner{};
    std::copy(key.begin(), key.end(), owner.begin());
    owner.back() = version;
    return owner;
}

/**
 * @brief Read only evidence belonging to this configuration.
 * @param key Active controller key.
 * @param version Exact format version.
 * @param name Dedicated guard or leak record key.
 * @param count Number of contacts that can own bits.
 * @param[out] mask No value for absent evidence. Zero is a valid guard fault.
 * @return ESP_OK on success or the integrity or storage error.
 */
esp_err_t read_alarm_marker(const StateJournalKey& key,
                            std::uint8_t version,
                            const char* name,
                            std::size_t count,
                            std::optional<std::uint16_t>& mask)
{
    mask.reset();
    if (count == 0)
        return ESP_OK;
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READONLY, &handle);
    if (result != ESP_OK)
        return result == ESP_ERR_NVS_NOT_FOUND ? ESP_OK : result;
    AlarmTable table;
    result = load_alarm_table(handle, name, table);
    nvs_close(handle);
    if (result != ESP_OK)
        return result;
    const auto owner = alarm_owner(key, version);
    for (const auto& entry : table.entries) {
        if (entry.owner != owner)
            continue;
        const auto bits = static_cast<std::uint16_t>(entry.low | (entry.high << 8));
        if (mask || count > 16 || (bits >> count))
            return ESP_ERR_INVALID_RESPONSE;
        mask = bits;
    }
    return ESP_OK;
}

/**
 * @brief Update one owner while protecting every still-bootable identity from eviction.
 * @param[in,out] table RAM copy of a validated table.
 * @param owner Exact owner to update.
 * @param mask New evidence, or nullopt for a confirmed reset of this owner alone.
 * @return True when the update can safely be committed.
 */
bool set_alarm_entry(AlarmTable& table,
                     const CardIdentity& owner,
                     std::optional<std::uint16_t> mask)
{
    AlarmEntry* slot = nullptr;
    for (auto& entry : table.entries) {
        if (entry.owner == owner) {
            if (!mask) {
                entry = {};
                return true;
            }
            slot = &entry;
            break;
        }
        if (!slot && entry.owner == CardIdentity{})
            slot = &entry;
    }
    if (!mask)
        return true;
    if (!slot) {
        CardIdentities cards{};
        const auto found = read_card_identities(cards);
        if (found != ESP_OK && found != ESP_ERR_NVS_NOT_FOUND)
            return false;
        const auto current = alarm_owner(active_key, active_version);
        for (auto& entry : table.entries) {
            if (entry.owner != current && entry.owner != internal_owner
                && (!controller_save_active || entry.owner != next_alarm_owner)
                && std::find(cards.keys.begin(), cards.keys.end(), entry.owner)
                       == cards.keys.end()) {
                slot = &entry;
                break;
            }
        }
    }
    if (!slot)
        return false;
    *slot = {owner, static_cast<std::uint8_t>(*mask), static_cast<std::uint8_t>(*mask >> 8)};
    return true;
}

/**
 * @brief Commit both possible outcomes of a pending settings write as one bounded NVS blob.
 * @param name Dedicated guard or leak key.
 * @param mask Active evidence or nullopt to clear only the active configuration.
 * @param mapped Candidate evidence after mapping physical contacts, if applicable.
 * @return ESP_OK only after successful commit.
 * @pre Hold controller_mutex. Independent of the potentially blocked settings writer.
 */
esp_err_t write_alarm_marker(const char* name,
                             std::optional<std::uint16_t> mask,
                             std::optional<std::uint16_t> mapped = std::nullopt)
{
    nvs_handle_t handle;
    auto result = nvs_open(kSettingsNvsNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK)
        return result;
    AlarmTable table;
    result = load_alarm_table(handle, name, table);
    if (result == ESP_OK
        && (!set_alarm_entry(table, alarm_owner(active_key, active_version), mask)
            || (mapped && controller_save_active && next_alarm_owner
                && !set_alarm_entry(table, *next_alarm_owner, mapped))))
        result = ESP_ERR_INVALID_STATE;
    if (result == ESP_OK) {
        table.checksum = alarm_crc(table);
        result = nvs_set_blob(handle, name, &table, sizeof(table));
    }
    if (result == ESP_OK)
        result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

/**
 * @brief Count leak contacts in the durable zone and sensor order.
 * @param leaks Validated leak module.
 * @return Number of sensor bits, at most kLeakMaxSensors.
 */
std::size_t leak_sensor_count(const Configuration& leaks)
{
    std::size_t count = 0;
    for (const auto& zone : leaks.items)
        count += zone.leakSensors.size();
    return count;
}

/**
 * @brief Load operative flags, using an archived copy only if the primary identity is absent.
 * @param[in] key Identity of the loaded controller configuration.
 * @param[in] recordVersion Version of that controller record.
 * @param[in,out] configs Controller snapshot, changed only after validation.
 * @param[out] archivedBytes Optional payload size when the archived record was applied.
 * @return ESP_OK, NOT_FOUND, or an integrity or transport error.
 */
esp_err_t restore_operatives(const StateJournalKey& key,
                             std::uint8_t recordVersion,
                             Configurations& configs,
                             std::size_t* archivedBytes = nullptr)
{
    StateJournalPayload payload;
    std::uint16_t latched = 0;
    auto result = read_primary_states(key, recordVersion, payload, latched);
    const bool archived = result == ESP_ERR_NOT_FOUND;
    if (archived)
        result =
            read_nvs_operatives(key, recordVersion, kNvsFallbackOperativeKey, payload, latched);
    for (const auto* archive : kNvsCardArchives) {
        if (result != ESP_ERR_NOT_FOUND)
            break;
        result = read_nvs_operatives(key, recordVersion, archive, payload, latched);
    }
    const bool seed = result == ESP_ERR_NOT_FOUND && !board_profile_active().stateMemory;
    if (!seed && result != ESP_OK)
        return result;
    auto& security = configs[index(ControllerKind::Security)];
    if ((latched >> security.items.size()) != 0)
        return ESP_ERR_INVALID_RESPONSE;
    // A failed journal write may have left an intrusion in the independent NVS record.
    // It can add evidence to the same guard cycle, never arm a disarmed PLC or restore outputs.
    std::optional<std::uint16_t> alarm, leaks;
    result = read_alarm_marker(
        key, recordVersion, kNvsAlarmKey, security.enabled ? security.items.size() : 0, alarm);
    if (result != ESP_OK)
        return result;
    result = read_alarm_marker(key,
                               recordVersion,
                               kNvsLeakKey,
                               leak_sensor_count(configs[index(ControllerKind::Leaks)]),
                               leaks);
    if (result != ESP_OK)
        return result;
    // On NVS-only profiles the startup seed is valid before the first operative write.
    result = seed ? ESP_OK : apply_states(payload, configs, recordVersion);
    if (result == ESP_OK) {
        auto& applied_security = configs[index(ControllerKind::Security)];
        if (applied_security.armed && alarm) {
            applied_security.triggered = true;
            latched |= *alarm;
        }
        applied_security.securityLatchedZones = applied_security.armed ? latched : 0;
        if (leaks) {
            unsigned bit = 0;
            for (auto& zone : configs[index(ControllerKind::Leaks)].items)
                for (auto& sensor : zone.leakSensors)
                    sensor.latched |= (*leaks & (1u << bit++)) != 0;
        }
        if (archivedBytes)
            *archivedBytes = archived ? payload.size() : 0;
    }
    return result;
}
}  // namespace

/**
 * @brief Extract the nonzero state identity from a CRC-checked configuration with an
 * operative-state identity.
 * @param[in] record Complete durable configuration bytes.
 * @param[out] key Replaced on success; unchanged for older or invalid records.
 * @return True only for a complete current-format record with a nonzero identity.
 */
bool state_record_key(const SettingsBytes& record, StateJournalKey& key)
{
    if (record.size() < kStateKeyOffset + key.size() + 5
        || !((std::equal(kControllerMagic.begin(), kControllerMagic.end(), record.begin())
              && record[8] == kControllerStorageVersion)
             || (std::equal(kRs485Magic.begin(), kRs485Magic.end(), record.begin())
                 && record[8] == kRs485StorageVersion)
             || (std::equal(kNtcMagic.begin(), kNtcMagic.end(), record.begin())
                 && record[8] == kNtcStorageVersion)
             || (std::equal(kModbusServerMagic.begin(), kModbusServerMagic.end(), record.begin())
                 && record[8] == kModbusServerStorageVersion)
             || (std::equal(kModbusControlMagic.begin(), kModbusControlMagic.end(), record.begin())
                 && record[8] == kModbusControlStorageVersion)
             || (std::equal(kHeatingMagic.begin(), kHeatingMagic.end(), record.begin())
                 && record[8] == kHeatingStorageVersion)
             || (std::equal(
                     kHeatingMonitoringMagic.begin(), kHeatingMonitoringMagic.end(), record.begin())
                 && record[8] == kHeatingMonitoringStorageVersion)
             || (std::equal(
                     kBoilerProtectionMagic.begin(), kBoilerProtectionMagic.end(), record.begin())
                 && record[8] == kBoilerProtectionStorageVersion)
             || (std::equal(kPowerMagic.begin(), kPowerMagic.end(), record.begin())
                 && record[8] == kPowerStorageVersion)
             || (std::equal(kBoilerPowerInterlockMagic.begin(),
                            kBoilerPowerInterlockMagic.end(),
                            record.begin())
                 && record[8] == kBoilerPowerInterlockStorageVersion)
             || (std::equal(
                     kHeatingPumpDelayMagic.begin(), kHeatingPumpDelayMagic.end(), record.begin())
                 && record[8] == kHeatingPumpDelayStorageVersion)
             || (std::equal(kHeatingFloorProbesMagic.begin(),
                            kHeatingFloorProbesMagic.end(),
                            record.begin())
                 && record[8] == kHeatingFloorProbesStorageVersion)
             || (std::equal(
                     kThermostatDwellMagic.begin(), kThermostatDwellMagic.end(), record.begin())
                 && record[8] == kThermostatDwellStorageVersion)
             || (std::equal(kLeaksMagic.begin(), kLeaksMagic.end(), record.begin())
                 && record[8] == kLeaksStorageVersion)
             || (std::equal(kButtonsMagic.begin(), kButtonsMagic.end(), record.begin())
                 && record[8] == kButtonsStorageVersion)
             || (std::equal(kV10Magic.begin(), kV10Magic.end(), record.begin()) && record[8] == 10)
             || (std::equal(kV9Magic.begin(), kV9Magic.end(), record.begin()) && record[8] == 9)
             || (std::equal(kV8Magic.begin(), kV8Magic.end(), record.begin()) && record[8] == 8))
        || record[9] != 0)
        return false;
    const auto end = record.size() - 4;
    std::uint32_t checksum = 0;
    for (unsigned i = 0; i < 4; ++i)
        checksum |= static_cast<std::uint32_t>(record[end + i]) << (8 * i);
    if (checksum != crc32(record.data(), end))
        return false;
    StateJournalKey parsed{};
    std::copy_n(record.begin() + kStateKeyOffset, parsed.size(), parsed.begin());
    if (std::all_of(parsed.begin(), parsed.end(), [](auto value) {
            return value == 0;
        }))
        return false;
    key = parsed;
    return true;
}

/**
 * @brief Encode compact operative flags in stable module and row order.
 * @param[in] configs Configuration owning the row order and current confirmed flags.
 * @return Versioned states and per-module counts; no names, bindings or measurements.
 */
StateJournalPayload encode_states(const Configurations& configs)
{
    const auto& meteo = configs[index(ControllerKind::Meteo)];
    const bool leaks = has_ntc_settings(meteo) || has_modbus_server_settings(meteo)
                       || has_modbus_sensor_models(meteo) || has_rs485_control_settings(configs)
                       || has_custom_thermostat_dwell(configs[index(ControllerKind::Thermostats)])
                       || has_leaks_settings(configs[index(ControllerKind::Leaks)])
                       || has_heating_settings(configs[index(ControllerKind::Heating)])
                       || has_power_settings(configs[index(ControllerKind::Power)]);
    StateJournalPayload payload{static_cast<std::uint8_t>(kPackedStateFlag | (leaks ? 5 : 4))};
    for (std::size_t module = 0; module < kOperativeControllerCount; ++module) {
        const auto& config = configs[module];
        if (module == index(ControllerKind::Security)) {
            payload.push_back(2);
            append_state_flags(payload, 2, [&](std::size_t i) {
                return i == 0 ? config.armed : config.triggered;
            });
            continue;
        }
        const auto count = module == index(ControllerKind::Meteo) ? 0 : config.items.size();
        const bool permission = module == index(ControllerKind::Thermostats)
                                || module == index(ControllerKind::Irrigation)
                                || module == index(ControllerKind::Tanks);
        payload.push_back(static_cast<std::uint8_t>(count));
        append_state_flags(payload, count, [&](std::size_t i) {
            return permission ? config.items[i].enabled : config.items[i].state;
        });
    }
    if (leaks) {
        const auto& items = configs[index(ControllerKind::Leaks)].items;
        payload.push_back(static_cast<std::uint8_t>(items.size()));
        for (const auto& item : items) {
            payload.push_back(static_cast<std::uint8_t>(item.leakSensors.size()));
            append_state_flags(payload, item.leakSensors.size(), [&](std::size_t i) {
                return item.leakSensors[i].latched;
            });
        }
    }
    return payload;
}

/**
 * @brief Validate a whole state payload before replacing any operative flag.
 * @param[in] payload Complete journal payload with version and module row counts.
 * @param[in,out] configs Same-key configuration; unchanged on validation failure.
 * @param recordVersion Version of the CRC-checked record owning this journal.
 * @return ESP_OK or INVALID_RESPONSE for a schema/count/value mismatch.
 */
esp_err_t apply_states(const StateJournalPayload& payload,
                       Configurations& configs,
                       std::uint8_t recordVersion)
{
    const bool leaks =
        recordVersion == kLeaksStorageVersion || recordVersion == kNtcStorageVersion
        || recordVersion == kModbusServerStorageVersion
        || recordVersion == kModbusControlStorageVersion || recordVersion == kHeatingStorageVersion
        || recordVersion == kHeatingMonitoringStorageVersion
        || recordVersion == kBoilerProtectionStorageVersion || recordVersion == kPowerStorageVersion
        || recordVersion == kBoilerPowerInterlockStorageVersion
        || recordVersion == kHeatingPumpDelayStorageVersion
        || recordVersion == kHeatingFloorProbesStorageVersion
        || recordVersion == kThermostatDwellStorageVersion;
    // FCCTRL12/13 retain v11 state layout. FCCTRL14 and later append the leak section.
    if (leaks || recordVersion == kRs485StorageVersion || recordVersion == kButtonsStorageVersion)
        recordVersion = kControllerStorageVersion;
    if (payload.empty() || recordVersion < 8 || recordVersion > kControllerStorageVersion)
        return ESP_ERR_INVALID_RESPONSE;
    const auto format = leaks ? 5 : recordVersion - 7;
    const bool packed = payload.front() == (format | kPackedStateFlag);
    if (!packed && payload.front() != format)
        return ESP_ERR_INVALID_RESPONSE;
    auto next = configs;
    std::size_t position = 1;
    const auto moduleCount = static_cast<std::size_t>(recordVersion - 4);
    for (std::size_t module = 0; module < moduleCount; ++module) {
        auto& config = next[module];
        if (module == index(ControllerKind::Security)) {
            if (position >= payload.size() || payload[position++] != 2
                || !read_state_flags(payload,
                                     position,
                                     2,
                                     packed,
                                     [&](std::size_t i, bool value) {
                                         (i == 0 ? config.armed : config.triggered) = value;
                                     })
                || !valid_configuration(config, true, ControllerKind::Security))
                return ESP_ERR_INVALID_RESPONSE;
            continue;
        }
        const auto count = module == index(ControllerKind::Meteo) ? 0 : config.items.size();
        const bool permission = module == index(ControllerKind::Thermostats)
                                || module == index(ControllerKind::Irrigation)
                                || module == index(ControllerKind::Tanks);
        if (position >= payload.size() || payload[position++] != count
            || !read_state_flags(payload, position, count, packed, [&](std::size_t i, bool value) {
                   auto& item = config.items[i];
                   (permission ? item.enabled : item.state) = value;
               }))
            return ESP_ERR_INVALID_RESPONSE;
    }
    if (leaks) {
        auto& items = next[index(ControllerKind::Leaks)].items;
        if (position >= payload.size() || payload[position++] != items.size())
            return ESP_ERR_INVALID_RESPONSE;
        for (auto& item : items) {
            const auto count = item.leakSensors.size();
            if (position >= payload.size() || payload[position++] != count
                || !read_state_flags(
                    payload, position, count, packed, [&](std::size_t i, bool value) {
                        item.leakSensors[i].latched = value;
                    }))
                return ESP_ERR_INVALID_RESPONSE;
        }
    }
    if (position != payload.size())
        return ESP_ERR_INVALID_RESPONSE;
    configs = std::move(next);
    return ESP_OK;
}

/**
 * @brief Revoke all stored ON states and autonomous-loop permissions after an unreadable journal.
 * @param[in,out] configs Configured rows whose bindings and module settings remain intact.
 */
void clear_states(Configurations& configs)
{
    next_storage_check_us = -1;
    for (auto& config : configs) {
        config.armed = false;
        config.triggered = false;
        config.securityLatchedZones = 0;
        for (auto& item : config.items) {
            item.state = false;
            item.enabled = false;
            // A stale configuration seed cannot prove that the water was safe. Keep
            // automatic opening blocked even if another module saves a fresh snapshot.
            for (auto& sensor : item.leakSensors)
                sensor.latched = true;
        }
    }
    // An unreadable alarm state must not silently disarm configured zones,
    // including during migration of a previous state-memory journal.
    auto& security = configs[index(ControllerKind::Security)];
    if (security.enabled && !security.items.empty()) {
        security.armed = true;
        security.triggered = true;
        guard_recovery_pending = active_key_valid && board_profile_active().stateMemory.has_value();
    }
}

/**
 * @brief Recover only alarm contacts before the first write after a failed startup read.
 * @param[in,out] proposed Operative or settings snapshot about to replace the current one.
 * @return ESP_OK after reconciliation or for explicit disarm on missing or corrupt media.
 * Otherwise return the error that prevented confirmation of the old alarm.
 * @pre Hold the controller mutex and write guard. Only explicit disarm can drop the recovered bits.
 */
esp_err_t recover_guard_zones_locked(Configurations& proposed)
{
    if (!guard_recovery_pending)
        return ESP_OK;
    // Validate against the original bindings, even when the proposed rows have changed.
    // The safe startup state of all relays and permissions must remain untouched.
    auto checked = configurations;
    const auto result = restore_operatives(active_key, active_version, checked);
    const auto module = index(ControllerKind::Security);
    auto& guard = proposed[module];
    if (result != ESP_OK) {
        // NOT_FOUND can mean a missing device, not just blank media. Keep the
        // recovery pending until a confirmed disarm replaces the unreadable cycle.
        if (!guard.armed && (result == ESP_ERR_NOT_FOUND || result == ESP_ERR_INVALID_RESPONSE))
            return ESP_OK;
        return result;
    }
    merge_security_evidence_locked(checked[module]);
    if (guard.armed)
        guard.securityLatchedZones |= configurations[module].securityLatchedZones;
    guard_recovery_pending = false;
    return ESP_OK;
}

/**
 * @brief Select the state identity after the corresponding flash commit succeeds.
 * @param[in] record Authoritative current-format flash record.
 * @pre The controller mutex is held, or startup has not published controller services.
 */
void activate_state_record(const SettingsBytes& record)
{
    next_alarm_owner.reset();
    next_marker_retry_us = 0;
    active_key_valid = state_record_key(record, active_key);
    next_storage_check_us = active_key_valid ? 0 : -1;
    // Look up the internal fallback before the worker can face a blocked SD writer.
    SettingsBytes fallback;
    StateJournalKey key{};
    if (settings_store_get_fallback_controllers(fallback) == ESP_OK) {
        internal_owner.reset();
        if (state_record_key(fallback, key))
            internal_owner = alarm_owner(key, fallback[8]);
    }
    fallback_preserved = false;
    guard_recovery_pending = false;
    saved_alarm.reset();
    saved_leaks.reset();
    archived_payload_bytes = 0;
    active_version = active_key_valid ? record[8] : 0;
    storage_available = active_key_valid && board_profile_active().stateMemory.has_value();
    storage_result = active_key_valid ? ESP_OK : ESP_ERR_INVALID_STATE;
    if (active_key_valid)
        storage_error.clear();
}

/**
 * @brief Load operative flags for the active identity and retain a servicing diagnostic.
 * @param[in,out] configs Same-key configuration; unchanged if no valid snapshot can be read.
 * @return ESP_OK or an identity, transport or payload-validation error.
 * @pre Hold the controller mutex during startup before commands are accepted.
 */
esp_err_t load_states(Configurations& configs)
{
    const auto restore = [&] {
        return restore_operatives(active_key, active_version, configs, &archived_payload_bytes);
    };
    auto result = active_key_valid ? restore() : ESP_ERR_NOT_FOUND;
    if (!board_profile_active().stateMemory) {
        const bool seed_allowed = result == ESP_ERR_NOT_FOUND;
        storage_result = seed_allowed ? ESP_OK : result;
        storage_error = storage_result == ESP_OK ? "" : "Рабочие состояния в NVS повреждены";
        return storage_result;
    }
    // At boot a busy I2C bus can delay an ACK. Retry the complete read once before
    // starting the worker. Never retry writes or bypass key and integrity checks.
    if (result == ESP_ERR_TIMEOUT) {
        vTaskDelay(pdMS_TO_TICKS(20));
        result = restore();
        fcplcn::log::write(result == ESP_OK ? fcplcn::log::Level::Info
                                            : fcplcn::log::Level::Warning,
                           "storage",
                           "Повторное чтение состояний после тайм-аута: %s",
                           esp_err_to_name(result));
    }
    storage_error = result == ESP_OK ? "" : "Состояния памяти недоступны или повреждены";
    storage_available = result == ESP_OK;
    storage_result = result;
    return result;
}

/**
 * @brief Check whether the active operative flags have a confirmed state-memory snapshot.
 * @return True after a successful state load or commit without a later storage failure.
 * @pre Hold the controller mutex; no I2C access occurs.
 */
bool state_storage_healthy()
{
    return active_key_valid && active_version >= kControllerStorageVersion && storage_error.empty();
}

/**
 * @brief Publish failed state staging before a worker cycle or a competing valve opening.
 * @pre Hold controller_mutex. The writer gate can reopen before restore cleanup runs.
 */
void consume_staging_error_locked()
{
    if (staging_error.load() == ESP_OK)
        return;
    storage_result = staging_error.exchange(ESP_OK);
    storage_available = false;
    report_storage_error("Не удалось сохранить состояния при подготовке настроек");
}

/**
 * @brief Retire a previous cycle's emergency marker while disarmed, before a fresh arm.
 * @return ESP_OK when no marker exists or its retirement is durable.
 * @pre Hold the settings write guard and controller mutex.
 */
esp_err_t clear_guard_fallback()
{
    if (!active_key_valid)
        return ESP_ERR_INVALID_STATE;
    std::optional<std::uint16_t> mask;
    const auto result =
        read_alarm_marker(active_key,
                          active_version,
                          kNvsAlarmKey,
                          configurations[index(ControllerKind::Security)].items.size(),
                          mask);
    if (result != ESP_OK)
        return result;
    saved_alarm.reset();
    return mask ? write_alarm_marker(kNvsAlarmKey, std::nullopt) : ESP_OK;
}

/**
 * @brief Reconcile emergency latches before a manual valve acknowledgement.
 * @return True only if all existing latches remain durable under the original identity.
 * @pre Hold the settings write guard and controller mutex. No previous output is replayed.
 */
bool confirm_leak_recovery_locked()
{
    if (!active_key_valid || active_version < kControllerStorageVersion)
        return false;
    if (!board_profile_active().stateMemory && !state_storage_healthy())
        return false;
    const auto& leaks = configurations[index(ControllerKind::Leaks)];
    std::optional<std::uint16_t> mask;
    if (read_alarm_marker(active_key, active_version, kNvsLeakKey, leak_sensor_count(leaks), mask)
        != ESP_OK)
        return false;
    if (!state_storage_healthy()) {
        auto checked = configurations;
        if (restore_operatives(active_key, active_version, checked) != ESP_OK)
            return false;
        merge_security_evidence_locked(checked[index(ControllerKind::Security)]);
        guard_recovery_pending = false;
    } else if (!mask) {
        return true;
    }
    // Move the entire inhibited snapshot into the journal before retiring the
    // emergency copy. A subsequent manual request clears only the selected zone.
    if (save_states(configurations) != ESP_OK)
        return false;
    saved_leaks.reset();
    return !mask || write_alarm_marker(kNvsLeakKey, std::nullopt) == ESP_OK;
}

/**
 * @brief Persist a frequently changing state snapshot separately from the configuration.
 * @param[in,out] configs Proposed states, augmented with recovered alarm contacts if still armed.
 * @param[out] restored True only if a failed transaction confirmed the live RAM snapshot instead.
 * @return ESP_OK after verified state-memory commit, or an identity/storage error.
 * @pre Hold the controller mutex and an outer settings write guard.
 * @note An external-memory failure retains RAM and applies the physical fault policy.
 * Profiles designed without external memory use a bounded, identity-tagged NVS record.
 */
static esp_err_t save_states_impl(Configurations& configs, bool& restored)
{
    restored = false;
    if (!active_key_valid || active_version < kControllerStorageVersion) {
        report_storage_error("Состояния памяти не привязаны к сохранённой конфигурации");
        storage_result = ESP_ERR_INVALID_STATE;
        return ESP_ERR_INVALID_STATE;
    }
    const auto recovered = recover_guard_zones_locked(configs);
    if (recovered != ESP_OK)
        return recovered;
    if (!fallback_preserved) {
        SettingsBytes fallback;
        auto result = settings_store_get_fallback_controllers(fallback);
        if (result == ESP_OK)
            result = preserve_inactive_states(fallback, &active_key);
        if (result != ESP_OK) {
            storage_result = result;
            report_storage_error("Не удалось сохранить рабочие состояния резервной конфигурации");
            return result;
        }
        fallback_preserved = true;
    }
    if (!board_profile_active().stateMemory) {
        if (!operation_permitted())
            return ESP_ERR_INVALID_STATE;
        storage_result =
            save_nvs_operatives(active_key,
                                active_version,
                                kNvsOperativeKey,
                                encode_states(configs),
                                configs[index(ControllerKind::Security)].securityLatchedZones);
        report_storage_error(
            storage_result == ESP_OK ? "" : "Не удалось сохранить рабочие состояния в NVS");
        return storage_result;
    }
    const auto result =
        state_journal_save(active_key,
                           encode_states(configs),
                           nullptr,
                           configs[index(ControllerKind::Security)].securityLatchedZones,
                           state_journal_capacity());
    storage_available = result == ESP_OK;
    storage_result = result;
    if (result == ESP_OK) {
        storage_error.clear();
        archived_payload_bytes = 0;
        guard_recovery_pending = false;
        next_storage_check_us = 0;
    } else {
        const auto rollback =
            state_journal_save(active_key,
                               encode_states(configurations),
                               nullptr,
                               configurations[index(ControllerKind::Security)].securityLatchedZones,
                               state_journal_capacity());
        restored = rollback == ESP_OK;
        fcplcn::log::write(
            fcplcn::log::Level::Error,
            "storage",
            "Журнал состояний %s, ошибка сохранения %s, восстановление прежней записи %s",
            board_profile_active().stateMemory->model,
            esp_err_to_name(result),
            esp_err_to_name(rollback));
        report_storage_error("Не удалось подтвердить сохранение состояний в памяти");
    }
    return result;
}

/**
 * @brief Save a user request, retaining the previous RAM snapshot on failure.
 * @param[in,out] configs Proposed state snapshot, including any recovered alarm contacts.
 * @return Original result of the operative write.
 */
esp_err_t save_states(Configurations& configs)
{
    bool restored;
    return save_states_impl(configs, restored);
}

/**
 * @brief Bind emergency evidence to both possible winners of an interrupted settings write.
 * @param[in] record Encoded replacement with its new operative identity.
 * @param[in] replacement Validated settings whose contacts may have been reordered.
 * @pre Hold controller_mutex before releasing it for the slow card transaction.
 */
void prepare_alarm_handoff(const SettingsBytes& record, const Configurations& replacement)
{
    next_alarm_owner.reset();
    next_marker_retry_us = 0;
    StateJournalKey key{};
    if (!active_key_valid || !state_record_key(record, key))
        return;
    next_alarm_owner = alarm_owner(key, record[8]);
    // An armed guard cannot be rewired. Leak contacts follow the same physical
    // input rule as carry_leak_latches(), even if rows move between zones.
    const auto module = index(ControllerKind::Leaks);
    next_leak_bits.fill(0);
    if (configurations[module].boardId == replacement[module].boardId) {
        unsigned oldBit = 0;
        for (const auto& zone : configurations[module].items)
            for (const auto& sensor : zone.leakSensors) {
                unsigned bit = 0;
                for (const auto& nextZone : replacement[module].items)
                    for (const auto& nextSensor : nextZone.leakSensors) {
                        if (nextSensor.inputId == sensor.inputId)
                            next_leak_bits[oldBit] |= 1u << bit;
                        ++bit;
                    }
                ++oldBit;
            }
    }
    // A previous single-owner record does not cover this candidate.
    saved_alarm.reset();
    saved_leaks.reset();
}

/**
 * @brief Save evidence separately from settings and from the primary state journal.
 * @param[in] source Local controller that observed the alarm.
 * @param[in] guardZones Intrusion contacts, possibly zero for a hardware fault.
 * @return True when the evidence was already durable or the NVS commit succeeded.
 * @pre Hold controller_mutex. Never wait for the settings store or external I/O.
 */
static bool save_alarm_marker(ControllerKind source, std::uint16_t guardZones)
{
    if (!active_key_valid)
        return false;
    const bool guard = source == ControllerKind::Security;
    std::uint16_t mask = 0, mapped = 0;
    if (guard) {
        mask = guardZones;
        if (guard_recovery_pending) {
            // Do not lose earlier evidence while the journal is unavailable.
            const auto count = configurations[index(ControllerKind::Security)].items.size();
            if (!saved_alarm
                && read_alarm_marker(active_key, active_version, kNvsAlarmKey, count, saved_alarm)
                       != ESP_OK)
                return false;
            mask |= saved_alarm.value_or(0);
        }
        mapped = mask;
    } else {
        unsigned bit = 0;
        for (const auto& zone : configurations[index(ControllerKind::Leaks)].items)
            for (const auto& sensor : zone.leakSensors) {
                if (sensor.latched) {
                    mask |= 1u << bit;
                    mapped |= next_leak_bits[bit];
                }
                ++bit;
            }
        if (!mask)
            return true;
    }
    auto& saved = guard ? saved_alarm : saved_leaks;
    if (saved == mask)
        return true;
    const auto* name = guard ? kNvsAlarmKey : kNvsLeakKey;
    const auto candidate = (guard || mapped) ? std::optional<std::uint16_t>(mapped) : std::nullopt;
    if (write_alarm_marker(name, mask, candidate) == ESP_OK) {
        saved = mask;
        return true;
    }
    fcplcn::log::write(fcplcn::log::Level::Error,
                       guard ? "security" : "leaks",
                       "Резервная запись тревоги в NVS не подтверждена");
    return false;
}

/**
 * @brief Preserve new alarms after driving safety outputs, even if a settings writer stalls.
 * @pre Hold controller_mutex. Only the dedicated emergency records are touched.
 */
void preserve_pending_alarms()
{
    const auto now = esp_timer_get_time();
    if (now < next_marker_retry_us)
        return;
    const auto alarm = pending_security_evidence();
    const bool guardSaved = !alarm || save_alarm_marker(ControllerKind::Security, *alarm);
    const bool leaksSaved =
        !leak_latch_commit_pending || save_alarm_marker(ControllerKind::Leaks, 0);
    if (!guardSaved || !leaksSaved)
        next_marker_retry_us = now + kRetryUs;
}

/**
 * @brief Preserve an irreversible local alarm even if the primary journal stays offline.
 * @param source Guard or leak controller that has already latched evidence in RAM.
 * @return Original journal result. A fallback never grants a valve opening or entry grace.
 * @pre Hold the settings write guard and controller mutex.
 */
esp_err_t save_protection_states(ControllerKind source)
{
    bool restored;
    const auto result = save_states_impl(configurations, restored);
    // For alarms the live snapshot is also the rollback target.
    if (result != ESP_OK && !restored && active_key_valid && board_profile_active().stateMemory)
        save_alarm_marker(source,
                          configurations[index(ControllerKind::Security)].securityLatchedZones);
    return result;
}

/**
 * @brief Return the current state-transaction diagnostic without I2C traffic.
 * @return Borrowed diagnostic, valid until the next controller storage operation.
 * @pre Hold the controller mutex.
 */
const std::string& state_storage_error()
{
    return storage_error;
}

/**
 * @brief Describe the fitted state-memory and its last confirmed operative-state transaction.
 * @return Owned diagnostic JSON without operative payload bytes, or nullptr on allocation failure.
 * @pre Hold the controller mutex; cached journal diagnostics require no I2C traffic.
 */
cJSON* state_storage_json_locked()
{
    Json root(cJSON_CreateObject(), cJSON_Delete);
    const auto& memory = board_profile_active().stateMemory;
    const auto journal = state_journal_status();
    const bool valid = state_storage_healthy() && (archived_payload_bytes || journal.valid);
    const auto capacity = memory ? memory->capacityBytes : 0;
    const auto reserved = state_journal_capacity();
    const auto* type = !memory ? "none" : memory->kind == BoardMemoryKind::Fram ? "FRAM" : "EEPROM";
    if (!root || !cJSON_AddStringToObject(root.get(), "type", type)
        || !cJSON_AddStringToObject(root.get(), "model", memory ? memory->model : "")
        || !cJSON_AddBoolToObject(root.get(), "available", storage_available)
        || !cJSON_AddBoolToObject(root.get(), "valid", valid)
        || !cJSON_AddNumberToObject(root.get(), "lastError", storage_result)
        || !cJSON_AddNumberToObject(
            root.get(), "generation", static_cast<double>(journal.generation))
        || !cJSON_AddStringToObject(root.get(), "busId", memory ? memory->i2cBusId : "")
        || !cJSON_AddNumberToObject(root.get(), "address", memory ? memory->address : 0)
        || !cJSON_AddNumberToObject(root.get(), "capacityBytes", capacity)
        || !cJSON_AddNumberToObject(root.get(), "reservedBytes", reserved)
        || !cJSON_AddNumberToObject(root.get(), "usedBytes", reserved)
        || !cJSON_AddNumberToObject(root.get(), "freeBytes", capacity - reserved)
        || !cJSON_AddNumberToObject(root.get(),
                                    "payloadBytes",
                                    valid ? std::max(archived_payload_bytes, journal.payloadBytes)
                                          : 0)
        || !cJSON_AddStringToObject(root.get(), "error", storage_error.c_str()))
        return nullptr;
    return root.release();
}

/**
 * @brief Verify the current journal against RAM without publishing any recovered flags.
 * @return True only for matching operative flags, alarm contacts and configuration identity.
 * @pre Hold controller_mutex on a profile fitted with external state memory.
 */
static bool probe_state_storage_locked()
{
    std::uint8_t byte = 0;
    auto result = state_memory_read(0, &byte, 1);
    storage_available = result == ESP_OK;
    if (storage_available && active_key_valid) {
        auto checked = configurations;
        result = restore_operatives(active_key, active_version, checked, &archived_payload_bytes);
        if (result == ESP_OK && active_version >= kControllerStorageVersion
            && (encode_states(checked) != encode_states(configurations)
                || checked[index(ControllerKind::Security)].securityLatchedZones
                       != configurations[index(ControllerKind::Security)].securityLatchedZones))
            result = ESP_ERR_INVALID_RESPONSE;
    } else if (storage_available)
        result = ESP_ERR_INVALID_STATE;
    storage_result = result;
    report_storage_error(
        result == ESP_OK     ? ""
        : !storage_available ? "Нет связи с памятью состояний"
        : !active_key_valid
            ? "Состояния памяти не привязаны к сохранённой конфигурации"
            : "Записи памяти повреждены или не соответствуют подтверждённым состояниям");
    if (next_storage_check_us >= 0)
        next_storage_check_us = result == ESP_OK ? 0 : esp_timer_get_time() + kRetryUs;
    return state_storage_healthy();
}

/**
 * @brief Retry transient memory failures without writing flags or restoring an output intent.
 * @param manual Allow a fresh manual request to check before the next background attempt.
 * @return True when the previous confirmed snapshot is still intact.
 * @pre Hold controller_mutex and the settings writer guard on a stable configuration.
 */
bool recheck_state_storage_locked(bool manual)
{
    if (state_storage_healthy())
        return true;
    if (!board_profile_active().stateMemory || next_storage_check_us < 0
        || active_version < kControllerStorageVersion || guard_recovery_pending
        || (!manual && esp_timer_get_time() < next_storage_check_us))
        return false;
    return probe_state_storage_locked();
}

/**
 * @brief Clear volatile state storage identity for a simulated reboot.
 * @pre No controller or journal operation runs concurrently; state-memory itself is retained.
 */
void reset_state_storage()
{
    staging_error.store(ESP_OK);
    leak_storage_shutdown_pending = false;
    heating_storage_shutdown_pending = false;
    next_storage_check_us = -1;
    internal_owner.reset();
    next_alarm_owner.reset();
    next_marker_retry_us = 0;
    active_key = {};
    active_key_valid = false;
    fallback_preserved = false;
    guard_recovery_pending = false;
    saved_alarm.reset();
    saved_leaks.reset();
    archived_payload_bytes = 0;
    active_version = 0;
    storage_error.clear();
    storage_available = false;
    storage_result = ESP_ERR_INVALID_STATE;
}

/**
 * @brief Stage replacement states while preserving the current committed configuration.
 * @param[in] replacement New controller record owning the state payload.
 * @param[in] current Previously committed record, possibly empty or legacy.
 * @param[in] fallback Durable internal record, possibly distinct from the current card record.
 * @param[in] latchedZones Confirmed guard-cycle bits for a live config save, zero on import.
 * @return ESP_OK if the new state slot is verified, otherwise a record or transport error.
 */
esp_err_t stage_states(const SettingsBytes& replacement,
                       const SettingsBytes& current,
                       const SettingsBytes& fallback,
                       std::uint16_t latchedZones)
{
    if (!board_profile_active().stateMemory)
        return ESP_OK;
    Configurations parsed;
    StateJournalKey key{}, protectedKey{};
    if (decode_record(replacement, parsed) != ESP_OK || !state_record_key(replacement, key))
        return ESP_ERR_INVALID_RESPONSE;
    const bool protect = state_record_key(current, protectedKey);
    auto result = preserve_inactive_states(fallback, protect ? &protectedKey : nullptr);
    if (result == ESP_OK)
        result = state_journal_save(key,
                                    encode_states(parsed),
                                    protect ? &protectedKey : nullptr,
                                    latchedZones,
                                    state_journal_capacity());
    if (result != ESP_OK && result != ESP_ERR_INVALID_SIZE && result != ESP_ERR_INVALID_ARG)
        staging_error.store(result);
    return result;
}
}  // namespace fcplcn::controllers::detail

/** @endcond */

using namespace fcplcn::controllers::detail;

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Preserve alarms against the still-active identity after a failed restore.
 * @pre The caller has left settings_store_stage and holds no settings or controller locks.
 * @note A concurrent successful restore freezes the old identity and excludes this write.
 * @endcond
 */
void controllers_flush_after_failed_restore()
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return;
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard lock(controller_mutex);
    if (!initialized)
        return;
    consume_staging_error_locked();
    flush_security_state_locked();
    if (leak_latch_commit_pending)
        flush_leak_state_locked();
}

/**
 * @brief Remember which external journal records belong to the removable startup file.
 * @param[in] snapshot Verified settings to load or persist.
 * @param[in] write Null while loading the card, otherwise the startup file writer.
 * @return ESP_OK or a storage error. Never invoke the writer if registration failed.
 * @note The identity is only an archive lookup hint. Restoration still requires the exact
 * controller key, version, checksum and payload schema. Ordinary switch writes never update it.
 */
esp_err_t controllers_register_card(const SettingsSnapshot& snapshot,
                                    esp_err_t (*write)(const SettingsSnapshot&))
{
    // Registration can block in NVS. Check the original delivery window again
    // immediately before handing an external settings change to the card writer.
    const auto persist = [&]() -> esp_err_t {
        if (!write)
            return ESP_OK;
        return operation_permitted() ? write(snapshot) : ESP_ERR_INVALID_STATE;
    };
    const auto& record = snapshot.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    StateJournalKey key{};
    if (!state_record_key(record, key))
        return persist();
    CardIdentity identity{};
    std::copy(key.begin(), key.end(), identity.begin());
    identity.back() = record[8];
    CardIdentities previous{};
    const auto found = read_card_identities(previous);
    if (found == ESP_OK && previous.keys[previous.newest] == identity)
        return persist();
    if (found != ESP_OK && found != ESP_ERR_NVS_NOT_FOUND)
        return found;
    if (write && !operation_permitted())
        return ESP_ERR_INVALID_STATE;
    auto next = previous;
    next.newest = 1 - previous.newest;
    next.keys[next.newest] = identity;
    const auto registered = write_card_identities(next);
    if (registered != ESP_OK || !write)
        return registered;
    const auto result = persist();
    if (result != ESP_OK) {
        const auto restored = write_card_identities(previous);
        if (restored != ESP_OK)
            return restored;
    }
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the state key and exact fingerprint of a CRC-checked controller record.
 * @param[in] record Complete durable controller bytes.
 * @param[out] identity Original state key and CRC; unchanged on failure.
 * @return True when the record carries a valid operative-state identity.
 * @endcond
 */
bool controllers_record_identity(const SettingsBytes& record, ControllerRecordIdentity& identity)
{
    ControllerRecordIdentity stored;
    Configurations parsed;
    if (!state_record_key(record, stored.key) || decode_record(record, parsed) != ESP_OK)
        return false;
    stored.checksum = crc32(record.data(), record.size() - sizeof(stored.checksum));
    for (const auto& item : parsed[index(ControllerKind::Leaks)].items)
        for (const auto& sensor : item.leakSensors)
            stored.leakLatches.push_back(sensor.latched);
    if (std::none_of(stored.leakLatches.begin(), stored.leakLatches.end(), [](auto value) {
            return value != 0;
        }))
        stored.leakLatches.clear();
    identity = std::move(stored);
    return true;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Restore a saved key only when the rebuilt controller record has identical content.
 * @param[in,out] record Newly encoded controller bytes; unchanged if the identity does not match.
 * @param[in] identity Saved state key and original content CRC.
 * @return True if the requested identity was applied to the verified configuration.
 * @endcond
 */
bool controllers_reuse_record_identity(SettingsBytes& record,
                                       const ControllerRecordIdentity& identity)
{
    SettingsBytes seeded;
    if (!identity.leakLatches.empty()) {
        Configurations parsed;
        if (decode_record(record, parsed) != ESP_OK)
            return false;
        std::size_t position = 0;
        for (auto& item : parsed[index(ControllerKind::Leaks)].items)
            for (auto& sensor : item.leakSensors) {
                if (position == identity.leakLatches.size() || identity.leakLatches[position] > 1)
                    return false;
                sensor.latched = identity.leakLatches[position++] != 0;
            }
        if (position != identity.leakLatches.size())
            return false;
        seeded = encode_record(parsed);
        if (seeded.empty())
            return false;
    }

    auto& candidate = seeded.empty() ? record : seeded;
    StateJournalKey generated{};
    if (!state_record_key(candidate, generated)
        || std::all_of(identity.key.begin(), identity.key.end(), [](auto byte) {
               return byte == 0;
           }))
        return false;
    const auto key = candidate.begin() + kStateKeyOffset;
    std::copy(identity.key.begin(), identity.key.end(), key);
    const auto checksum_offset = candidate.size() - sizeof(identity.checksum);
    if (crc32(candidate.data(), checksum_offset) != identity.checksum) {
        std::copy(generated.begin(), generated.end(), key);
        return false;
    }
    for (std::size_t i = 0; i < sizeof(identity.checksum); ++i)
        candidate[checksum_offset + i] = static_cast<std::uint8_t>(identity.checksum >> (8 * i));
    if (!seeded.empty())
        record = std::move(seeded);
    return true;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy state-memory state-storage health for service diagnostics without touching I2C.
 * @return Owned JSON object, or nullptr on allocation failure.
 * @note Thread-safe; does not expose saved operative payload bytes.
 * @endcond
 */
cJSON* controllers_state_storage_json()
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    return state_storage_json_locked();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read and validate state-memory for an explicit hardware-page snapshot.
 * @return Owned health/allocation JSON, or nullptr on allocation failure.
 * @note Thread-safe. Bounded I2C reads validate the active identity and confirmed RAM flags;
 * this diagnostic never writes memory, restores outputs or changes configured operative flags.
 * @endcond
 */
cJSON* controllers_probe_state_storage_json()
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!board_profile_active().stateMemory)
        return state_storage_json_locked();
    probe_state_storage_locked();
    return state_storage_json_locked();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Stage replacement states in state-memory while preserving the current flash identity.
 * @param[in] replacement Validated new current-format controller record.
 * @param[in] current Current flash controller section, possibly empty or legacy.
 * @param[in] fallback Durable internal controller section that must remain usable without SD.
 * @return ESP_OK after verified state-memory staging, or a record/transport error.
 * @note Does not publish controller RAM or write flash. Call with all controller writers
 * excluded, before committing the replacement flash record. Repeated failed commits keep
 * the current identity's last valid state slot intact.
 * @endcond
 */
esp_err_t controllers_prepare_restore_states(const SettingsBytes& replacement,
                                             const SettingsBytes& current,
                                             const SettingsBytes& fallback)
{
    return stage_states(replacement, current, fallback, 0);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Export coherent flash settings together with their latest state-memory operative states.
 * @param[out] snapshot Complete flash snapshot used for the returned controller data.
 * @param[out] error Failure diagnostic, cleared on success.
 * @return Owned controller JSON, or nullptr if flash/state-memory cannot be read coherently.
 * @note A writer guard prevents restore staging during the snapshot. The controller mutex
 * serializes state/config changes; after a completed restore, its staged identity is exported.
 * @endcond
 */
cJSON* controllers_backup_snapshot(SettingsSnapshot& snapshot, std::string& error)
{
    SettingsWriteGuard reader;
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (settings_store_snapshot(snapshot) != ESP_OK) {
        error = "Не удалось прочитать полные настройки";
        return nullptr;
    }
    Configurations parsed;
    const auto& record = snapshot.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    if (decode_record(record, parsed) != ESP_OK) {
        error = "Настройки контроллеров повреждены";
        return nullptr;
    }
    StateJournalKey key{};
    if (state_record_key(record, key)) {
        const auto result = restore_operatives(key, record[8], parsed);
        if (result != ESP_OK
            && (result != ESP_ERR_NOT_FOUND || board_profile_active().stateMemory)) {
            error = "Не удалось прочитать актуальные рабочие состояния";
            report_storage_error(error);
            storage_result = result;
            return nullptr;
        }
    }
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root)
        return nullptr;
    for (std::size_t module = 0; module < kControllerCount; ++module) {
        const auto kind = static_cast<ControllerKind>(module);
        if (kind == ControllerKind::Leaks && !has_leaks_settings(parsed[module]))
            continue;
        if (kind == ControllerKind::Buttons && !parsed[module].enabled
            && parsed[module].items.empty())
            continue;
        if (kind == ControllerKind::Heating && !has_heating_settings(parsed[module]))
            continue;
        if (kind == ControllerKind::Power && !has_power_settings(parsed[module]))
            continue;
        Json object(backup_module_json(parsed[module], kind), cJSON_Delete);
        if (!object || !cJSON_AddItemToObject(root.get(), controller_id(kind), object.get()))
            return nullptr;
        object.release();
    }
    error.clear();
    return root.release();
}
