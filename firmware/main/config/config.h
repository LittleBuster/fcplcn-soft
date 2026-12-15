/**
 * @file config.h
 * @brief Persisted device settings, optimistic updates and redacted snapshots.
 */
#pragma once
#include "config/model.h"
#include "cJSON.h"
#include "esp_err.h"
#include "config/settings_store.h"
/**
 * @brief Load settings and derive the immutable MAC-based device identifier.
 * @param[in] firstAp Enable AP in the first startup session.
 * @param[out] loadedConfig Optional indication that settings were loaded or initialized
 * successfully.
 * @return ESP_OK, a MAC/storage error, or ESP_ERR_INVALID_ARG for an unknown saved board.
 * @pre NVS and settings_store_init() are initialized; call before hardware/network startup.
 * @note Serialized internally. Missing settings are saved; corrupt network settings use
 * recovery defaults while retaining a recognized board identity. No NVS erasure occurs.
 */
esp_err_t config_init(bool firstAp = false, bool* loadedConfig = nullptr);

/** @brief Resolve the build or NVS profile before opening microSD.
 * @param[out] boardId Canonical boot model on success.
 * @param[out] firstAp Optional flag for first normal startup with the AP enabled.
 * @param[in] otaTrial Check that a fixed OTA image agrees with the installed board.
 * @return ESP_OK, NVS_NOT_FOUND when first-run selection is needed, or a startup error.
 */
esp_err_t config_boot_board(std::string& boardId, bool* firstAp = nullptr, bool otaTrial = false);

/** @brief Save the first model selection to NVS, with an AP pending on the next boot.
 * @param[in] boardId Exact canonical model selected by the user.
 * @return ESP_OK, validation or storage error.
 */
esp_err_t config_select_first_board(std::string_view boardId);

/** @brief Persist first-boot AP defaults in NVS before reading a card configuration.
 * @return ESP_OK or a storage, payload or MAC error.
 */
esp_err_t config_prepare_first_ap();

/**
 * @brief Return the current configuration source and future save destination.
 * @return Caller-owned status JSON for cJSON_Delete(), or nullptr on allocation failure.
 */
cJSON* config_storage_json();

/**
 * @brief Validate and apply the requested save destination.
 * @param[in] request Borrowed JSON with the target and optional saveCurrent flag.
 * @return ESP_OK or an input, availability or persistence error.
 */
esp_err_t config_storage_select(const cJSON* request);

/** @brief Copy the current settings, including secrets.
 * @return Independent value snapshot. Thread-safe; do not expose or log its secrets.
 */
DeviceConfig config_get();

/** @brief Copy screen settings for a canonical board ID.
 * @param[in] boardId Board profile ID, normally the active hardware profile.
 * @return Owned snapshot, with empty assignments when this profile has no settings. Thread-safe.
 */
DisplayConfig display_config_get(std::string_view boardId);

/** @brief Build the redacted public configuration.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on allocation failure.
 * @note Thread-safe; passwordSet indicators replace password values.
 */
cJSON* config_public_json();

/** @brief Revision and activation state from a successful configuration update. */
struct ConfigCommit {
    std::uint32_t revision = 0;  ///< Revision returned to the caller.
    bool rebootRequired = false;  ///< The saved model must be activated at the next boot.
};

/**
 * @brief Persist a partial settings patch using its baseRevision.
 * @param[in] patch Borrowed JSON containing baseRevision and changed sections.
 * @param[out] error Failure diagnostic.
 * @param[out] network_changed True only when a successful change needs a deferred network apply.
 * @param[out] commit Optional revision and reboot flag from this successful patch.
 * @return ESP_OK, INVALID_ARG for validation, INVALID_STATE for CAS/freeze/exhaustion,
 * or a persistence/allocation error. Failure leaves RAM and durable settings unchanged.
 * @note Thread-safe; takes a SettingsWriteGuard before the configuration mutex.
 */
esp_err_t config_update(const cJSON* patch,
                        std::string& error,
                        bool& network_changed,
                        ConfigCommit* commit = nullptr);

/** @brief Restore Wi-Fi/AP and Ethernet recovery defaults while preserving other settings.
 * @return ESP_OK or a freeze, exhausted-revision or storage error; no mutation on failure.
 * @note Thread-safe. The caller requests network apply after a successful save.
 */
esp_err_t config_reset_networks();

/** @brief Encode factory device settings for the active board without saving them.
 * @param[out] record Owned device settings section on success.
 * @return ESP_OK or a MAC read or memory allocation error.
 */
esp_err_t config_factory_record(SettingsBytes& record);

/** @brief Obtain the immutable hardware-derived identifier.
 * @return Borrowed reference with process lifetime after config_init().
 * @pre Initialization has completed and is not running concurrently.
 */
const std::string& device_id();

/** @brief Convert a stored device section to a complete backup, including secrets.
 * @param[in] record Borrowed serialized device section.
 * @param[out] error Failure diagnostic.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on invalid record/allocation failure.
 * @note Pure codec; no module locks or persistent mutation.
 */
cJSON* config_backup_json(const SettingsBytes& record, std::string& error);

/** @brief Validate and encode a complete device backup section.
 * @param[in] json Borrowed complete settings object; unknown/missing fields are rejected.
 * @param[in] revision Nonzero revision to assign to the encoded record.
 * @param[out] record Encoded bytes on success; caller retains ownership.
 * @param[out] error Failure diagnostic.
 * @return True on successful validation/encoding. Pure, thread-safe codec.
 */
bool config_backup_record(const cJSON* json,
                          std::uint32_t revision,
                          SettingsBytes& record,
                          std::string& error);

/** @brief Read the revision of a fully validated stored device section.
 * @param[in] record Borrowed serialized section.
 * @param[out] revision Decoded revision on success.
 * @param[out] error Failure diagnostic.
 * @return True on success; no locks or persistent mutation.
 */
bool config_record_revision(const SettingsBytes& record,
                            std::uint32_t& revision,
                            std::string& error);
