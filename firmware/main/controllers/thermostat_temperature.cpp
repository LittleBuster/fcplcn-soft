/**
 * @file thermostat_temperature.cpp
 * @brief Expiring temperature observations relayed by the local hub.
 */
#include "controllers/thermostat_temperature.h"
#include "util/json_parse.h"
#include "controllers/controller_internal.h"

namespace fcplcn::controllers::detail {
namespace {
constexpr std::size_t kMaxCatalogueSensors = 96;
constexpr std::int64_t kTemperatureGrantMs = 3'000;
constexpr std::int64_t kCatalogueGraceUs = 15'000'000;

struct RemoteSensor {
    std::string id, name, deviceName;
    double temperature = 0.0;
    bool available = false;
    std::int64_t expiresUs = 0;
    std::uint32_t sequence = 0;
    std::uint64_t generation = 0;
};

std::mutex temperature_mutex;
bool connected = false;
std::uint32_t request_sequence = 0;
std::int64_t request_at = -1;
std::uint64_t observation_generation = 0;
std::vector<std::string> requested_sources;
std::vector<RemoteSensor> catalogue;

/**
 * @brief Check the supported interval for remote thermostat measurements.
 * @param[in] value Candidate temperature in degrees Celsius.
 * @return True for a finite value between -55 and 125 inclusive.
 */
bool valid_temperature(double value)
{
    return std::isfinite(value) && value >= -55 && value <= 125;
}

/**
 * @brief Check whether an observation still authorizes using the measurement.
 * @param[in] sensor Sensor entry with its latest observation and expiry.
 * @param[in] now Current monotonic uptime in microseconds.
 * @return True while connected and the available observation has not expired.
 * @pre Hold temperature_mutex.
 */
bool is_fresh(const RemoteSensor& sensor, std::int64_t now)
{
    return connected && sensor.available && now < sensor.expiresUs;
}

/**
 * @brief Look up a remote sensor in the current catalogue.
 * @param[in] id Qualified device/item identifier.
 * @return Iterator to the matching row or the end of the catalogue.
 * @pre Hold temperature_mutex. The iterator is borrowed from the current catalogue.
 */
auto find_sensor(std::string_view id)
{
    return std::find_if(catalogue.begin(), catalogue.end(), [id](const auto& row) {
        return row.id == id;
    });
}

/**
 * @brief Find or reserve space for a remote sensor observation.
 * @param[in] id Qualified device/item identifier.
 * @return Borrowed existing, new or reusable row, or nullptr if all slots are protected.
 * @pre Hold temperature_mutex.
 * @note Reuse the oldest row outside the current request and the requested source list.
 */
RemoteSensor* catalogue_slot(std::string_view id)
{
    const auto current = find_sensor(id);
    if (current != catalogue.end())
        return &*current;
    if (catalogue.size() < kMaxCatalogueSensors) {
        catalogue.emplace_back();
        return &catalogue.back();
    }
    auto oldest = catalogue.end();
    for (auto it = catalogue.begin(); it != catalogue.end(); ++it) {
        if (it->sequence == request_sequence
            || std::find(requested_sources.begin(), requested_sources.end(), it->id)
                   != requested_sources.end())
            continue;
        if (oldest == catalogue.end() || it->sequence < oldest->sequence)
            oldest = it;
    }
    return oldest == catalogue.end() ? nullptr : &*oldest;
}
}  // namespace

/**
 * @brief Copy the current measurement and its authorization for a remote thermostat source.
 * @param[in] id Qualified device/item identifier.
 * @return Owned sample with the observation deadline and sequence when fresh, or an
 * unavailable sample with a diagnostic.
 */
TemperatureSample remote_temperature_sample(std::string_view id)
{
    TemperatureSample result;
    result.signature = id;
    std::lock_guard<std::mutex> lock(temperature_mutex);
    const auto row = find_sensor(id);
    if (row != catalogue.end()) {
        result.name = row->deviceName + " · " + row->name;
        result.signature += ':' + std::to_string(row->generation);
        if (is_fresh(*row, esp_timer_get_time())) {
            result.available = true;
            result.value = row->temperature;
            result.expiresAtUs = row->expiresUs;
            result.remoteSequence = row->sequence;
            return result;
        }
    }
    result.error = "Нет свежей температуры с другого PLC";
    return result;
}

/**
 * @brief Energize a thermostat, pump or boiler only while its temperature permit is current.
 * @param[in] relayId Logical identifier of the relay to energize.
 * @param[in] expiresAtUs Earliest expiry of the temperature and supporting relay observations.
 * @param[in] relayGeneration Expected output hardware epoch.
 * @param[in] temperature Source and remote response sequence used for the ON decision.
 * @param[in] requiredOn Optional prerequisite valve and pump feedback.
 * @param[in] count Number of prerequisite relays.
 * @return ESP_OK after a successful relay write, ESP_ERR_TIMEOUT for an invalidated or expired
 * observation, or the hardware error.
 * @pre Hold controller_mutex. For remote sources acquire temperature_mutex before the hardware
 * lock, and retain it through the write. MQTT invalidation never acquires the controller lock.
 */
esp_err_t set_temperature_relay(std::string_view relayId,
                                std::int64_t expiresAtUs,
                                std::uint32_t relayGeneration,
                                TemperatureGuard temperature,
                                const HardwareRelayGuard* requiredOn,
                                std::size_t count)
{
    std::unique_lock lock(temperature_mutex, std::defer_lock);
    if (temperature.remoteSequence) {
        lock.lock();
        const auto row = find_sensor(temperature.sourceId);
        if (row == catalogue.end() || row->sequence != temperature.remoteSequence
            || !is_fresh(*row, esp_timer_get_time()))
            return ESP_ERR_TIMEOUT;
        expiresAtUs = std::min(expiresAtUs, row->expiresUs);
    }
    if (count)
        return hardware_io_set_relay_interlocked(
            relayId, expiresAtUs, relayGeneration, requiredOn, count);
    return hardware_io_set_relay_guarded(relayId, expiresAtUs, relayGeneration);
}

/**
 * @brief Append remote sensor discovery and current measurements to a thermostat snapshot.
 * @param[in,out] root Caller-owned JSON object receiving the remoteMeteo array.
 * @return True when the catalogue was appended, or false on allocation failure.
 * @note Rows within the catalogue grace period can remain visible with null temperature.
 */
bool add_remote_meteo(cJSON* root)
{
    auto* rows = cJSON_AddArrayToObject(root, "remoteMeteo");
    if (!rows)
        return false;
    std::lock_guard<std::mutex> lock(temperature_mutex);
    const auto now = esp_timer_get_time();
    for (const auto& sensor : catalogue) {
        if (now - sensor.expiresUs >= kCatalogueGraceUs)
            continue;
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "id", sensor.id.c_str())
            || !cJSON_AddStringToObject(row.get(), "name", sensor.name.c_str())
            || !cJSON_AddStringToObject(row.get(), "deviceName", sensor.deviceName.c_str())
            || !(is_fresh(sensor, now)
                     ? cJSON_AddNumberToObject(row.get(), "temperatureC", sensor.temperature)
                     : cJSON_AddNullToObject(row.get(), "temperatureC"))
            || !cJSON_AddItemToArray(rows, row.get()))
            return false;
        row.release();
    }
    return true;
}
}  // namespace fcplcn::controllers::detail

using namespace fcplcn::controllers::detail;

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Invalidate remote temperature observations on a local MQTT connection change.
 * @param[in] ready Whether the local MQTT connection is ready.
 * @note A new connection requires a fresh request while sequence numbers survive reconnects.
 * @endcond
 */
void thermostat_temperature_connection(bool ready)
{
    std::lock_guard<std::mutex> lock(temperature_mutex);
    connected = ready;
    request_at = -1;
    catalogue.clear();
    requested_sources.clear();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Prepare a fresh temperature challenge and prioritize bound remote sources.
 * @param[in] bootId Identity of the requesting PLC boot.
 * @param[in] nowUs Request preparation time on the monotonic uptime clock, in microseconds.
 * @return Owned JSON request for publication, or nullptr when no request can be issued.
 * @note Release controller_mutex after gathering bindings and before locking temperature_mutex.
 * @endcond
 */
cJSON* thermostat_temperature_request(std::string_view bootId, std::int64_t nowUs)
{
    std::vector<std::string> sources;
    {
        std::lock_guard<std::mutex> lock(controller_mutex);
        for (const auto& rule : configurations[index(ControllerKind::Thermostats)].items)
            if (remote_item_id(rule.meteoId)
                && std::find(sources.begin(), sources.end(), rule.meteoId) == sources.end())
                sources.push_back(rule.meteoId);
    }
    std::lock_guard<std::mutex> lock(temperature_mutex);
    if (!connected || nowUs < 0 || nowUs > INT64_MAX - kTemperatureGrantMs * 1'000
        || request_sequence == UINT32_MAX)
        return nullptr;
    const std::string boot(bootId);
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddStringToObject(root.get(), "bootId", boot.c_str())
        || !cJSON_AddNumberToObject(root.get(), "sequence", request_sequence + 1))
        return nullptr;
    if (!sources.empty()) {
        auto* priority = cJSON_AddArrayToObject(root.get(), "sources");
        if (!priority)
            return nullptr;
        for (const auto& source : sources) {
            Json row(cJSON_CreateString(source.c_str()), cJSON_Delete);
            if (!row || !cJSON_AddItemToArray(priority, row.get()))
                return nullptr;
            row.release();
        }
    }
    ++request_sequence;
    request_at = nowUs;
    requested_sources = std::move(sources);
    catalogue.erase(std::remove_if(catalogue.begin(),
                                   catalogue.end(),
                                   [&](const auto& sensor) {
                                       return nowUs - sensor.expiresUs >= kCatalogueGraceUs;
                                   }),
                    catalogue.end());
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Build the local temperature observations available for remote regulation.
 * @param[in] bootId Identity of the PLC boot supplying the readings.
 * @return Owned JSON snapshot, or nullptr if allocation fails.
 * @note Report stale, cached or otherwise unusable readings as null with zero validity.
 * @endcond
 */
cJSON* thermostat_temperature_source(std::string_view bootId)
{
    std::lock_guard<std::mutex> lock(controller_mutex);
    const std::string boot(bootId);
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddStringToObject(root.get(), "bootId", boot.c_str())
        || !cJSON_AddNumberToObject(root.get(), "uptimeMs", esp_timer_get_time() / 1'000))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    if (!items)
        return nullptr;
    for (const auto& meteo : configurations[index(ControllerKind::Meteo)].items) {
        const auto sample = temperature_sample(meteo.id);
        const auto remaining = (sample.expiresAtUs - esp_timer_get_time()) / 1'000;
        // A failed acquisition must no longer authorize remote regulation. The optional
        // cached fallback stays local to the PLC that owns the physical sensor.
        const bool available = initialized && worker_error == ESP_OK && sample.available
                               && !sample.cached && remaining > 0
                               && valid_temperature(sample.value);
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "id", meteo.id.c_str())
            || !cJSON_AddStringToObject(row.get(), "name", meteo.name.c_str())
            || !(available ? cJSON_AddNumberToObject(row.get(), "temperatureC", sample.value)
                           : cJSON_AddNullToObject(row.get(), "temperatureC"))
            || !cJSON_AddNumberToObject(
                row.get(), "validForMs", available ? std::min(remaining, kMeteoStaleMs) : 0)
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Accept one temperature response matching the current boot and request.
 * @param[in] payload Borrowed bounded JSON response bytes.
 * @param[in] retained Whether the MQTT broker marked the message as retained.
 * @param[in] ownId Identifier of the local PLC, excluded as a remote source.
 * @param[in] bootId Expected identity of the requesting PLC boot.
 * @param[in] nowUs Current monotonic uptime in microseconds on the requesting PLC.
 * @return True when a catalogue row was updated for this request.
 * @note Measure validity from request preparation, including time spent in transit.
 * @endcond
 */
bool thermostat_temperature_receive(std::string_view payload,
                                    bool retained,
                                    std::string_view ownId,
                                    std::string_view bootId,
                                    std::int64_t nowUs)
{
    if (retained || payload.empty() || payload.size() > kThermostatTemperatureReplyMaxBytes
        || !supported_json_text(payload))
        return false;
    const std::string text(payload);
    Json root(parse_json(text.c_str(), text.size() + 1, nullptr, true), cJSON_Delete);
    if (!root
        || !settings_json_fields(root.get(),
                                 {"bootId",
                                  "sequence",
                                  "source",
                                  "sourceName",
                                  "id",
                                  "name",
                                  "temperatureC",
                                  "validForMs"}))
        return false;
    const auto* boot = cJSON_GetObjectItemCaseSensitive(root.get(), "bootId");
    const auto* sequence = cJSON_GetObjectItemCaseSensitive(root.get(), "sequence");
    const auto* temperature = cJSON_GetObjectItemCaseSensitive(root.get(), "temperatureC");
    const auto* duration = cJSON_GetObjectItemCaseSensitive(root.get(), "validForMs");
    std::string source, id, name, source_name;
    const bool available =
        cJSON_IsNumber(temperature) && valid_temperature(temperature->valuedouble);
    if (!cJSON_IsString(boot) || bootId != boot->valuestring || !cJSON_IsNumber(sequence)
        || (!available && !cJSON_IsNull(temperature)) || !cJSON_IsNumber(duration)
        || !std::isfinite(duration->valuedouble)
        || std::floor(duration->valuedouble) != duration->valuedouble
        || (available ? duration->valuedouble < 1 || duration->valuedouble > kTemperatureGrantMs
                      : duration->valuedouble != 0)
        || !text_field(root.get(), "source", source, kRemoteDeviceIdBytes) || source == ownId
        || !remote_device_id(source) || !text_field(root.get(), "id", id, kSocketMaxIdBytes)
        || !valid_id(id) || !text_field(root.get(), "name", name, kSocketMaxNameBytes)
        || !valid_name(name)
        || !text_field(root.get(), "sourceName", source_name, kSocketMaxNameBytes)
        || !valid_name(source_name))
        return false;
    id = source + '/' + id;
    std::lock_guard<std::mutex> lock(temperature_mutex);
    const auto validity_ms =
        available ? static_cast<std::int64_t>(duration->valuedouble) : kTemperatureGrantMs;
    if (!connected || request_at < 0 || nowUs < request_at
        || nowUs - request_at >= validity_ms * 1'000 || sequence->valuedouble != request_sequence)
        return false;
    auto* row = catalogue_slot(id);
    if (!row || (row->id == id && row->sequence == request_sequence))
        return false;
    const auto generation = row->id == id && available && is_fresh(*row, nowUs)
                                ? row->generation
                                : ++observation_generation;
    *row = RemoteSensor{std::move(id),
                        std::move(name),
                        std::move(source_name),
                        available ? temperature->valuedouble : 0,
                        available,
                        request_at + validity_ms * 1'000,
                        request_sequence,
                        generation};
    return true;
}
