/**
 * @file controller_storage.cpp
 * @brief Versioned durable controller records and portable backup codecs.
 */
#include "controllers/controller_internal.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <vector>

#include "hardware/board_profile.h"
#include "cJSON.h"
#include "hardware/hardware_io.h"
#include "sensors/meteo_sensors.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "config/settings_json.h"
#include "config/model.h"
#include "platform/runtime_supervisor.h"
#include "platform/checksum.h"
#include "platform/plc_log.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {

// Channels store a Meteo item index or one of these reserved source markers.
inline constexpr std::uint8_t kModbusCpuTemperatureSource = UINT8_MAX;
inline constexpr std::uint8_t kModbusControllerSource = UINT8_MAX - 1;
static_assert(kMeteoMaxItems < kModbusControllerSource);
inline constexpr auto kPreHeatingControllerCount =
    static_cast<std::size_t>(ControllerKind::Heating);
inline constexpr auto kPrePowerControllerCount = static_cast<std::size_t>(ControllerKind::Power);

/** @brief Bounds-checked non-owning reader for ABI-independent controller-record fields. */
class Reader {
public:
    /**
     * @brief Open a non-owning bounded view over the payload portion of a record.
     * @param[in] data Borrowed record storage that outlives the reader.
     * @param[in] limit Exclusive payload end, normally before the trailing CRC.
     * @pre limit does not exceed data.size().
     */
    Reader(const std::vector<std::uint8_t>& data, std::size_t limit) : bytes(data), end(limit)
    {
    }

    /**
     * @brief Consume one payload byte without crossing the configured end.
     * @param[out] value Decoded byte on success; unchanged if no byte remains.
     * @return True when a byte was available; the cursor advances only on success.
     */
    bool byte(std::uint8_t& value)
    {
        if (position >= end)
            return false;
        value = bytes[position++];
        return true;
    }

    /**
     * @brief Consume a four-byte little-endian record field.
     * @param[out] value Decoded integer; may contain a partial value on a truncated record.
     * @return True when all four bytes were available; failed reads do not rewind the cursor.
     */
    bool number(std::uint32_t& value)
    {
        value = 0;
        for (unsigned shift = 0; shift < 32; shift += 8) {
            std::uint8_t part;
            if (!byte(part))
                return false;
            value |= static_cast<std::uint32_t>(part) << shift;
        }
        return true;
    }

    /**
     * @brief Consume a two-byte little-endian record field.
     * @param[out] value Decoded integer on success; unchanged on truncation.
     * @return True when both bytes were available; the cursor may advance before failure.
     */
    bool small_number(std::uint16_t& value)
    {
        std::uint8_t low, high;
        if (!byte(low) || !byte(high))
            return false;
        value = static_cast<std::uint16_t>(low | (static_cast<std::uint16_t>(high) << 8));
        return true;
    }

    /**
     * @brief Consume one IEEE binary64 scale in little-endian order.
     * @param[out] value Decoded double, unchanged for a truncated record.
     * @return True for a complete field; validation belongs to the schema.
     */
    bool real(double& value)
    {
        static_assert(sizeof(double) == sizeof(std::uint64_t)
                      && std::numeric_limits<double>::is_iec559);
        std::uint32_t low, high;
        if (!number(low) || !number(high))
            return false;
        const auto bits = (std::uint64_t{high} << 32) | low;
        std::memcpy(&value, &bits, sizeof(value));
        return true;
    }

    /**
     * @brief Decode a length-prefixed string while rejecting oversized or embedded-NUL text.
     * @param[out] value Owned decoded string; it may contain rejected NUL bytes on failure.
     * @param[in] maximum Maximum allowed encoded byte length for this field.
     * @return True for a complete bounded string without NUL; failed reads do not rewind the
     * cursor.
     */
    bool text(std::string& value, std::size_t maximum)
    {
        std::uint8_t size;
        if (!byte(size) || size > maximum || size > end - position)
            return false;
        value.assign(reinterpret_cast<const char*>(bytes.data() + position), size);
        position += size;
        return value.find('\0') == std::string::npos;
    }

    /**
     * @brief Check that the decoder consumed the whole bounded payload.
     * @return True when the cursor is exactly at the configured end, with no trailing fields.
     */
    bool finished() const
    {
        return position == end;
    }

private:
    const std::vector<std::uint8_t>& bytes;
    std::size_t end;
    std::size_t position = 0;
};

/**
 * @brief Compute the reflected CRC-32 used by controller storage records.
 * @param[in] data Borrowed byte sequence; valid for size bytes.
 * @param[in] size Number of bytes included, excluding the stored checksum itself.
 * @return Final complemented CRC with polynomial 0xEDB88320.
 */
std::uint32_t crc32(const std::uint8_t* data, std::size_t size)
{
    return fcplcn::util::crc32(data, size);
}

/**
 * @brief Append a 32-bit integer to the portable controller record in little-endian order.
 * @param[in,out] bytes Destination byte vector, extended by four bytes.
 * @param[in] value Unsigned field value to encode.
 */
void append_u32(std::vector<std::uint8_t>& bytes, std::uint32_t value)
{
    for (unsigned shift = 0; shift < 32; shift += 8)
        bytes.push_back(static_cast<std::uint8_t>(value >> shift));
}

/**
 * @brief Append a two-byte little-endian field without depending on host layout.
 * @param[in,out] bytes Destination byte vector, extended by two bytes.
 * @param[in] value Unsigned field bits; signed setpoints are encoded by their caller.
 */
void append_u16(std::vector<std::uint8_t>& bytes, std::uint16_t value)
{
    bytes.push_back(static_cast<std::uint8_t>(value));
    bytes.push_back(static_cast<std::uint8_t>(value >> 8));
}

/** @brief Append a portable IEEE binary64 scale.
 * @param bytes Destination record. @param value Validated scale.
 */
void append_real(std::vector<std::uint8_t>& bytes, double value)
{
    std::uint64_t bits;
    std::memcpy(&bits, &value, sizeof(value));
    append_u32(bytes, static_cast<std::uint32_t>(bits));
    append_u32(bytes, static_cast<std::uint32_t>(bits >> 32));
}

/** @brief Decode a binary binding, including the sensor model in FCCTRL16 records.
 * @param reader Bounded record reader. @param binding Destination mapping.
 * @param with_sensor_model True when the record includes the optional sensor model marker.
 * @return True for a complete supported mapping.
 */
bool read_modbus_binding(Reader& reader, ModbusMeteoBinding& binding, bool with_sensor_model)
{
    std::uint32_t humidity;
    if (!reader.byte(binding.slaveAddress) || !reader.byte(binding.channel)
        || !reader.byte(binding.function) || !reader.small_number(binding.temperatureRegister)
        || !reader.real(binding.temperatureScale) || !reader.number(humidity)
        || (humidity != UINT32_MAX && humidity > UINT16_MAX) || !reader.real(binding.humidityScale))
        return false;
    if (with_sensor_model) {
        std::uint8_t model;
        if (!reader.byte(model)
            || model > static_cast<std::uint8_t>(ModbusMeteoSensorModel::Fcplcn))
            return false;
        binding.sensorModel = static_cast<ModbusMeteoSensorModel>(model);
    }
    binding.humidityRegister = humidity == UINT32_MAX ? -1 : static_cast<std::int32_t>(humidity);
    return modbus_meteo_valid_binding(binding);
}

/**
 * @brief Append an 8-bit length followed by the exact string bytes.
 * @param[in,out] bytes Destination controller-record vector.
 * @param[in] text Borrowed text already validated against its field limit.
 * @pre text.size() fits in one byte; this encoder does not truncate or validate strings.
 */
void append_text(std::vector<std::uint8_t>& bytes, std::string_view text)
{
    bytes.push_back(static_cast<std::uint8_t>(text.size()));
    bytes.insert(bytes.end(), text.begin(), text.end());
}

/**
 * @brief Select the matching settings record, state journal layout and portable backup schema.
 * @param[in] thermostats Thermostat module with its configured rows.
 * @return True when any row overrides a default minimum ON or OFF duration.
 */
bool has_custom_thermostat_dwell(const Configuration& thermostats)
{
    return std::any_of(thermostats.items.begin(), thermostats.items.end(), [](const Item& item) {
        return item.minOnSeconds != kThermostatMinimumCycleSeconds
               || item.minOffSeconds != kThermostatMinimumCycleSeconds;
    });
}

// Version 8 assigns a new state-memory identity to every durable configuration replacement.
// The encoded switch values are migration/import seeds, never the live state store.
/**
 * @brief Encode a bounded, ABI-independent little-endian controller record.
 * @details One CRC covers all modules, revisions and confirmed operative flags.
 * Thermostat demand/measurements are intentionally absent; legacy versions are
 * migrated once by load() after their state-memory seed has been confirmed.
 * @param[in] configs Complete validated module set whose profiles resolve to one canonical board.
 * @return Current-version record with CRC and a fresh state identity, or an empty vector.
 * @pre Row strings and counts satisfy their schema limits; the storage caller enforces the total
 * blob bound.
 */
SettingsBytes encode_record(const Configurations& configs)
{
    const auto board_id = board_profile_canonical_id(configs[0].boardId);
    if (board_id.empty())
        return {};
    for (const auto& config : configs)
        if (board_profile_canonical_id(config.boardId) != board_id)
            return {};
    SettingsBytes bytes;
    bytes.reserve(kMaxBlobBytes);
    const auto& meteo = configs[index(ControllerKind::Meteo)];
    const auto& heating_config = configs[index(ControllerKind::Heating)];
    const bool with_v25 = has_custom_thermostat_dwell(configs[index(ControllerKind::Thermostats)]);
    const bool with_v24 = with_v25 || !heating_config.heating.floorProbes.empty();
    const bool with_v23 = with_v24 || heating_config.heating.has_pump_delays();
    const bool with_v22 = with_v23 || !heating_config.heating.boilerProtection.powerLineId.empty();
    const bool with_v21 = with_v22 || has_power_settings(configs[index(ControllerKind::Power)]);
    const bool with_v20 = with_v21 || heating_config.heating.has_protection_settings();
    const bool with_v19 = with_v20 || heating_config.heating.has_monitoring_bindings();
    const bool with_v18 = with_v19 || has_heating_settings(heating_config);
    const bool with_v17 = with_v18 || has_rs485_control_settings(configs);
    const bool with_v16 =
        with_v17 || has_modbus_server_settings(meteo) || has_modbus_sensor_models(meteo);
    const bool with_ntc = with_v16 || has_ntc_settings(meteo);
    const bool with_leaks = with_ntc || has_leaks_settings(configs[index(ControllerKind::Leaks)]);
    const bool with_buttons =
        with_leaks || has_buttons_settings(configs[index(ControllerKind::Buttons)]);
    const bool extended = with_buttons || has_modbus_settings(meteo);
    const auto& magic = with_v25       ? kThermostatDwellMagic
                        : with_v24     ? kHeatingFloorProbesMagic
                        : with_v23     ? kHeatingPumpDelayMagic
                        : with_v22     ? kBoilerPowerInterlockMagic
                        : with_v21     ? kPowerMagic
                        : with_v20     ? kBoilerProtectionMagic
                        : with_v19     ? kHeatingMonitoringMagic
                        : with_v18     ? kHeatingMagic
                        : with_v17     ? kModbusControlMagic
                        : with_v16     ? kModbusServerMagic
                        : with_ntc     ? kNtcMagic
                        : with_leaks   ? kLeaksMagic
                        : with_buttons ? kButtonsMagic
                        : extended     ? kRs485Magic
                                       : kControllerMagic;
    bytes.insert(bytes.end(), magic.begin(), magic.end());
    bytes.push_back(with_v25       ? kThermostatDwellStorageVersion
                    : with_v24     ? kHeatingFloorProbesStorageVersion
                    : with_v23     ? kHeatingPumpDelayStorageVersion
                    : with_v22     ? kBoilerPowerInterlockStorageVersion
                    : with_v21     ? kPowerStorageVersion
                    : with_v20     ? kBoilerProtectionStorageVersion
                    : with_v19     ? kHeatingMonitoringStorageVersion
                    : with_v18     ? kHeatingStorageVersion
                    : with_v17     ? kModbusControlStorageVersion
                    : with_v16     ? kModbusServerStorageVersion
                    : with_ntc     ? kNtcStorageVersion
                    : with_leaks   ? kLeaksStorageVersion
                    : with_buttons ? kButtonsStorageVersion
                    : extended     ? kRs485StorageVersion
                                   : kControllerStorageVersion);
    bytes.push_back(0);
    StateJournalKey key{};
    do {
        esp_fill_random(key.data(), key.size());
    } while (std::all_of(key.begin(), key.end(), [](auto byte) {
        return byte == 0;
    }));
    bytes.insert(bytes.end(), key.begin(), key.end());
    append_text(bytes, board_id);
    const auto module_count = with_v21       ? kControllerCount
                              : with_v18     ? kPrePowerControllerCount
                              : with_leaks   ? kPreHeatingControllerCount
                              : with_buttons ? kButtonsControllerCount
                                             : kOperativeControllerCount;
    for (std::size_t module = 0; module < module_count; ++module) {
        const auto& config = configs[module];
        append_u32(bytes, config.revision);
        bytes.push_back(config.enabled);
        bytes.push_back(static_cast<std::uint8_t>(config.items.size()));
        if (module == index(ControllerKind::Heating)) {
            const auto& heating = config.heating;
            append_text(bytes, heating.boilerRelayId);
            append_text(bytes, heating.pumpRelayId);
            append_u16(bytes, heating.valveOpenDelaySeconds);
            for (const auto* group : {&heating.floorThermostatIds, &heating.airThermostatIds}) {
                bytes.push_back(static_cast<std::uint8_t>(group->size()));
                for (const auto& id : *group)
                    append_text(bytes, id);
            }
            if (with_v19) {
                append_text(bytes, heating.supplyMeteoId);
                append_text(bytes, heating.returnMeteoId);
                append_text(bytes, heating.restartRelayId);
            }
            if (with_v20) {
                const auto& guard = heating.boilerProtection;
                append_text(bytes, heating.pumpSupplyMeteoId);
                append_text(bytes, heating.pumpReturnMeteoId);
                append_real(bytes, guard.targetC);
                append_real(bytes, guard.deltaC);
                append_u16(bytes, guard.delaySeconds);
                append_u16(bytes, guard.restartOffSeconds);
                bytes.push_back((guard.restart ? 1 : 0) | (guard.notify ? 2 : 0));
                if (with_v22)
                    append_text(bytes, guard.powerLineId);
                if (with_v23) {
                    append_u16(bytes, heating.pumpOnDelaySeconds.value_or(0));
                    append_u16(bytes, heating.pumpOffDelaySeconds);
                }
            }
            if (with_v24) {
                bytes.push_back(static_cast<std::uint8_t>(heating.floorProbes.size()));
                for (const auto& probe : heating.floorProbes) {
                    append_text(bytes, probe.thermostatId);
                    append_text(bytes, probe.meteoId);
                }
            }
        }
        if (extended && module == index(ControllerKind::Meteo)) {
            append_u32(bytes, config.rs485.baudRate);
            bytes.push_back(static_cast<std::uint8_t>(config.rs485.parity));
            bytes.push_back(config.rs485.stopBits);
        }
        if (module == index(ControllerKind::Security)) {
            append_text(bytes, config.security.sirenRelayId);
            append_text(bytes, config.security.readerPortId);
            append_u16(bytes, config.security.entryDelaySeconds);
            append_u16(bytes, config.security.exitDelaySeconds);
            bytes.push_back(static_cast<std::uint8_t>(config.security.keys.size()));
            for (const auto& key : config.security.keys) {
                append_text(bytes, key.id);
                append_text(bytes, key.name);
                append_text(bytes, key.address);
            }
            bytes.push_back(config.armed);
            bytes.push_back(config.triggered);
        }
        for (const auto& item : config.items) {
            append_text(bytes, item.id);
            append_text(bytes, item.name);
            if (module == index(ControllerKind::Meteo)) {
                append_text(bytes, item.portId);
                bytes.push_back(static_cast<std::uint8_t>(item.sensorType));
                append_text(bytes, item.address);
                if (item.sensorType == SensorProtocol::ModbusRtu) {
                    const auto& binding = item.modbus;
                    bytes.push_back(binding.slaveAddress);
                    bytes.push_back(binding.channel);
                    bytes.push_back(binding.function);
                    append_u16(bytes, binding.temperatureRegister);
                    append_real(bytes, binding.temperatureScale);
                    append_u32(bytes, static_cast<std::uint32_t>(binding.humidityRegister));
                    append_real(bytes, binding.humidityScale);
                    if (with_v16)
                        bytes.push_back(static_cast<std::uint8_t>(binding.sensorModel));
                } else if (item.sensorType == SensorProtocol::Ntc10k) {
                    append_u16(bytes, item.ntcBeta);
                    append_u16(bytes, item.ntcReferenceMv);
                }
            } else if (module == index(ControllerKind::Thermostats)) {
                append_text(bytes, item.meteoId);
                append_text(bytes, item.relayId);
                append_text(bytes, item.inputId);
                bytes.push_back(item.enabled);
                bytes.push_back(item.mode == ThermostatMode::Heating ? 1 : 2);
                append_u16(bytes,
                           static_cast<std::uint16_t>(
                               static_cast<std::int16_t>(std::lround(item.setpointC * 10))));
                bytes.push_back(static_cast<std::uint8_t>(item.hysteresisC));
                if (with_v25) {
                    append_u32(bytes, item.minOnSeconds);
                    append_u32(bytes, item.minOffSeconds);
                }
            } else if (module == index(ControllerKind::Irrigation)) {
                append_text(bytes, item.relayId);
                append_text(bytes, item.tankId);
                bytes.push_back(item.daysMask);
                append_u16(bytes, item.startMinute);
                append_u16(bytes, item.durationMinutes);
                bytes.push_back(item.enabled);
            } else if (module == index(ControllerKind::Tanks)) {
                append_text(bytes, item.pumpRelayId);
                append_text(bytes, item.valveRelayId);
                bytes.push_back(static_cast<std::uint8_t>(item.levelInputs.size()));
                for (const auto& input : item.levelInputs)
                    append_text(bytes, input);
                bytes.push_back(static_cast<std::uint8_t>(item.fillLevel));
                bytes.push_back(item.enabled);
            } else if (module == index(ControllerKind::Power)) {
                bytes.push_back(static_cast<std::uint8_t>(item.levelInputs.size()));
                for (const auto& input : item.levelInputs)
                    append_text(bytes, input);
                bytes.push_back(item.powerNotify);
            } else if (module == index(ControllerKind::Security)) {
                append_text(bytes, item.inputId);
                bytes.push_back(static_cast<std::uint8_t>(item.securityType));
                bytes.push_back(item.entryDelay);
            } else if (module == index(ControllerKind::Leaks)) {
                append_text(bytes, item.relayId);
                bytes.push_back(static_cast<std::uint8_t>(item.leakSensors.size()));
                for (const auto& sensor : item.leakSensors) {
                    append_text(bytes, sensor.id);
                    append_text(bytes, sensor.name);
                    append_text(bytes, sensor.inputId);
                    bytes.push_back(sensor.normallyClosed);
                    bytes.push_back(sensor.latched);
                }
            } else if (module == index(ControllerKind::Buttons)) {
                append_text(bytes, item.inputId);
                if (with_v17)
                    bytes.push_back(item.buttonRs485.has_value());
                if (item.buttonRs485) {
                    if (!with_v17)
                        return {};
                    bytes.push_back(item.buttonRs485->address);
                    bytes.push_back(item.buttonRs485->channel);
                    bytes.push_back(static_cast<std::uint8_t>(item.buttonRs485->action));
                } else {
                    append_text(bytes, item.targetDeviceId);
                    append_text(bytes, item.targetItemId);
                    bytes.push_back(static_cast<std::uint8_t>(item.targetKind));
                }
            } else {
                append_text(bytes, item.relayId);
                append_text(bytes, item.inputId);
                bytes.push_back(item.state);
            }
        }
        if (with_v16 && module == index(ControllerKind::Meteo)) {
            bytes.push_back(config.rs485Server.enabled);
            bytes.push_back(config.rs485Server.address);
            bytes.push_back(static_cast<std::uint8_t>(config.rs485Server.channels.size()));
            for (const auto& channel : config.rs485Server.channels) {
                bytes.push_back(channel.channel);
                bytes.push_back(channel.source == ModbusMeteoSource::Meteo
                                        && channel.metric == ModbusMeteoMetric::Humidity
                                    ? 1
                                    : 0);
                if (channel.source == ModbusMeteoSource::Cpu) {
                    bytes.push_back(kModbusCpuTemperatureSource);
                    continue;
                }
                if (channel.source == ModbusMeteoSource::Controller) {
                    if (!valid_modbus_controller_binding(channel))
                        return {};
                    bytes.push_back(kModbusControllerSource);
                    append_text(bytes, channel.controller);
                    append_text(bytes, channel.itemId);
                    append_text(bytes, channel.statusMetric);
                    continue;
                }
                const auto source = std::find_if(
                    config.items.begin(), config.items.end(), [&channel](const Item& item) {
                        return item.id == channel.meteoId;
                    });
                if (source == config.items.end())
                    return {};
                bytes.push_back(static_cast<std::uint8_t>(source - config.items.begin()));
            }
            if (with_v17) {
                bytes.push_back(static_cast<std::uint8_t>(config.rs485Server.controls.size()));
                for (const auto& channel : config.rs485Server.controls) {
                    bytes.push_back(channel.channel);
                    bytes.push_back(static_cast<std::uint8_t>(channel.kind));
                    append_text(bytes, channel.itemId);
                }
            }
        }
    }
    append_u32(bytes, crc32(bytes.data(), bytes.size()));
    return bytes;
}

/**
 * @brief Encode all modules and atomically replace their common settings section.
 * @param[in,out] configs Validated replacement set; carries leak latches observed while writing.
 * @param[in,out] lock Runtime state lock to release during settings persistence. Null at startup.
 * @return ESP_OK, an encoding/size error, or the settings-store commit error.
 * @pre The caller holds the settings write guard before controller_mutex.
 * @note Runtime configuration is published by the caller only after durable success.
 */
esp_err_t save(Configurations& configs, std::unique_lock<std::mutex>* lock)
{
    const auto recovered = recover_guard_zones_locked(configs);
    if (recovered != ESP_OK)
        return recovered;
    const auto bytes = encode_record(configs);
    if (bytes.empty())
        return ESP_ERR_INVALID_ARG;
    if (bytes.size() > kMaxBlobBytes)
        return ESP_ERR_INVALID_SIZE;
    SettingsBytes previous;
    const auto previous_error = settings_store_get(SettingsSection::Controllers, previous);
    if (previous_error != ESP_OK && previous_error != ESP_ERR_NVS_NOT_FOUND)
        return previous_error;
    SettingsBytes fallback;
    const auto fallback_error = settings_store_get_fallback_controllers(fallback);
    if (fallback_error != ESP_OK)
        return fallback_error;
    const auto prepared = stage_states(
        bytes, previous, fallback, configs[index(ControllerKind::Security)].securityLatchedZones);
    if (prepared != ESP_OK) {
        consume_staging_error_locked();
        return prepared;
    }
    if (lock) {
        prepare_alarm_handoff(bytes, configs);
        controller_save_active = true;
        lock->unlock();
    }
    const auto result = settings_store_set(SettingsSection::Controllers, bytes);
    if (lock) {
        lock->lock();
        controller_save_active = false;
        if (result == ESP_OK)
            carry_leak_latches(configs);
    }
    if (result == ESP_OK)
        activate_state_record(bytes);
    return result;
}

/**
 * @brief Decode the original sockets-only record without writing migration data.
 * @param[in] bytes Borrowed complete legacy record, including its checksum.
 * @param[out] result Validated sockets configuration on success; unchanged on failure.
 * @return ESP_OK for a valid canonicalized record, otherwise ESP_ERR_INVALID_RESPONSE.
 * @note Board aliases are normalized only in RAM after CRC validation; saved switch states are
 * retained.
 */
esp_err_t decode_legacy_record(const SettingsBytes& bytes, Configuration& result)
{
    if (bytes.size() < 20 || bytes.size() > kMaxBlobBytes)
        return ESP_ERR_INVALID_RESPONSE;
    Reader reader(bytes, bytes.size() - 4);
    for (auto expected : kMagic) {
        std::uint8_t actual;
        if (!reader.byte(actual) || actual != expected)
            return ESP_ERR_INVALID_RESPONSE;
    }
    std::uint8_t version_low, version_high, enabled, count;
    Configuration parsed;
    if (!reader.byte(version_low) || !reader.byte(version_high)
        || (version_low | (static_cast<unsigned>(version_high) << 8)) != kSocketStorageVersion
        || !reader.number(parsed.revision) || !reader.byte(enabled) || enabled > 1
        || !reader.text(parsed.boardId, 64) || !reader.byte(count) || count > kSocketMaxItems)
        return ESP_ERR_INVALID_RESPONSE;
    parsed.enabled = enabled != 0;
    for (unsigned i = 0; i < count; ++i) {
        Item item;
        std::uint8_t state;
        if (!reader.text(item.id, kSocketMaxIdBytes) || !reader.text(item.name, kSocketMaxNameBytes)
            || !reader.text(item.relayId, 32) || !reader.text(item.inputId, 32)
            || !reader.byte(state) || state > 1)
            return ESP_ERR_INVALID_RESPONSE;
        item.state = state != 0;
        parsed.items.push_back(std::move(item));
    }
    const auto offset = bytes.size() - 4;
    const auto checksum = static_cast<std::uint32_t>(bytes[offset])
                          | (static_cast<std::uint32_t>(bytes[offset + 1]) << 8)
                          | (static_cast<std::uint32_t>(bytes[offset + 2]) << 16)
                          | (static_cast<std::uint32_t>(bytes[offset + 3]) << 24);
    if (!reader.finished() || checksum != crc32(bytes.data(), offset))
        return ESP_ERR_INVALID_RESPONSE;
    const auto board_id = board_profile_canonical_id(parsed.boardId);
    if (board_id.empty())
        return ESP_ERR_INVALID_RESPONSE;
    // Normalize in RAM only, after validating the original record's checksum.
    // Persisted ON states and bindings survive the board's technical rename.
    parsed.boardId = board_id;
    if (!valid_configuration(parsed, parsed.boardId == board_profile_active().id))
        return ESP_ERR_INVALID_RESPONSE;
    result = std::move(parsed);
    return ESP_OK;
}

/**
 * @brief Validate CRC, version, bounds and profile identity before accepting a record.
 * @details Legacy shared input claims remain explicit diagnostics and do not
 * toggle multiple owners. Relay/sensor conflicts are rejected. Historical v4
 * thermostat rows become enabled with no input. Version 6 dwell fields are validated and discarded;
 * their runtime demand is never restored.
 * @param[in] bytes Borrowed complete record, including version and CRC.
 * @param[out] result Fully validated canonicalized modules on success; unchanged on failure.
 * @return ESP_OK for a supported record, otherwise a validation/decode error.
 * @note Validation and legacy conversion do not mutate storage or live controller configuration.
 */
esp_err_t decode_record(const SettingsBytes& bytes, Configurations& result)
{
    if (bytes.size() >= kMagic.size() && std::equal(kMagic.begin(), kMagic.end(), bytes.begin())) {
        Configurations parsed = defaults();
        const auto error = decode_legacy_record(bytes, parsed[0]);
        if (error != ESP_OK)
            return error;
        for (std::size_t module = 1; module < kControllerCount; ++module)
            parsed[module].boardId = parsed[0].boardId;
        if (resource_conflict(parsed, false))
            return ESP_ERR_INVALID_RESPONSE;
        result = std::move(parsed);  // Legacy duplicate inputs remain visible and durable.
        return ESP_OK;
    }
    if (bytes.size() < 28 || bytes.size() > kMaxBlobBytes)
        return ESP_ERR_INVALID_RESPONSE;
    const auto offset = bytes.size() - 4;
    const auto checksum = static_cast<std::uint32_t>(bytes[offset])
                          | (static_cast<std::uint32_t>(bytes[offset + 1]) << 8)
                          | (static_cast<std::uint32_t>(bytes[offset + 2]) << 16)
                          | (static_cast<std::uint32_t>(bytes[offset + 3]) << 24);
    if (checksum != crc32(bytes.data(), offset))
        return ESP_ERR_INVALID_RESPONSE;
    const bool version2 = std::equal(kV2Magic.begin(), kV2Magic.end(), bytes.begin());
    const bool version3 = std::equal(kV3Magic.begin(), kV3Magic.end(), bytes.begin());
    const bool version4 = std::equal(kV4Magic.begin(), kV4Magic.end(), bytes.begin());
    const bool version5 = std::equal(kV5Magic.begin(), kV5Magic.end(), bytes.begin());
    const bool version6 = std::equal(kV6Magic.begin(), kV6Magic.end(), bytes.begin());
    const bool version7 = std::equal(kV7Magic.begin(), kV7Magic.end(), bytes.begin());
    const bool version8 = std::equal(kV8Magic.begin(), kV8Magic.end(), bytes.begin());
    const bool version9 = std::equal(kV9Magic.begin(), kV9Magic.end(), bytes.begin());
    const bool version10 = std::equal(kV10Magic.begin(), kV10Magic.end(), bytes.begin());
    const bool with_v25 =
        std::equal(kThermostatDwellMagic.begin(), kThermostatDwellMagic.end(), bytes.begin());
    const bool with_v24 = with_v25
                          || std::equal(kHeatingFloorProbesMagic.begin(),
                                        kHeatingFloorProbesMagic.end(),
                                        bytes.begin());
    const bool with_v23 =
        with_v24
        || std::equal(kHeatingPumpDelayMagic.begin(), kHeatingPumpDelayMagic.end(), bytes.begin());
    const bool with_v22 = with_v23
                          || std::equal(kBoilerPowerInterlockMagic.begin(),
                                        kBoilerPowerInterlockMagic.end(),
                                        bytes.begin());
    const bool with_v21 =
        with_v22 || std::equal(kPowerMagic.begin(), kPowerMagic.end(), bytes.begin());
    const bool with_v20 =
        with_v21
        || std::equal(kBoilerProtectionMagic.begin(), kBoilerProtectionMagic.end(), bytes.begin());
    const bool with_v19 = with_v20
                          || std::equal(kHeatingMonitoringMagic.begin(),
                                        kHeatingMonitoringMagic.end(),
                                        bytes.begin());
    const bool with_v18 =
        with_v19 || std::equal(kHeatingMagic.begin(), kHeatingMagic.end(), bytes.begin());
    const bool with_v17 =
        with_v18
        || std::equal(kModbusControlMagic.begin(), kModbusControlMagic.end(), bytes.begin());
    const bool with_v16 =
        with_v17 || std::equal(kModbusServerMagic.begin(), kModbusServerMagic.end(), bytes.begin());
    const bool with_ntc = with_v16 || std::equal(kNtcMagic.begin(), kNtcMagic.end(), bytes.begin());
    const bool with_leaks =
        with_ntc || std::equal(kLeaksMagic.begin(), kLeaksMagic.end(), bytes.begin());
    const bool with_buttons =
        with_leaks || std::equal(kButtonsMagic.begin(), kButtonsMagic.end(), bytes.begin());
    const bool extended =
        with_buttons || std::equal(kRs485Magic.begin(), kRs485Magic.end(), bytes.begin());
    const auto& magic = with_v25       ? kThermostatDwellMagic
                        : with_v24     ? kHeatingFloorProbesMagic
                        : with_v23     ? kHeatingPumpDelayMagic
                        : with_v22     ? kBoilerPowerInterlockMagic
                        : with_v21     ? kPowerMagic
                        : with_v20     ? kBoilerProtectionMagic
                        : with_v19     ? kHeatingMonitoringMagic
                        : with_v18     ? kHeatingMagic
                        : with_v17     ? kModbusControlMagic
                        : with_v16     ? kModbusServerMagic
                        : with_ntc     ? kNtcMagic
                        : with_leaks   ? kLeaksMagic
                        : with_buttons ? kButtonsMagic
                        : extended     ? kRs485Magic
                        : version10    ? kV10Magic
                        : version2     ? kV2Magic
                        : version3     ? kV3Magic
                        : version4     ? kV4Magic
                        : version5     ? kV5Magic
                        : version6     ? kV6Magic
                        : version7     ? kV7Magic
                        : version8     ? kV8Magic
                        : version9     ? kV9Magic
                                       : kControllerMagic;
    Reader reader(bytes, offset);
    for (const auto expected : magic) {
        std::uint8_t actual;
        if (!reader.byte(actual) || actual != expected)
            return ESP_ERR_INVALID_RESPONSE;
    }
    std::uint8_t low, high;
    std::string board;
    if (!reader.byte(low) || !reader.byte(high)
        || (low | (static_cast<unsigned>(high) << 8))
               != (version2       ? 2U
                   : version3     ? 3U
                   : version4     ? 4U
                   : version5     ? 5U
                   : version6     ? 6U
                   : version7     ? 7U
                   : version8     ? 8U
                   : version9     ? 9U
                   : version10    ? 10U
                   : with_v25     ? kThermostatDwellStorageVersion
                   : with_v24     ? kHeatingFloorProbesStorageVersion
                   : with_v23     ? kHeatingPumpDelayStorageVersion
                   : with_v22     ? kBoilerPowerInterlockStorageVersion
                   : with_v21     ? kPowerStorageVersion
                   : with_v20     ? kBoilerProtectionStorageVersion
                   : with_v19     ? kHeatingMonitoringStorageVersion
                   : with_v18     ? kHeatingStorageVersion
                   : with_v17     ? kModbusControlStorageVersion
                   : with_v16     ? kModbusServerStorageVersion
                   : with_ntc     ? kNtcStorageVersion
                   : with_leaks   ? kLeaksStorageVersion
                   : with_buttons ? kButtonsStorageVersion
                   : extended     ? kRs485StorageVersion
                                  : kControllerStorageVersion))
        return ESP_ERR_INVALID_RESPONSE;
    if (!version2 && !version3 && !version4 && !version5 && !version6 && !version7) {
        StateJournalKey key{};
        for (auto& byte : key)
            if (!reader.byte(byte))
                return ESP_ERR_INVALID_RESPONSE;
        if (std::all_of(key.begin(), key.end(), [](auto byte) {
                return byte == 0;
            }))
            return ESP_ERR_INVALID_RESPONSE;
    }
    if (!reader.text(board, 64))
        return ESP_ERR_INVALID_RESPONSE;
    const auto canonical = board_profile_canonical_id(board);
    if (canonical.empty())
        return ESP_ERR_INVALID_RESPONSE;
    Configurations parsed;
    for (auto& config : parsed)
        config.boardId = canonical;
    const bool legacy_four = version4 || version5 || version6 || version7 || version8;
    for (std::size_t module = 0; module < (version2       ? kRelayControllerCount
                                           : version3     ? 3U
                                           : legacy_four  ? 4U
                                           : version10    ? 6U
                                           : version9     ? 5U
                                           : with_v21     ? kControllerCount
                                           : with_v18     ? kPrePowerControllerCount
                                           : with_leaks   ? kPreHeatingControllerCount
                                           : with_buttons ? kButtonsControllerCount
                                                          : kOperativeControllerCount);
         ++module) {
        auto& config = parsed[module];
        std::uint8_t enabled, count;
        config.boardId = canonical;
        if (!reader.number(config.revision) || !reader.byte(enabled) || enabled > 1
            || !reader.byte(count) || count > kSocketMaxItems)
            return ESP_ERR_INVALID_RESPONSE;
        config.enabled = enabled != 0;
        if (module == index(ControllerKind::Heating)) {
            auto& heating = config.heating;
            if (count != 0 || !reader.text(heating.boilerRelayId, 32)
                || !reader.text(heating.pumpRelayId, 32)
                || !reader.small_number(heating.valveOpenDelaySeconds))
                return ESP_ERR_INVALID_RESPONSE;
            for (auto* group : {&heating.floorThermostatIds, &heating.airThermostatIds}) {
                std::uint8_t group_count;
                if (!reader.byte(group_count) || group_count > kSocketMaxItems)
                    return ESP_ERR_INVALID_RESPONSE;
                group->reserve(group_count);
                for (std::size_t row = 0; row < group_count; ++row) {
                    std::string id;
                    if (!reader.text(id, kSocketMaxIdBytes))
                        return ESP_ERR_INVALID_RESPONSE;
                    group->push_back(std::move(id));
                }
            }
            if (with_v19
                && (!reader.text(heating.supplyMeteoId, kSocketMaxIdBytes)
                    || !reader.text(heating.returnMeteoId, kSocketMaxIdBytes)
                    || !reader.text(heating.restartRelayId, 32)))
                return ESP_ERR_INVALID_RESPONSE;
            if (with_v20) {
                auto& guard = heating.boilerProtection;
                std::uint8_t flags;
                if (!reader.text(heating.pumpSupplyMeteoId, kSocketMaxIdBytes)
                    || !reader.text(heating.pumpReturnMeteoId, kSocketMaxIdBytes)
                    || !reader.real(guard.targetC) || !reader.real(guard.deltaC)
                    || !reader.small_number(guard.delaySeconds)
                    || !reader.small_number(guard.restartOffSeconds) || !reader.byte(flags)
                    || flags > 3)
                    return ESP_ERR_INVALID_RESPONSE;
                guard.restart = flags & 1;
                guard.notify = flags & 2;
                if (with_v22
                    && (!reader.text(guard.powerLineId, kRemoteItemIdBytes)
                        || (!with_v23 && guard.powerLineId.empty())))
                    return ESP_ERR_INVALID_RESPONSE;
                if (with_v23) {
                    std::uint16_t on_delay;
                    if (!reader.small_number(on_delay)
                        || !reader.small_number(heating.pumpOffDelaySeconds))
                        return ESP_ERR_INVALID_RESPONSE;
                    if (on_delay)
                        heating.pumpOnDelaySeconds = on_delay;
                    if (!with_v24 && !heating.has_pump_delays())
                        return ESP_ERR_INVALID_RESPONSE;
                }
            }
            if (with_v24) {
                std::uint8_t probe_count;
                if (!reader.byte(probe_count) || (!with_v25 && probe_count == 0)
                    || probe_count > heating.floorThermostatIds.size())
                    return ESP_ERR_INVALID_RESPONSE;
                heating.floorProbes.reserve(probe_count);
                for (std::size_t row = 0; row < probe_count; ++row) {
                    FloorProbeBinding probe;
                    if (!reader.text(probe.thermostatId, kSocketMaxIdBytes)
                        || !reader.text(probe.meteoId, kSocketMaxIdBytes))
                        return ESP_ERR_INVALID_RESPONSE;
                    heating.floorProbes.push_back(std::move(probe));
                }
            }
        }
        if (extended && module == index(ControllerKind::Meteo)) {
            std::uint8_t parity;
            if (!reader.number(config.rs485.baudRate) || !reader.byte(parity)
                || !reader.byte(config.rs485.stopBits))
                return ESP_ERR_INVALID_RESPONSE;
            config.rs485.parity = static_cast<fcplcn::modbus_rtu::Parity>(parity);
            if (!modbus_meteo_valid_bus(config.rs485))
                return ESP_ERR_INVALID_RESPONSE;
        }
        if (module == index(ControllerKind::Security)) {
            std::uint8_t key_count, armed, triggered;
            if (!reader.text(config.security.sirenRelayId, 32)
                || !reader.text(config.security.readerPortId, 32)
                || !reader.small_number(config.security.entryDelaySeconds)
                || !reader.small_number(config.security.exitDelaySeconds) || !reader.byte(key_count)
                || key_count > 16)
                return ESP_ERR_INVALID_RESPONSE;
            for (unsigned i = 0; i < key_count; ++i) {
                SecurityKey key;
                if (!reader.text(key.id, kSocketMaxIdBytes)
                    || !reader.text(key.name, kSocketMaxNameBytes) || !reader.text(key.address, 16))
                    return ESP_ERR_INVALID_RESPONSE;
                config.security.keys.push_back(std::move(key));
            }
            if (!reader.byte(armed) || armed > 1 || !reader.byte(triggered) || triggered > 1)
                return ESP_ERR_INVALID_RESPONSE;
            config.armed = armed != 0;
            config.triggered = triggered != 0;
        }
        for (unsigned i = 0; i < count; ++i) {
            Item item;
            if (!reader.text(item.id, kSocketMaxIdBytes)
                || !reader.text(item.name, kSocketMaxNameBytes))
                return ESP_ERR_INVALID_RESPONSE;
            if (module == index(ControllerKind::Meteo)) {
                std::uint8_t type;
                if (!reader.text(item.portId, 32) || !reader.byte(type) || type < 1
                    || type > (with_ntc   ? 4
                               : extended ? 3
                                          : 2)
                    || !reader.text(item.address, 16))
                    return ESP_ERR_INVALID_RESPONSE;
                item.sensorType = static_cast<SensorProtocol>(type);
                if (item.sensorType == SensorProtocol::OneWire && !normalize_address(item.address))
                    return ESP_ERR_INVALID_RESPONSE;
                if (item.sensorType == SensorProtocol::ModbusRtu
                    && !read_modbus_binding(reader, item.modbus, with_v16))
                    return ESP_ERR_INVALID_RESPONSE;
                if (item.sensorType == SensorProtocol::Ntc10k
                    && (!reader.small_number(item.ntcBeta)
                        || !reader.small_number(item.ntcReferenceMv)))
                    return ESP_ERR_INVALID_RESPONSE;
            } else if (module == index(ControllerKind::Thermostats)) {
                std::uint8_t mode, hysteresis;
                std::uint16_t setpoint;
                if (!reader.text(item.meteoId, kRemoteItemIdBytes)
                    || !reader.text(item.relayId, 32))
                    return ESP_ERR_INVALID_RESPONSE;
                if (version4)
                    item.enabled = true;
                else {
                    std::uint8_t item_enabled;
                    if (!reader.text(item.inputId, 32) || !reader.byte(item_enabled)
                        || item_enabled > 1)
                        return ESP_ERR_INVALID_RESPONSE;
                    item.enabled = item_enabled != 0;
                }
                if (!reader.byte(mode) || (mode != 1 && mode != 2) || !reader.small_number(setpoint)
                    || !reader.byte(hysteresis))
                    return ESP_ERR_INVALID_RESPONSE;
                item.mode = mode == 1 ? ThermostatMode::Heating : ThermostatMode::Cooling;
                const auto signed_setpoint = setpoint >= 0x8000
                                                 ? static_cast<int>(setpoint) - 0x10000
                                                 : static_cast<int>(setpoint);
                item.setpointC = signed_setpoint / 10.0;
                item.hysteresisC = hysteresis;
                if (version6 || with_v25) {
                    std::uint32_t min_on, min_off;
                    if (!reader.number(min_on) || !reader.number(min_off)
                        || min_on > kThermostatMaxDwellSeconds
                        || min_off > kThermostatMaxDwellSeconds)
                        return ESP_ERR_INVALID_RESPONSE;
                    // Version 6 durations have always been discarded during migration.
                    if (with_v25) {
                        item.minOnSeconds = min_on;
                        item.minOffSeconds = min_off;
                    }
                }
            } else if (module == index(ControllerKind::Irrigation)) {
                std::uint8_t flag;
                if (!reader.text(item.relayId, 32) || !reader.text(item.tankId, kRemoteItemIdBytes)
                    || !reader.byte(item.daysMask) || !reader.small_number(item.startMinute)
                    || !reader.small_number(item.durationMinutes) || !reader.byte(flag) || flag > 1)
                    return ESP_ERR_INVALID_RESPONSE;
                item.enabled = flag != 0;
            } else if (module == index(ControllerKind::Tanks)) {
                std::uint8_t count_inputs, fill, enabled;
                if (!reader.text(item.pumpRelayId, 32) || !reader.text(item.valveRelayId, 32)
                    || !reader.byte(count_inputs) || count_inputs < 1 || count_inputs > 3)
                    return ESP_ERR_INVALID_RESPONSE;
                for (unsigned n = 0; n < count_inputs; ++n) {
                    std::string input;
                    if (!reader.text(input, 32))
                        return ESP_ERR_INVALID_RESPONSE;
                    item.levelInputs.push_back(std::move(input));
                }
                if (!reader.byte(fill) || !reader.byte(enabled) || enabled > 1)
                    return ESP_ERR_INVALID_RESPONSE;
                item.fillLevel = fill;
                item.enabled = enabled != 0;
            } else if (module == index(ControllerKind::Power)) {
                std::uint8_t phases, notify;
                if (!reader.byte(phases) || (phases != 1 && phases != 3))
                    return ESP_ERR_INVALID_RESPONSE;
                for (unsigned phase = 0; phase < phases; ++phase) {
                    std::string input;
                    if (!reader.text(input, 32))
                        return ESP_ERR_INVALID_RESPONSE;
                    item.levelInputs.push_back(std::move(input));
                }
                if (!reader.byte(notify) || notify > 1)
                    return ESP_ERR_INVALID_RESPONSE;
                item.powerNotify = notify != 0;
            } else if (module == index(ControllerKind::Security)) {
                std::uint8_t type, delayed;
                if (!reader.text(item.inputId, 32) || !reader.byte(type) || !reader.byte(delayed)
                    || delayed > 1)
                    return ESP_ERR_INVALID_RESPONSE;
                item.securityType = static_cast<SecuritySensorType>(type);
                if (!security_type_id(item.securityType))
                    return ESP_ERR_INVALID_RESPONSE;
                item.entryDelay = delayed != 0;
            } else if (module == index(ControllerKind::Leaks)) {
                std::uint8_t count;
                if (!reader.text(item.relayId, 32) || !reader.byte(count) || count < 1
                    || count > kLeakMaxSensors)
                    return ESP_ERR_INVALID_RESPONSE;
                for (unsigned n = 0; n < count; ++n) {
                    LeakSensor sensor;
                    std::uint8_t contact, latched;
                    if (!reader.text(sensor.id, kSocketMaxIdBytes)
                        || !reader.text(sensor.name, kSocketMaxNameBytes)
                        || !reader.text(sensor.inputId, 32) || !reader.byte(contact) || contact > 1
                        || !reader.byte(latched) || latched > 1)
                        return ESP_ERR_INVALID_RESPONSE;
                    sensor.normallyClosed = contact != 0;
                    sensor.latched = latched != 0;
                    item.leakSensors.push_back(std::move(sensor));
                }
            } else if (module == index(ControllerKind::Buttons)) {
                std::uint8_t rs485 = 0;
                if (!reader.text(item.inputId, 32)
                    || (with_v17 && (!reader.byte(rs485) || rs485 > 1)))
                    return ESP_ERR_INVALID_RESPONSE;
                if (rs485) {
                    ButtonRs485 binding;
                    std::uint8_t action;
                    if (!reader.byte(binding.address) || !reader.byte(binding.channel)
                        || !reader.byte(action))
                        return ESP_ERR_INVALID_RESPONSE;
                    binding.action = static_cast<ModbusMeteoControlAction>(action);
                    item.buttonRs485 = binding;
                } else {
                    std::uint8_t kind;
                    if (!reader.text(item.targetDeviceId, kRemoteDeviceIdBytes)
                        || !reader.text(item.targetItemId, kSocketMaxIdBytes) || !reader.byte(kind))
                        return ESP_ERR_INVALID_RESPONSE;
                    item.targetKind = static_cast<ControllerKind>(kind);
                }
            } else {
                std::uint8_t state;
                if (!reader.text(item.relayId, 32) || !reader.text(item.inputId, 32)
                    || !reader.byte(state) || state > 1)
                    return ESP_ERR_INVALID_RESPONSE;
                item.state = state != 0;
            }
            config.items.push_back(std::move(item));
        }
        if (with_v16 && module == index(ControllerKind::Meteo)) {
            std::uint8_t server_enabled, channel_count;
            auto& server = config.rs485Server;
            if (!reader.byte(server_enabled) || server_enabled > 1 || !reader.byte(server.address)
                || !reader.byte(channel_count) || channel_count > kModbusMeteoServerChannels)
                return ESP_ERR_INVALID_RESPONSE;
            server.enabled = server_enabled != 0;
            for (unsigned i = 0; i < channel_count; ++i) {
                ModbusMeteoServerChannel channel{};
                std::uint8_t metric, source;
                if (!reader.byte(channel.channel) || !reader.byte(metric) || metric > 1
                    || !reader.byte(source))
                    return ESP_ERR_INVALID_RESPONSE;
                if (source == kModbusControllerSource) {
                    if (metric != 0 || !reader.text(channel.controller, kModbusControllerIdBytes)
                        || !reader.text(channel.itemId, kModbusControllerItemIdBytes)
                        || !reader.text(channel.statusMetric, kModbusControllerMetricBytes))
                        return ESP_ERR_INVALID_RESPONSE;
                    channel.source = ModbusMeteoSource::Controller;
                } else if (source == kModbusCpuTemperatureSource) {
                    channel.source = ModbusMeteoSource::Cpu;
                } else if (source < config.items.size()) {
                    channel.meteoId = config.items[source].id;
                } else {
                    return ESP_ERR_INVALID_RESPONSE;
                }
                channel.metric =
                    metric == 0 ? ModbusMeteoMetric::Temperature : ModbusMeteoMetric::Humidity;
                server.channels.push_back(std::move(channel));
            }
            if (with_v17) {
                std::uint8_t controls;
                if (!reader.byte(controls) || controls > kModbusMeteoServerChannels)
                    return ESP_ERR_INVALID_RESPONSE;
                for (unsigned i = 0; i < controls; ++i) {
                    ModbusMeteoControlChannel channel;
                    std::uint8_t kind;
                    if (!reader.byte(channel.channel) || !reader.byte(kind)
                        || !reader.text(channel.itemId, kSocketMaxIdBytes))
                        return ESP_ERR_INVALID_RESPONSE;
                    channel.kind = static_cast<ModbusMeteoControlKind>(kind);
                    server.controls.push_back(std::move(channel));
                }
            }
        }
        if (!valid_configuration(config,
                                 config.boardId == board_profile_active().id,
                                 static_cast<ControllerKind>(module)))
            return ESP_ERR_INVALID_RESPONSE;
    }
    // Existing duplicate inputs are not discarded even after a manual state
    // save migrated a legacy record to the current format. Relay conflicts are never executed.
    if (!reader.finished() || item_count(parsed) > kSocketMaxItems
        || (with_v25 && !has_custom_thermostat_dwell(parsed[index(ControllerKind::Thermostats)]))
        || resource_conflict(parsed, with_leaks))
        return ESP_ERR_INVALID_RESPONSE;
    result = std::move(parsed);
    return ESP_OK;
}

/**
 * @brief Read and decode the authoritative controller section from the shared store.
 * @param[out] result Decoded configuration set, or disabled settings on a board mismatch.
 * @param[out] boardMismatch Set when the durable record belongs to a different profile.
 * @return ESP_OK, a missing/storage error, or a record-validation error.
 */
esp_err_t load(Configurations& result, bool& boardMismatch)
{
    boardMismatch = false;
    SettingsBytes bytes;
    auto error = settings_store_get(SettingsSection::Controllers, bytes);
    if (error != ESP_OK || (error = decode_record(bytes, result)) != ESP_OK)
        return error;
    if (result[0].boardId != board_profile_active().id) {
        boardMismatch = true;
        for (auto& config : result) {
            const auto revision = config.revision;
            config = Configuration{};
            config.boardId = board_profile_active().id;
            if (revision < UINT32_MAX - 1)
                config.revision = revision + 1;
        }
        // A later explicit save can replace the prior board's complete controller section.
        return ESP_ERR_INVALID_STATE;
    }
    StateJournalKey key{};
    if (bytes[8] < kControllerStorageVersion) {
        if (state_record_key(bytes, key)) {
            // Previous journaled formats keep frequent states outside flash; the NVS seed is
            // deliberately stale.
            activate_state_record(bytes);
            if (load_states(result) != ESP_OK)
                clear_states(result);
        }
        // A one-time migration records the old confirmed flags in state-memory before replacing
        // NVS.
        error = save(result);
        if (error != ESP_OK) {
            clear_states(result);
            service_error = "Перенос состояний в память не выполнен; выходы выключены";
        }
        return ESP_OK;
    }
    activate_state_record(bytes);
    error = load_states(result);
    if (error != ESP_OK) {
        // A current-format record must never resurrect its stale migration/import seeds.
        clear_states(result);
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "storage",
                           "Память состояний недоступна (%s), сохранённые состояния сброшены",
                           esp_err_to_name(error));
    }
    return ESP_OK;
}

/**
 * @brief Serialize one group of Heating thermostat assignments.
 * @param[in,out] root Parent object that owns the appended array and its items.
 * @param[in] field JSON member name for this thermostat group.
 * @param[in] ids Validated thermostat IDs in configuration order.
 * @return True when the complete array is attached, or false on allocation failure.
 */
bool add_heating_thermostats(cJSON* root, const char* field, const std::vector<std::string>& ids)
{
    auto* array = cJSON_AddArrayToObject(root, field);
    if (!array)
        return false;
    for (const auto& id : ids) {
        Json item(cJSON_CreateString(id.c_str()), cJSON_Delete);
        if (!item || !cJSON_AddItemToArray(array, item.get()))
            return false;
        item.release();
    }
    return true;
}

/**
 * @brief Add a complete boiler protection settings object to a Heating snapshot.
 * @param[in,out] object JSON parent that receives the new child object.
 * @param settings Validated boiler protection thresholds and actions.
 * @param include_unassigned_power Include an empty optional Power line selection for the service
 * UI.
 * @return True on successful allocation and serialization.
 */
bool add_boiler_protection_settings(cJSON* object,
                                    const BoilerProtectionSettings& settings,
                                    bool include_unassigned_power)
{
    auto* guard = cJSON_AddObjectToObject(object, "boilerProtection");
    return guard && cJSON_AddNumberToObject(guard, "targetC", settings.targetC)
           && cJSON_AddNumberToObject(guard, "deltaC", settings.deltaC)
           && cJSON_AddNumberToObject(guard, "delaySeconds", settings.delaySeconds)
           && cJSON_AddNumberToObject(guard, "restartOffSeconds", settings.restartOffSeconds)
           && cJSON_AddBoolToObject(guard, "restart", settings.restart)
           && cJSON_AddBoolToObject(guard, "notify", settings.notify)
           && ((!include_unassigned_power && settings.powerLineId.empty())
               || cJSON_AddStringToObject(guard, "powerLineId", settings.powerLineId.c_str()));
}

/**
 * @brief Serialize the optional floor pump start delay and the finite run-on delay.
 * @param object Existing Heating snapshot.
 * @param settings Borrowed validated Heating settings.
 * @return True when both settings were added.
 */
bool add_pump_delay_settings(cJSON* object, const HeatingSettings& settings)
{
    return (settings.pumpOnDelaySeconds ? cJSON_AddNumberToObject(object,
                                                                  "pumpOnDelaySeconds",
                                                                  *settings.pumpOnDelaySeconds)
                                        : cJSON_AddNullToObject(object, "pumpOnDelaySeconds"))
           && cJSON_AddNumberToObject(object, "pumpOffDelaySeconds", settings.pumpOffDelaySeconds);
}

/**
 * @brief Serialize the optional surface-temperature probe assignments.
 * @param[in,out] object Owned Heating settings object to extend.
 * @param[in] settings Validated Heating settings.
 * @return True when the assignment array and all its rows were added.
 */
bool add_floor_probe_settings(cJSON* object, const HeatingSettings& settings)
{
    auto* probes = cJSON_AddArrayToObject(object, "floorProbes");
    if (!probes)
        return false;
    for (const auto& probe : settings.floorProbes) {
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "thermostatId", probe.thermostatId.c_str())
            || !cJSON_AddStringToObject(row.get(), "meteoId", probe.meteoId.c_str())
            || !cJSON_AddItemToArray(probes, row.get()))
            return false;
        row.release();
    }
    return true;
}

/**
 * @brief Serialize one module's portable settings and confirmed durable operative states.
 * @param[in] config Validated borrowed module configuration.
 * @param[in] kind Schema selecting switch state, Meteo binding or thermostat fields.
 * @return Owned JSON object, or nullptr on allocation failure.
 * @note Runtime measurements, faults and automatic heating relay demand are excluded.
 */
cJSON* backup_module_json(const Configuration& config, ControllerKind kind)
{
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled))
        return nullptr;
    if (kind == ControllerKind::Heating) {
        const auto& heating = config.heating;
        const bool protection = heating.has_protection_settings();
        if (!cJSON_AddStringToObject(root.get(), "boilerRelayId", heating.boilerRelayId.c_str())
            || !cJSON_AddStringToObject(root.get(), "pumpRelayId", heating.pumpRelayId.c_str())
            || !add_heating_thermostats(
                root.get(), "floorThermostatIds", heating.floorThermostatIds)
            || !add_heating_thermostats(root.get(), "airThermostatIds", heating.airThermostatIds)
            || !cJSON_AddNumberToObject(
                root.get(), "valveOpenDelaySeconds", heating.valveOpenDelaySeconds)
            || ((heating.has_monitoring_bindings() || protection)
                && (!cJSON_AddStringToObject(
                        root.get(), "supplyMeteoId", heating.supplyMeteoId.c_str())
                    || !cJSON_AddStringToObject(
                        root.get(), "returnMeteoId", heating.returnMeteoId.c_str())
                    || !cJSON_AddStringToObject(
                        root.get(), "restartRelayId", heating.restartRelayId.c_str())))
            || (protection
                && (!cJSON_AddStringToObject(
                        root.get(), "pumpSupplyMeteoId", heating.pumpSupplyMeteoId.c_str())
                    || !cJSON_AddStringToObject(
                        root.get(), "pumpReturnMeteoId", heating.pumpReturnMeteoId.c_str())
                    || !add_boiler_protection_settings(root.get(), heating.boilerProtection)))
            || (heating.has_pump_delays() && !add_pump_delay_settings(root.get(), heating))
            || (!heating.floorProbes.empty() && !add_floor_probe_settings(root.get(), heating)))
            return nullptr;
        return root.release();
    }
    if (kind == ControllerKind::Meteo
        && ((has_modbus_settings(config) && !add_meteo_bus(root.get(), config.rs485))
            || (has_modbus_server_settings(config)
                && !add_meteo_server(root.get(), config.rs485Server))))
        return nullptr;
    if (kind == ControllerKind::Security) {
        if (!cJSON_AddStringToObject(
                root.get(), "sirenRelayId", config.security.sirenRelayId.c_str())
            || !cJSON_AddStringToObject(
                root.get(), "readerPortId", config.security.readerPortId.c_str())
            || !cJSON_AddNumberToObject(
                root.get(), "entryDelaySeconds", config.security.entryDelaySeconds)
            || !cJSON_AddNumberToObject(
                root.get(), "exitDelaySeconds", config.security.exitDelaySeconds)
            || !cJSON_AddBoolToObject(root.get(), "armed", config.armed)
            || !cJSON_AddBoolToObject(root.get(), "triggered", config.triggered))
            return nullptr;
        auto* keys = cJSON_AddArrayToObject(root.get(), "keys");
        if (!keys)
            return nullptr;
        for (const auto& key : config.security.keys) {
            Json object(cJSON_CreateObject(), cJSON_Delete);
            if (!object || !cJSON_AddStringToObject(object.get(), "id", key.id.c_str())
                || !cJSON_AddStringToObject(object.get(), "name", key.name.c_str())
                || !cJSON_AddStringToObject(object.get(), "address", key.address.c_str())
                || !cJSON_AddItemToArray(keys, object.get()))
                return nullptr;
            object.release();
        }
    }
    const bool with_dwell =
        kind == ControllerKind::Thermostats && has_custom_thermostat_dwell(config);
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    if (!items)
        return nullptr;
    for (const auto& item : config.items) {
        Json object(kind == ControllerKind::Leaks        ? leak_item_json(item)
                    : kind == ControllerKind::Buttons    ? buttons_item_json(item)
                    : kind == ControllerKind::Irrigation ? irrigation_item_json(item)
                    : kind == ControllerKind::Tanks      ? tank_item_json(item)
                                                         : cJSON_CreateObject(),
                    cJSON_Delete);
        if (kind == ControllerKind::Leaks || kind == ControllerKind::Buttons
            || kind == ControllerKind::Irrigation || kind == ControllerKind::Tanks) {
            if (!object || !cJSON_AddItemToArray(items, object.get()))
                return nullptr;
            object.release();
            continue;
        }
        if (!object || !cJSON_AddStringToObject(object.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(object.get(), "name", item.name.c_str()))
            return nullptr;
        if (kind == ControllerKind::Meteo) {
            if (!add_meteo_binding(object.get(), item))
                return nullptr;
        } else if (kind == ControllerKind::Thermostats) {
            if (!cJSON_AddStringToObject(object.get(), "meteoId", item.meteoId.c_str())
                || !cJSON_AddStringToObject(object.get(), "relayId", item.relayId.c_str())
                || !cJSON_AddStringToObject(object.get(), "inputId", item.inputId.c_str())
                || !cJSON_AddBoolToObject(object.get(), "enabled", item.enabled)
                || !cJSON_AddStringToObject(object.get(), "mode", mode_id(item.mode))
                || !cJSON_AddNumberToObject(object.get(), "setpointC", item.setpointC)
                || !cJSON_AddNumberToObject(object.get(), "hysteresisC", item.hysteresisC)
                || (with_dwell
                    && (!cJSON_AddNumberToObject(object.get(), "minOnSeconds", item.minOnSeconds)
                        || !cJSON_AddNumberToObject(
                            object.get(), "minOffSeconds", item.minOffSeconds))))
                return nullptr;
        } else if (kind == ControllerKind::Security) {
            if (!cJSON_AddStringToObject(object.get(), "inputId", item.inputId.c_str())
                || !cJSON_AddStringToObject(
                    object.get(), "sensorType", security_type_id(item.securityType))
                || !cJSON_AddBoolToObject(object.get(), "entryDelay", item.entryDelay))
                return nullptr;
        } else if (kind == ControllerKind::Power) {
            if (!add_power_item_settings(object.get(), item))
                return nullptr;
        } else if (!cJSON_AddStringToObject(object.get(), "relayId", item.relayId.c_str())
                   || !cJSON_AddStringToObject(object.get(), "inputId", item.inputId.c_str())
                   || !cJSON_AddBoolToObject(object.get(), "state", item.state))
            return nullptr;
        if (!cJSON_AddItemToArray(items, object.get()))
            return nullptr;
        object.release();
    }
    return root.release();
}

/**
 * @brief Read one bounded list of thermostat IDs from a Heating settings document.
 * @param[in] json Borrowed JSON array of thermostat ID strings.
 * @param[out] ids Destination group, which may contain a partial result on failure.
 * @return True if the list has a supported size and every ID is syntactically valid.
 */
bool parse_heating_thermostats(const cJSON* json, std::vector<std::string>& ids)
{
    if (!cJSON_IsArray(json) || cJSON_GetArraySize(json) > static_cast<int>(kSocketMaxItems))
        return false;
    const cJSON* item;
    cJSON_ArrayForEach(item, json)
    {
        const auto* id = cJSON_GetStringValue(item);
        if (!id || !valid_id(id))
            return false;
        ids.emplace_back(id);
    }
    return true;
}

/**
 * @brief Decode bounded local floor probe bindings for later model validation.
 * @param[in] json Borrowed array with thermostat and Meteo identifiers.
 * @param[out] probes Destination vector, possibly partial on validation failure.
 * @return True when the array shape and identifiers are valid.
 */
bool parse_floor_probes(const cJSON* json, std::vector<FloorProbeBinding>& probes)
{
    if (!cJSON_IsArray(json) || cJSON_GetArraySize(json) > static_cast<int>(kSocketMaxItems))
        return false;
    const cJSON* row;
    cJSON_ArrayForEach(row, json)
    {
        FloorProbeBinding probe;
        if (!settings_json_fields(row, {"thermostatId", "meteoId"})
            || !text_field(row, "thermostatId", probe.thermostatId, kSocketMaxIdBytes)
            || !text_field(row, "meteoId", probe.meteoId, kSocketMaxIdBytes)
            || !valid_id(probe.thermostatId) || !valid_id(probe.meteoId))
            return false;
        probes.push_back(std::move(probe));
    }
    return true;
}

/**
 * @brief Decode the complete protection fields without accepting coercions or partial objects.
 * @param json Borrowed protection object.
 * @param[out] guard Parsed thresholds, timing and action flags on success.
 * @return True when field types are valid; model validation checks ranges and dependencies.
 */
bool parse_boiler_protection(const cJSON* json, BoilerProtectionSettings& guard)
{
    const auto* target = cJSON_GetObjectItemCaseSensitive(json, "targetC");
    const auto* delta = cJSON_GetObjectItemCaseSensitive(json, "deltaC");
    const auto* delay = cJSON_GetObjectItemCaseSensitive(json, "delaySeconds");
    const auto* cut = cJSON_GetObjectItemCaseSensitive(json, "restartOffSeconds");
    const auto* restart = cJSON_GetObjectItemCaseSensitive(json, "restart");
    const auto* notify = cJSON_GetObjectItemCaseSensitive(json, "notify");
    const auto whole_seconds = [](const cJSON* value) {
        return cJSON_IsNumber(value) && value->valuedouble >= 0 && value->valuedouble <= UINT16_MAX
               && std::floor(value->valuedouble) == value->valuedouble;
    };
    auto power_line = guard.powerLineId;
    if (!settings_json_fields(
            json,
            {"targetC", "deltaC", "delaySeconds", "restartOffSeconds", "restart", "notify"},
            {"powerLineId"})
        || !cJSON_IsNumber(target) || !cJSON_IsNumber(delta) || !whole_seconds(delay)
        || !whole_seconds(cut) || !cJSON_IsBool(restart) || !cJSON_IsBool(notify)
        || !text_field(json, "powerLineId", power_line, kRemoteItemIdBytes, true))
        return false;
    guard = {target->valuedouble,
             delta->valuedouble,
             static_cast<std::uint16_t>(delay->valuedouble),
             static_cast<std::uint16_t>(cut->valuedouble),
             cJSON_IsTrue(restart) != 0,
             cJSON_IsTrue(notify) != 0,
             std::move(power_line)};
    return true;
}

/**
 * @brief Decode and validate the shape of one Heating settings document.
 * @param[in] json Borrowed settings object for this module.
 * @param[in,out] parsed Profile and revision context, replaced with validated settings on success.
 * @param[out] error Diagnostic on failure.
 * @param[in] backup True when reading portable settings, which cannot contain a request revision.
 * @return True when the fields and local hardware assignments are valid.
 * @note The caller verifies the request revision and thermostat references against the full
 * configuration.
 */
bool parse_heating_module(const cJSON* json, Configuration& parsed, std::string& error, bool backup)
{
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(json, "enabled");
    const auto* delay = cJSON_GetObjectItemCaseSensitive(json, "valveOpenDelaySeconds");
    const auto* pump_on = cJSON_GetObjectItemCaseSensitive(json, "pumpOnDelaySeconds");
    const auto* pump_off = cJSON_GetObjectItemCaseSensitive(json, "pumpOffDelaySeconds");
    const auto* floor_probes = cJSON_GetObjectItemCaseSensitive(json, "floorProbes");
    Configuration next;
    next.boardId = parsed.boardId;
    next.revision = parsed.revision;
    auto& heating = next.heating;
    if (!backup) {
        heating.boilerProtection = parsed.heating.boilerProtection;
        heating.pumpOnDelaySeconds = parsed.heating.pumpOnDelaySeconds;
        heating.pumpOffDelaySeconds = parsed.heating.pumpOffDelaySeconds;
    }
    const auto* guard = cJSON_GetObjectItemCaseSensitive(json, "boilerProtection");
    const auto optional_text =
        [&](const char* name, std::string& value, const std::string& old, std::size_t maximum) {
            if (cJSON_HasObjectItem(json, name))
                return text_field(json, name, value, maximum);
            if (!backup)
                value =
                    old;  // A v17 editor can still toggle Heating without releasing reservations.
            return true;
        };
    if (!settings_json_fields(json,
                              {"enabled",
                               "boilerRelayId",
                               "pumpRelayId",
                               "floorThermostatIds",
                               "airThermostatIds",
                               "valveOpenDelaySeconds"},
                              {"baseRevision",
                               "supplyMeteoId",
                               "returnMeteoId",
                               "restartRelayId",
                               "pumpSupplyMeteoId",
                               "pumpReturnMeteoId",
                               "boilerProtection",
                               "pumpOnDelaySeconds",
                               "pumpOffDelaySeconds",
                               "floorProbes"})
        || (backup && cJSON_HasObjectItem(json, "baseRevision")) || !cJSON_IsBool(enabled)
        || !cJSON_IsNumber(delay) || !std::isfinite(delay->valuedouble)
        || std::floor(delay->valuedouble) != delay->valuedouble || delay->valuedouble < 0
        || delay->valuedouble > UINT16_MAX
        || !text_field(json, "boilerRelayId", heating.boilerRelayId, 32)
        || !text_field(json, "pumpRelayId", heating.pumpRelayId, 32)
        || !optional_text(
            "supplyMeteoId", heating.supplyMeteoId, parsed.heating.supplyMeteoId, kSocketMaxIdBytes)
        || !optional_text(
            "returnMeteoId", heating.returnMeteoId, parsed.heating.returnMeteoId, kSocketMaxIdBytes)
        || !optional_text(
            "restartRelayId", heating.restartRelayId, parsed.heating.restartRelayId, 32)
        || !optional_text("pumpSupplyMeteoId",
                          heating.pumpSupplyMeteoId,
                          parsed.heating.pumpSupplyMeteoId,
                          kSocketMaxIdBytes)
        || !optional_text("pumpReturnMeteoId",
                          heating.pumpReturnMeteoId,
                          parsed.heating.pumpReturnMeteoId,
                          kSocketMaxIdBytes)
        || (guard && !parse_boiler_protection(guard, heating.boilerProtection))
        || !parse_heating_thermostats(cJSON_GetObjectItemCaseSensitive(json, "floorThermostatIds"),
                                      heating.floorThermostatIds)
        || !parse_heating_thermostats(cJSON_GetObjectItemCaseSensitive(json, "airThermostatIds"),
                                      heating.airThermostatIds)) {
        error = "Некорректные параметры отопления";
        return false;
    }
    next.enabled = cJSON_IsTrue(enabled);
    heating.valveOpenDelaySeconds = static_cast<std::uint16_t>(delay->valuedouble);
    if (pump_on || pump_off) {
        const auto whole_delay = [](const cJSON* item, unsigned minimum) {
            return cJSON_IsNumber(item) && item->valuedouble >= minimum && item->valuedouble <= 900
                   && std::floor(item->valuedouble) == item->valuedouble;
        };
        if ((!cJSON_IsNull(pump_on) && !whole_delay(pump_on, 1)) || !whole_delay(pump_off, 0)) {
            error = "Укажите обе задержки насоса в допустимом диапазоне";
            return false;
        }
        heating.pumpOnDelaySeconds = cJSON_IsNull(pump_on)
                                         ? std::nullopt
                                         : std::optional<std::uint16_t>(pump_on->valuedouble);
        heating.pumpOffDelaySeconds = static_cast<std::uint16_t>(pump_off->valuedouble);
    }
    if (floor_probes) {
        if (!parse_floor_probes(floor_probes, heating.floorProbes)) {
            error = "Некорректные датчики температуры пола";
            return false;
        }
    } else if (!backup) {
        const auto& floor = heating.floorThermostatIds;
        for (const auto& probe : parsed.heating.floorProbes)
            if (std::find(floor.begin(), floor.end(), probe.thermostatId) != floor.end())
                heating.floorProbes.push_back(probe);
    }
    if (!valid_configuration(next, true, ControllerKind::Heating)) {
        error = "Проверьте реле, термостаты, датчики пола, задержки и защиту котла";
        return false;
    }
    parsed = std::move(next);
    return true;
}

/**
 * @brief Decode Heating settings from a live configuration update.
 * @param[in] json Borrowed settings object, which may contain the request revision.
 * @param[in,out] parsed Profile and revision context, replaced with validated settings on success.
 * @param[out] error Diagnostic on failure.
 * @return True if the settings and local hardware assignments are valid.
 */
bool parse_heating_update(const cJSON* json, Configuration& parsed, std::string& error)
{
    return parse_heating_module(json, parsed, error, false);
}

/**
 * @brief Decode and validate one portable module section against the active board profile.
 * @param[in] json Borrowed settings section for this module.
 * @param[in] revision Nonzero local revision to assign to the imported section.
 * @param[out] parsed Decoded configuration; may be partially populated on failure.
 * @param[out] error Failure diagnostic; the caller manages clearing it after success.
 * @param[in] kind Module schema and port-validation policy.
 * @return True for valid fields and row values; cross-module ownership is checked by the caller.
 */
bool parse_backup_module(const cJSON* json,
                         std::uint32_t revision,
                         Configuration& parsed,
                         std::string& error,
                         ControllerKind kind)
{
    if (kind == ControllerKind::Heating) {
        parsed.boardId = board_profile_active().id;
        parsed.revision = revision;
        return parse_heating_module(json, parsed, error, true);
    }
    if (kind == ControllerKind::Security) {
        parsed = Configuration{};
        parsed.boardId = board_profile_active().id;
        parsed.revision = revision;
        return parse_security_module(json, parsed, error, true)
               && valid_configuration(parsed, true, kind);
    }
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(json, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(json, "items");
    if (!(kind == ControllerKind::Meteo
              ? settings_json_fields(json, {"enabled", "items"}, {"rs485", "rs485Server"})
              : settings_json_fields(json, {"enabled", "items"}))
        || !cJSON_IsBool(enabled) || !cJSON_IsArray(items)
        || cJSON_GetArraySize(items)
               > static_cast<int>(kind == ControllerKind::Meteo ? kMeteoMaxItems : kSocketMaxItems)
        || revision == 0) {
        error = "Неполная или неизвестная схема контроллера";
        return false;
    }
    parsed = Configuration{};
    parsed.boardId = board_profile_active().id;
    parsed.revision = revision;
    parsed.enabled = cJSON_IsTrue(enabled);
    const auto& port = board_profile_active().rs485;
    const bool supports_rs485 = port && port->driverImplemented;
    const auto* bus = cJSON_GetObjectItemCaseSensitive(json, "rs485");
    if (bus && (!supports_rs485 || !parse_meteo_bus(bus, parsed.rs485))) {
        error = "Некорректные параметры RS-485 в резервной копии";
        return false;
    }
    const auto* server = cJSON_GetObjectItemCaseSensitive(json, "rs485Server");
    if (server && (!supports_rs485 || !parse_meteo_server(server, parsed.rs485Server))) {
        error = "Некорректные параметры сервера RS-485 в резервной копии";
        return false;
    }
    const cJSON* object;
    cJSON_ArrayForEach(object, items)
    {
        Item item;
        if (kind == ControllerKind::Meteo) {
            if (!parse_meteo_item(object, item)) {
                error = "Некорректные поля Метео или ROM DS18B20";
                return false;
            }
        } else if (kind == ControllerKind::Irrigation) {
            if (!parse_irrigation_item(object, item, true)) {
                error = "Некорректное правило полива";
                return false;
            }
        } else if (kind == ControllerKind::Tanks) {
            if (!parse_tank_item(object, item, true)) {
                error = "Некорректные поля бака";
                return false;
            }
        } else if (kind == ControllerKind::Thermostats) {
            if (!parse_thermostat_item(object, item, true)) {
                error = "Некорректные поля термостата";
                return false;
            }
        } else if (kind == ControllerKind::Leaks) {
            if (!parse_leak_item(object, item)) {
                error = "Некорректные поля защиты от протечки";
                return false;
            }
        } else if (kind == ControllerKind::Buttons) {
            if (!parse_buttons_item(object, item)) {
                error = "Некорректные поля кнопки";
                return false;
            }
        } else if (kind == ControllerKind::Power) {
            if (!parse_power_item(object, item)) {
                error = "Некорректные поля мониторинга питания";
                return false;
            }
        } else {
            const auto* state = cJSON_GetObjectItemCaseSensitive(object, "state");
            if (!settings_json_fields(object, {"id", "name", "relayId", "inputId", "state"})
                || !cJSON_IsBool(state) || !text_field(object, "id", item.id, kSocketMaxIdBytes)
                || !text_field(object, "name", item.name, kSocketMaxNameBytes)
                || !text_field(object, "relayId", item.relayId, 32)
                || !text_field(object, "inputId", item.inputId, 32)) {
                error = "Некорректный элемент контроллера в резервной копии";
                return false;
            }
            item.state = cJSON_IsTrue(state);
        }
        parsed.items.push_back(std::move(item));
    }
    if (!valid_configuration(parsed, true, kind)) {
        error = "Некорректные привязки или состояния контроллера";
        return false;
    }
    return true;
}

}  // namespace fcplcn::controllers::detail

/** @endcond */

using namespace fcplcn::controllers::detail;

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Encode disabled, unassigned controller modules with a new state identity.
 * @param[out] record Owned controller section on success.
 * @return ESP_OK or an encoding error.
 * @pre The physical board profile is active.
 * @endcond
 */
esp_err_t controllers_factory_record(SettingsBytes& record)
{
    Configurations defaults;
    for (auto& module : defaults)
        module.boardId = board_profile_active().id;
    auto encoded = encode_record(defaults);
    if (encoded.empty())
        return ESP_FAIL;
    record = std::move(encoded);
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Decode a durable controller record into full backup configuration.
 * @param record Borrowed opaque Controllers section, including supported legacy versions.
 * @param[out] error Failure diagnostic.
 * @return Owned module-config JSON, or nullptr on decoding/allocation failure.
 * @details Includes confirmed switch states and enabled flags, but no measurement,
 * automatic thermostat demand or RAM inhibit. Canonical board IDs are used.
 * @endcond
 */
cJSON* controllers_backup_json(const SettingsBytes& record, std::string& error)
{
    Configurations parsed;
    if (decode_record(record, parsed) != ESP_OK || parsed[0].boardId != board_profile_active().id) {
        error = "Сохранённые контроллеры повреждены или относятся к другой плате";
        return nullptr;
    }
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root) {
        error = "Недостаточно памяти";
        return nullptr;
    }
    for (std::size_t module = 0; module < kControllerCount; ++module) {
        if (module == index(ControllerKind::Heating) && !has_heating_settings(parsed[module]))
            continue;
        if (module == index(ControllerKind::Power) && !has_power_settings(parsed[module]))
            continue;
        if (module == index(ControllerKind::Leaks) && !has_leaks_settings(parsed[module]))
            continue;
        if (module == index(ControllerKind::Buttons) && !parsed[module].enabled
            && parsed[module].items.empty())
            continue;
        Json json(backup_module_json(parsed[module], static_cast<ControllerKind>(module)),
                  cJSON_Delete);
        if (!json
            || !cJSON_AddItemToObject(
                root.get(), controller_id(static_cast<ControllerKind>(module)), json.get())) {
            error = "Недостаточно памяти";
            return nullptr;
        }
        json.release();
    }
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param meteoRevision Target Meteo config revision.
 * @param thermostatRevision Target Thermostats config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @param securityRevision Target Security configuration revision.
 * @param tankRevision Target tank configuration revision.
 * @param irrigationRevision Target irrigation configuration revision.
 * @param buttonsRevision Target Buttons configuration revision.
 * @param leaksRevision Target leak protection configuration revision.
 * @param heatingRevision Target heating configuration revision.
 * @param powerRevision Target power monitoring revision.
 * @return Typed result distinguishing malformed data from resource conflicts.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
ControllerResult controllers_backup_prepare(const cJSON* json,
                                            std::uint32_t socketRevision,
                                            std::uint32_t lightRevision,
                                            std::uint32_t meteoRevision,
                                            std::uint32_t thermostatRevision,
                                            SettingsBytes& record,
                                            std::string& error,
                                            std::uint32_t securityRevision,
                                            std::uint32_t tankRevision,
                                            std::uint32_t irrigationRevision,
                                            std::uint32_t buttonsRevision,
                                            std::uint32_t leaksRevision,
                                            std::uint32_t heatingRevision,
                                            std::uint32_t powerRevision)
{
    const bool has_security = cJSON_GetObjectItemCaseSensitive(json, "security") != nullptr;
    const bool has_tanks = cJSON_GetObjectItemCaseSensitive(json, "tanks") != nullptr;
    const bool has_irrigation = cJSON_HasObjectItem(json, "irrigation");
    const bool has_buttons = cJSON_HasObjectItem(json, "buttons");
    const bool has_leaks = cJSON_HasObjectItem(json, "leaks");
    const bool has_heating = cJSON_HasObjectItem(json, "heating");
    const bool has_power = cJSON_HasObjectItem(json, "power");
    if (!(has_irrigation ? settings_json_fields(json,
                                                {"sockets",
                                                 "lights",
                                                 "meteo",
                                                 "thermostats",
                                                 "security",
                                                 "tanks",
                                                 "irrigation"},
                                                {"buttons", "leaks", "heating", "power"})
          : has_tanks
              ? settings_json_fields(
                    json, {"sockets", "lights", "meteo", "thermostats", "security", "tanks"})
          : has_security
              ? settings_json_fields(json,
                                     {"sockets", "lights", "meteo", "thermostats", "security"})
              : settings_json_fields(json, {"sockets", "lights", "meteo", "thermostats"}))) {
        error = "Неизвестный или отсутствующий контроллер в резервной копии";
        return SocketResult::InvalidInput;
    }
    Configurations parsed = defaults();
    const std::array<std::uint32_t, kControllerCount> revisions{{socketRevision,
                                                                 lightRevision,
                                                                 meteoRevision,
                                                                 thermostatRevision,
                                                                 securityRevision,
                                                                 tankRevision,
                                                                 irrigationRevision,
                                                                 buttonsRevision,
                                                                 leaksRevision,
                                                                 heatingRevision,
                                                                 powerRevision}};
    for (std::size_t module = 0; module < kControllerCount; ++module) {
        const auto kind = static_cast<ControllerKind>(module);
        if (kind == ControllerKind::Power && !has_power) {
            parsed[module].revision = powerRevision;
            continue;
        }
        if (kind == ControllerKind::Heating && !has_heating) {
            parsed[module].revision = heatingRevision;
            continue;
        }
        if (kind == ControllerKind::Leaks && !has_leaks) {
            parsed[module].revision = leaksRevision;
            continue;
        }
        if (kind == ControllerKind::Buttons && !has_buttons) {
            parsed[module].revision = buttonsRevision;
            continue;
        }
        if (kind == ControllerKind::Irrigation && !has_irrigation) {
            parsed[module].revision = irrigationRevision;
            continue;
        }
        if (kind == ControllerKind::Tanks && !has_tanks) {
            parsed[module].revision = tankRevision;
            continue;
        }
        if (kind == ControllerKind::Security && !has_security) {
            parsed[module].revision = securityRevision;
            continue;
        }
        if (!parse_backup_module(cJSON_GetObjectItemCaseSensitive(json, controller_id(kind)),
                                 revisions[module],
                                 parsed[module],
                                 error,
                                 kind))
            return SocketResult::InvalidInput;
    }
    if (!valid_heating_thermostats(parsed)) {
        error = "Отоплению можно назначить только местные термостаты в режиме нагрева";
        return SocketResult::Conflict;
    }
    if (item_count(parsed) > kSocketMaxItems || resource_conflict(parsed, true)) {
        error = "Конфликт назначений реле, входов или датчиков в резервной копии";
        return SocketResult::Conflict;
    }
    auto encoded = encode_record(parsed);
    if (encoded.empty() || encoded.size() > kMaxBlobBytes) {
        error = "Настройки превышают доступный объём памяти контроллеров";
        return SocketResult::InvalidInput;
    }
    record = std::move(encoded);
    return SocketResult::Ok;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param meteoRevision Target Meteo config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @return Typed result distinguishing malformed data from resource conflicts.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
ControllerResult controllers_backup_prepare(const cJSON* json,
                                            std::uint32_t socketRevision,
                                            std::uint32_t lightRevision,
                                            std::uint32_t meteoRevision,
                                            SettingsBytes& record,
                                            std::string& error)
{
    if (settings_json_fields(
            json, {"sockets", "lights", "meteo", "thermostats", "security", "tanks", "irrigation"})
        || settings_json_fields(json,
                                {"sockets", "lights", "meteo", "thermostats", "security", "tanks"})
        || settings_json_fields(json, {"sockets", "lights", "meteo", "thermostats"})
        || settings_json_fields(json, {"sockets", "lights", "meteo", "thermostats", "security"}))
        return controllers_backup_prepare(
            json, socketRevision, lightRevision, meteoRevision, 1, record, error);
    if (!settings_json_fields(json, {"sockets", "lights", "meteo"})) {
        error = "Неизвестный или отсутствующий контроллер в резервной копии";
        return SocketResult::InvalidInput;
    }
    Json extended(cJSON_Duplicate(json, true), cJSON_Delete);
    auto* thermostat = extended ? cJSON_AddObjectToObject(extended.get(), "thermostats") : nullptr;
    if (!thermostat || !cJSON_AddBoolToObject(thermostat, "enabled", false)
        || !cJSON_AddArrayToObject(thermostat, "items")) {
        error = "Недостаточно памяти";
        return SocketResult::StorageError;
    }
    return controllers_backup_prepare(
        extended.get(), socketRevision, lightRevision, meteoRevision, 1, record, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @return Typed result distinguishing malformed data from resource conflicts.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
ControllerResult controllers_backup_prepare(const cJSON* json,
                                            std::uint32_t socketRevision,
                                            std::uint32_t lightRevision,
                                            SettingsBytes& record,
                                            std::string& error)
{
    if (settings_json_fields(json, {"sockets", "lights", "meteo"})
        || settings_json_fields(json, {"sockets", "lights", "meteo", "thermostats"})
        || settings_json_fields(json, {"sockets", "lights", "meteo", "thermostats", "security"}))
        return controllers_backup_prepare(json, socketRevision, lightRevision, 1, record, error);
    if (!settings_json_fields(json, {"sockets", "lights"})) {
        error = "Неизвестный или отсутствующий контроллер в резервной копии";
        return SocketResult::InvalidInput;
    }
    Json extended(cJSON_Duplicate(json, true), cJSON_Delete);
    auto* meteo = extended ? cJSON_AddObjectToObject(extended.get(), "meteo") : nullptr;
    if (!meteo || !cJSON_AddBoolToObject(meteo, "enabled", false)
        || !cJSON_AddArrayToObject(meteo, "items")) {
        error = "Недостаточно памяти";
        return SocketResult::StorageError;
    }
    return controllers_backup_prepare(
        extended.get(), socketRevision, lightRevision, 1, record, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param meteoRevision Target Meteo config revision.
 * @param thermostatRevision Target Thermostats config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @param securityRevision Target Security configuration revision.
 * @param tankRevision Target tank configuration revision.
 * @param irrigationRevision Target irrigation configuration revision.
 * @param buttonsRevision Target Buttons configuration revision.
 * @param leaksRevision Target leak protection configuration revision.
 * @param heatingRevision Target heating configuration revision.
 * @param powerRevision Target power monitoring revision.
 * @return True on successful validation/encoding.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
bool controllers_backup_record(const cJSON* json,
                               std::uint32_t socketRevision,
                               std::uint32_t lightRevision,
                               std::uint32_t meteoRevision,
                               std::uint32_t thermostatRevision,
                               SettingsBytes& record,
                               std::string& error,
                               std::uint32_t securityRevision,
                               std::uint32_t tankRevision,
                               std::uint32_t irrigationRevision,
                               std::uint32_t buttonsRevision,
                               std::uint32_t leaksRevision,
                               std::uint32_t heatingRevision,
                               std::uint32_t powerRevision)
{
    return controllers_backup_prepare(json,
                                      socketRevision,
                                      lightRevision,
                                      meteoRevision,
                                      thermostatRevision,
                                      record,
                                      error,
                                      securityRevision,
                                      tankRevision,
                                      irrigationRevision,
                                      buttonsRevision,
                                      leaksRevision,
                                      heatingRevision,
                                      powerRevision)
           == SocketResult::Ok;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param meteoRevision Target Meteo config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @return True on successful validation/encoding.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
bool controllers_backup_record(const cJSON* json,
                               std::uint32_t socketRevision,
                               std::uint32_t lightRevision,
                               std::uint32_t meteoRevision,
                               SettingsBytes& record,
                               std::string& error)
{
    return controllers_backup_prepare(
               json, socketRevision, lightRevision, meteoRevision, record, error)
           == SocketResult::Ok;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate and encode controller backup JSON without live state or storage changes.
 * @param json Borrowed module-config JSON; not a runtime status snapshot.
 * @param socketRevision Target Sockets config revision.
 * @param lightRevision Target Lights config revision.
 * @param[out] record Encoded current-version Controllers section on success.
 * @param[out] error Failure diagnostic.
 * @return True on successful validation/encoding.
 * @details Pure structural codecs preserve valid dangling Meteo references as
 * fault-OFF configurations. New local assignments require a known source; qualified remote
 * references can be saved while offline. Missing modules in compatibility overloads are disabled
 * and empty with initial revision 1; unknown fields/modules are rejected.
 * @endcond
 */
bool controllers_backup_record(const cJSON* json,
                               std::uint32_t socketRevision,
                               std::uint32_t lightRevision,
                               SettingsBytes& record,
                               std::string& error)
{
    return controllers_backup_prepare(json, socketRevision, lightRevision, record, error)
           == SocketResult::Ok;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Decode module revisions without taking module locks, doing I/O or changing storage.
 * @param record Borrowed durable Controllers section.
 * @param[out] socketRevision Decoded Sockets config revision.
 * @param[out] lightRevision Decoded Lights config revision.
 * @param[out] meteoRevision Decoded Meteo config revision.
 * @param[out] thermostatRevision Decoded Thermostats config revision.
 * @param[out] error Failure diagnostic.
 * @param[out] securityRevision Optional Security revision destination; nullptr skips it.
 * @param[out] tankRevision Optional tank revision destination; nullptr skips it.
 * @param[out] irrigationRevision Optional irrigation revision destination; nullptr skips it.
 * @param[out] buttonsRevision Optional Buttons revision destination; nullptr skips it.
 * @param[out] leaksRevision Optional leak protection revision destination; nullptr skips it.
 * @param[out] heatingRevision Optional heating revision destination; nullptr skips it.
 * @param[out] powerRevision Optional power monitoring revision destination.
 * @return True for a valid record.
 * @details Missing modules in historical records have initial revision 1.
 * @endcond
 */
bool controllers_record_revisions(const SettingsBytes& record,
                                  std::uint32_t& socketRevision,
                                  std::uint32_t& lightRevision,
                                  std::uint32_t& meteoRevision,
                                  std::uint32_t& thermostatRevision,
                                  std::string& error,
                                  std::uint32_t* securityRevision,
                                  std::uint32_t* tankRevision,
                                  std::uint32_t* irrigationRevision,
                                  std::uint32_t* buttonsRevision,
                                  std::uint32_t* leaksRevision,
                                  std::uint32_t* heatingRevision,
                                  std::uint32_t* powerRevision)
{
    Configurations parsed;
    if (decode_record(record, parsed) != ESP_OK) {
        error = "Повреждены сохранённые контроллеры";
        return false;
    }
    socketRevision = parsed[0].revision;
    lightRevision = parsed[1].revision;
    meteoRevision = parsed[2].revision;
    thermostatRevision = parsed[3].revision;
    if (securityRevision)
        *securityRevision = parsed[4].revision;
    if (irrigationRevision)
        *irrigationRevision = parsed[6].revision;
    if (tankRevision)
        *tankRevision = parsed[5].revision;
    if (buttonsRevision)
        *buttonsRevision = parsed[index(ControllerKind::Buttons)].revision;
    if (leaksRevision)
        *leaksRevision = parsed[index(ControllerKind::Leaks)].revision;
    if (heatingRevision)
        *heatingRevision = parsed[index(ControllerKind::Heating)].revision;
    if (powerRevision)
        *powerRevision = parsed[index(ControllerKind::Power)].revision;
    return true;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Decode module revisions without taking module locks, doing I/O or changing storage.
 * @param record Borrowed durable Controllers section.
 * @param[out] socketRevision Decoded Sockets config revision.
 * @param[out] lightRevision Decoded Lights config revision.
 * @param[out] meteoRevision Decoded Meteo config revision.
 * @param[out] error Failure diagnostic.
 * @return True for a valid record.
 * @details Missing modules in historical records have initial revision 1.
 * @endcond
 */
bool controllers_record_revisions(const SettingsBytes& record,
                                  std::uint32_t& socketRevision,
                                  std::uint32_t& lightRevision,
                                  std::uint32_t& meteoRevision,
                                  std::string& error)
{
    std::uint32_t ignored;
    return controllers_record_revisions(
        record, socketRevision, lightRevision, meteoRevision, ignored, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Decode module revisions without taking module locks, doing I/O or changing storage.
 * @param record Borrowed durable Controllers section.
 * @param[out] socketRevision Decoded Sockets config revision.
 * @param[out] lightRevision Decoded Lights config revision.
 * @param[out] error Failure diagnostic.
 * @return True for a valid record.
 * @details Missing modules in historical records have initial revision 1.
 * @endcond
 */
bool controllers_record_revisions(const SettingsBytes& record,
                                  std::uint32_t& socketRevision,
                                  std::uint32_t& lightRevision,
                                  std::string& error)
{
    std::uint32_t ignored;
    return controllers_record_revisions(record, socketRevision, lightRevision, ignored, error);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Extract only the Sockets backup section from any supported controller record.
 * @param record Borrowed durable record.
 * @param[out] error Failure diagnostic.
 * @return Owned Sockets config JSON, or nullptr on failure.
 * @endcond
 */
cJSON* socket_backup_json(const SettingsBytes& record, std::string& error)
{
    Json combined(controllers_backup_json(record, error), cJSON_Delete);
    return combined ? cJSON_DetachItemFromObjectCaseSensitive(combined.get(), "sockets") : nullptr;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Encode legacy-style Sockets backup JSON with other modules disabled/empty.
 * @param json Borrowed Sockets config JSON.
 * @param revision Target Sockets config revision.
 * @param[out] record Encoded current-version Controllers section.
 * @param[out] error Failure diagnostic.
 * @return True on successful structural/resource validation and encoding.
 * @endcond
 */
bool socket_backup_record(const cJSON* json,
                          std::uint32_t revision,
                          SettingsBytes& record,
                          std::string& error)
{
    Configurations parsed = defaults();
    if (!parse_backup_module(json, revision, parsed[0], error))
        return false;
    if (resource_conflict(parsed, true)) {
        error = "Конфликт назначений реле или входов";
        return false;
    }
    record = encode_record(parsed);
    return !record.empty();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Decode only the Sockets revision without touching live state or storage.
 * @param record Borrowed controller record.
 * @param[out] revision Decoded revision.
 * @param[out] error Failure diagnostic.
 * @return True when the record is valid.
 * @endcond
 */
bool socket_record_revision(const SettingsBytes& record,
                            std::uint32_t& revision,
                            std::string& error)
{
    std::uint32_t ignored;
    return controllers_record_revisions(record, revision, ignored, error);
}
