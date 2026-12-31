/**
 * @file settings_store.h
 * @brief Atomic settings bundle and a write gate shared by configuration, auth and controllers.
 * @details Lock order is write gate, module mutex, writer mutex, then store mutex. Restore
 * drains the gate before serializing generation CAS and commit. Readers copy the published
 * snapshot without waiting for storage callbacks.
 */
#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>
#include "esp_err.h"
/** @brief Stable binary section slots; Sockets is the legacy controllers-slot alias. */
enum class SettingsSection : std::size_t {
    Config = 0,  ///< Device settings and their configuration revision.
    Auth = 1,  ///< Salted authentication verifier and account name.
    Controllers = 2,  ///< Shared durable controller configurations and manual modes.
    Sockets = Controllers  ///< Historical alias for the same physical section slot.
};
/// Owned opaque section bytes; section codecs define their own versions and validation.
using SettingsBytes = std::vector<std::uint8_t>;

/** @brief Coherent, owned copy of all durable sections. */
struct SettingsSnapshot {
    std::uint64_t generation = 0;  ///< Store-wide CAS token; zero is not a durable generation.
    std::array<SettingsBytes, 3> sections;  ///< Config, authentication and controller records.
    bool factoryCardPending = false;  ///< Rewrite, rather than load, the first card after reset.
};

/** @brief Storage policy for a complete configuration replacement. */
enum class SettingsStageMode {
    Restore,  ///< Respect the selected medium and its account ownership rules.
    FactoryReset  ///< Replace NVS defaults, suppressing stale card settings until synchronized.
};

/** @brief Policy for selecting a medium for ordinary settings saves. */
enum class SettingsSaveTarget {
    Auto,  ///< Use microSD when mounted, otherwise NVS.
    Nvs,  ///< Use internal Flash.
    Sd,  ///< Require a mounted microSD card.
};

/** @brief Storage status for the current boot and the next configuration save. */
struct SettingsStorageStatus {
    SettingsSaveTarget target;  ///< Requested policy for this boot.
    SettingsSaveTarget effectiveTarget;  ///< Concrete medium selected by that policy.
    SettingsSaveTarget source;  ///< Medium from which this boot loaded its settings.
    bool sdAvailable;  ///< True when the card backend reports a mounted volume.
};

/**
 * @brief Optional card writer installed by application startup after validating the profile.
 * @note Callbacks may read published settings. They must not call a settings mutation.
 */
struct SettingsCardBackend {
    bool (*available)();  ///< Query cached mount state before saving.
    esp_err_t (*write)(const SettingsSnapshot&);  ///< Persist the borrowed replacement snapshot.
};

/// Optional storage preparation performed after restore writers drain and generation CAS passes.
using SettingsRestorePrepare = esp_err_t (*)(const SettingsSnapshot& replacement,
                                             const SettingsSnapshot& current,
                                             const SettingsBytes& fallbackControllers);

inline constexpr const char* kSettingsNvsNamespace =
    "fcplcn_state";  ///< Authoritative NVS namespace.
inline constexpr const char* kSettingsNvsKey = "state";  ///< Whole-bundle blob key.
/// Fits two NVS blob data chunks in the existing 24 KiB partition.
inline constexpr std::size_t kSettingsMaxBlobBytes = 7936;

/** @brief Load the CRC-checked bundle or durably migrate legacy section keys.
 * @return ESP_OK or a storage/record error. Corruption never resurrects stale legacy keys.
 * @pre NVS is initialized; invoke before any module loads its settings.
 * @note Thread-safe and idempotent. Legacy keys are removed only after the bundle is durable.
 */
esp_err_t settings_store_init();

/**
 * @brief Use a validated card snapshot for this boot without changing the Flash fallback.
 * @param[in] snapshot Owned and structurally validated card snapshot.
 * @return ESP_OK or a storage, size or initialization-state error.
 * @pre Call before the card writer and ordinary settings consumers start.
 */
esp_err_t settings_store_load_card(SettingsSnapshot snapshot);

/** @brief Replace the mounted startup file after a factory reset before reading card settings.
 * @param[in] backend Mounted card callbacks.
 * @return ESP_OK after synchronizing, or a storage error leaving NVS authoritative.
 * @pre Call before serving operations or configuring the ordinary card writer.
 */
esp_err_t settings_store_sync_factory_card(SettingsCardBackend backend);

/**
 * @brief Enable real card saves after setting up the full running configuration.
 * @param[in] backend Card callbacks, or a null pair on boards without SD.
 */
void settings_store_configure_card(SettingsCardBackend backend);

/**
 * @brief Copy the boot source and current destination policy.
 * @return Owned status without probing the card over its bus.
 */
SettingsStorageStatus settings_store_storage_status();

/**
 * @brief Choose the destination and optionally copy the current settings to it.
 * @param[in] target Requested save mode for this boot.
 * @param[in] saveCurrent True to persist the current settings even without an edit.
 * @return ESP_OK, NOT_FOUND if explicit SD is unavailable, or a storage or mutation error.
 */
esp_err_t settings_store_set_target(SettingsSaveTarget target, bool saveCurrent = false);

/** @brief Read the internal device section before normal settings initialization or SD access.
 * @param[out] bytes Owned configuration record on success.
 * @return ESP_OK, NVS_NOT_FOUND for an empty section, or the storage/format error.
 * @note Read-only. Does not publish a settings snapshot or migrate legacy keys.
 */
esp_err_t settings_store_boot_config(SettingsBytes& bytes);

/** @brief Copy one section from a coherent store snapshot.
 * @param[in] section Stable section slot.
 * @param[out] bytes Owned section copy on success.
 * @return ESP_OK, NVS_NOT_FOUND for an empty section, or a storage/argument error.
 * @note Thread-safe; the caller validates the opaque section with its codec.
 */
esp_err_t settings_store_get(SettingsSection section, SettingsBytes& bytes);

/** @brief Copy the controller section of the durable Flash fallback.
 * @param[out] bytes Owned fallback record, or empty when no controllers have been saved.
 * @return ESP_OK or a storage/record error. Thread-safe.
 */
esp_err_t settings_store_get_fallback_controllers(SettingsBytes& bytes);

/** @brief Atomically replace one nonempty section without changing the others.
 * @param[in] section Stable section slot.
 * @param[in] bytes Borrowed replacement bytes; copied into the next bundle.
 * @return ESP_OK or a size/storage/freeze/generation-exhaustion error; RAM changes only on commit.
 * @pre The caller holds a SettingsWriteGuard before its module mutex and this call.
 * @note Thread-safe; persistence increments the bundle generation, not module revisions.
 */
esp_err_t settings_store_set(SettingsSection section, const SettingsBytes& bytes);

/** @brief Make the validated startup account authoritative in Flash.
 * @return ESP_OK or a storage error. This writes once after an upgrade from older firmware.
 * @pre Authentication has validated the loaded record and the HTTP service has not started.
 */
esp_err_t settings_store_confirm_auth();

/**
 * @brief Save a section to internal Flash regardless of the ordinary save policy.
 * @param[in] section Settings section to replace.
 * @param[in] bytes Borrowed replacement bytes copied into the next bundle.
 * @return ESP_OK or a store error. The RAM snapshot changes after successful persistence.
 * @pre The caller holds a SettingsWriteGuard before its module mutex.
 */
esp_err_t settings_store_set_nvs(SettingsSection section, const SettingsBytes& bytes);

/** @brief Copy the entire authoritative bundle under the store mutex.
 * @param[out] snapshot Independent section copies and their common generation.
 * @return ESP_OK or an initialization/storage error. Thread-safe.
 */
esp_err_t settings_store_snapshot(SettingsSnapshot& snapshot);

/** @brief Commit a full validated replacement and freeze further writes until reboot.
 * @param[in] replacement Borrowed replacement sections; its generation is ignored.
 * @param[in] expectedGeneration CAS token from the snapshot used for validation.
 * @param[in] prepare Optional preparation of another durable medium before the flash commit.
 * @param[in] mode Whether to respect save policy or make factory defaults authoritative.
 * @return ESP_OK, INVALID_STATE on conflict/freeze, or a size/storage error.
 * @pre The caller validated all sections and holds no write guard or module mutex.
 * @note Thread-safe. Existing guarded writers drain before the writer mutex is acquired.
 */
esp_err_t settings_store_stage(const SettingsSnapshot& replacement,
                               std::uint64_t expectedGeneration,
                               SettingsRestorePrepare prepare = nullptr,
                               SettingsStageMode mode = SettingsStageMode::Restore);

/** @brief Check whether a successful full restore is waiting for reboot.
 * @return True after durable staging. Thread-safe, lock-free observation.
 */
bool settings_restore_pending();

/**
 * @brief RAII permission for one settings/state mutation before acquiring module locks.
 * @details Construction waits only while restore staging drains active writers. A guard
 * obtained after successful staging is false. Destruction releases an accepted writer.
 * Do not hold a guard while calling settings_store_stage(), and do not acquire guards
 * recursively: an intervening staging operation could wait on the outer guard.
 */
class SettingsWriteGuard {
public:
    /** @brief Policy for entering while the restore gate is draining accepted writes. */
    enum class Mode { Wait, Try };

    /** @brief Enter the mutation gate and inspect operator bool() before writing.
     * @param[in] mode Wait for restore staging to finish or decline entry immediately.
     */
    explicit SettingsWriteGuard(Mode mode = Mode::Wait);
    /** @brief Release an entered writer and wake a waiting restore when it was the last one. */
    ~SettingsWriteGuard();

    /** @brief Test whether this guard permits mutation.
     * @return True until destruction for an accepted guard; false after restore freeze.
     */
    explicit operator bool() const
    {
        return entered_;
    }

    /** @brief Guards cannot be copied.
     * @param[in] other Existing guard; copying its writer count is prohibited.
     */
    SettingsWriteGuard(const SettingsWriteGuard& other) = delete;
    /** @brief Guards cannot be assigned.
     * @param[in] other Existing guard; transferring its writer count is prohibited.
     * @return Not callable: assignment is deleted.
     */
    SettingsWriteGuard& operator=(const SettingsWriteGuard& other) = delete;

private:
    bool entered_ = false;  ///< Whether this guard contributes to the active-writer count.
};
#ifdef FCPLCN_SETTINGS_TESTING
/** @brief Reset store RAM and gate state, preserving fake NVS.
 * @pre Fake tasks and all concurrent store/guard calls have stopped.
 */
void settings_store_test_reset();
#endif
