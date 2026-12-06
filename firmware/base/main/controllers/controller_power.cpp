/**
 * @file controller_power.cpp
 * @brief One- and three-phase power monitoring from isolated local dry contacts.
 * @details Open contacts show a live outage immediately. A separate per-phase
 * confirmation requires sustained fresh open observations before notifying.
 */
#include "controllers/controller_internal.h"
#include "config/settings_json.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
namespace {
constexpr std::int64_t kOutageConfirmationUs = 3'000'000;
constexpr std::size_t kMaxPhases = 3;

/** @brief Debounce evidence for one phase; never persisted. */
struct PhaseRuntime {
    std::int64_t openSinceUs = -1;
    std::int64_t sampleAtUs = -1;
    std::int64_t observedAtUs = -1;
    std::uint32_t generation = 0;
};

/** @brief One phase observation, normalized using the board profile. */
struct PhaseObservation {
    std::optional<bool> present;
    std::int64_t sampleAtUs = -1;
    std::uint32_t generation = 0;
};

/** @brief Same-clock snapshot covering all configured contacts in one line. */
struct LineObservation {
    std::array<PhaseObservation, kMaxPhases> phases{};
    std::int64_t nowUs = 0;
};

std::array<std::array<PhaseRuntime, kMaxPhases>, kSocketMaxItems> power_runtime{};

/**
 * @brief Read the current inputs without taking a new hardware sample or issuing any writes.
 * @param item Configured power line and its ordered phase bindings.
 * @param available Whether the owning configuration can observe its local board.
 * @return Per-phase cached observations evaluated at one common monotonic time.
 * @pre Hold controller_mutex.
 */
LineObservation read_line(const Item& item, bool available)
{
    LineObservation line;
    std::array<HardwareIoChannelState, kMaxPhases> inputs{};
    if (available)
        for (std::size_t phase = 0; phase < item.levelInputs.size(); ++phase) {
            const auto& id = item.levelInputs[phase];
            if (claim_count(configurations, ResourceKind::Input, id) == 1
                && hardware_io_read_input(id, inputs[phase]) != ESP_OK)
                inputs[phase] = {};
        }
    line.nowUs = esp_timer_get_time();
    for (std::size_t phase = 0; phase < item.levelInputs.size(); ++phase) {
        const auto& input = inputs[phase];
        if (input.valid && input.fresh && input.updatedAtUs >= 0 && input.updatedAtUs <= line.nowUs
            && line.nowUs - input.updatedAtUs < kPowerInputFreshnessUs)
            line.phases[phase] = {
                input_contact_closed(item.levelInputs[phase], input.value),
                input.updatedAtUs,
                input.generation,
            };
    }
    return line;
}

/**
 * @brief Check whether live feedback still belongs to the confirmed outage evidence.
 * @param runtime Latest recorded debounce evidence.
 * @param observation Current phase observation.
 * @param now Current monotonic time.
 * @return True only for the same fresh, continuous open-contact interval.
 */
bool continues_open(const PhaseRuntime& runtime,
                    const PhaseObservation& observation,
                    std::int64_t now)
{
    return runtime.openSinceUs >= 0 && observation.present == false
           && runtime.generation == observation.generation
           && observation.sampleAtUs >= runtime.sampleAtUs
           && observation.sampleAtUs - runtime.sampleAtUs < kPowerInputFreshnessUs
           && now - runtime.observedAtUs < kPowerInputFreshnessUs;
}

/**
 * @brief Append an owned JSON value and retain ownership on allocation or append failure.
 * @param array Destination JSON array.
 * @param value Newly created value, or nullptr on allocation failure.
 * @return True when the array owns the value.
 */
bool append_value(cJSON* array, cJSON* value)
{
    Json owned(value, cJSON_Delete);
    if (!owned || !cJSON_AddItemToArray(array, owned.get()))
        return false;
    owned.release();
    return true;
}
}  // namespace

/**
 * @brief Confirm all phases of an enabled local line without using notification debounce.
 * @param id Saved line identifier.
 * @return Immediate line state and, when all contacts are closed, their earliest expiry/epochs.
 * @pre Hold controller_mutex.
 */
PowerLineEvidence power_line_evidence_locked(std::string_view id)
{
    const auto& config = configurations[index(ControllerKind::Power)];
    if (!config.enabled || config.boardId != board_profile_active().id
        || settings_restore_pending())
        return {};
    const auto line = std::find_if(config.items.begin(), config.items.end(), [&](const auto& item) {
        return item.id == id;
    });
    if (line == config.items.end())
        return {};
    const auto observations = read_line(*line, true);
    PowerLineEvidence evidence{
        PowerLineState::Present, observations.nowUs + kPowerInputFreshnessUs, config.revision};
    for (std::size_t phase = 0; phase < line->levelInputs.size(); ++phase) {
        const auto& observed = observations.phases[phase];
        if (observed.present == false)
            return {
                PowerLineState::Off, observed.sampleAtUs + kPowerInputFreshnessUs, config.revision};
        if (!observed.present)
            evidence.state = PowerLineState::Unavailable;
        else {
            evidence.expiresAtUs =
                std::min(evidence.expiresAtUs, observed.sampleAtUs + kPowerInputFreshnessUs);
            evidence.generations[phase] = observed.generation;
        }
    }
    return evidence;
}

/**
 * @brief Parse one strict power line with a matching one- or three-phase input list.
 * @param json Borrowed configuration object.
 * @param[out] item Module row receiving decoded settings.
 * @return True for a structurally valid line; ownership and actual profile checked later.
 */
bool parse_power_item(const cJSON* json, Item& item)
{
    const auto* count = cJSON_GetObjectItemCaseSensitive(json, "phaseCount");
    const auto* inputs = cJSON_GetObjectItemCaseSensitive(json, "inputIds");
    const auto* notify = cJSON_GetObjectItemCaseSensitive(json, "notify");
    if (!settings_json_fields(json, {"id", "name", "phaseCount", "inputIds", "notify"})
        || !text_field(json, "id", item.id, kSocketMaxIdBytes)
        || !text_field(json, "name", item.name, kSocketMaxNameBytes) || !cJSON_IsNumber(count)
        || (count->valuedouble != 1 && count->valuedouble != 3) || !cJSON_IsArray(inputs)
        || cJSON_GetArraySize(inputs) != count->valueint || !cJSON_IsBool(notify))
        return false;
    const cJSON* value;
    cJSON_ArrayForEach(value, inputs)
    {
        const auto* id = cJSON_GetStringValue(value);
        if (!id || std::char_traits<char>::length(id) > 32)
            return false;
        item.levelInputs.emplace_back(id);
    }
    item.powerNotify = cJSON_IsTrue(notify);
    return true;
}

/**
 * @brief Add only persistable phase assignments and notification preference to a row.
 * @param object Row JSON object with its previously inserted ID and name.
 * @param item Borrowed validated power line.
 * @return True when all fields are serialized.
 */
bool add_power_item_settings(cJSON* object, const Item& item)
{
    auto* inputs = cJSON_AddArrayToObject(object, "inputIds");
    if (!inputs || !cJSON_AddNumberToObject(object, "phaseCount", item.levelInputs.size())
        || !cJSON_AddBoolToObject(object, "notify", item.powerNotify))
        return false;
    for (const auto& id : item.levelInputs)
        if (!append_value(inputs, cJSON_CreateString(id.c_str())))
            return false;
    return true;
}

/**
 * @brief Revoke all pending and confirmed evidence after a config switch or boot.
 * @pre Hold controller_mutex.
 */
void power_reset_locked()
{
    for (auto& line : power_runtime)
        line.fill(PhaseRuntime{});
}

/**
 * @brief Observe each phase independently and maintain continuous open-contact evidence.
 * @pre Hold controller_mutex; no external callbacks, settings writes or actuator writes.
 */
void power_step_locked()
{
    const auto& config = configurations[index(ControllerKind::Power)];
    if (!config.enabled || config.boardId != board_profile_active().id
        || settings_restore_pending())
        return;
    for (std::size_t row = 0; row < config.items.size(); ++row) {
        const auto& item = config.items[row];
        const auto line = read_line(item, true);
        for (std::size_t phase = 0; phase < item.levelInputs.size(); ++phase) {
            auto& runtime = power_runtime[row][phase];
            const auto& observation = line.phases[phase];
            if (observation.present != false) {
                runtime = {};
                continue;
            }
            if (!continues_open(runtime, observation, line.nowUs))
                runtime.openSinceUs = line.nowUs;
            runtime.sampleAtUs = observation.sampleAtUs;
            runtime.observedAtUs = line.nowUs;
            runtime.generation = observation.generation;
        }
    }
}

/**
 * @brief Report current phases separately from delayed, continuously verified outage alarms.
 * @param include_catalogue Include existing local input IDs for configuration forms.
 * @return Owned status object, or nullptr on allocation failure.
 * @pre Hold controller_mutex. Reading the snapshot never advances debounce evidence.
 */
cJSON* power_status_locked(bool include_catalogue)
{
    const auto& config = configurations[index(ControllerKind::Power)];
    const auto& board = board_profile_active();
    const bool available =
        config.enabled && board.id == config.boardId && !settings_restore_pending();
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled)
        || !cJSON_AddBoolToObject(root.get(), "supported", board.inputCount > 0))
        return nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    if (!items)
        return nullptr;
    for (std::size_t row = 0; row < config.items.size(); ++row) {
        const auto& item = config.items[row];
        const auto line = read_line(item, available);
        Json object(cJSON_CreateObject(), cJSON_Delete);
        if (!object || !cJSON_AddStringToObject(object.get(), "id", item.id.c_str())
            || !cJSON_AddStringToObject(object.get(), "name", item.name.c_str())
            || !add_power_item_settings(object.get(), item))
            return nullptr;
        auto* phases = cJSON_AddArrayToObject(object.get(), "phasePresent");
        auto* alarms = cJSON_AddArrayToObject(object.get(), "phaseAlarms");
        if (!phases || !alarms)
            return nullptr;
        bool missing = false, unknown = false;
        for (std::size_t phase = 0; phase < item.levelInputs.size(); ++phase) {
            const auto& observation = line.phases[phase];
            const auto& runtime = power_runtime[row][phase];
            const bool confirmed =
                continues_open(runtime, observation, line.nowUs)
                && runtime.sampleAtUs - runtime.openSinceUs >= kOutageConfirmationUs;
            missing |= observation.present == false;
            unknown |= !observation.present.has_value();
            if (!append_value(phases,
                              observation.present ? cJSON_CreateBool(*observation.present)
                                                  : cJSON_CreateNull())
                || !append_value(
                    alarms, observation.present ? cJSON_CreateBool(confirmed) : cJSON_CreateNull()))
                return nullptr;
        }
        const char* status = !config.enabled ? "disabled"
                             : missing       ? "outage"
                             : unknown       ? "unknown"
                                             : "online";
        if (!cJSON_AddStringToObject(object.get(), "status", status)
            || !cJSON_AddItemToArray(items, object.get()))
            return nullptr;
        object.release();
    }
    if (include_catalogue) {
        auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
        auto* inputs = ports ? cJSON_AddArrayToObject(ports, "inputs") : nullptr;
        if (!inputs)
            return nullptr;
        for (std::size_t index = 0; index < board.inputCount; ++index)
            if (!append_value(inputs, cJSON_CreateString(board.inputs[index].name)))
                return nullptr;
    }
    return root.release();
}

/**
 * @brief Validate and persist an atomic revision-checked replacement of the monitored lines.
 * @param request Borrowed exact settings document.
 * @param[out] error Validation or commit diagnostic.
 * @param[in,out] lock Shared controller lock, temporarily released by the settings writer.
 * @return Validation, conflict, storage failure or confirmed settings.
 * @pre Hold controller_mutex and the outer mutation guard.
 */
ControllerResult
update_power_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock)
{
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(request, "enabled");
    const auto* items = cJSON_GetObjectItemCaseSensitive(request, "items");
    std::uint32_t revision = 0;
    if (!settings_json_fields(request, {"baseRevision", "enabled", "items"})
        || !settings_json_optional_revision(request, revision) || revision == 0
        || !cJSON_IsBool(enabled) || !cJSON_IsArray(items)
        || cJSON_GetArraySize(items) > static_cast<int>(kSocketMaxItems)) {
        error = "Укажите baseRevision, enabled и не более 16 линий питания";
        return ControllerResult::InvalidInput;
    }
    const auto module = index(ControllerKind::Power);
    const auto& existing = configurations[module];
    if (revision != existing.revision) {
        error = "Настройки мониторинга питания изменились. Обновите страницу";
        return ControllerResult::Conflict;
    }
    auto next = configurations;
    auto& candidate = next[module];
    candidate = Configuration{};
    candidate.revision = revision;
    candidate.enabled = cJSON_IsTrue(enabled);
    candidate.boardId = board_profile_active().id;
    const cJSON* entry;
    cJSON_ArrayForEach(entry, items)
    {
        Item item;
        if (!parse_power_item(entry, item)) {
            error = "Проверьте поля и количество фаз линии питания";
            return ControllerResult::InvalidInput;
        }
        candidate.items.push_back(std::move(item));
    }
    if (!valid_configuration(candidate, true, ControllerKind::Power)) {
        error = "Назначьте отдельный доступный цифровой вход каждой фазе";
        return ControllerResult::InvalidInput;
    }
    if (resource_conflict(next, true)) {
        error = "Вход уже назначен другому элементу автоматики";
        return ControllerResult::Conflict;
    }
    if (!same_configuration(existing, candidate)) {
        if (revision == UINT32_MAX) {
            error = "Исчерпан счётчик версий мониторинга питания";
            return ControllerResult::Conflict;
        }
        ++candidate.revision;
        if (save(next, &lock) != ESP_OK) {
            error = "Не удалось сохранить настройки мониторинга питания";
            return ControllerResult::StorageError;
        }
        configurations = std::move(next);
        power_reset_locked();
    }
    error.clear();
    return ControllerResult::Ok;
}
}  // namespace fcplcn::controllers::detail

/** @endcond */
