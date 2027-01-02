/**
 * @file controller_internal.h
 * @brief Private controller model, state and cross-module declarations.
 * @details Mutations enter SettingsWriteGuard, controller_mutation_mutex, then controller_mutex.
 * The worker may take only controller_mutex for safety checks while settings are being written.
 * Under controller_mutex, acquire any remote-source mutex before calling hardware I/O. Source and
 * hardware code must not acquire controller_mutex back. Public users include socket_controller.h;
 * this header is implementation-only.
 */
#pragma once
#include "controllers/socket_controller.h"

#include <algorithm>
#include <array>
#include <bitset>
#include <cmath>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>

#include "hardware/board_profile.h"
#include "cJSON.h"
#include "hardware/hardware_io.h"
#include "hardware/ntc10k_codec.h"
#include "sensors/meteo_sensors.h"
#include "sensors/modbus_meteo.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "config/settings_json.h"
#include "config/model.h"
#include "config/state_journal.h"
#include "platform/runtime_supervisor.h"
#include "platform/checksum.h"
#include "platform/operation_context.h"

/** @cond FCPLCN_CONTROLLER_INTERNALS */
namespace fcplcn::controllers::detail {

inline constexpr char kTag[] = "fcplcn_controllers";
inline constexpr std::array<std::uint8_t, 8> kMagic{{'F', 'C', 'S', 'O', 'C', 'K', '0', '1'}};
inline constexpr std::array<std::uint8_t, 8> kControllerMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '1'}};
inline constexpr std::array<std::uint8_t, 8> kRs485Magic{{'F', 'C', 'C', 'T', 'R', 'L', '1', '2'}};
inline constexpr std::uint8_t kRs485StorageVersion = 12;
inline constexpr std::array<std::uint8_t, 8> kButtonsMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '3'}};
inline constexpr std::uint8_t kButtonsStorageVersion = 13;
inline constexpr std::string_view kRs485MeteoPort = "rs485";
inline constexpr std::array<std::uint8_t, 8> kV10Magic{{'F', 'C', 'C', 'T', 'R', 'L', '1', '0'}};
inline constexpr std::array<std::uint8_t, 8> kV9Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '9'}};
inline constexpr std::array<std::uint8_t, 8> kV8Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '8'}};
inline constexpr std::array<std::uint8_t, 8> kV7Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '7'}};
inline constexpr std::array<std::uint8_t, 8> kV6Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '6'}};
inline constexpr std::array<std::uint8_t, 8> kV5Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '5'}};
inline constexpr std::array<std::uint8_t, 8> kV4Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '4'}};
inline constexpr std::array<std::uint8_t, 8> kV3Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '3'}};
inline constexpr std::array<std::uint8_t, 8> kV2Magic{{'F', 'C', 'C', 'T', 'R', 'L', '0', '2'}};
inline constexpr std::size_t kRemoteDeviceIdBytes = 104;
inline constexpr std::size_t kRemoteItemIdBytes = kRemoteDeviceIdBytes + 1 + kSocketMaxIdBytes;
inline constexpr std::size_t kMaxBlobBytes = kSettingsMaxBlobBytes;
inline constexpr std::int64_t kDebounceUs = 50'000;
inline constexpr std::int64_t kPressLockoutUs = 300'000;
inline constexpr unsigned kPressConfirmSamples = 3;
inline constexpr std::uint32_t kThermostatMaxDwellSeconds = 86'400;
inline constexpr std::int64_t kRetryUs = 1'000'000;
inline constexpr std::size_t kOperativeControllerCount = 7;
inline constexpr std::size_t kControllerCount = 11;
inline constexpr std::size_t kButtonsControllerCount = 8;
inline constexpr std::array<std::uint8_t, 8> kLeaksMagic{{'F', 'C', 'C', 'T', 'R', 'L', '1', '4'}};
inline constexpr std::uint8_t kLeaksStorageVersion = 14;
inline constexpr std::array<std::uint8_t, 8> kNtcMagic{{'F', 'C', 'C', 'T', 'R', 'L', '1', '5'}};
inline constexpr std::uint8_t kNtcStorageVersion = 15;
inline constexpr std::array<std::uint8_t, 8> kModbusServerMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '6'}};
inline constexpr std::uint8_t kModbusServerStorageVersion = 16;
inline constexpr std::array<std::uint8_t, 8> kModbusControlMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '7'}};
inline constexpr std::uint8_t kModbusControlStorageVersion = 17;
inline constexpr std::array<std::uint8_t, 8> kHeatingMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '8'}};
inline constexpr std::uint8_t kHeatingStorageVersion = 18;
inline constexpr std::array<std::uint8_t, 8> kHeatingMonitoringMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '1', '9'}};
inline constexpr std::uint8_t kHeatingMonitoringStorageVersion = 19;
inline constexpr std::array<std::uint8_t, 8> kBoilerProtectionMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '2', '0'}};
inline constexpr std::uint8_t kBoilerProtectionStorageVersion = 20;
inline constexpr std::array<std::uint8_t, 8> kPowerMagic{{'F', 'C', 'C', 'T', 'R', 'L', '2', '1'}};
inline constexpr std::uint8_t kPowerStorageVersion = 21;
inline constexpr std::array<std::uint8_t, 8> kBoilerPowerInterlockMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '2', '2'}};
inline constexpr std::uint8_t kBoilerPowerInterlockStorageVersion = 22;
inline constexpr std::array<std::uint8_t, 8> kHeatingPumpDelayMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '2', '3'}};
inline constexpr std::uint8_t kHeatingPumpDelayStorageVersion = 23;
inline constexpr std::array<std::uint8_t, 8> kHeatingFloorProbesMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '2', '4'}};
inline constexpr std::uint8_t kHeatingFloorProbesStorageVersion = 24;
inline constexpr std::array<std::uint8_t, 8> kThermostatDwellMagic{
    {'F', 'C', 'C', 'T', 'R', 'L', '2', '5'}};
inline constexpr std::uint8_t kThermostatDwellStorageVersion = 25;
inline constexpr std::size_t kModbusControllerIdBytes = 16;
inline constexpr std::size_t kModbusControllerItemIdBytes = 2 * kSocketMaxIdBytes + 1;
inline constexpr std::size_t kModbusControllerMetricBytes = 32;
inline constexpr std::size_t kLeakMaxSensors = 16;
inline constexpr std::size_t kRelayControllerCount = 2;
inline constexpr std::int64_t kMeteoStaleMs = 15'000;

/** @brief Internal exclusive/shared resource categories; protocol spellings remain at JSON
 * boundaries. */
enum class ResourceKind { Relay, Input, Sensor, AnalogInput };

/** @brief Autonomous thermostat direction, represented as text only at JSON boundaries. */
enum class ThermostatMode { Heating, Cooling };

/** @brief Physical Meteo protocol represented internally as an enum. */
enum class SensorProtocol : std::uint8_t { Dht22 = 1, OneWire = 2, ModbusRtu = 3, Ntc10k = 4 };

/** @brief Digital detector type. Stable byte values in stored controller settings. */
enum class SecuritySensorType : std::uint8_t { Reed = 1, Motion = 2, Window = 3, Hatch = 4 };

/** @brief One named, CRC-checked DS1990A-family credential in the local allowlist. */
struct SecurityKey {
    std::string id, name, address;
};

/** @brief Persistent common wiring, access credentials and monotonic delay policy. */
struct SecuritySettings {
    std::string sirenRelayId, readerPortId;
    std::uint16_t entryDelaySeconds = 15;
    std::uint16_t exitDelaySeconds = 30;
    std::vector<SecurityKey> keys;
};

/** @brief Local boiler heat-loss thresholds and optional incident actions. */
struct BoilerProtectionSettings {
    double targetC = 0, deltaC = 10;
    std::uint16_t delaySeconds = 300, restartOffSeconds = 5;
    bool restart = false, notify = false;
    std::string powerLineId;

    /** @brief Compare boiler protection thresholds, timing and incident responses.
     * @param other Protection policy to compare.
     * @return True when the complete policies match.
     */
    bool operator==(const BoilerProtectionSettings& other) const
    {
        return targetC == other.targetC && deltaC == other.deltaC
               && delaySeconds == other.delaySeconds && restartOffSeconds == other.restartOffSeconds
               && restart == other.restart && notify == other.notify
               && powerLineId == other.powerLineId;
    }
};

/** @brief Optional local temperature probe independent of the floor thermostat's control sensor. */
struct FloorProbeBinding {
    std::string thermostatId, meteoId;

    /** @brief Compare both endpoints of a floor probe assignment.
     * @param other Binding to check.
     * @return True when both thermostat and probe IDs match.
     */
    bool operator==(const FloorProbeBinding& other) const
    {
        return thermostatId == other.thermostatId && meteoId == other.meteoId;
    }
};

/** @brief Persistent outputs, thermostat groups, and monitoring probes for Heating. */
struct HeatingSettings {
    std::string boilerRelayId, pumpRelayId;
    std::vector<std::string> floorThermostatIds, airThermostatIds;
    std::vector<FloorProbeBinding> floorProbes;
    std::uint16_t valveOpenDelaySeconds = 180;
    std::optional<std::uint16_t> pumpOnDelaySeconds;
    std::uint16_t pumpOffDelaySeconds = 0;
    std::string supplyMeteoId, returnMeteoId, restartRelayId;
    std::string pumpSupplyMeteoId, pumpReturnMeteoId;
    BoilerProtectionSettings boilerProtection;

    /** @brief Find the configured floor probe.
     * @param id Floor thermostat ID.
     * @return Borrowed Meteo ID or an empty view.
     */
    std::string_view floor_probe(std::string_view id) const
    {
        const auto binding =
            std::find_if(floorProbes.begin(), floorProbes.end(), [&](const auto& probe) {
                return probe.thermostatId == id;
            });
        return binding == floorProbes.end() ? std::string_view{} : binding->meteoId;
    }

    /** @brief Check whether pump timing overrides are active.
     * @return True for an explicit start delay or nonzero stop delay.
     */
    bool has_pump_delays() const
    {
        return pumpOnDelaySeconds.has_value() || pumpOffDelaySeconds != 0;
    }

    /** @brief Check for boiler monitoring and restart assignments.
     * @return True when the extended controller record is required.
     */
    bool has_monitoring_bindings() const
    {
        return !supplyMeteoId.empty() || !returnMeteoId.empty() || !restartRelayId.empty();
    }

    /** @brief Check for nondefault protection settings or pump probes.
     * @return True when the protection extension must be stored.
     */
    bool has_protection_settings() const
    {
        return !(boilerProtection == BoilerProtectionSettings{}) || !pumpSupplyMeteoId.empty()
               || !pumpReturnMeteoId.empty();
    }

    /** @brief Compare the persisted heating configuration, including ordered probe bindings.
     * @param other Settings to compare.
     * @return True when outputs, zones, timing and protection settings match.
     */
    bool operator==(const HeatingSettings& other) const
    {
        return boilerRelayId == other.boilerRelayId && pumpRelayId == other.pumpRelayId
               && floorThermostatIds == other.floorThermostatIds
               && airThermostatIds == other.airThermostatIds && floorProbes == other.floorProbes
               && valveOpenDelaySeconds == other.valveOpenDelaySeconds
               && pumpOnDelaySeconds == other.pumpOnDelaySeconds
               && pumpOffDelaySeconds == other.pumpOffDelaySeconds
               && supplyMeteoId == other.supplyMeteoId && returnMeteoId == other.returnMeteoId
               && restartRelayId == other.restartRelayId
               && pumpSupplyMeteoId == other.pumpSupplyMeteoId
               && pumpReturnMeteoId == other.pumpReturnMeteoId
               && boilerProtection == other.boilerProtection;
    }

    /** @brief Detect changes to persisted heating settings.
     * @param other Candidate settings.
     * @return True when at least one setting differs.
     */
    bool operator!=(const HeatingSettings& other) const
    {
        return !(*this == other);
    }
};

/** @brief Local leak contact configuration and state-memory alarm latch. */
struct LeakSensor {
    std::string id, name, inputId;
    bool normallyClosed = false;
    bool latched = false;
};

/** @brief Persisted Modbus destination for one local digital button. */
struct ButtonRs485 {
    std::uint8_t address = 0;
    std::uint8_t channel = 0;
    ModbusMeteoControlAction action = ModbusMeteoControlAction::Toggle;

    /** @brief Compare a button destination and its action on the bus.
     * @param other Button assignment to check.
     * @return True when address, channel and action match.
     */
    bool operator==(const ButtonRs485& other) const
    {
        return address == other.address && channel == other.channel && action == other.action;
    }
};

/**
 * @brief Persisted row shared by the versioned module codecs.
 * @details Fields are interpreted by ControllerKind. state is the durable static
 * switch value; enabled is a thermostat or tank monitoring permission, never derived relay demand.
 * Meteo port/ROM bindings are sensor claims; meteoId is only a reusable reference.
 */
struct Item {
    std::string id, name, relayId, inputId;
    std::vector<LeakSensor> leakSensors;
    std::string portId, address;
    SensorProtocol sensorType = SensorProtocol::Dht22;
    ModbusMeteoBinding modbus;
    std::uint16_t ntcBeta = kNtc10kDefaultBeta;
    std::uint16_t ntcReferenceMv = kNtc10kDefaultReferenceMv;
    std::string meteoId;  ///< Local Meteo item ID or a qualified device/item reference.
    ThermostatMode mode = ThermostatMode::Heating;
    double setpointC = 22, hysteresisC = 1;
    std::uint32_t minOnSeconds = kThermostatMinimumCycleSeconds;  ///< Hold before regular OFF.
    std::uint32_t minOffSeconds = kThermostatMinimumCycleSeconds;  ///< Hold before regular ON.
    bool state = false;
    bool enabled = false;
    SecuritySensorType securityType = SecuritySensorType::Reed;
    bool entryDelay = false;
    std::string pumpRelayId, valveRelayId;
    std::vector<std::string> levelInputs;  ///< Ordered tank-level contacts or power-phase contacts.
    bool powerNotify = false;
    unsigned fillLevel = 2;
    std::string tankId;  ///< Empty, local tank ID, or remote device/tank ID.
    std::uint8_t daysMask = 0;
    std::uint16_t startMinute = 0, durationMinutes = 0;
    std::string targetDeviceId, targetItemId;  ///< Standalone button action.
    ControllerKind targetKind = ControllerKind::Lights;
    std::optional<ButtonRs485> buttonRs485;
};

/** @brief Persisted settings for one module, sharing the common board identity and commit bundle.
 */
struct Configuration {
    std::uint32_t revision = 1;
    bool enabled = false;
    std::string boardId;
    std::vector<Item> items;
    ModbusMeteoBusConfig rs485;
    ModbusMeteoServerConfig rs485Server;
    SecuritySettings security;
    HeatingSettings heating;
    bool armed = false;
    bool triggered = false;
    std::uint16_t securityLatchedZones =
        0;  ///< Alarm evidence in zone order, including pending writes.
};

/** @brief One bit per local day with a consumed schedule edge, only for years seen since boot. */
struct IrrigationYear {
    int year;
    std::bitset<366> days;
};

/** @brief One active guard or leak alarm, scoped to this boot and never written to flash. */
struct AlarmIdentity {
    std::uint64_t id = 0;
    bool restored = false;

    static AlarmIdentity create(bool restored = false);
    bool add_to(cJSON* target) const;
};

/**
 * @brief Non-persistent per-row debounce, observation and autonomous-control state.
 * @details A storage/I/O-failed flag command sets inhibited until explicit success.
 * Physical source edits advance bindingChangedAtMs, requiring a newer measurement.
 * Neither thermostatDemand nor inhibit is restored as a saved ON at boot.
 */
struct Runtime {
    bool leakOpen = false;  ///< RAM-only human permission, always false after boot/fault.
    std::uint32_t leakCloseSequence = 0;  ///< Closes, wet edges and outages in this boot/revision.
    bool leakFeedbackReady = false;  ///< Arm loss detection only after valid inputs and relay.
    AlarmIdentity leakAlarm;
    bool leakLatchDirty = false;
    bool leakStorageFault = false;  ///< Invalidate outstanding opens once per memory outage.
    std::array<std::uint32_t, kLeakMaxSensors> leakGeneration{};
    std::array<std::uint32_t, kLeakMaxSensors> leakTransitions{};
    std::uint16_t leakWetPending = 0;  ///< Wet samples seen by a status read before the worker.
    std::array<std::int64_t, kLeakMaxSensors> leakSampleAt{};
    std::int64_t leakDrySinceUs = -1;
    unsigned leakDrySamples = 0;
    std::int64_t irrigationStopUs = 0;
    std::int64_t irrigationLastMinute = -1;
    bool irrigationStartPending = false;
    std::vector<IrrigationYear> irrigationHistory;
    int irrigationWater = -1;
    std::uint32_t irrigationRelayGeneration = 0;
    std::int64_t irrigationWaterExpiry = 0;
    std::uint64_t irrigationWaterGeneration = 0;
    std::array<bool, 3> tankCandidate{}, tankWet{};
    std::array<std::uint32_t, 3> tankGeneration{};
    std::array<std::uint32_t, 3> tankTransitions{};
    std::array<std::int64_t, 3> tankSampleAt{{-1, -1, -1}};
    std::int64_t tankStableSinceUs = -1;
    std::int64_t tankWaterSinceMs = 0;  ///< Start of the current confirmed wet interval.
    unsigned tankSamples = 0;
    bool tankHealthy = false;
    bool tankAccepted = false;
    std::array<std::uint32_t, 2> tankRelayGeneration{};
    bool tankRelaySeen = false;
    bool baseline = false;
    bool armed = false;
    std::int64_t highSinceUs = -1;  ///< Logical release interval, independent of raw GPIO polarity.
    unsigned lowSamples = 0;  ///< Distinct pressed-contact samples after profile normalization.
    std::uint32_t inputTransitions = 0;  ///< Verified edges at the last button sample.
    std::int64_t lockoutUntilUs = 0;
    std::int64_t lastInputUs = -1;
    std::uint32_t inputGeneration = 0;
    bool seenRelay = false;
    std::uint32_t relayGeneration = 0;
    std::int64_t lastAttemptUs = -1;
    std::string error;
    std::uint32_t buttonRs485Ticket = 0;  ///< A current local UART job, never saved to storage.
    bool thermostatDemand = false;
    bool sensorHealthy = false;
    bool inhibited = false;
    std::string inhibitError;
    std::string sensorSignature;
    // Confirmed relay transition epoch; a negative marker forces a conservative startup OFF delay.
    std::int64_t transitionAtUs = -1;
    bool transitionValue = false;
    std::int64_t holdUntilUs = 0;
    std::string holdReason;
    // Only successful physical samples populate this per-Meteo-binding cache.
    bool cachedTemperature = false;
    double lastTemperatureC = 0;
    std::int64_t lastTemperatureMs = -1;
    std::int64_t lastTemperatureExpiryUs = 0;
    std::string cachedSensorSignature;
    std::int64_t meteoLogFirstSeenMs =
        -1;  ///< Allow acquisition to start before reporting a fault.
    bool meteoLoggedReading = false;  ///< First fresh measurement is reported once per binding.
    // Meteo physical binding edits require a sample strictly after this epoch.
    std::int64_t bindingChangedAtMs = -1;
    std::uint32_t meteoBindingRevision = 0;
    std::array<std::int8_t, 2> loggedOutputs{{-1, -1}};
    std::string loggedFault;
    std::int8_t loggedTankLevel = -1;
    bool loggedTankMonitoring = false;
    bool loggedIrrigationActive = false;
    std::uint16_t loggedLeakKnown = 0;
    std::uint16_t loggedLeakWet = 0;
};

/** @brief Reading resolved from the configured local Meteo item, regardless of transport. */
struct SelectedMeteoReading {
    bool available = false;
    double temperatureC = 0;
    std::optional<double> humidityPct;
    std::int64_t lastSuccessMs = -1;
    std::string error;
};

/** @brief Physical switch snapshots with separate validity flags for relay and optional input. */
struct Observation {
    HardwareIoChannelState relay, input;
    bool relayReady = false;
    bool inputReady = true;
};

/** @brief Static-switch transaction journal entry used for ordered actuation and best-effort
 * rollback. */
struct RelayChange {
    std::string id;
    bool target;
    bool previous;
    bool changed = false;
};

/** @brief Owned local temperature snapshot with source identity, absolute expiry and an unavailable
 * diagnostic. */
struct TemperatureSample {
    bool available = false;
    bool cached = false;
    double value = 0;
    std::int64_t expiresAtUs = 0;
    std::uint32_t remoteSequence = 0;
    std::string name, signature, error;
};

/** @brief Borrowed temperature authorization for a single controller cycle. Zero means local. */
struct TemperatureGuard {
    std::string_view sourceId;
    std::uint32_t remoteSequence = 0;
};

/**
 * @brief Fixed set of modules with independently owned storage for staged changes.
 * @details Boot, decoding and journal preparation can nest several copies. Each inline
 * array would consume over 4 KiB of a task's stack. Assign elements in place so references
 * to the live modules remain valid when a staged configuration is committed.
 */
class Configurations {
    using Modules = std::array<Configuration, kControllerCount>;
    std::unique_ptr<Modules> modules_ = std::make_unique<Modules>();

public:
    /** @brief Allocate a default module snapshot on the heap to keep the task stack small. */
    Configurations() = default;

    /** @brief Copy all modules into independently owned storage.
     * @param other Source snapshot, retained by its owner.
     */
    Configurations(const Configurations& other)
        : modules_(std::make_unique<Modules>(*other.modules_))
    {
    }

    /** @brief Copy every module without replacing the destination array.
     * @param other Snapshot to read.
     * @return Reference to the updated snapshot.
     */
    Configurations& operator=(const Configurations& other)
    {
        *modules_ = *other.modules_;
        return *this;
    }

    /** @brief Move module contents while keeping both backing arrays allocated.
     * @param other Source with valid but moved-from entries after assignment.
     * @return Reference to the destination snapshot.
     */
    Configurations& operator=(Configurations&& other) noexcept
    {
        *modules_ = std::move(*other.modules_);
        return *this;
    }

    /** @brief Report the fixed number of controller slots.
     * @return One slot per controller kind, including disabled modules.
     */
    static constexpr std::size_t size()
    {
        return kControllerCount;
    }

    /** @brief Access a module for editing.
     * @param i Controller index in [0, size()).
     * @return Borrowed module configuration.
     */
    Configuration& operator[](std::size_t i)
    {
        return (*modules_)[i];
    }

    /** @brief Inspect a module without copying its items.
     * @param i Controller index in [0, size()).
     * @return Read-only reference to the stored configuration.
     */
    const Configuration& operator[](std::size_t i) const
    {
        return (*modules_)[i];
    }

    /** @brief Start mutable traversal in controller order.
     * @return Iterator to the first slot.
     */
    auto begin()
    {
        return modules_->begin();
    }

    /** @brief Bound mutable traversal.
     * @return Iterator one past the last slot.
     */
    auto end()
    {
        return modules_->end();
    }

    /** @brief Start read-only traversal in controller order.
     * @return Constant iterator to the first slot.
     */
    auto begin() const
    {
        return modules_->cbegin();
    }

    /** @brief Bound read-only traversal.
     * @return Constant iterator one past the last slot.
     */
    auto end() const
    {
        return modules_->cend();
    }
};

static_assert(sizeof(Configurations) <= 64, "Controller snapshots must fit on small task stacks");
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

extern std::mutex controller_mutex;
extern std::mutex controller_mutation_mutex;
extern bool
    controller_save_active;  ///< True during settings persistence; guarded by controller_mutex.
extern bool leak_latch_commit_pending;  ///< New latches carried forward to a committed config.
extern bool leak_storage_shutdown_pending;  ///< Valve shutdown owed for a detected memory fault.
extern bool heating_storage_shutdown_pending;  ///< Heating must discard pre-fault readiness.
extern Configurations configurations;
extern std::array<std::vector<Runtime>, kControllerCount> runtimes;
extern bool initialized;
extern esp_err_t worker_error;
extern std::string service_error;

bool has_leaks_settings(const Configuration& config);
bool parse_leak_item(const cJSON* json, Item& item);
cJSON* leak_item_json(const Item& item);
cJSON* leaks_status_locked();
ControllerResult
update_leaks_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock);
void leaks_step_locked(bool allow_commit = true);
bool flush_leak_state_locked();
void carry_leak_latches(Configurations& replacement);
void leaks_off_locked();

bool parse_heating_update(const cJSON* request, Configuration& config, std::string& error);
bool has_heating_settings(const Configuration& config);
bool valid_heating_thermostats(const Configurations& configs);
bool valid_heating_probe(const Configurations& configs, std::string_view id);
bool add_boiler_protection_settings(cJSON* object,
                                    const BoilerProtectionSettings& settings,
                                    bool include_unassigned_power = false);
bool add_pump_delay_settings(cJSON* object, const HeatingSettings& settings);
bool add_floor_probe_settings(cJSON* object, const HeatingSettings& settings);
void heating_protection_load_locked();
void heating_protection_reset_locked();
cJSON* heating_alarm_status_locked();
void heating_step_locked(bool allow_start = true);
bool heating_off_locked();
bool heating_inhibited_locked();
void heating_set_inhibit_locked(std::string_view reason);
cJSON* heating_status_locked();
bool has_power_settings(const Configuration& config);

/** @brief Admission evidence for a local one- or three-phase power interlock. */
enum class PowerLineState { Present, Off, Unavailable };
inline constexpr std::int64_t kPowerInputFreshnessUs = 300'000;

/** @brief Freshness and input epochs of a selected local power line. */
struct PowerLineEvidence {
    PowerLineState state = PowerLineState::Unavailable;
    std::int64_t expiresAtUs = 0;
    std::uint32_t revision = 0;
    std::array<std::uint32_t, 3> generations{};
    std::uint64_t remoteGeneration = 0;
};

PowerLineEvidence power_line_evidence_locked(std::string_view id);
PowerLineEvidence remote_power_evidence(std::string_view id);
bool known_remote_power_line(std::string_view id);
bool add_remote_power_lines(cJSON* object);
esp_err_t pulse_remote_boiler_relay(std::string_view source,
                                    std::uint64_t generation,
                                    std::string_view relay,
                                    std::int64_t expiresAtUs,
                                    std::int64_t cutUs);
bool parse_power_item(const cJSON* json, Item& item);
bool add_power_item_settings(cJSON* object, const Item& item);
void power_reset_locked();
void power_step_locked();
cJSON* power_status_locked(bool include_catalogue = true);
ControllerResult
update_power_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock);

bool parse_irrigation_item(const cJSON* json, Item& item, bool backup = false);
cJSON* irrigation_item_json(const Item& item);
cJSON* irrigation_status_locked();
void irrigation_step_locked(bool allow_start = true);
void irrigation_off_locked();
int irrigation_tank_water(const std::string& id,
                          std::int64_t& expiry,
                          std::int64_t* waterSinceMs = nullptr);
esp_err_t open_local_water_valve(std::string_view tankId,
                                 std::string_view relayId,
                                 std::uint32_t relayGeneration,
                                 std::int64_t deadlineUs);
int remote_tank_water(std::string_view id,
                      std::int64_t nowUs,
                      std::int64_t& expiry,
                      std::uint64_t& generation);
esp_err_t open_remote_water_valve(std::string_view tankId,
                                  std::uint64_t generation,
                                  std::string_view relayId,
                                  std::uint32_t relayGeneration,
                                  std::int64_t deadlineUs);
bool add_remote_tanks(cJSON* root);
ControllerResult update_irrigation_locked(const cJSON* request,
                                          std::string& error,
                                          std::unique_lock<std::mutex>& lock);
ControllerResult set_irrigation_enabled_locked(std::size_t index,
                                               bool enabled,
                                               std::string& error,
                                               std::int64_t deadlineUs = 0);

bool parse_tank_item(const cJSON* json, Item& item, bool backup = false);
cJSON* tank_item_json(const Item& item);
cJSON* tanks_status_locked();
void tanks_step_locked(bool allow_start = true);
void tanks_off_locked(std::string_view reason = "Защитное отключение бака");
ControllerResult
update_tanks_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock);
ControllerResult tank_enabled_command(std::string_view id,
                                      bool enabled,
                                      std::string& error,
                                      bool limited,
                                      std::int64_t deadlineMs,
                                      std::uint32_t baseRevision = 0);
ControllerResult set_tank_enabled_locked(std::size_t index,
                                         bool enabled,
                                         std::string& error,
                                         std::int64_t deadlineUs = 0);

bool buttons_target_kind(ControllerKind kind);
bool parse_buttons_item(const cJSON* json, Item& item);
cJSON* buttons_item_json(const Item& item);
cJSON* buttons_status_locked(bool withTargets = true);
ControllerResult
update_buttons_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock);
void buttons_step_locked();
void reset_buttons_delivery();
bool has_buttons_settings(const Configuration& config);

const char* mode_id(ThermostatMode mode);

const char* sensor_id(SensorProtocol type);

const char* security_type_id(SecuritySensorType type);

bool normalize_security_address(std::string& address);

bool parse_security_module(const cJSON* json,
                           Configuration& parsed,
                           std::string& error,
                           bool backup);

cJSON* security_status_locked(bool withKeys = true);

ControllerResult update_security_locked(const cJSON* request,
                                        std::string& error,
                                        std::unique_lock<std::mutex>& lock);

void security_step_locked(bool allowCommit = true);
bool flush_security_state_locked();

void merge_security_evidence_locked(const Configuration& recovered);

void apply_security_config();

ControllerResult
set_security_armed_locked(bool armed, std::string& error, std::int64_t deadlineUs = 0);

void reset_security_runtime();

const char* resource_id(ResourceKind kind);

std::size_t index(ControllerKind kind);

bool valid_kind(ControllerKind kind);

const char* controller_id(ControllerKind kind);

Configurations defaults();

bool valid_id(std::string_view value);

bool remote_device_id(std::string_view id);

bool remote_item_id(std::string_view id);

bool valid_name(std::string_view text);

bool known_port(std::string_view id, bool relay);

bool known_sensor_port(std::string_view id);
bool known_voltage_input(std::string_view id);

bool normalize_address(std::string& address);

bool valid_configuration(const Configuration& config,
                         bool check_ports,
                         ControllerKind kind = ControllerKind::Sockets);

unsigned claim_count(const Configurations& configs, ResourceKind kind, std::string_view id);

bool sensor_conflict(const Configurations& configs, std::string_view port);

bool resource_conflict(const Configurations& configs, bool include_inputs);

std::size_t item_count(const Configurations& configs);

bool module_input_conflict(const Configuration& config);

std::uint32_t crc32(const std::uint8_t* data, std::size_t size);

void append_u32(std::vector<std::uint8_t>& bytes, std::uint32_t value);

void append_u16(std::vector<std::uint8_t>& bytes, std::uint16_t value);

void append_text(std::vector<std::uint8_t>& bytes, std::string_view text);

SettingsBytes encode_record(const Configurations& configs);

esp_err_t save(Configurations& configs, std::unique_lock<std::mutex>* lock = nullptr);

bool state_record_key(const SettingsBytes& record, StateJournalKey& key);

StateJournalPayload encode_states(const Configurations& configs);

esp_err_t apply_states(const StateJournalPayload& payload,
                       Configurations& configs,
                       std::uint8_t recordVersion);

void clear_states(Configurations& configs);

esp_err_t recover_guard_zones_locked(Configurations& proposed);

esp_err_t save_states(Configurations& configs);

esp_err_t save_protection_states(ControllerKind source);

void prepare_alarm_handoff(const SettingsBytes& record, const Configurations& replacement);

std::optional<std::uint16_t> pending_security_evidence();

void preserve_pending_alarms();

esp_err_t clear_guard_fallback();

bool confirm_leak_recovery_locked();

esp_err_t stage_states(const SettingsBytes& replacement,
                       const SettingsBytes& current,
                       const SettingsBytes& fallback,
                       std::uint16_t latchedZones);

esp_err_t load_states(Configurations& configs);

bool state_storage_healthy();

void consume_staging_error_locked();

bool recheck_state_storage_locked(bool manual = false);

void activate_state_record(const SettingsBytes& record);

void reset_state_storage();

const std::string& state_storage_error();

cJSON* state_storage_json_locked();

esp_err_t decode_legacy_record(const SettingsBytes& bytes, Configuration& result);

esp_err_t decode_record(const SettingsBytes& bytes, Configurations& result);

esp_err_t load(Configurations& result, bool& boardMismatch);

bool same_binding(const Item& a, const Item& b);

bool same_configuration(const Configuration& a, const Configuration& b);

std::optional<ControllerKind> modbus_control_kind(ModbusMeteoControlKind kind);
bool has_rs485_control_settings(const Configurations& configs);

Observation observe(const Configuration& config, const Item& item);

SocketResult unavailable(std::string& error, const char* message);

SocketResult expired(std::string& error);

bool deadline_expired(std::int64_t deadlineUs);

SocketResult set_state_locked(ControllerKind kind,
                              std::size_t item_index,
                              bool on,
                              std::string& error,
                              std::int64_t deadlineUs = 0,
                              bool localPress = false);

bool input_contact_closed(std::string_view id, bool level);

void baseline(Runtime& transient, const HardwareIoChannelState& input);

bool button_press(Runtime& transient,
                  const HardwareIoChannelState& rawInput,
                  std::string_view inputId);

void worker_step();

void worker(void*);

bool text_field(const cJSON* object,
                const char* key,
                std::string& value,
                std::size_t maximum,
                bool optional = false);

void rollback(std::vector<RelayChange>& changes);

esp_err_t apply_relay_recovery_policies();

void apply_meteo_config();

bool fresh_measurement(std::int64_t last, std::int64_t now);

TemperatureSample temperature_sample(std::string_view id);

TemperatureSample remote_temperature_sample(std::string_view id);

esp_err_t set_temperature_relay(std::string_view relayId,
                                std::int64_t expiresAtUs,
                                std::uint32_t relayGeneration,
                                TemperatureGuard temperature,
                                const HardwareRelayGuard* requiredOn = nullptr,
                                std::size_t count = 0);

bool add_remote_meteo(cJSON* root);

bool thermostat_binding(const Item& a, const Item& b);

bool thermostat_input(const Item& item, HardwareIoChannelState& input, std::string& error);

void confirmed_transition(Runtime& runtime, bool value, std::int64_t now, bool restart = false);

void inhibit_thermostat(std::size_t item_index, const std::string& error);

ControllerResult set_thermostat_enabled_locked(std::size_t item_index,
                                               bool enabled,
                                               std::string& error,
                                               std::int64_t deadlineUs = 0);

void thermostats_step_locked(bool allow_start = true);

cJSON* thermostats_status_locked();

bool add_age(cJSON* json, std::int64_t last, std::int64_t now);

cJSON* device_reading_json(const MeteoDeviceReading& device, bool enabled, std::int64_t now);

cJSON* meteo_status_locked(bool includeOneWireInventory = true);

bool parse_thermostat_item(const cJSON* json, Item& item, bool backup = false);

bool has_custom_thermostat_dwell(const Configuration& thermostats);

ControllerResult update_thermostats_locked(const cJSON* request,
                                           std::string& error,
                                           std::unique_lock<std::mutex>& lock);

bool parse_meteo_item(const cJSON* json, Item& item);
bool parse_meteo_bus(const cJSON* json, ModbusMeteoBusConfig& config);
bool add_meteo_bus(cJSON* root, const ModbusMeteoBusConfig& config);
bool parse_meteo_server(const cJSON* json, ModbusMeteoServerConfig& server);
bool add_meteo_server(cJSON* root, const ModbusMeteoServerConfig& server);
bool valid_meteo_server(const Configuration& config);
bool valid_modbus_controller_binding(const ModbusMeteoServerChannel& channel);
bool add_modbus_controller_catalog_locked(cJSON* root);
void read_modbus_controller_channels_locked(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint16_t* values,
                                            std::size_t count);
bool has_modbus_server_settings(const Configuration& config);
bool has_modbus_sensor_models(const Configuration& config);
bool add_meteo_binding(cJSON* root, const Item& item);
bool has_modbus_settings(const Configuration& config);
bool has_ntc_settings(const Configuration& config);
SelectedMeteoReading read_meteo_item(const Item& item,
                                     std::vector<MeteoDeviceReading>* devices = nullptr);

ControllerResult
update_meteo_locked(const cJSON* request, std::string& error, std::unique_lock<std::mutex>& lock);
void meteo_log_step_locked();

cJSON* status_locked(ControllerKind kind);

cJSON* resources_locked(bool includeSensorTypes = false);

cJSON* backup_module_json(const Configuration& config, ControllerKind kind);

bool parse_backup_module(const cJSON* json,
                         std::uint32_t revision,
                         Configuration& parsed,
                         std::string& error,
                         ControllerKind kind = ControllerKind::Sockets);

ControllerResult thermostat_enabled_command(std::string_view id,
                                            bool enabled,
                                            std::string& error,
                                            bool limited,
                                            std::int64_t deadlineMs,
                                            std::uint32_t baseRevision = 0);

}  // namespace fcplcn::controllers::detail

/** @endcond */
