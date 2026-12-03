/**
 * @file controller_states.cpp
 * @brief state-memory operative states bound to the exact durable controller configuration.
 * @details Flash holds configuration and a unique identity. The journal keeps user switch states,
 * thermostat, tank and irrigation permissions, and the current guard cycle's alarm state.
 * Derived relay demand is always RAM-only.
 */
#include "controllers/controller_internal.h"
#include "hardware/state_memory.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
StateJournalKey active_key{};
bool active_key_valid = false;
std::uint8_t active_version = 0;
std::string storage_error;
bool storage_available = false;
esp_err_t storage_result = ESP_ERR_INVALID_STATE;
constexpr std::uint8_t kPackedStateFlag = 0x80;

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
    constexpr std::size_t offset = 10;
    if (record.size() < offset + key.size() + 5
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
    std::copy_n(record.begin() + offset, parsed.size(), parsed.begin());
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
                       || has_leaks_settings(configs[index(ControllerKind::Leaks)]);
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
    const bool leaks = recordVersion == kLeaksStorageVersion || recordVersion == kNtcStorageVersion
                       || recordVersion == kModbusServerStorageVersion
                       || recordVersion == kModbusControlStorageVersion;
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
    for (auto& config : configs) {
        config.armed = false;
        config.triggered = false;
        config.securityLatchedZones = 0;
        for (auto& item : config.items) {
            item.state = false;
            item.enabled = false;
        }
    }
    // An unreadable alarm state must not silently disarm configured zones,
    // including during migration of a previous state-memory journal.
    auto& security = configs[index(ControllerKind::Security)];
    if (security.enabled && !security.items.empty()) {
        security.armed = true;
        security.triggered = true;
    }
}

/**
 * @brief Select the state identity after the corresponding flash commit succeeds.
 * @param[in] record Authoritative current-format flash record.
 * @pre The controller mutex is held, or startup has not published controller services.
 */
void activate_state_record(const SettingsBytes& record)
{
    active_key_valid = state_record_key(record, active_key);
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
    if (!board_profile_active().stateMemory)
        return ESP_OK;  // This profile keeps confirmed flags in the controller record itself.
    StateJournalPayload payload;
    std::uint16_t latched = 0;
    auto result = active_key_valid
                      ? state_journal_load(active_key, payload, &latched, state_journal_capacity())
                      : ESP_ERR_INVALID_STATE;
    if (result == ESP_OK) {
        result = apply_states(payload, configs, active_version);
        auto& security = configs[index(ControllerKind::Security)];
        if (result == ESP_OK && security.armed && (latched >> security.items.size()) == 0)
            security.securityLatchedZones = latched;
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
 * @brief Persist a frequently changing state snapshot in the configured external memory.
 * @param[in] configs Proposed confirmed states with the active configuration's bindings.
 * @return ESP_OK after verified state-memory commit, or an identity/storage error.
 * @pre Hold the controller mutex and an outer settings write guard.
 * @note An external-memory failure retains RAM and applies the physical fault policy.
 * Profiles designed without external memory use the atomic settings record.
 */
esp_err_t save_states(const Configurations& configs)
{
    if (!board_profile_active().stateMemory)
        return save(configs);
    if (!active_key_valid || active_version < kControllerStorageVersion) {
        storage_error = "Состояния памяти не привязаны к сохранённой конфигурации";
        storage_result = ESP_ERR_INVALID_STATE;
        return ESP_ERR_INVALID_STATE;
    }
    const auto result =
        state_journal_save(active_key,
                           encode_states(configs),
                           nullptr,
                           configs[index(ControllerKind::Security)].securityLatchedZones,
                           state_journal_capacity());
    storage_available = result == ESP_OK;
    storage_result = result;
    if (result == ESP_OK)
        storage_error.clear();
    else {
        state_journal_save(active_key,
                           encode_states(configurations),
                           nullptr,
                           configurations[index(ControllerKind::Security)].securityLatchedZones,
                           state_journal_capacity());
        storage_error = "Не удалось подтвердить сохранение состояний в памяти";
    }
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
    const auto capacity = memory ? memory->capacityBytes : 0;
    const auto reserved = state_journal_capacity();
    const auto* type = !memory ? "none" : memory->kind == BoardMemoryKind::Fram ? "FRAM" : "EEPROM";
    if (!root || !cJSON_AddStringToObject(root.get(), "type", type)
        || !cJSON_AddStringToObject(root.get(), "model", memory ? memory->model : "")
        || !cJSON_AddBoolToObject(root.get(), "available", storage_available)
        || !cJSON_AddBoolToObject(root.get(), "valid", state_storage_healthy() && journal.valid)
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
                                    state_storage_healthy() && journal.valid ? journal.payloadBytes
                                                                             : 0)
        || !cJSON_AddStringToObject(root.get(), "error", storage_error.c_str()))
        return nullptr;
    return root.release();
}

/**
 * @brief Clear volatile state storage identity for a simulated reboot.
 * @pre No controller or journal operation runs concurrently; state-memory itself is retained.
 */
void reset_state_storage()
{
    active_key = {};
    active_key_valid = false;
    active_version = 0;
    storage_error.clear();
    storage_available = false;
    storage_result = ESP_ERR_INVALID_STATE;
}

/**
 * @brief Stage replacement states while preserving the current committed configuration.
 * @param[in] replacement New controller record owning the state payload.
 * @param[in] current Previously committed record, possibly empty or legacy.
 * @param[in] latchedZones Confirmed guard-cycle bits for a live config save, zero on import.
 * @return ESP_OK if the new state slot is verified, otherwise a record or transport error.
 */
esp_err_t stage_states(const SettingsBytes& replacement,
                       const SettingsBytes& current,
                       std::uint16_t latchedZones)
{
    if (!board_profile_active().stateMemory)
        return ESP_OK;
    Configurations parsed;
    StateJournalKey key{}, protectedKey{};
    if (decode_record(replacement, parsed) != ESP_OK || !state_record_key(replacement, key))
        return ESP_ERR_INVALID_RESPONSE;
    const bool protect = state_record_key(current, protectedKey);
    return state_journal_save(key,
                              encode_states(parsed),
                              protect ? &protectedKey : nullptr,
                              latchedZones,
                              state_journal_capacity());
}
}  // namespace fcplcn::controllers::detail

/** @endcond */

using namespace fcplcn::controllers::detail;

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
    StateJournalPayload payload;
    std::uint8_t byte = 0;
    auto result = state_memory_read(0, &byte, 1);
    const bool available = result == ESP_OK;
    storage_available = available;
    if (available && active_key_valid) {
        std::uint16_t latched = 0;
        result = state_journal_load(active_key, payload, &latched, state_journal_capacity());
        auto checked = configurations;
        if (result == ESP_OK)
            result = apply_states(payload, checked, active_version);
        if (result == ESP_OK && active_version >= kControllerStorageVersion
            && (encode_states(checked) != encode_states(configurations)
                || latched != configurations[index(ControllerKind::Security)].securityLatchedZones))
            result = ESP_ERR_INVALID_RESPONSE;
    } else if (available)
        result = ESP_ERR_INVALID_STATE;
    storage_result = result;
    storage_error = result == ESP_OK ? ""
                    : !available     ? "Нет связи с памятью состояний"
                    : !active_key_valid
                        ? "Состояния памяти не привязаны к сохранённой конфигурации"
                        : "Записи памяти повреждены или не соответствуют подтверждённым состояниям";
    Json root(state_storage_json_locked(), cJSON_Delete);
    if (!root)
        return nullptr;
    cJSON_SetBoolValue(cJSON_GetObjectItemCaseSensitive(root.get(), "available"), available);
    cJSON_SetBoolValue(cJSON_GetObjectItemCaseSensitive(root.get(), "valid"), result == ESP_OK);
    cJSON_SetNumberValue(cJSON_GetObjectItemCaseSensitive(root.get(), "lastError"), result);
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Stage replacement states in state-memory while preserving the current flash identity.
 * @param[in] replacement Validated new current-format controller record.
 * @param[in] current Current flash controller section, possibly empty or legacy.
 * @return ESP_OK after verified state-memory staging, or a record/transport error.
 * @note Does not publish controller RAM or write flash. Call with all controller writers
 * excluded, before committing the replacement flash record. Repeated failed commits keep
 * the current identity's last valid state slot intact.
 * @endcond
 */
esp_err_t controllers_prepare_restore_states(const SettingsBytes& replacement,
                                             const SettingsBytes& current)
{
    return stage_states(replacement, current, 0);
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
    if (board_profile_active().stateMemory && state_record_key(record, key)) {
        StateJournalPayload payload;
        if (state_journal_load(key, payload, nullptr, state_journal_capacity()) != ESP_OK
            || apply_states(payload, parsed, record[8]) != ESP_OK) {
            error = "Не удалось прочитать актуальные состояния из памяти";
            storage_error = error;
            storage_result = ESP_ERR_INVALID_RESPONSE;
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
        Json object(backup_module_json(parsed[module], kind), cJSON_Delete);
        if (!object || !cJSON_AddItemToObject(root.get(), controller_id(kind), object.get()))
            return nullptr;
        object.release();
    }
    error.clear();
    return root.release();
}
