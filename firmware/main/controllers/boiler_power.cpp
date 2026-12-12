/**
 * @file boiler_power.cpp
 * @brief Boiler power source reports and bounded remote interlock evidence.
 */
#include "controllers/boiler_power.h"
#include "controllers/controller_internal.h"
#include "config/settings_json.h"
#include "util/json_parse.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
constexpr std::int64_t kGrantMs = 3000;
constexpr std::int64_t kGrantUs = kGrantMs * 1000;
constexpr std::int64_t kCatalogueUs = 15'000'000;
constexpr std::size_t kMaxCatalogueLines = 96;

/** @brief Discovery metadata has a different lifetime from permission to restart. */
struct RemoteLine {
    std::string id, name, deviceName;
    PowerLineState state = PowerLineState::Unavailable;
    std::int64_t expiresAtUs = 0, catalogueUntilUs = 0;
    std::uint32_t sequence = 0;
    std::uint64_t generation = 0;
};

std::mutex power_mutex;
bool connected = false;
std::uint32_t sequence = 0;
std::uint64_t generation = 0;
std::int64_t requestAtUs = -1;
std::string preferred;
std::vector<RemoteLine> catalogue;

/**
 * @brief Locate a known remote line while the catalogue is locked.
 * @param id Qualified remote line ID.
 * @return Existing bounded catalogue slot, or nullptr.
 * @pre Hold power_mutex.
 */
RemoteLine* find_line(std::string_view id)
{
    const auto found = std::find_if(catalogue.begin(), catalogue.end(), [&](const auto& line) {
        return line.id == id;
    });
    return found == catalogue.end() ? nullptr : &*found;
}

/**
 * @brief Reuse a slot without evicting the configured source or live replies this round.
 * @param id Qualified remote line ID to update.
 * @return Existing or available catalogue slot, or nullptr at capacity.
 * @pre Hold power_mutex.
 */
RemoteLine* catalogue_slot(std::string_view id)
{
    if (auto* existing = find_line(id))
        return existing;
    if (catalogue.size() < kMaxCatalogueLines) {
        catalogue.emplace_back();
        return &catalogue.back();
    }
    RemoteLine* oldest = nullptr;
    for (auto& line : catalogue)
        if (line.sequence != sequence && line.id != preferred
            && (!oldest || line.catalogueUntilUs < oldest->catalogueUntilUs))
            oldest = &line;
    return oldest;
}
}  // namespace

/**
 * @brief Read short-lived remote power evidence without substituting catalogue metadata.
 * @param id Saved qualified line identifier.
 * @return State and resume fence valid only while MQTT remains live and the grant is fresh.
 */
PowerLineEvidence remote_power_evidence(std::string_view id)
{
    std::lock_guard lock(power_mutex);
    const auto* line = connected ? find_line(id) : nullptr;
    if (!line || esp_timer_get_time() >= line->expiresAtUs)
        return {};
    PowerLineEvidence evidence{line->state, line->expiresAtUs};
    evidence.remoteGeneration = line->generation;
    return evidence;
}

/**
 * @brief Check whether the hub has recently advertised a selectable remote source.
 * @param id Qualified identifier selected by the operator.
 * @return True while the metadata is visible, including rows with no current measurement.
 */
bool known_remote_power_line(std::string_view id)
{
    std::lock_guard lock(power_mutex);
    const auto* line = connected ? find_line(id) : nullptr;
    return line && esp_timer_get_time() < line->catalogueUntilUs;
}

/**
 * @brief Add bounded remote line names to the private Heating editor view.
 * @param object Existing Heating snapshot.
 * @return True when the catalogue was added, or false on allocation failure.
 */
bool add_remote_power_lines(cJSON* object)
{
    auto* items = cJSON_AddArrayToObject(object, "remotePowerLines");
    if (!items)
        return false;
    std::lock_guard lock(power_mutex);
    const auto now = esp_timer_get_time();
    for (const auto& line : catalogue) {
        if (now >= line.catalogueUntilUs)
            continue;
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "id", line.id.c_str())
            || !cJSON_AddStringToObject(row.get(), "name", line.name.c_str())
            || !cJSON_AddStringToObject(row.get(), "deviceName", line.deviceName.c_str())
            || !cJSON_AddItemToArray(items, row.get()))
            return false;
        row.release();
    }
    return true;
}

/**
 * @brief Serialize power-cut admission with grant revocation and MQTT connection changes.
 * @param source Qualified line granting permission.
 * @param expected_generation Token from the last successful revalidation.
 * @param relay Local contactor output.
 * @param expiresAtUs Absolute deadline of all local and remote evidence.
 * @param cutUs Bounded duration supervised independently by the I/O worker.
 * @return Confirmed pulse startup, expiry, revoked grant or hardware error.
 * @pre Hold controller_mutex. Hardware rechecks the deadline after taking its lock.
 */
esp_err_t pulse_remote_boiler_relay(std::string_view source,
                                    std::uint64_t expected_generation,
                                    std::string_view relay,
                                    std::int64_t expiresAtUs,
                                    std::int64_t cutUs)
{
    std::lock_guard lock(power_mutex);
    const auto* line = connected ? find_line(source) : nullptr;
    if (!line || line->state != PowerLineState::Present || line->generation != expected_generation
        || esp_timer_get_time() >= line->expiresAtUs)
        return ESP_ERR_INVALID_STATE;
    return hardware_io_pulse_relay(relay, std::min(expiresAtUs, line->expiresAtUs), cutUs);
}
}  // namespace fcplcn::controllers::detail

using namespace fcplcn::controllers::detail;

/**
 * @brief Cancel the challenge and all cached evidence on a connection change.
 * @param ready Whether the subscription can receive new replies.
 */
void boiler_power_connection(bool ready)
{
    std::lock_guard lock(power_mutex);
    connected = ready;
    requestAtUs = -1;
    preferred.clear();
    catalogue.clear();
}

/**
 * @brief Start one bounded request window and prioritize the saved remote selection.
 * @param bootId Identity of the requesting PLC boot.
 * @param nowUs Monotonic time at request preparation.
 * @return Owned JSON request, or nullptr if unavailable.
 */
cJSON* boiler_power_request(std::string_view bootId, std::int64_t nowUs)
{
    std::string source;
    {
        std::lock_guard lock(controller_mutex);
        const auto& guard = configurations[index(ControllerKind::Heating)].heating.boilerProtection;
        if (remote_item_id(guard.powerLineId))
            source = guard.powerLineId;
    }
    std::lock_guard lock(power_mutex);
    if (!connected || nowUs < 0 || nowUs > INT64_MAX - kCatalogueUs || sequence == UINT32_MAX)
        return nullptr;
    const std::string boot(bootId);
    Json request(cJSON_CreateObject(), cJSON_Delete);
    if (!request || !cJSON_AddStringToObject(request.get(), "bootId", boot.c_str())
        || !cJSON_AddNumberToObject(request.get(), "sequence", sequence + 1))
        return nullptr;
    auto* priorities = cJSON_AddArrayToObject(request.get(), "sources");
    if (!priorities)
        return nullptr;
    if (!source.empty()) {
        Json value(cJSON_CreateString(source.c_str()), cJSON_Delete);
        if (!value || !cJSON_AddItemToArray(priorities, value.get()))
            return nullptr;
        value.release();
    }
    ++sequence;
    requestAtUs = nowUs;
    preferred = std::move(source);
    catalogue.erase(std::remove_if(catalogue.begin(),
                                   catalogue.end(),
                                   [&](const auto& line) {
                                       return nowUs >= line.catalogueUntilUs;
                                   }),
                    catalogue.end());
    return request.release();
}

/**
 * @brief Publish physical power state with a short, sample-age-adjusted grant.
 * @param bootId Identity of the source PLC boot.
 * @return Owned report, or nullptr on allocation failure.
 */
cJSON* boiler_power_source(std::string_view bootId)
{
    std::lock_guard lock(controller_mutex);
    const std::string boot(bootId);
    Json report(cJSON_CreateObject(), cJSON_Delete);
    if (!report || !cJSON_AddStringToObject(report.get(), "bootId", boot.c_str())
        || !cJSON_AddNumberToObject(report.get(), "uptimeMs", esp_timer_get_time() / 1000))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(report.get(), "items");
    if (!items)
        return nullptr;
    for (const auto& line : configurations[index(ControllerKind::Power)].items) {
        const auto evidence = power_line_evidence_locked(line.id);
        const auto remaining = evidence.expiresAtUs - esp_timer_get_time();
        const bool available = evidence.state != PowerLineState::Unavailable && remaining > 0;
        const auto valid_ms =
            available ? std::min(kGrantUs, kGrantUs - kPowerInputFreshnessUs + remaining) / 1000
                      : 0;
        Json row(cJSON_CreateObject(), cJSON_Delete);
        if (!row || !cJSON_AddStringToObject(row.get(), "id", line.id.c_str())
            || !cJSON_AddStringToObject(row.get(), "name", line.name.c_str())
            || !(available ? cJSON_AddBoolToObject(
                                 row.get(), "power", evidence.state == PowerLineState::Present)
                           : cJSON_AddNullToObject(row.get(), "power"))
            || !cJSON_AddNumberToObject(row.get(), "validForMs", valid_ms)
            || !cJSON_AddItemToArray(items, row.get()))
            return nullptr;
        row.release();
    }
    return report.release();
}

/**
 * @brief Update one remote row without letting late or replayed replies resurrect a grant.
 * @param payload Complete bounded JSON response bytes.
 * @param retained Whether the broker marked the packet as retained.
 * @param ownId Local PLC identity, excluded as a remote source.
 * @param bootId Expected identity of the requesting PLC boot.
 * @param nowUs Monotonic time of packet reception.
 * @return True when one catalogue row was accepted.
 */
bool boiler_power_receive(std::string_view payload,
                          bool retained,
                          std::string_view ownId,
                          std::string_view bootId,
                          std::int64_t nowUs)
{
    if (retained || payload.empty() || payload.size() > kBoilerPowerReplyMaxBytes
        || !supported_json_text(payload))
        return false;
    const std::string text(payload);
    Json response(parse_json(text.c_str(), text.size() + 1, nullptr, true), cJSON_Delete);
    if (!settings_json_fields(
            response.get(),
            {"bootId", "sequence", "source", "sourceName", "id", "name", "power", "validForMs"}))
        return false;
    const auto* boot =
        cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(response.get(), "bootId"));
    const auto* challenge = cJSON_GetObjectItemCaseSensitive(response.get(), "sequence");
    const auto* power = cJSON_GetObjectItemCaseSensitive(response.get(), "power");
    const auto* validity = cJSON_GetObjectItemCaseSensitive(response.get(), "validForMs");
    std::string source, id, name, device_name;
    const bool observed = cJSON_IsBool(power);
    if (!boot || bootId != boot || !cJSON_IsNumber(challenge) || (!observed && !cJSON_IsNull(power))
        || !cJSON_IsNumber(validity) || !std::isfinite(validity->valuedouble)
        || std::floor(validity->valuedouble) != validity->valuedouble
        || (observed ? validity->valuedouble < 1 || validity->valuedouble > kGrantMs
                     : validity->valuedouble != 0)
        || !text_field(response.get(), "source", source, kRemoteDeviceIdBytes) || source == ownId
        || !remote_device_id(source) || !text_field(response.get(), "id", id, kSocketMaxIdBytes)
        || !valid_id(id) || !text_field(response.get(), "name", name, kSocketMaxNameBytes)
        || !valid_name(name)
        || !text_field(response.get(), "sourceName", device_name, kSocketMaxNameBytes)
        || !valid_name(device_name))
        return false;
    id = source + '/' + id;
    std::lock_guard lock(power_mutex);
    if (!connected || requestAtUs < 0 || nowUs < requestAtUs || nowUs - requestAtUs >= kGrantUs
        || challenge->valuedouble != sequence)
        return false;
    auto* line = catalogue_slot(id);
    if (!line || (line->id == id && line->sequence == sequence))
        return false;
    const auto expires = requestAtUs + static_cast<std::int64_t>(validity->valuedouble) * 1000;
    const auto state = !observed || nowUs >= expires ? PowerLineState::Unavailable
                       : cJSON_IsTrue(power)         ? PowerLineState::Present
                                                     : PowerLineState::Off;
    const auto epoch = line->id == id && state == line->state && nowUs < line->expiresAtUs
                           ? line->generation
                           : ++generation;
    *line = {std::move(id),
             std::move(name),
             std::move(device_name),
             state,
             expires,
             requestAtUs + kCatalogueUs,
             sequence,
             epoch};
    return true;
}

/** @endcond */
