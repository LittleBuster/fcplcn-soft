/**
 * @file controller_security.cpp
 * @brief Autonomous intrusion detection, iButton permissions and confirmed siren control.
 * @details Monotonic entry/exit countdowns are RAM-only. Confirmed armed/alarm flags live in
 * state memory, so reboot never grants a fresh exit delay or silently clears an existing alarm.
 */
#include "controllers/controller_internal.h"
#include "controller_status_views.h"
#include "platform/plc_log.h"

#include <utility>

#include "esp_random.h"
#include "sensors/ibutton.h"
#include "controllers/security_sync.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {
/**
 * @brief Distinguish new guard and water alarms even when status polls miss a manual reset.
 * @param restored Whether the latch was already active at startup.
 * @return A nonzero event number from a random starting point for this boot.
 * @pre Hold controller_mutex.
 */
AlarmIdentity AlarmIdentity::create(bool restored)
{
    static std::uint64_t sequence = [] {
        std::uint64_t seed;
        esp_fill_random(&seed, sizeof(seed));
        return seed;
    }();
    if (++sequence == 0)
        ++sequence;
    return {sequence, restored};
}

/**
 * @brief Add a stable event identifier and mark only latches restored at startup.
 * @param target Guard status or leak zone status.
 * @return True on success, including when there is no active alarm.
 */
bool AlarmIdentity::add_to(cJSON* target) const
{
    return !id
           || (cJSON_AddStringToObject(target, "alarmId", std::to_string(id).c_str())
               && (!restored || cJSON_AddTrueToObject(target, "alarmRestored")));
}

namespace {
constexpr std::size_t kMaxSecurityZones = 16;
constexpr std::size_t kMaxSecurityKeys = 16;
constexpr std::array kSecurityTypeIds{
    std::pair{SecuritySensorType::Reed, "reed"},
    std::pair{SecuritySensorType::Motion, "motion"},
    std::pair{SecuritySensorType::Window, "window"},
    std::pair{SecuritySensorType::Hatch, "hatch"},
};
constexpr std::int64_t kSecuritySettleUs = 300'000;
constexpr std::int64_t kReaderFreshMs = 1'000;
constexpr std::int64_t kKeyEventFreshMs = 500;
constexpr std::int64_t kEnrollmentUs = 30'000'000;

/** @brief Distinct-sample input debounce state with honest missing/recovery observations. */
struct SecurityZoneRuntime {
    HardwareIoChannelState input;
    std::uint32_t generation = 0;
    std::int64_t lastSampleUs = -1;
    std::int64_t settlingUntilUs = 0;
    unsigned candidateSamples = 0;
    bool candidate = false;
    bool stable = false;
    bool level = false;
    bool available = false;
    std::optional<bool> loggedActive;
    bool loggedInputFault = false;
    std::string error;
};

/** @brief Volatile alarm timing, reader anti-replay baseline and explicit fault recovery state. */
struct SecurityRuntime {
    std::vector<SecurityZoneRuntime> zones;
    std::uint16_t latchedZones = 0;
    AlarmIdentity alarm;
    std::int64_t bootGraceUntilUs = 0;
    std::int64_t exitUntilUs = 0;
    std::int64_t entryUntilUs = 0;
    std::int64_t enrollmentUntilUs = 0;
    std::int64_t persistenceRetryAtUs = 0;
    std::int64_t sirenRetryAtUs = 0;
    std::uint64_t readerGeneration = 0;
    std::uint64_t consumedEvent = 0;
    bool readerBaseline = false;
    bool pendingAlarm = false;
    bool disarmInhibited = false;
    bool sirenError = false;
    std::optional<bool> loggedSiren;
    std::string alarmReason;
    std::string alarmZoneId;
    std::string storageError;
    std::string outputError;
    std::string lastKeyName;
    std::string lastKeyError;
};

SecurityRuntime security_runtime;

/**
 * @brief Borrow the security module selected by its stable controller index.
 * @return Mutable security configuration; lifetime follows the shared configuration array.
 * @pre Hold controller_mutex.
 */
Configuration& security_configuration()
{
    return configurations[index(ControllerKind::Security)];
}

/**
 * @brief Decide whether a physical reader snapshot is fresh enough for key authorization.
 * @param[in] reading Borrowed acquisition snapshot.
 * @param[in] nowMs Current ESP uptime in milliseconds.
 * @return True for a healthy nonfuture sample no more than one second old.
 */
bool security_reader_fresh(const IbuttonReading& reading, std::int64_t nowMs)
{
    return reading.available && reading.updatedAtMs >= 0 && reading.updatedAtMs <= nowMs
           && nowMs - reading.updatedAtMs <= kReaderFreshMs;
}

/**
 * @brief Require a new physical release before any pending key can authorize another transition.
 * @pre Hold controller_mutex; this cache-only driver operation performs no bus I/O.
 */
void security_reader_barrier()
{
    ibutton_require_release();
    const auto reader = ibutton_read();
    security_runtime.readerGeneration = reader.generation;
    security_runtime.consumedEvent = reader.eventSequence;
    security_runtime.readerBaseline = true;
}

/**
 * @brief Translate a confirmed input level using the selected normally-closed/open zone type.
 * @param[in] item Zone type and binding.
 * @param[in] level Raw digital HIGH/LOW after three distinct confirming observations.
 * @return True for open reed contacts or closed motion-detector contacts.
 */
bool security_active(const Item& item, bool level)
{
    const bool closed = input_contact_closed(item.inputId, level);
    return item.securityType == SecuritySensorType::Motion ? closed : !closed;
}

/**
 * @brief Update all zone caches without generating edges from duplicate or recovered samples.
 * @param[in] nowUs Current monotonic uptime in microseconds.
 * @pre Hold controller_mutex.
 */
void sample_security_zones(std::int64_t nowUs)
{
    const auto& config = security_configuration();
    const bool logEnabled = config.enabled && config.boardId == board_profile_active().id;
    if (security_runtime.zones.size() != config.items.size())
        security_runtime.zones.assign(config.items.size(), SecurityZoneRuntime{});
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        auto& runtime = security_runtime.zones[i];
        HardwareIoChannelState input;
        const auto result = hardware_io_read_input(item.inputId, input);
        runtime.input = input;
        runtime.available = result == ESP_OK && input.valid && input.fresh;
        if (!runtime.available) {
            if (logEnabled && runtime.loggedActive && !runtime.loggedInputFault) {
                runtime.loggedInputFault = true;
                fcplcn::log::write(fcplcn::log::Level::Warning,
                                   "security",
                                   "Датчик «%s» (%s): нет свежих данных входа",
                                   item.name.c_str(),
                                   item.inputId.c_str());
            }
            runtime.stable = false;
            runtime.candidateSamples = 0;
            runtime.lastSampleUs = -1;
            runtime.error = "Нет свежих данных входа";
            continue;
        }
        if (runtime.lastSampleUs < 0 || runtime.generation != input.generation
            || input.updatedAtUs < runtime.lastSampleUs) {
            runtime.generation = input.generation;
            runtime.lastSampleUs = input.updatedAtUs;
            runtime.candidate = input.level;
            runtime.candidateSamples = 1;
            runtime.stable = false;
            runtime.settlingUntilUs = nowUs + kSecuritySettleUs;
        } else if (input.updatedAtUs > runtime.lastSampleUs) {
            runtime.lastSampleUs = input.updatedAtUs;
            if (runtime.candidate != input.level) {
                runtime.candidate = input.level;
                runtime.candidateSamples = 1;
            } else if (runtime.candidateSamples < kPressConfirmSamples)
                ++runtime.candidateSamples;
            if (runtime.candidateSamples >= kPressConfirmSamples) {
                runtime.stable = true;
                runtime.level = runtime.candidate;
            }
        }
        runtime.error = runtime.stable ? "" : "Ожидается подтверждение уровня входа";
        if (!logEnabled || !runtime.stable)
            continue;
        if (runtime.loggedInputFault) {
            runtime.loggedInputFault = false;
            fcplcn::log::write(fcplcn::log::Level::Info,
                               "security",
                               "Датчик «%s» (%s): данные входа восстановлены",
                               item.name.c_str(),
                               item.inputId.c_str());
        }
        const bool active = security_active(item, runtime.level);
        if (runtime.loggedActive.value_or(false) != active)
            fcplcn::log::write(active && config.armed ? fcplcn::log::Level::Warning
                                                      : fcplcn::log::Level::Info,
                               "security",
                               "Датчик «%s» (%s): %s",
                               item.name.c_str(),
                               item.inputId.c_str(),
                               active ? "сработал" : "вернулся в норму");
        runtime.loggedActive = active;
    }
}

/**
 * @brief Read the current siren output without assuming an unavailable relay is OFF.
 * @param[out] relay Fresh physical readback when available.
 * @return True only for a known, valid and fresh assigned relay.
 * @pre Hold controller_mutex.
 */
bool security_siren_read(HardwareIoChannelState& relay)
{
    const auto& id = security_configuration().security.sirenRelayId;
    return !id.empty() && hardware_io_read_relay(id, relay) == ESP_OK && relay.valid && relay.fresh;
}

/**
 * @brief Explain why a new arming command cannot be accepted yet.
 * @param[in] allowActive True during a configured exit delay; healthy active zones may then close.
 * @return Empty text when all required resources are ready, otherwise the first blocking reason.
 * @pre Hold controller_mutex after sampling zone inputs.
 */
std::string security_arm_block(bool allowActive)
{
    const auto& config = security_configuration();
    if (!initialized || worker_error != ESP_OK || config.boardId != board_profile_active().id)
        return "Контроллер охраны недоступен для активной платы";
    if (!config.enabled)
        return "Модуль охраны выключен";
    if (config.items.empty())
        return "Добавьте хотя бы один датчик охраны";
    HardwareIoChannelState relay;
    if (!config.security.sirenRelayId.empty() && !security_siren_read(relay))
        return "Нет свежего подтверждения реле сирены";
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& zone = security_runtime.zones[i];
        if (!zone.available || !zone.stable)
            return "Нет подтверждённого уровня: " + config.items[i].name;
        if (!allowActive && security_active(config.items[i], zone.level))
            return "Датчик сработал: " + config.items[i].name;
    }
    return {};
}

/**
 * @brief Persist the alarm and newly activated zones without writing flash configuration.
 * @param[in] nowUs Current monotonic uptime used to bound repeated failed state memory attempts.
 * @pre Hold controller_mutex and the outer settings writer guard.
 */
void persist_security_state(std::int64_t nowUs)
{
    auto& config = security_configuration();
    const bool alarm = security_runtime.pendingAlarm;
    const auto latched = security_runtime.latchedZones;
    if (latched == config.securityLatchedZones
        && (!alarm || nowUs < security_runtime.persistenceRetryAtUs))
        return;
    // An intrusion cannot be rolled back. Later writes by any module must include it,
    // even while the journal is unavailable. A failed write still denies entry grace.
    config.triggered |= alarm;
    config.securityLatchedZones = latched;
    if (save_protection_states(ControllerKind::Security) == ESP_OK) {
        security_runtime.pendingAlarm = false;
        security_runtime.persistenceRetryAtUs = 0;
        if (!security_runtime.storageError.empty())
            fcplcn::log::write(
                fcplcn::log::Level::Info, "security", "Сохранение состояния охраны подтверждено");
        security_runtime.storageError.clear();
    } else {
        security_runtime.pendingAlarm = true;
        const bool firstFailure = security_runtime.storageError.empty();
        security_runtime.storageError =
            alarm ? "Тревога активна, но её сохранение в памяти состояний не подтверждено"
                  : "Сохранение сработавших датчиков в памяти состояний не подтверждено";
        if (firstFailure)
            fcplcn::log::write(
                fcplcn::log::Level::Error, "security", "%s", security_runtime.storageError.c_str());
        security_runtime.persistenceRetryAtUs = esp_timer_get_time() + kRetryUs;
    }
}

/**
 * @brief Persist an intrusion marker before granting its one volatile entry grace period.
 * @param[in] reason Delayed zone identifying the pending intrusion.
 * @param[in] zoneId Stable identity of the sensor that started the entry delay.
 * @param[in] nowUs Current monotonic uptime.
 * @param[in] allowCommit True when the current identity accepts durable changes.
 * @pre Hold controller_mutex. Persistence additionally requires the settings writer guard.
 * @note Reboot loses only the grace timer: the durable marker restores an immediate alarm.
 * Failed state memory verification grants no quiet grace and leaves an immediate pending alarm.
 */
void begin_security_entry(const std::string& reason,
                          const std::string& zoneId,
                          std::int64_t nowUs,
                          bool allowCommit)
{
    security_runtime.alarm = AlarmIdentity::create();
    security_runtime.alarmReason = reason;
    security_runtime.alarmZoneId = zoneId;
    security_runtime.pendingAlarm = true;
    security_runtime.persistenceRetryAtUs = 0;
    if (allowCommit)
        persist_security_state(nowUs);
    security_runtime.entryUntilUs =
        security_configuration().triggered && !security_runtime.pendingAlarm
            ? esp_timer_get_time()
                  + security_configuration().security.entryDelaySeconds * 1'000'000LL
            : 0;
    fcplcn::log::write(fcplcn::log::Level::Warning,
                       "security",
                       "%s. %s",
                       reason.c_str(),
                       security_runtime.entryUntilUs ? "Началась задержка входа"
                                                     : "Активна тревога без задержки");
}

/**
 * @brief Latch an intrusion/fault locally before attempting its durable state memory record.
 * @param[in] reason Human-readable zone or hardware fault causing the alarm.
 * @param[in] nowUs Current monotonic uptime.
 * @param[in] allowCommit True when the current identity accepts durable changes.
 * @param[in] zoneId Intrusion sensor, or empty for a hardware fault.
 * @pre Hold controller_mutex. Persistence additionally requires the settings writer guard.
 */
void trigger_security_alarm(const std::string& reason,
                            std::int64_t nowUs,
                            bool allowCommit,
                            const std::string& zoneId = {})
{
    if (security_runtime.disarmInhibited)
        return;
    const bool newAlarm = !security_configuration().triggered && !security_runtime.pendingAlarm;
    if (newAlarm || security_runtime.entryUntilUs != 0)
        fcplcn::log::write(fcplcn::log::Level::Warning, "security", "Тревога: %s", reason.c_str());
    if (newAlarm || security_runtime.entryUntilUs != 0) {
        security_runtime.alarmReason = reason;
        security_runtime.alarmZoneId = zoneId;
    }
    if (newAlarm) {
        security_runtime.alarm = AlarmIdentity::create();
        security_runtime.persistenceRetryAtUs = 0;
    }
    security_runtime.pendingAlarm |= !security_configuration().triggered;
    security_runtime.entryUntilUs = 0;
    security_runtime.exitUntilUs = 0;
    if (allowCommit)
        persist_security_state(nowUs);
}

/**
 * @brief Log only confirmed siren output transitions.
 * @param[in] on Confirmed output level read from hardware or acknowledged after a write.
 * @pre Hold controller_mutex.
 */
void log_siren_feedback(bool on)
{
    if (security_runtime.loggedSiren.value_or(false) != on)
        fcplcn::log::write(fcplcn::log::Level::Info,
                           "security",
                           "Сирена %s: %s",
                           security_configuration().security.sirenRelayId.c_str(),
                           on ? "включена" : "выключена");
    security_runtime.loggedSiren = on;
}

/**
 * @brief Drive the onboard alarm and request the optional siren relay with bounded retries.
 * @param[in] on Latched-alarm demand, never a remotely queued raw relay ON.
 * @param[in] nowUs Current monotonic uptime for retry pacing.
 * @pre Hold controller_mutex.
 */
void drive_security_siren(bool on, std::int64_t nowUs)
{
    hardware_io_set_buzzer_alarm(on);
    const auto& id = security_configuration().security.sirenRelayId;
    if (id.empty())
        return;
    HardwareIoChannelState observed;
    const bool ready = security_siren_read(observed);
    if (ready)
        log_siren_feedback(observed.value);
    if (ready && observed.value == on) {
        if (security_runtime.sirenError)
            fcplcn::log::write(
                fcplcn::log::Level::Info, "security", "Связь с реле сирены восстановлена");
        security_runtime.sirenError = false;
        security_runtime.outputError.clear();
        security_runtime.sirenRetryAtUs = 0;
        return;
    }
    if (nowUs < security_runtime.sirenRetryAtUs)
        return;
    const bool wasError = security_runtime.sirenError;
    const auto result = hardware_io_set_relay(id, on);
    security_runtime.sirenError = result != ESP_OK;
    security_runtime.outputError = result == ESP_OK ? ""
                                   : on             ? "Включение сирены не подтверждено"
                                                    : "Выключение сирены не подтверждено";
    if (result == ESP_OK) {
        if (wasError)
            fcplcn::log::write(
                fcplcn::log::Level::Info, "security", "Связь с реле сирены восстановлена");
        log_siren_feedback(on);
    } else if (!wasError)
        fcplcn::log::write(
            fcplcn::log::Level::Error, "security", "%s", security_runtime.outputError.c_str());
    security_runtime.sirenRetryAtUs = result == ESP_OK ? 0 : esp_timer_get_time() + kRetryUs;
}

/**
 * @brief Consume one driver-confirmed physical iButton touch, including ignored/enrollment events.
 * @param[in] allowChange True when a physical key may change the committed arming permission.
 * @pre Hold controller_mutex. Permission changes additionally require the settings writer guard.
 */
void process_security_key(bool allowChange)
{
    const auto reader = ibutton_read();
    if (!security_runtime.readerBaseline
        || reader.generation != security_runtime.readerGeneration) {
        security_runtime.readerBaseline = true;
        security_runtime.readerGeneration = reader.generation;
        security_runtime.consumedEvent = reader.eventSequence;
        return;
    }
    if (reader.eventSequence <= security_runtime.consumedEvent)
        return;
    security_runtime.consumedEvent = reader.eventSequence;
    // The sensor task may have published the touch while the zones were being sampled.
    // Compare against a clock sampled after the snapshot, never the start of the step.
    const auto nowUs = esp_timer_get_time();
    const auto nowMs = nowUs / 1000;
    if (security_runtime.enrollmentUntilUs > nowUs
        || (security_runtime.enrollmentUntilUs > 0
            && reader.eventStartedAtMs < (security_runtime.enrollmentUntilUs + 999) / 1000))
        return;
    const auto reject = [](const char* reason) {
        security_runtime.lastKeyName.clear();
        security_runtime.lastKeyError = reason;
        fcplcn::log::write(fcplcn::log::Level::Warning, "security", "%s", reason);
    };
    if (!allowChange)
        return reject("Настройки заняты. Уберите ключ iButton и приложите снова");
    if (!security_reader_fresh(reader, nowMs) || reader.eventAtMs < 0 || reader.eventAtMs > nowMs
        || nowMs - reader.eventAtMs > kKeyEventFreshMs)
        return reject("Нет свежего подтверждения iButton. Уберите ключ и приложите снова");
    const auto& config = security_configuration();
    if (!config.enabled || config.boardId != board_profile_active().id)
        return reject("Управление охраной по iButton отключено");
    const auto key = std::find_if(
        config.security.keys.begin(), config.security.keys.end(), [&](const auto& item) {
            return item.address == reader.eventAddress;
        });
    if (key == config.security.keys.end())
        return reject("Неизвестный ключ iButton");
    security_runtime.lastKeyName = key->name;
    SecuritySyncGuard sync;
    const auto plan = sync.plan(config.armed, nowMs, reader.eventAtMs);
    if (plan.busy) {
        security_runtime.lastKeyError = "Выполняется сценарий дома; повторите прикладывание позже";
        fcplcn::log::write(fcplcn::log::Level::Warning,
                           "security",
                           "Прикладывание iButton пропущено: выполняется сценарий дома");
        return;
    }
    std::string error;
    const bool applied =
        set_security_armed_locked(
            plan.value, error, plan.coordinated ? plan.expiresAtUptimeMs * 1000 : 0)
        == SocketResult::Ok;
    const bool queued = sync.record(
        plan, key->id, key->name, reader.eventAtMs, esp_timer_get_time() / 1000, applied);
    if (applied && (!plan.coordinated || queued))
        security_runtime.lastKeyError.clear();
    else if (applied)
        security_runtime.lastKeyError =
            "Локальное состояние изменено; событие для хаба не отправлено";
    else
        security_runtime.lastKeyError = error;
    fcplcn::log::write(security_runtime.lastKeyError.empty() ? fcplcn::log::Level::Info
                                                             : fcplcn::log::Level::Warning,
                       "security",
                       "Подтверждённый ключ iButton: %s",
                       security_runtime.lastKeyError.empty()
                           ? "команда принята"
                           : security_runtime.lastKeyError.c_str());
}

/**
 * @brief Decode a bounded integral countdown parameter from a strict JSON object.
 * @param[in] request Borrowed security configuration.
 * @param[in] name Required field name.
 * @param[out] value Parsed 0..300 second value on success.
 * @return True for a finite integral number in the supported interval.
 */
bool security_delay(const cJSON* request, const char* name, std::uint16_t& value)
{
    const auto* field = cJSON_GetObjectItemCaseSensitive(request, name);
    if (!cJSON_IsNumber(field) || !std::isfinite(field->valuedouble) || field->valuedouble < 0
        || field->valuedouble > 300 || std::floor(field->valuedouble) != field->valuedouble)
        return false;
    value = static_cast<std::uint16_t>(field->valuedouble);
    return true;
}

/**
 * @brief Append one immutable profile resource name to a caller-owned JSON catalog.
 * @param[in,out] array Existing JSON array.
 * @param[in] name Static profile name copied into a new JSON string.
 * @return True after allocation and successful attachment.
 */
bool security_add_port(cJSON* array, const char* name)
{
    Json value(cJSON_CreateString(name), cJSON_Delete);
    if (!value || !cJSON_AddItemToArray(array, value.get()))
        return false;
    value.release();
    return true;
}
}  // namespace

/**
 * @brief Return the portable JSON spelling of a supported digital security detector type.
 * @param[in] type Reed-contact or motion-detector contact policy.
 * @return Borrowed process-lifetime spelling, or nullptr for an unknown type.
 */
const char* security_type_id(SecuritySensorType type)
{
    const auto entry =
        std::find_if(kSecurityTypeIds.begin(), kSecurityTypeIds.end(), [type](const auto& pair) {
            return pair.first == type;
        });
    return entry == kSecurityTypeIds.end() ? nullptr : entry->second;
}

/**
 * @brief Validate and canonicalize a DS1990A-family iButton wire-order ROM.
 * @param[in,out] address Sixteen hex characters; converted to lowercase only on success.
 * @return True for family 0x01 and a valid Dallas CRC-8 over all eight ROM bytes.
 */
bool normalize_security_address(std::string& address)
{
    if (address.size() != 16)
        return false;
    std::array<std::uint8_t, 8> bytes{};
    std::string normalized;
    normalized.reserve(16);
    for (std::size_t i = 0; i < address.size(); ++i) {
        const auto ch = address[i];
        const auto value = ch >= '0' && ch <= '9'   ? ch - '0'
                           : ch >= 'a' && ch <= 'f' ? ch - 'a' + 10
                           : ch >= 'A' && ch <= 'F' ? ch - 'A' + 10
                                                    : -1;
        if (value < 0)
            return false;
        bytes[i / 2] |= static_cast<std::uint8_t>(value << (i % 2 == 0 ? 4 : 0));
        normalized.push_back("0123456789abcdef"[value]);
    }
    if (bytes[0] != 0x01 || fcplcn::util::crc8_dallas(bytes.data(), bytes.size()) != 0)
        return false;
    address = std::move(normalized);
    return true;
}

/**
 * @brief Reset volatile countdowns/debounce without clearing confirmed state memory armed/alarm
 * flags.
 * @pre Hold controller_mutex; hardware and the driver may retain their own caches.
 */
void reset_security_runtime()
{
    security_runtime = SecurityRuntime{};
    if (security_configuration().triggered)
        security_runtime.alarm = AlarmIdentity::create(true);
    security_runtime.latchedZones = security_configuration().securityLatchedZones;
    security_runtime.bootGraceUntilUs = esp_timer_get_time() + kSecuritySettleUs;
    security_runtime.zones.assign(security_configuration().items.size(), SecurityZoneRuntime{});
}

/**
 * @brief Retain the zones responsible for an existing alarm after temporary journal loss.
 * @param recovered Same-identity guard record validated from the recovered memory.
 * @pre Hold the controller mutex. Never restore a previous arm request or relay demand.
 */
void merge_security_evidence_locked(const Configuration& recovered)
{
    auto& config = security_configuration();
    if (config.armed && recovered.armed) {
        config.securityLatchedZones |= recovered.securityLatchedZones;
        security_runtime.latchedZones |= recovered.securityLatchedZones;
    }
}

/**
 * @brief Apply the committed reader binding and start a new safe input/event baseline.
 * @pre Hold controller_mutex after a successful configuration commit or during startup.
 * @note Reader acquisition may run while disarmed so key enrollment needs no temporary arming.
 */
void apply_security_config()
{
    reset_security_runtime();
    const auto& config = security_configuration();
    ibutton_configure(config.boardId == board_profile_active().id ? config.security.readerPortId
                                                                  : "");
    security_reader_barrier();
    if (config.enabled && config.boardId == board_profile_active().id && config.armed)
        fcplcn::log::write(
            config.triggered ? fcplcn::log::Level::Warning : fcplcn::log::Level::Info,
            "security",
            "Восстановлено сохранённое состояние: %s",
            config.triggered ? "охрана включена, тревога активна" : "охрана включена");
}

/**
 * @brief Confirm an explicit arm/disarm permission and store its flags only in state memory.
 * @param[in] armed Requested confirmed permission; disarming also clears latched alarm state.
 * @param[out] error Failure diagnostic, cleared on success.
 * @param[in] deadlineUs Optional command-delivery deadline; zero means no deadline.
 * @return Confirmation, disabled/unavailable/conflict, or durable-state failure.
 * @pre Hold controller_mutex and the settings writer guard.
 * @note An authorized but unpersisted disarm holds the physical siren OFF and reports failure;
 * the durable permission remains unchanged and will be restored after reboot.
 */
ControllerResult set_security_armed_locked(bool armed, std::string& error, std::int64_t deadlineUs)
{
    if (deadline_expired(deadlineUs))
        return expired(error);
    auto& config = security_configuration();
    if (!initialized || worker_error != ESP_OK || config.boardId != board_profile_active().id)
        return unavailable(error, "Охрана недоступна для активной платы");
    const auto nowUs = esp_timer_get_time();
    sample_security_zones(nowUs);
    if (deadline_expired(deadlineUs))
        return expired(error);
    const bool changed = config.armed != armed || (!armed && config.triggered)
                         || security_runtime.pendingAlarm || security_runtime.disarmInhibited
                         || !state_storage_healthy();
    if (armed && (!config.armed || security_runtime.disarmInhibited)) {
        error = security_arm_block(config.security.exitDelaySeconds != 0);
        if (deadline_expired(deadlineUs))
            return expired(error);
        if (!error.empty()) {
            fcplcn::log::write(fcplcn::log::Level::Warning,
                               "security",
                               "Постановка на охрану отклонена: %s",
                               error.c_str());
            return config.enabled ? SocketResult::Unavailable : SocketResult::Disabled;
        }
    }
    if (armed && config.armed && !changed) {
        error.clear();
        return SocketResult::Ok;
    }
    if (!armed) {
        security_runtime.disarmInhibited = true;
        hardware_io_set_buzzer_alarm(false);
        if (!config.security.sirenRelayId.empty()
            && hardware_io_set_relay(config.security.sirenRelayId, false) != ESP_OK) {
            security_runtime.outputError = "Снятие запрошено, но выключение сирены не подтверждено";
            fcplcn::log::write(
                fcplcn::log::Level::Error, "security", "%s", security_runtime.outputError.c_str());
            return unavailable(error, security_runtime.outputError.c_str());
        }
        if (!config.security.sirenRelayId.empty())
            log_siren_feedback(false);
        if (deadline_expired(deadlineUs)) {
            error = "Срок команды истёк до сохранения снятия; сирена удерживается выключенной";
            security_runtime.storageError = error;
            return SocketResult::Conflict;
        }
    }
    if (changed) {
        Configurations next = configurations;
        auto& replacement = next[index(ControllerKind::Security)];
        const bool startExit = armed && (!config.armed || security_runtime.disarmInhibited);
        replacement.armed = armed;
        replacement.triggered = armed && (config.triggered || security_runtime.pendingAlarm);
        replacement.securityLatchedZones =
            armed && config.armed ? security_runtime.latchedZones : 0;
        if (deadline_expired(deadlineUs))
            return expired(error);
        // A previous alarm marker remains authoritative up to a confirmed disarm.
        // Retire it only while disarmed so a failed disarm cannot erase evidence.
        if (armed && !config.armed && clear_guard_fallback() != ESP_OK) {
            error = "Не удалось подготовить память для нового цикла охраны";
            return SocketResult::StorageError;
        }
        if (deadline_expired(deadlineUs))
            return expired(error);
        if (save_states(next) != ESP_OK) {
            error =
                armed
                    ? "Не удалось сохранить постановку на охрану в памяти состояний"
                    : "Снятие не сохранено: сирена удерживается выключенной, после перезапуска охрана восстановится";
            security_runtime.storageError = error;
            fcplcn::log::write(fcplcn::log::Level::Error, "security", "%s", error.c_str());
            security_reader_barrier();
            return SocketResult::StorageError;
        }
        const bool changedMode = config.armed != replacement.armed;
        const bool clearedAlarm = !armed && (config.triggered || security_runtime.pendingAlarm);
        config.armed = replacement.armed;
        config.triggered = replacement.triggered;
        config.securityLatchedZones = replacement.securityLatchedZones;
        security_runtime.latchedZones = replacement.securityLatchedZones;
        security_runtime.pendingAlarm = false;
        if (startExit) {
            security_runtime.entryUntilUs = 0;
            security_runtime.exitUntilUs =
                !config.triggered
                    ? esp_timer_get_time() + config.security.exitDelaySeconds * 1'000'000LL
                    : 0;
            security_runtime.enrollmentUntilUs = 0;
        }
        if (changedMode)
            hardware_io_beep(armed ? HardwareBuzzerPattern::TwoShort
                                   : HardwareBuzzerPattern::OneLong);
        if (changedMode || clearedAlarm)
            fcplcn::log::write(fcplcn::log::Level::Info,
                               "security",
                               "%s",
                               armed          ? "Постановка на охрану подтверждена"
                               : clearedAlarm ? "Охрана снята, тревога сброшена"
                                              : "Снятие с охраны подтверждено");
    }
    if (!armed) {
        security_runtime.entryUntilUs = 0;
        security_runtime.exitUntilUs = 0;
        security_runtime.alarm = {};
        security_runtime.alarmReason.clear();
        security_runtime.alarmZoneId.clear();
    }
    security_runtime.disarmInhibited = false;
    security_runtime.storageError.clear();
    security_runtime.outputError.clear();
    security_runtime.sirenError = false;
    security_runtime.sirenRetryAtUs = 0;
    security_runtime.persistenceRetryAtUs = 0;
    security_reader_barrier();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Read evidence the guard could not journal during a settings write.
 * @return The current zone mask (possibly zero for a fault), or no outstanding alarm.
 * @pre Hold controller_mutex.
 */
std::optional<std::uint16_t> pending_security_evidence()
{
    const auto& config = security_configuration();
    if (!config.enabled || !config.armed || security_runtime.disarmInhibited
        || (!security_runtime.pendingAlarm
            && (!config.triggered || security_runtime.latchedZones == config.securityLatchedZones)))
        return std::nullopt;
    return security_runtime.latchedZones;
}

/**
 * @brief Commit alarm evidence acquired while the configuration snapshot was being written.
 * @return True if no alarm evidence remains pending in RAM.
 * @pre Hold controller_mutex and the settings writer guard after publishing a save result.
 * @note A local safety record must not inherit the deadline of an unrelated remote settings edit.
 */
bool flush_security_state_locked()
{
    const auto& config = security_configuration();
    if (!config.enabled || !config.armed || config.boardId != board_profile_active().id
        || security_runtime.disarmInhibited)
        return true;
    const OperationContext localOperation{};
    const ScopedOperationContext localScope(localOperation);
    // A new configuration identity cannot reuse an earlier retry window or fallback marker.
    security_runtime.persistenceRetryAtUs = 0;
    persist_security_state(esp_timer_get_time());
    return !security_runtime.pendingAlarm
           && security_runtime.latchedZones == config.securityLatchedZones;
}

/**
 * @brief Advance local guard delays, latched intrusion detection, key permissions and siren I/O.
 * @param[in] allowCommit True when the current identity accepts durable changes.
 * @pre Hold controller_mutex. Persistence additionally requires the settings writer guard.
 * @note Input faults and immediate zones bypass entry delay. Closing a delayed zone never
 * cancels its countdown; only confirmed disarming clears the pending intrusion.
 */
void security_step_locked(bool allowCommit)
{
    const auto nowUs = esp_timer_get_time();
    sample_security_zones(nowUs);
    process_security_key(allowCommit);
    auto& config = security_configuration();
    if (!config.enabled || config.boardId != board_profile_active().id || !config.armed
        || security_runtime.disarmInhibited) {
        drive_security_siren(false, nowUs);
        return;
    }
    if (security_runtime.exitUntilUs > nowUs) {
        drive_security_siren(false, nowUs);
        return;
    }
    const bool exitFinished = security_runtime.exitUntilUs != 0;
    security_runtime.exitUntilUs = 0;
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& zone = security_runtime.zones[i];
        if (zone.available && zone.stable && security_active(config.items[i], zone.level))
            security_runtime.latchedZones |= std::uint16_t{1} << i;
    }
    if ((config.triggered || security_runtime.pendingAlarm) && security_runtime.entryUntilUs == 0) {
        if (allowCommit)
            persist_security_state(nowUs);
        drive_security_siren(true, nowUs);
        return;
    }
    if (security_runtime.entryUntilUs && nowUs >= security_runtime.entryUntilUs)
        trigger_security_alarm(
            "Истекла задержка входа", nowUs, allowCommit, security_runtime.alarmZoneId);
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& item = config.items[i];
        const auto& zone = security_runtime.zones[i];
        if (!zone.available || !zone.stable) {
            if (exitFinished
                || (nowUs >= security_runtime.bootGraceUntilUs
                    && (!zone.available || nowUs >= zone.settlingUntilUs)))
                trigger_security_alarm("Неисправность входа: " + item.name, nowUs, allowCommit);
            continue;
        }
        if (!security_active(item, zone.level))
            continue;
        if (exitFinished || !item.entryDelay || config.security.entryDelaySeconds == 0)
            trigger_security_alarm("Сработал датчик: " + item.name, nowUs, allowCommit, item.id);
        else if (!config.triggered && !security_runtime.pendingAlarm
                 && security_runtime.entryUntilUs == 0)
            begin_security_entry("Вход: " + item.name, item.id, nowUs, allowCommit);
    }
    HardwareIoChannelState relay;
    if (!config.security.sirenRelayId.empty() && nowUs >= security_runtime.bootGraceUntilUs
        && !security_siren_read(relay))
        trigger_security_alarm("Нет подтверждения реле сирены", nowUs, allowCommit);
    if (allowCommit)
        persist_security_state(nowUs);
    drive_security_siren((config.triggered || security_runtime.pendingAlarm)
                             && security_runtime.entryUntilUs == 0,
                         nowUs);
}

/**
 * @brief Decode a strict security configuration or portable backup section.
 * @param[in] json Borrowed complete settings object with no unknown or duplicate fields.
 * @param[in,out] parsed Destination preserving caller-assigned board/revision for backups.
 * @param[out] error Failure diagnostic; cleared on success.
 * @param[in] backup True reads armed/triggered seeds; false reads baseRevision settings only.
 * @return True for complete bounded fields and normalized supported iButton ROMs.
 * @note Physical port existence, cross-module ownership and duplicate identities are validated
 * by the caller's complete configuration validator before persistence or activation.
 */
bool parse_security_module(const cJSON* json,
                           Configuration& parsed,
                           std::string& error,
                           bool backup)
{
    const bool fields = backup ? settings_json_fields(json,
                                                      {"enabled",
                                                       "sirenRelayId",
                                                       "readerPortId",
                                                       "exitDelaySeconds",
                                                       "entryDelaySeconds",
                                                       "keys",
                                                       "items",
                                                       "armed",
                                                       "triggered"})
                               : settings_json_fields(json,
                                                      {"baseRevision",
                                                       "enabled",
                                                       "sirenRelayId",
                                                       "readerPortId",
                                                       "exitDelaySeconds",
                                                       "entryDelaySeconds",
                                                       "keys",
                                                       "items"});
    const auto* enabled = cJSON_GetObjectItemCaseSensitive(json, "enabled");
    const auto* keys = cJSON_GetObjectItemCaseSensitive(json, "keys");
    const auto* items = cJSON_GetObjectItemCaseSensitive(json, "items");
    if (!fields || !cJSON_IsBool(enabled) || !cJSON_IsArray(keys)
        || cJSON_GetArraySize(keys) > static_cast<int>(kMaxSecurityKeys) || !cJSON_IsArray(items)
        || cJSON_GetArraySize(items) > static_cast<int>(kMaxSecurityZones)
        || !text_field(json, "sirenRelayId", parsed.security.sirenRelayId, 32)
        || !text_field(json, "readerPortId", parsed.security.readerPortId, 32)
        || !security_delay(json, "exitDelaySeconds", parsed.security.exitDelaySeconds)
        || !security_delay(json, "entryDelaySeconds", parsed.security.entryDelaySeconds)) {
        error = "Проверьте общие настройки, задержки 0–300 с и не более 16 ключей/датчиков";
        return false;
    }
    parsed.enabled = cJSON_IsTrue(enabled);
    if (backup) {
        const auto* armed = cJSON_GetObjectItemCaseSensitive(json, "armed");
        const auto* triggered = cJSON_GetObjectItemCaseSensitive(json, "triggered");
        if (!cJSON_IsBool(armed) || !cJSON_IsBool(triggered)) {
            error = "Некорректные сохранённые состояния охраны";
            return false;
        }
        parsed.armed = cJSON_IsTrue(armed);
        parsed.triggered = cJSON_IsTrue(triggered);
    } else {
        const auto* revision = cJSON_GetObjectItemCaseSensitive(json, "baseRevision");
        if (!cJSON_IsNumber(revision) || !std::isfinite(revision->valuedouble)
            || revision->valuedouble < 1 || revision->valuedouble > UINT32_MAX
            || std::floor(revision->valuedouble) != revision->valuedouble) {
            error = "Укажите корректную ревизию настроек охраны";
            return false;
        }
        parsed.revision = static_cast<std::uint32_t>(revision->valuedouble);
    }
    parsed.security.keys.clear();
    parsed.items.clear();
    const cJSON* object;
    cJSON_ArrayForEach(object, keys)
    {
        SecurityKey key;
        if (!settings_json_fields(object, {"id", "name", "address"})
            || !text_field(object, "id", key.id, kSocketMaxIdBytes)
            || !text_field(object, "name", key.name, kSocketMaxNameBytes)
            || !text_field(object, "address", key.address, 16)
            || !normalize_security_address(key.address)) {
            error = "Некорректный ключ iButton или контрольная сумма серийного номера";
            return false;
        }
        parsed.security.keys.push_back(std::move(key));
    }
    cJSON_ArrayForEach(object, items)
    {
        Item item;
        std::string type;
        const auto* delayed = cJSON_GetObjectItemCaseSensitive(object, "entryDelay");
        if (!settings_json_fields(object, {"id", "name", "inputId", "sensorType", "entryDelay"})
            || !text_field(object, "id", item.id, kSocketMaxIdBytes)
            || !text_field(object, "name", item.name, kSocketMaxNameBytes)
            || !text_field(object, "inputId", item.inputId, 32)
            || !text_field(object, "sensorType", type, 16) || !cJSON_IsBool(delayed)) {
            error = "Проверьте поля датчика охраны";
            return false;
        }
        const auto entry = std::find_if(
            kSecurityTypeIds.begin(), kSecurityTypeIds.end(), [&type](const auto& pair) {
                return pair.second == type;
            });
        if (entry == kSecurityTypeIds.end()) {
            error = "Неизвестный тип датчика охраны";
            return false;
        }
        item.securityType = entry->first;
        item.entryDelay = cJSON_IsTrue(delayed);
        parsed.items.push_back(std::move(item));
    }
    error.clear();
    return true;
}

/**
 * @brief Parse and commit all security settings while retaining independent operative flags.
 * @param[in] request Strict replacement settings with an optimistic revision token.
 * @param[out] error Validation, claim, safe-state or storage diagnostic.
 * @param[in,out] lock Held controller state lock, released briefly during persistence.
 * @return Confirmation or a typed configuration failure.
 * @pre Hold controller_mutex and the settings writer guard.
 */
ControllerResult
update_security_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock)
{
    auto& config = security_configuration();
    Configurations next = configurations;
    auto& replacement = next[index(ControllerKind::Security)];
    replacement = Configuration{};
    replacement.boardId = board_profile_active().id;
    if (!parse_security_module(request, replacement, error, false))
        return SocketResult::InvalidInput;
    if (replacement.revision != config.revision) {
        error = "Настройки охраны изменились. Обновите страницу";
        return SocketResult::Conflict;
    }
    const bool disarming = config.armed && !replacement.enabled;
    replacement.armed = replacement.enabled && config.armed;
    replacement.triggered = replacement.enabled && config.triggered;
    if (!valid_configuration(replacement, true, ControllerKind::Security)) {
        error = "Проверьте ID, имена, сирену, считыватель, ключи и входы датчиков";
        return SocketResult::InvalidInput;
    }
    if (resource_conflict(next, true) || item_count(next) > kSocketMaxItems) {
        error = "Сирена, считыватель или вход уже принадлежат другому контроллеру";
        return SocketResult::Conflict;
    }
    if (same_configuration(config, replacement)) {
        error.clear();
        return SocketResult::Ok;
    }
    if (config.armed && replacement.enabled) {
        error = "Снимите охрану перед изменением её настроек";
        return SocketResult::Conflict;
    }
    if (replacement.revision == UINT32_MAX) {
        error = "Исчерпан счётчик версий охраны";
        return SocketResult::Conflict;
    }
    ++replacement.revision;
    if (!replacement.enabled || config.security.sirenRelayId != replacement.security.sirenRelayId) {
        security_runtime.disarmInhibited = config.armed || config.triggered;
        hardware_io_set_buzzer_alarm(false);
        for (const auto* relayId :
             {&config.security.sirenRelayId, &replacement.security.sirenRelayId}) {
            if (!relayId->empty() && hardware_io_set_relay(*relayId, false) != ESP_OK)
                return unavailable(error, "Безопасное выключение реле сирены не подтверждено");
        }
    }
    if (save(next, &lock) != ESP_OK) {
        error = "Не удалось сохранить настройки охраны";
        if (security_runtime.disarmInhibited)
            security_runtime.storageError =
                "Выключение охраны не сохранено; сирена удерживается в OFF";
        return SocketResult::StorageError;
    }
    configurations = std::move(next);
    runtimes[index(ControllerKind::Security)].assign(security_configuration().items.size(),
                                                     Runtime{});
    const auto policies = apply_relay_recovery_policies();
    if (policies != ESP_OK) {
        worker_error = policies;
        service_error = "Защита восстановления сирены недоступна";
        return unavailable(error, service_error.c_str());
    }
    apply_security_config();
    if (disarming)
        hardware_io_beep(HardwareBuzzerPattern::OneLong);
    service_error.clear();
    error.clear();
    return SocketResult::Ok;
}

/**
 * @brief Refresh debounced security zone observations before building status.
 * @param nowUs Current monotonic uptime in microseconds.
 * @pre Hold controller_mutex.
 */
void refresh_security_status_locked(std::int64_t nowUs)
{
    sample_security_zones(nowUs);
}

/**
 * @brief Read the current guard phase, siren observation and arm eligibility.
 * @param nowUs Monotonic time of the prepared zone samples.
 * @return Typed status and the first diagnostic, if any.
 * @pre Hold controller_mutex and refresh the zone samples.
 */
SecurityStatus security_summary_locked(std::int64_t nowUs)
{
    const auto& config = security_configuration();
    SecurityStatus status;
    status.triggered = config.triggered || security_runtime.pendingAlarm;
    const bool exiting =
        config.enabled && config.armed && !status.triggered && security_runtime.exitUntilUs > nowUs;
    status.entering = config.enabled && config.armed && security_runtime.entryUntilUs > nowUs;
    status.phase = !config.enabled || !config.armed ? SecurityPhase::Disarmed
                   : status.entering                ? SecurityPhase::EntryDelay
                   : status.triggered               ? SecurityPhase::Alarm
                   : exiting                        ? SecurityPhase::ExitDelay
                                                    : SecurityPhase::Armed;
    const auto deadline = exiting           ? security_runtime.exitUntilUs
                          : status.entering ? security_runtime.entryUntilUs
                                            : 0;
    status.remainingSeconds = deadline > nowUs ? (deadline - nowUs + 999'999) / 1'000'000 : 0;
    status.inhibited = security_runtime.disarmInhibited;
    HardwareIoChannelState siren;
    if (security_siren_read(siren))
        status.sirenActual = siren.value;
    status.armBlock = security_arm_block(config.security.exitDelaySeconds != 0);
    status.error = !security_runtime.storageError.empty()  ? security_runtime.storageError.c_str()
                   : !security_runtime.outputError.empty() ? security_runtime.outputError.c_str()
                   : !service_error.empty()                ? service_error.c_str()
                                                           : "";
    return status;
}

/**
 * @brief Resolve a sampled zone's physical level, stable state and alarm latch.
 * @param row Valid security configuration row index.
 * @return Typed zone feedback; observation fields remain absent when not confirmed.
 * @pre Hold controller_mutex and refresh the zone samples.
 */
SecurityZoneStatus security_zone_status_locked(std::size_t row)
{
    const auto& config = security_configuration();
    const auto& zone = config.items[row];
    SecurityZoneStatus status;
    status.latched = config.enabled && config.armed
                     && (security_runtime.latchedZones & (std::uint16_t{1} << row)) != 0;
    if (row >= security_runtime.zones.size())
        return status;
    const auto& observed = security_runtime.zones[row];
    status.available = observed.available && observed.stable;
    if (observed.available) {
        status.inputLevel = observed.input.level;
        status.closed = input_contact_closed(zone.inputId, observed.input.level);
    }
    if (status.available)
        status.active = security_active(zone, observed.level);
    status.error = observed.error.c_str();
    return status;
}

/**
 * @brief Apply the guard controller's reader freshness limit to a current sample.
 * @param reading Borrowed iButton observation.
 * @return True when the reader's presence observation is still valid.
 */
bool security_reader_status_fresh(const IbuttonReading& reading)
{
    return security_reader_fresh(reading, esp_timer_get_time() / 1000);
}

/**
 * @brief Build common guard settings, current phase, key permissions and debounced zone states.
 * @param withKeys Include private key inventory and last key diagnostics.
 * @return Owned status object for authenticated web/MQTT reporting, or nullptr on allocation
 * failure.
 * @pre Hold controller_mutex; no output command or persistence is performed.
 */
cJSON* security_status_locked(bool withKeys)
{
    const auto& config = security_configuration();
    const auto& board = board_profile_active();
    const auto nowUs = esp_timer_get_time();
    refresh_security_status_locked(nowUs);
    const auto status = security_summary_locked(nowUs);
    const auto reader = ibutton_read();
    constexpr std::array phases{"disarmed", "exit_delay", "armed", "entry_delay", "alarm"};
    const auto enrollmentRemaining =
        security_runtime.enrollmentUntilUs > nowUs
            ? (security_runtime.enrollmentUntilUs - nowUs + 999'999) / 1'000'000
            : 0;
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddNumberToObject(root.get(), "revision", config.revision)
        || !cJSON_AddNumberToObject(root.get(), "commandRevisionVersion", 1)
        || !cJSON_AddBoolToObject(root.get(), "enabled", config.enabled)
        || !cJSON_AddStringToObject(
            root.get(), "sirenRelayId", config.security.sirenRelayId.c_str())
        || !cJSON_AddStringToObject(
            root.get(), "readerPortId", config.security.readerPortId.c_str())
        || !cJSON_AddNumberToObject(
            root.get(), "exitDelaySeconds", config.security.exitDelaySeconds)
        || !cJSON_AddNumberToObject(
            root.get(), "entryDelaySeconds", config.security.entryDelaySeconds)
        || !cJSON_AddBoolToObject(root.get(), "armed", config.armed)
        || !cJSON_AddBoolToObject(root.get(), "triggered", status.triggered)
        || (status.triggered && !security_runtime.alarm.add_to(root.get()))
        || !cJSON_AddBoolToObject(root.get(), "pendingEntry", status.entering)
        || !cJSON_AddBoolToObject(root.get(), "inhibited", status.inhibited)
        || !cJSON_AddStringToObject(
            root.get(), "phase", phases[static_cast<std::size_t>(status.phase)])
        || !cJSON_AddNumberToObject(
            root.get(), "remainingSeconds", static_cast<double>(status.remainingSeconds))
        || !cJSON_AddNumberToObject(
            root.get(), "enrollmentRemainingSeconds", static_cast<double>(enrollmentRemaining))
        || !cJSON_AddBoolToObject(root.get(), "readyToArm", status.armBlock.empty())
        || !cJSON_AddStringToObject(root.get(), "armBlockReason", status.armBlock.c_str())
        || !cJSON_AddBoolToObject(root.get(), "sirenAvailable", status.sirenActual.has_value())
        || !add_optional_bool(root.get(), "sirenActual", status.sirenActual)
        || !cJSON_AddStringToObject(root.get(), "alarmReason", security_runtime.alarmReason.c_str())
        || (!security_runtime.alarmZoneId.empty()
            && !cJSON_AddStringToObject(
                root.get(), "alarmZoneId", security_runtime.alarmZoneId.c_str()))
        || (withKeys
            && (!cJSON_AddStringToObject(
                    root.get(), "lastKeyName", security_runtime.lastKeyName.c_str())
                || !cJSON_AddStringToObject(
                    root.get(), "lastKeyError", security_runtime.lastKeyError.c_str()))))
        return nullptr;
    if (!cJSON_AddStringToObject(root.get(), "error", status.error))
        return nullptr;
    auto* readerJson = cJSON_AddObjectToObject(root.get(), "reader");
    auto* keys = withKeys ? cJSON_AddArrayToObject(root.get(), "keys") : nullptr;
    auto* items = cJSON_AddArrayToObject(root.get(), "items");
    auto* ports = cJSON_AddObjectToObject(root.get(), "ports");
    auto* relays = ports ? cJSON_AddArrayToObject(ports, "relays") : nullptr;
    auto* inputs = ports ? cJSON_AddArrayToObject(ports, "inputs") : nullptr;
    auto* sensors = ports ? cJSON_AddArrayToObject(ports, "sensors") : nullptr;
    if (!readerJson || (withKeys && !keys) || !items || !relays || !inputs || !sensors
        || !cJSON_AddBoolToObject(readerJson, "available", security_reader_status_fresh(reader))
        || !cJSON_AddBoolToObject(readerJson, "present", reader.present)
        || (withKeys
            && !cJSON_AddBoolToObject(readerJson, "waitingForRelease", reader.waitingForRelease))
        || !cJSON_AddStringToObject(readerJson, "error", reader.error.c_str())
        || !cJSON_AddNumberToObject(
            readerJson, "updatedAtUptimeMs", static_cast<double>(reader.updatedAtMs)))
        return nullptr;
    if (keys) {
        for (const auto& key : config.security.keys) {
            Json item(cJSON_CreateObject(), cJSON_Delete);
            if (!item || !cJSON_AddStringToObject(item.get(), "id", key.id.c_str())
                || !cJSON_AddStringToObject(item.get(), "name", key.name.c_str())
                || !cJSON_AddStringToObject(item.get(), "address", key.address.c_str())
                || !cJSON_AddItemToArray(keys, item.get()))
                return nullptr;
            item.release();
        }
    }
    for (std::size_t i = 0; i < config.items.size(); ++i) {
        const auto& zone = config.items[i];
        const auto observed = security_zone_status_locked(i);
        Json item(cJSON_CreateObject(), cJSON_Delete);
        if (!item || !cJSON_AddStringToObject(item.get(), "id", zone.id.c_str())
            || !cJSON_AddStringToObject(item.get(), "name", zone.name.c_str())
            || !cJSON_AddStringToObject(item.get(), "inputId", zone.inputId.c_str())
            || !cJSON_AddStringToObject(
                item.get(), "sensorType", security_type_id(zone.securityType))
            || !cJSON_AddBoolToObject(item.get(), "entryDelay", zone.entryDelay)
            || !cJSON_AddBoolToObject(item.get(), "available", observed.available)
            || !add_optional_bool(item.get(), "inputLevel", observed.inputLevel)
            || !add_optional_bool(item.get(), "closed", observed.closed)
            || !add_optional_bool(item.get(), "active", observed.active)
            || !cJSON_AddBoolToObject(item.get(), "latched", observed.latched)
            || !cJSON_AddStringToObject(item.get(), "error", observed.error)
            || !cJSON_AddItemToArray(items, item.get()))
            return nullptr;
        item.release();
    }
    for (std::size_t i = 0; i < board.relayCount; ++i)
        if (!security_add_port(relays, board.relays[i].name))
            return nullptr;
    for (std::size_t i = 0; i < board.inputCount; ++i)
        if (!security_add_port(inputs, board.inputs[i].name))
            return nullptr;
    for (std::size_t i = 0; i < board.sensorPortCount; ++i)
        if (!security_add_port(sensors, board.sensorPorts[i].name))
            return nullptr;
    Json sync(security_sync_status(nowUs / 1000), cJSON_Delete);
    if (!sync || !cJSON_AddItemToObject(root.get(), "hubSync", sync.get()))
        return nullptr;
    sync.release();
    return root.release();
}
}  // namespace fcplcn::controllers::detail

/** @endcond */

using namespace fcplcn::controllers::detail;

namespace {
/**
 * @brief Enter the shared mutation gate and translate an optional MQTT uptime deadline.
 * @param[in] armed Requested explicit permission.
 * @param[in] timed True when uptimeMs is a bounded command-delivery deadline.
 * @param[in] uptimeMs Delivery deadline in milliseconds; ignored for untimed web/key operations.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Local guard configuration observed by the caller, zero when omitted.
 * @param fence Optional exact short hub authority for a coordinated SET.
 * @return The serialized security permission result.
 */
ControllerResult security_armed_command(bool armed,
                                        bool timed,
                                        std::int64_t uptimeMs,
                                        std::string& error,
                                        std::uint32_t baseRevision,
                                        const SecurityCommandFence* fence = nullptr)
{
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (timed && (uptimeMs < 0 || uptimeMs > std::numeric_limits<std::int64_t>::max() / 1000))
        return expired(error);
    if (baseRevision != 0 && baseRevision != security_configuration().revision) {
        error = "Настройки охраны изменились. Обновите данные ПЛК.";
        return SocketResult::Conflict;
    }
    SecuritySyncGuard sync;
    if (fence != nullptr) {
        std::int64_t leaseDeadline = 0;
        if (!sync.allows(*fence, esp_timer_get_time() / 1000, leaseDeadline)) {
            error = "Истёк или изменился режим охраны хаба";
            return SocketResult::Conflict;
        }
        uptimeMs = std::min(uptimeMs, leaseDeadline);
    }
    return set_security_armed_locked(armed, error, timed ? uptimeMs * 1000 : 0);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set the independent guard permission without commanding raw siren demand.
 * @param[in] armed True arms the guard; false clears entry/exit timing and the latched alarm.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected local configuration revision, zero for an unbound command.
 * @return Confirmed state memory state or a typed readiness/storage failure.
 * @endcond
 */
ControllerResult
controller_security_set_armed(bool armed, std::string& error, std::uint32_t baseRevision)
{
    return security_armed_command(armed, false, 0, error, baseRevision);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set guard permission only within the explicit monotonic MQTT delivery deadline.
 * @param[in] armed Requested confirmed permission.
 * @param[in] expiresAtUptimeMs Deadline in uptime milliseconds, not a permission lease.
 * @param[out] error Failure diagnostic.
 * @param baseRevision Expected local configuration revision, zero for an unbound command.
 * @return Confirmation or a typed expiry/readiness/storage failure.
 * @endcond
 */
ControllerResult controller_security_set_armed_until(bool armed,
                                                     std::int64_t expiresAtUptimeMs,
                                                     std::string& error,
                                                     std::uint32_t baseRevision)
{
    return security_armed_command(armed, true, expiresAtUptimeMs, error, baseRevision);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply a coordinated permission while its exact hub authority is still current.
 * @param armed Requested durable permission.
 * @param expiresAtUptimeMs Delivery deadline in local monotonic milliseconds.
 * @param fence Exact hub epoch, house revision and lease sequence.
 * @param[out] error Typed failure diagnostic.
 * @param baseRevision Expected local configuration revision, zero for an unbound command.
 * @return Confirmation or freshness/readiness/storage refusal.
 * @endcond
 */
ControllerResult controller_security_set_hub_armed_until(bool armed,
                                                         std::int64_t expiresAtUptimeMs,
                                                         const SecurityCommandFence& fence,
                                                         std::string& error,
                                                         std::uint32_t baseRevision)
{
    return security_armed_command(armed, true, expiresAtUptimeMs, error, baseRevision, &fence);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Search a selected free reader port without temporarily changing the saved binding.
 * @param[in] portId Selected profile sensor port; an unsaved free port may be searched.
 * @param[in] refresh True starts/restarts a bounded driver discovery job.
 * @param[out] result Owned scan JSON on success, or nullptr on failure.
 * @param[out] error Failure diagnostic.
 * @return Confirmation, ownership/armed conflict, or driver/unavailable failure.
 * @note Scanning suppresses all key toggles for thirty seconds and consumes event baselines;
 * the touched enrollment key is never replayed after the suppression window expires.
 * @endcond
 */
ControllerResult
controller_security_scan(std::string_view portId, bool refresh, cJSON*& result, std::string& error)
{
    result = nullptr;
    SettingsWriteGuard mutation;
    if (!mutation) {
        error = "Импорт уже сохранён: ожидается перезагрузка";
        return SocketResult::Conflict;
    }
    std::lock_guard transaction(controller_mutation_mutex);
    std::lock_guard<std::mutex> lock(controller_mutex);
    if (!operation_permitted())
        return expired(error);
    const auto& config = security_configuration();
    if (!initialized || worker_error != ESP_OK)
        return unavailable(error, "Охрана ещё не запущена");
    if (config.armed || config.triggered || security_runtime.pendingAlarm) {
        error = "Снимите охрану перед добавлением ключа";
        return SocketResult::Conflict;
    }
    if (!known_sensor_port(portId)) {
        error = "Неизвестный sensor-порт считывателя iButton";
        return SocketResult::NotFound;
    }
    const auto claims = claim_count(configurations, ResourceKind::Sensor, portId);
    const bool own = config.security.readerPortId == portId;
    if (claims > (own ? 1U : 0U)) {
        error = "Порт уже принадлежит другому устройству";
        return SocketResult::Conflict;
    }
    if (refresh || security_runtime.enrollmentUntilUs <= esp_timer_get_time())
        security_reader_barrier();
    const auto reader = ibutton_read();
    security_runtime.consumedEvent = reader.eventSequence;
    security_runtime.readerGeneration = reader.generation;
    security_runtime.readerBaseline = true;
    security_runtime.enrollmentUntilUs = esp_timer_get_time() + kEnrollmentUs;
    IbuttonScanSnapshot scan;
    const auto status = ibutton_request_scan(portId, refresh, scan);
    if (status != ESP_OK)
        return unavailable(error, "Поиск iButton недоступен");
    Json json(cJSON_CreateObject(), cJSON_Delete);
    if (!json || !cJSON_AddStringToObject(json.get(), "portId", std::string(portId).c_str())
        || !cJSON_AddBoolToObject(json.get(), "busy", scan.busy)
        || !cJSON_AddBoolToObject(json.get(), "complete", scan.complete)
        || !cJSON_AddStringToObject(json.get(), "error", scan.error.c_str()))
        return unavailable(error, "Недостаточно памяти для результатов поиска");
    auto* addresses = cJSON_AddArrayToObject(json.get(), "addresses");
    if (!addresses)
        return unavailable(error, "Недостаточно памяти для результатов поиска");
    // The driver retains earlier ROMs for diagnostics, never offer them for enrollment.
    if (scan.complete && !scan.busy && scan.error.empty()) {
        for (const auto& address : scan.addresses) {
            Json value(cJSON_CreateString(address.c_str()), cJSON_Delete);
            if (!value || !cJSON_AddItemToArray(addresses, value.get()))
                return unavailable(error, "Недостаточно памяти для результатов поиска");
            value.release();
        }
    }
    result = json.release();
    error.clear();
    return SocketResult::Ok;
}
