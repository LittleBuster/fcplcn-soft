/**
 * @file settings_store.cpp
 * @brief CRC-protected whole-device settings and restore/mutation synchronization.
 * @details Three opaque sections share a versioned, length-delimited little-endian NVS blob.
 * Decode validates bounds and CRC before publishing RAM state. Migration keeps legacy
 * bytes until the authoritative bundle is committed; staging closes the writer gate,
 * waits without holding a module/store mutex, then commits with generation CAS.
 */
#include "config/settings_store.h"
#include "platform/operation_context.h"
#include "platform/checksum.h"
#include "platform/plc_log.h"
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstring>
#include <limits>
#include <mutex>
#include "nvs.h"

namespace {
constexpr std::uint8_t kMagic[] = {'F', 'C', 'S', 'T', 'A', 'T', 'E', '1'};
constexpr const char* kLegacySpaces[] = {"fcplcn_cfg", "fcplcn_auth", "fcplcn_sockets"};
constexpr const char* kLegacyKeys[] = {"config", "account", "runtime"};
constexpr auto kConfigSection = static_cast<std::size_t>(SettingsSection::Config);
std::mutex store_mutex, gate_mutex;
std::condition_variable gate_condition;
SettingsSnapshot current;
SettingsCardBackend card_backend{};
SettingsSaveTarget save_target = SettingsSaveTarget::Auto;
SettingsSaveTarget startup_source = SettingsSaveTarget::Nvs;
bool initialized = false;
bool staging = false;
unsigned writers = 0;
std::atomic<bool> pending{false};

using fcplcn::util::crc32;

/**
 * @brief Append the low bytes of an integer in little-endian record order.
 * @param[in,out] bytes Destination record bytes.
 * @param[in] value Unsigned integer to encode.
 * @param[in] count Number of bytes to append, at most sizeof(value).
 * @pre count is at most 8; callers use the fixed schema widths.
 */
void number(SettingsBytes& bytes, std::uint64_t value, unsigned count)
{
    for (unsigned i = 0; i < count; ++i)
        bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
}

/**
 * @brief Decode a bounded little-endian unsigned integer and advance the record cursor.
 * @param[in] bytes Borrowed record bytes.
 * @param[in,out] offset Cursor advanced by count only when the range fits.
 * @param[out] value Decoded integer on success; unchanged when the range is truncated.
 * @param[in] count Number of bytes to read, at most 8.
 * @return True if the entire encoded integer fits in the record.
 * @pre count does not exceed sizeof(value).
 */
bool read_number(const SettingsBytes& bytes,
                 std::size_t& offset,
                 std::uint64_t& value,
                 unsigned count)
{
    if (offset > bytes.size() || count > bytes.size() - offset)
        return false;
    value = 0;
    for (unsigned i = 0; i < count; ++i)
        value |= static_cast<std::uint64_t>(bytes[offset++]) << (i * 8);
    return true;
}

/**
 * @brief Encode a versioned settings bundle with section lengths and trailing CRC.
 * @param[in] snapshot Borrowed coherent snapshot to serialize.
 * @param[out] bytes Complete encoded record on success; unchanged when the size limit is rejected.
 * @return ESP_OK or ESP_ERR_INVALID_SIZE if the record exceeds the NVS bundle budget.
 * @note The codec does not increment generations, access Flash or publish global state.
 */
esp_err_t encode(const SettingsSnapshot& snapshot, SettingsBytes& bytes)
{
    std::size_t size = 34;
    for (const auto& section : snapshot.sections) {
        if (section.size() > kSettingsMaxBlobBytes - size)
            return ESP_ERR_INVALID_SIZE;
        size += section.size();
    }
    bytes.assign(std::begin(kMagic), std::end(kMagic));
    number(bytes, 1, 2);
    number(bytes, snapshot.generation, 8);
    for (const auto& section : snapshot.sections)
        number(bytes, section.size(), 4);
    for (const auto& section : snapshot.sections)
        bytes.insert(bytes.end(), section.begin(), section.end());
    number(bytes, crc32(bytes.data(), bytes.size()), 4);
    return ESP_OK;
}

/**
 * @brief Validate and decode a complete settings bundle before publishing any result.
 * @param[in] bytes Borrowed encoded record with magic, version, generation, lengths and CRC.
 * @param[out] result Owned snapshot assigned only after every validation succeeds.
 * @return ESP_OK or ESP_ERR_INVALID_RESPONSE for invalid bounds, format, generation or CRC.
 * @note A corrupt authoritative bundle must not trigger fallback to stale legacy records.
 */
esp_err_t decode(const SettingsBytes& bytes, SettingsSnapshot& result)
{
    if (bytes.size() < 34 || bytes.size() > kSettingsMaxBlobBytes
        || std::memcmp(bytes.data(), kMagic, sizeof(kMagic)) != 0)
        return ESP_ERR_INVALID_RESPONSE;
    std::size_t offset = 8;
    std::uint64_t version, generation;
    if (!read_number(bytes, offset, version, 2) || version != 1
        || !read_number(bytes, offset, generation, 8) || generation == 0)
        return ESP_ERR_INVALID_RESPONSE;
    std::array<std::uint64_t, 3> lengths{};
    std::size_t total = 34;
    for (auto& length : lengths) {
        if (!read_number(bytes, offset, length, 4) || length > bytes.size() - total)
            return ESP_ERR_INVALID_RESPONSE;
        total += static_cast<std::size_t>(length);
    }
    if (total != bytes.size())
        return ESP_ERR_INVALID_RESPONSE;
    SettingsSnapshot snapshot;
    snapshot.generation = generation;
    for (std::size_t i = 0; i < lengths.size(); ++i) {
        snapshot.sections[i].assign(bytes.begin() + offset, bytes.begin() + offset + lengths[i]);
        offset += static_cast<std::size_t>(lengths[i]);
    }
    std::uint64_t checksum;
    if (!read_number(bytes, offset, checksum, 4)
        || checksum != crc32(bytes.data(), bytes.size() - 4))
        return ESP_ERR_INVALID_RESPONSE;
    result = std::move(snapshot);
    return ESP_OK;
}

/**
 * @brief Read a bounded NVS blob or a legacy NUL-terminated configuration string.
 * @param[in] space Non-null NVS namespace.
 * @param[in] key Non-null NVS record key.
 * @param[out] bytes Record payload; a failed read may leave resized or partially filled bytes.
 * @param[in] string Read a legacy string and remove its verified trailing NUL when true.
 * @return ESP_OK, an NVS error, ESP_ERR_INVALID_SIZE for an invalid length, or INVALID_RESPONSE.
 * @note Always closes an opened NVS handle; accepts records of at most 8192 stored bytes.
 */
esp_err_t read_blob(const char* space, const char* key, SettingsBytes& bytes, bool string = false)
{
    nvs_handle_t handle;
    esp_err_t result = nvs_open(space, NVS_READONLY, &handle);
    if (result != ESP_OK)
        return result;
    std::size_t length = 0;
    result = string ? nvs_get_str(handle, key, nullptr, &length)
                    : nvs_get_blob(handle, key, nullptr, &length);
    if (result == ESP_OK && (length == 0 || length > 8192))
        result = ESP_ERR_INVALID_SIZE;
    if (result == ESP_OK) {
        bytes.resize(length);
        result = string ? nvs_get_str(handle, key, reinterpret_cast<char*>(bytes.data()), &length)
                        : nvs_get_blob(handle, key, bytes.data(), &length);
        if (result == ESP_OK && string) {
            if (bytes.back() != 0)
                result = ESP_ERR_INVALID_RESPONSE;
            else
                bytes.pop_back();
        }
    }
    nvs_close(handle);
    return result;
}

/**
 * @brief Encode and commit one complete settings snapshot to the authoritative NVS key.
 * @param[in] snapshot Borrowed replacement bundle, including its chosen generation.
 * @return ESP_OK or an encoding, NVS-open, write or commit error.
 * @pre The caller holds store_mutex and has validated the intended replacement.
 * @note Does not replace the RAM snapshot; callers publish it only after successful commit.
 */
esp_err_t persist(const SettingsSnapshot& snapshot)
{
    SettingsBytes bytes;
    auto result = encode(snapshot, bytes);
    if (result != ESP_OK)
        return result;
    nvs_handle_t handle;
    result = nvs_open(kSettingsNvsNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK)
        return result;
    result = nvs_set_blob(handle, kSettingsNvsKey, bytes.data(), bytes.size());
    if (result == ESP_OK)
        result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

/**
 * @brief Resolve automatic saves against the current mounted-volume observation.
 * @param[in] available True for a live card with an installed backend.
 * @return The concrete destination. An explicit SD selection stays explicit after removal.
 * @pre Hold store_mutex.
 */
SettingsSaveTarget effective_target(bool available)
{
    if (save_target != SettingsSaveTarget::Auto)
        return save_target;
    return available ? SettingsSaveTarget::Sd : SettingsSaveTarget::Nvs;
}

/**
 * @brief Write a transaction to its chosen medium without replacing the other copy.
 * @param[in] snapshot Candidate snapshot.
 * @param[in] forceNvs True for hardware-profile changes.
 * @return ESP_OK only after successful storage confirmation.
 * @pre Hold store_mutex.
 */
esp_err_t persist_settings(const SettingsSnapshot& snapshot, bool forceNvs = false)
{
    const bool available = card_backend.available && card_backend.available();
    if (forceNvs || effective_target(available) == SettingsSaveTarget::Nvs)
        return persist(snapshot);
    if (!available || !card_backend.write)
        return ESP_ERR_NOT_FOUND;

    // Both destinations retain the same configuration size budget.
    SettingsBytes checked;
    auto result = encode(snapshot, checked);
    if (result == ESP_OK)
        result = operation_permitted() ? card_backend.write(snapshot) : ESP_ERR_INVALID_STATE;
    if (result != ESP_OK)
        fcplcn::log::write(fcplcn::log::Level::Error,
                           "config",
                           "Запись startup-config.json: %s",
                           esp_err_to_name(result));
    return result;
}

/**
 * @brief Best-effort erase migrated legacy keys after their authoritative bundle is durable.
 * @param[in] snapshot Committed snapshot whose nonempty sections identify migrated legacy keys.
 * @pre The caller holds store_mutex and has loaded or committed a valid authoritative bundle.
 * @note Failed erases/commits are tolerated; empty sections keep their legacy keys for later use.
 */
void cleanup_legacy(const SettingsSnapshot& snapshot)
{
    for (std::size_t i = 0; i < snapshot.sections.size(); ++i) {
        if (snapshot.sections[i].empty())
            continue;
        nvs_handle_t handle;
        if (nvs_open(kLegacySpaces[i], NVS_READWRITE, &handle) != ESP_OK)
            continue;
        if (nvs_erase_key(handle, kLegacyKeys[i]) == ESP_OK)
            nvs_commit(handle);
        nvs_close(handle);
    }
}

/**
 * @brief Load the authoritative bundle or durably migrate the available legacy sections.
 * @return ESP_OK after publishing an initialized RAM snapshot, or the storage/validation error.
 * @pre The caller holds store_mutex and NVS has been initialized.
 * @details Migration runs only when the authoritative key is absent. Corrupt or unreadable
 * existing bundles fail closed. Legacy bytes are erased only after a valid bundle is durable.
 */
esp_err_t initialize_locked()
{
    if (initialized)
        return ESP_OK;
    SettingsBytes bytes;
    auto result = read_blob(kSettingsNvsNamespace, kSettingsNvsKey, bytes);
    if (result == ESP_OK) {
        result = decode(bytes, current);
        if (result != ESP_OK)
            return result;  // Never resurrect stale legacy keys after a bad bundle.
        initialized = true;
        cleanup_legacy(current);
        return ESP_OK;
    }
    if (result != ESP_ERR_NVS_NOT_FOUND)
        return result;
    SettingsSnapshot migrated;
    migrated.generation = 1;
    for (std::size_t i = 0; i < migrated.sections.size(); ++i) {
        result =
            read_blob(kLegacySpaces[i], kLegacyKeys[i], migrated.sections[i], i == kConfigSection);
        if (result != ESP_OK && result != ESP_ERR_NVS_NOT_FOUND)
            return result;
    }
    result = persist(migrated);
    if (result != ESP_OK)
        return result;
    current = std::move(migrated);
    initialized = true;
    cleanup_legacy(current);
    return ESP_OK;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Enter the mutation gate; inspect operator bool() before mutation.
 * @endcond
 */
SettingsWriteGuard::SettingsWriteGuard()
{
    std::unique_lock<std::mutex> lock(gate_mutex);
    gate_condition.wait(lock, [] {
        return !staging;
    });
    if (!pending.load()) {
        ++writers;
        entered_ = true;
    }
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Release an entered writer and wake a waiting restore when it was the last one.
 * @endcond
 */
SettingsWriteGuard::~SettingsWriteGuard()
{
    if (!entered_)
        return;
    std::lock_guard<std::mutex> lock(gate_mutex);
    --writers;
    if (writers == 0)
        gate_condition.notify_all();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Check whether a successful full restore is waiting for reboot.
 * @return True after durable staging. Thread-safe, lock-free observation.
 * @endcond
 */
bool settings_restore_pending()
{
    return pending.load();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Load the CRC-checked bundle or durably migrate legacy section keys.
 * @return ESP_OK or a storage/record error. Corruption never resurrects stale legacy keys.
 * @pre NVS is initialized; invoke before any module loads its settings.
 * @note Thread-safe and idempotent. Legacy keys are removed only after the bundle is durable.
 * @endcond
 */
esp_err_t settings_store_init()
{
    std::lock_guard<std::mutex> lock(store_mutex);
    return initialize_locked();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read only the boot configuration from Flash without migrating or publishing settings.
 * @param[out] bytes Copy of the internal config section on success.
 * @return ESP_OK, NVS_NOT_FOUND for missing settings, or a read/format error.
 * @endcond
 */
esp_err_t settings_store_boot_config(SettingsBytes& bytes)
{
    std::lock_guard lock(store_mutex);
    SettingsBytes record;
    auto result = read_blob(kSettingsNvsNamespace, kSettingsNvsKey, record);
    if (result == ESP_ERR_NVS_NOT_FOUND) {
        result =
            read_blob(kLegacySpaces[kConfigSection], kLegacyKeys[kConfigSection], record, true);
    } else if (result == ESP_OK) {
        SettingsSnapshot snapshot;
        result = decode(record, snapshot);
        if (result == ESP_OK)
            record = std::move(snapshot.sections[kConfigSection]);
    }
    if (result != ESP_OK)
        return result;
    if (record.empty())
        return ESP_ERR_NVS_NOT_FOUND;
    bytes = std::move(record);
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Select the verified removable startup configuration in RAM.
 * @param[in] snapshot Owned and structurally validated card snapshot.
 * @return ESP_OK or a storage, size or initialization-state error.
 * @pre Setup only, before live module reads/writes.
 * @endcond
 */
esp_err_t settings_store_load_card(SettingsSnapshot snapshot)
{
    std::lock_guard lock(store_mutex);
    if (!initialized || card_backend.write || pending.load() || snapshot.generation == 0)
        return ESP_ERR_INVALID_STATE;
    SettingsBytes checked;
    snapshot.generation = std::max(snapshot.generation, current.generation);
    const auto result = encode(snapshot, checked);
    if (result == ESP_OK) {
        current = std::move(snapshot);
        startup_source = SettingsSaveTarget::Sd;
    }
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Register app-owned callbacks for card-backed configuration writes.
 * @param[in] backend Immutable callback pair or a null pair on boards without SD.
 * @endcond
 */
void settings_store_configure_card(SettingsCardBackend backend)
{
    std::lock_guard lock(store_mutex);
    card_backend = backend;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Report boot source and save policy without probing the card over its bus.
 * @return An owned status snapshot.
 * @endcond
 */
SettingsStorageStatus settings_store_storage_status()
{
    std::lock_guard lock(store_mutex);
    const bool available = card_backend.available && card_backend.available();
    return {save_target, effective_target(available), startup_source, available};
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Select the destination for subsequent ordinary saves.
 * @param[in] target Requested save mode for this boot.
 * @param[in] saveCurrent True to persist the current settings even without an edit.
 * @return ESP_OK, NOT_FOUND if explicit SD is unavailable, or a mutation gate error.
 * @endcond
 */
esp_err_t settings_store_set_target(SettingsSaveTarget target, bool saveCurrent)
{
    SettingsWriteGuard mutation;
    if (!mutation)
        return ESP_ERR_INVALID_STATE;
    std::lock_guard lock(store_mutex);
    if (!operation_permitted())
        return ESP_ERR_INVALID_STATE;
    if (target == SettingsSaveTarget::Sd && (!card_backend.available || !card_backend.available()))
        return ESP_ERR_NOT_FOUND;
    const auto previous = save_target;
    save_target = target;
    if (saveCurrent) {
        auto result = initialize_locked();
        if (result == ESP_OK)
            result = persist_settings(current);
        if (result != ESP_OK) {
            save_target = previous;
            return result;
        }
    }
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy the entire authoritative bundle under the store mutex.
 * @param[out] snapshot Independent section copies and their common generation.
 * @return ESP_OK or an initialization/storage error. Thread-safe.
 * @endcond
 */
esp_err_t settings_store_snapshot(SettingsSnapshot& snapshot)
{
    std::lock_guard<std::mutex> lock(store_mutex);
    const auto result = initialize_locked();
    if (result == ESP_OK)
        snapshot = current;
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy one section from a coherent store snapshot.
 * @param[in] section Stable section slot.
 * @param[out] bytes Owned section copy on success.
 * @return ESP_OK, NVS_NOT_FOUND for an empty section, or a storage/argument error.
 * @note Thread-safe; the caller validates the opaque section with its codec.
 * @endcond
 */
esp_err_t settings_store_get(SettingsSection section, SettingsBytes& bytes)
{
    SettingsSnapshot snapshot;
    const auto result = settings_store_snapshot(snapshot);
    if (result != ESP_OK)
        return result;
    const auto index = static_cast<std::size_t>(section);
    if (index >= snapshot.sections.size())
        return ESP_ERR_INVALID_ARG;
    bytes = std::move(snapshot.sections[index]);
    return bytes.empty() ? ESP_ERR_NVS_NOT_FOUND : ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Atomically replace one nonempty section without changing the others.
 * @param[in] section Stable section slot.
 * @param[in] bytes Borrowed replacement bytes; copied into the next bundle.
 * @param[in] forceNvs True when changing physical boot identity.
 * @return ESP_OK or a size/storage/freeze/generation-exhaustion error; RAM changes only on commit.
 * @pre The caller holds a SettingsWriteGuard before its module mutex and this call.
 * @note Thread-safe; persistence increments the bundle generation, not module revisions.
 * @endcond
 */
static esp_err_t set_section(SettingsSection section, const SettingsBytes& bytes, bool forceNvs)
{
    std::lock_guard<std::mutex> lock(store_mutex);
    if (!operation_permitted())
        return ESP_ERR_INVALID_STATE;
    auto result = initialize_locked();
    if (result != ESP_OK)
        return result;
    const auto index = static_cast<std::size_t>(section);
    if (index >= current.sections.size() || bytes.empty())
        return ESP_ERR_INVALID_ARG;
    if (pending.load() || current.generation == std::numeric_limits<std::uint64_t>::max())
        return ESP_ERR_INVALID_STATE;
    SettingsSnapshot next = current;
    next.sections[index] = bytes;
    ++next.generation;
    if (!operation_permitted())
        return ESP_ERR_INVALID_STATE;
    result = persist_settings(next, forceNvs);
    if (result == ESP_OK)
        current = std::move(next);
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Commit a section to the selected configuration destination.
 * @param[in] section Settings section to replace.
 * @param[in] bytes Borrowed replacement bytes.
 * @return Confirmed persistence result.
 * @endcond
 */
esp_err_t settings_store_set(SettingsSection section, const SettingsBytes& bytes)
{
    return set_section(section, bytes, false);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Commit a section including physical boot identity to Flash.
 * @param[in] section Settings section to replace.
 * @param[in] bytes Borrowed replacement bytes.
 * @return Confirmed Flash persistence result.
 * @endcond
 */
esp_err_t settings_store_set_nvs(SettingsSection section, const SettingsBytes& bytes)
{
    return set_section(section, bytes, true);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Commit a full validated replacement and freeze further writes until reboot.
 * @param[in] replacement Borrowed replacement sections; its generation is ignored.
 * @param[in] expectedGeneration CAS token from the snapshot used for validation.
 * @param[in] prepare Optional durable preparation after writers drain and generation CAS passes.
 * @return ESP_OK, INVALID_STATE on conflict/freeze, or a size/storage error.
 * @pre The caller validated all sections and holds no write guard or module mutex.
 * @note Thread-safe. Existing guarded writers drain before the store lock is acquired.
 * @endcond
 */
esp_err_t settings_store_stage(const SettingsSnapshot& replacement,
                               std::uint64_t expectedGeneration,
                               SettingsRestorePrepare prepare)
{
    std::unique_lock<std::mutex> gate(gate_mutex);
    gate_condition.wait(gate, [] {
        return !staging;
    });
    if (pending.load() || !operation_permitted())
        return ESP_ERR_INVALID_STATE;
    staging = true;  // New guards wait while existing mutations finish.
    gate_condition.wait(gate, [] {
        return writers == 0;
    });
    gate.unlock();
    esp_err_t result;
    {
        std::lock_guard<std::mutex> lock(store_mutex);
        result = operation_permitted() ? initialize_locked() : ESP_ERR_INVALID_STATE;
        if (result == ESP_OK
            && (current.generation != expectedGeneration
                || current.generation == std::numeric_limits<std::uint64_t>::max()))
            result = ESP_ERR_INVALID_STATE;
        if (result == ESP_OK && !operation_permitted())
            result = ESP_ERR_INVALID_STATE;
        if (result == ESP_OK && prepare != nullptr)
            result = prepare(replacement, current);
        if (result == ESP_OK && !operation_permitted())
            result = ESP_ERR_INVALID_STATE;
        if (result == ESP_OK) {
            SettingsSnapshot next = replacement;
            next.generation = current.generation + 1;
            result = persist_settings(next);
            if (result == ESP_OK) {
                current = std::move(next);
                pending.store(true);
            }
        }
    }
    gate.lock();
    staging = false;
    gate_condition.notify_all();
    return result;
}
#ifdef FCPLCN_SETTINGS_TESTING
/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Reset store RAM and gate state, preserving fake NVS.
 * @pre Fake tasks and all concurrent store/guard calls have stopped.
 * @endcond
 */
void settings_store_test_reset()
{
    std::lock_guard<std::mutex> gate(gate_mutex);
    std::lock_guard<std::mutex> lock(store_mutex);
    current = SettingsSnapshot{};
    card_backend = {};
    startup_source = SettingsSaveTarget::Nvs;
    save_target = SettingsSaveTarget::Auto;
    initialized = false;
    pending.store(false);
    staging = false;
    writers = 0;
}
#endif
