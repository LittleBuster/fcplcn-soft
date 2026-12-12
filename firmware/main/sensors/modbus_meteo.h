/**
 * @file modbus_meteo.h
 * @brief Asynchronous Modbus RTU Meteo polling or register serving.
 */
#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "hardware/modbus_rtu.h"

/** @brief Wire settings shared by the client and server roles. */
using ModbusMeteoBusConfig = fcplcn::modbus_rtu::SerialConfig;

/** @brief Preset controlling register interpretation and binding validation. */
enum class ModbusMeteoSensorModel : std::uint8_t {
    Generic = 0,  ///< User-defined temperature and optional humidity registers.
    Ntc10k = 1,  ///< User-defined temperature register for an NTC-10K sensor.
    Fcplcn = 2  ///< FCPLCn input register map in tenths with an unavailable sentinel.
};

/** @brief Map one Modbus sensor to input or holding registers. */
struct ModbusMeteoBinding {
    std::uint8_t slaveAddress = 1;  ///< Unicast server address, 1 through 247.
    std::uint8_t channel = 1;  ///< Logical channel. Register addresses select the wire data.
    std::uint8_t function = 4;  ///< FC03 for holding registers or FC04 for input registers.
    std::uint16_t temperatureRegister = 0;  ///< Zero-based register containing a signed value.
    double temperatureScale = 0.1;  ///< Celsius per register count.
    std::int32_t humidityRegister = -1;  ///< -1 leaves humidity unassigned.
    double humidityScale = 0.1;  ///< Relative humidity percentage points per unsigned count.
    ModbusMeteoSensorModel sensorModel = ModbusMeteoSensorModel::Generic;  ///< Binding preset.
};

/** @brief Size of the FCPLCn input register and coil address spaces. */
inline constexpr std::uint16_t kModbusMeteoServerChannels = 32;
/** @brief Wire value reserved for an unavailable FCPLCn input register. */
inline constexpr std::uint16_t kModbusMeteoUnavailable = 0x8000;

/** @brief Measurement selected from a Meteo item. */
enum class ModbusMeteoMetric {
    Temperature,  ///< Celsius.
    Humidity  ///< Relative humidity in percent.
};
/** @brief Source of a server input register. */
enum class ModbusMeteoSource {
    Meteo,  ///< Cached measurement from a Meteo item.
    Cpu,  ///< Local chip temperature.
    Controller  ///< State or measurement exported by a configured controller.
};
/** @brief Controller families that can be bound to server coils. */
enum class ModbusMeteoControlKind : std::uint8_t {
    Lights = 1,  ///< Switch one light output.
    Sockets = 2,  ///< Switch one socket output.
    Thermostats = 3,  ///< Change one thermostat's operating permission.
    Tanks = 4,  ///< Change monitoring permission for one tank.
    Irrigation = 5,  ///< Change permission for one irrigation rule.
};
/** @brief Operation performed by the Modbus client for a physical button. */
enum class ModbusMeteoControlAction : std::uint8_t {
    On = 1,  ///< Write an asserted coil.
    Off = 2,  ///< Write a cleared coil.
    Toggle = 3  ///< Read the coil, then write the opposite value.
};

/** @brief Bind a server coil to one configured controller item. */
struct ModbusMeteoControlChannel {
    std::uint8_t channel = 0;  ///< One-based Modbus coil number.
    ModbusMeteoControlKind kind = ModbusMeteoControlKind::Lights;  ///< Owning controller family.
    std::string itemId;  ///< Stable item identifier within that controller.

    /**
     * @brief Compare complete coil mappings.
     * @param[in] other Mapping to compare with this one.
     * @return True when the coil number, controller family and item all match.
     */
    bool operator==(const ModbusMeteoControlChannel& other) const
    {
        return channel == other.channel && kind == other.kind && itemId == other.itemId;
    }
};

/** @brief Select the source of one exported Modbus input register. */
struct ModbusMeteoServerChannel {
    std::uint8_t channel;  ///< Register offset plus one.
    std::string meteoId;  ///< Stable sensor identifier used with the Meteo source.
    ModbusMeteoMetric metric;  ///< Measurement selected from the Meteo source.
    ModbusMeteoSource source = ModbusMeteoSource::Meteo;  ///< Provider of this register value.
    std::string controller{};  ///< Controller identifier used with the Controller source.
    std::string itemId{};  ///< Empty for module-wide state, zoneId/sensorId for a leak sensor.
    std::string statusMetric{};  ///< State or measurement identifier within the controller.
};

/**
 * @brief Compare all fields of two input register mappings.
 * @param[in] a First mapping.
 * @param[in] b Second mapping.
 * @return True when the mappings are identical.
 */
inline bool operator==(const ModbusMeteoServerChannel& a, const ModbusMeteoServerChannel& b)
{
    return a.channel == b.channel && a.meteoId == b.meteoId && a.metric == b.metric
           && a.source == b.source && a.controller == b.controller && a.itemId == b.itemId
           && a.statusMetric == b.statusMetric;
}

/** @brief Role selection, address and input register and coil exports. */
struct ModbusMeteoServerConfig {
    bool enabled = false;  ///< Selects the server role on the single RS-485 port.
    std::uint8_t address = 1;  ///< Local unicast address.
    std::vector<ModbusMeteoServerChannel> channels;  ///< Configured input register mappings.
    std::vector<ModbusMeteoControlChannel> controls{};  ///< Configured coil mappings.
};

/**
 * @brief Compare two complete Modbus server configurations.
 * @param[in] a First server configuration.
 * @param[in] b Second server configuration.
 * @return True when all settings and both ordered mapping lists match.
 */
inline bool operator==(const ModbusMeteoServerConfig& a, const ModbusMeteoServerConfig& b)
{
    return a.enabled == b.enabled && a.address == b.address && a.channels == b.channels
           && a.controls == b.controls;
}

/** @brief Per-item settings passed to the polling worker. */
struct ModbusMeteoConfig {
    std::string id;  ///< Stable Meteo item ID.
    ModbusMeteoBinding binding;  ///< Sensor address, registers and scales.
};

/** @brief Cached temperature sample and optional humidity for one Meteo item. */
struct ModbusMeteoReading {
    bool available = false;  ///< True when the current Celsius value is usable.
    double temperatureC = 0;  ///< Last temperature in degrees Celsius.
    std::optional<double> humidityPct;  ///< Relative humidity in percent when available.
    std::int64_t lastSuccessMs = -1;  ///< Monotonic time of last valid temperature in milliseconds.
    std::string error;  ///< Includes optional humidity failure even when temperature is available.
};

/** @brief Passive exchange counters for one remote unicast address. */
struct ModbusMeteoAddressDiagnostics {
    std::uint8_t address = 0;  ///< Destination address of the observed requests.
    std::uint32_t replies = 0;  ///< Valid replies with no exception.
    std::uint32_t timeouts = 0;  ///< Exchanges that timed out.
    std::uint32_t crcErrors = 0;  ///< Replies rejected for an invalid checksum.
    std::uint32_t exceptions = 0;  ///< Valid Modbus exception replies.
    std::uint32_t otherErrors = 0;  ///< Other transport or reply validation failures.
    std::int64_t lastReplyAgeMs =
        -1;  ///< Milliseconds since an intact reply or exception, or -1 before the first.
};

/** @brief Snapshot of one configured server input register. */
struct ModbusMeteoServerRegister {
    std::uint8_t channel = 0;  ///< One-based configured channel.
    std::optional<std::uint16_t> value;  ///< Raw word, absent when the source is unavailable.
};

/** @brief Accepted diagnostic read and its eventual result. */
struct ModbusMeteoProbe {
    std::uint32_t id = 0;  ///< Nonzero probe identifier once accepted.
    std::uint8_t address = 0;  ///< Target unicast address.
    std::uint8_t function = 0;  ///< FC03 or FC04.
    std::uint16_t registerOffset = 0;  ///< Zero-based address within the selected register space.
    bool pending = false;  ///< True while the worker still owes a result.
    std::optional<std::uint16_t> value;  ///< Raw wire value.
    std::string error;  ///< Diagnostic when the probe fails or is canceled.
};

/** @brief Owned snapshot of the Modbus worker configuration and diagnostic results. */
struct ModbusMeteoDiagnostics {
    bool supported = false;  ///< Active board has an implemented RS-485 port.
    bool server = false;  ///< Configured role is server when true.
    ModbusMeteoBusConfig bus;  ///< Applied serial configuration.
    std::string error;  ///< Startup or bus diagnostic, empty when neither is recorded.
    std::vector<ModbusMeteoAddressDiagnostics> addresses;  ///< Client exchanges by address.
    std::vector<ModbusMeteoServerRegister> channels;  ///< Current values of server registers.
    std::optional<ModbusMeteoProbe> probe;  ///< Latest diagnostic read, if one was accepted.
};

/**
 * @brief Compare the wire settings of two polling or serving configurations.
 * @param[in] a First serial configuration.
 * @param[in] b Second serial configuration.
 * @return True when baud rate, parity and stop bit count match.
 */
inline bool modbus_meteo_same_bus(const ModbusMeteoBusConfig& a, const ModbusMeteoBusConfig& b)
{
    return a.baudRate == b.baudRate && a.parity == b.parity && a.stopBits == b.stopBits;
}

/**
 * @brief Compare complete sensor bindings to determine whether cached readings can be reused.
 * @param[in] a First binding.
 * @param[in] b Second binding.
 * @return True when all binding fields match.
 */
inline bool operator==(const ModbusMeteoBinding& a, const ModbusMeteoBinding& b)
{
    return a.slaveAddress == b.slaveAddress && a.channel == b.channel && a.function == b.function
           && a.temperatureRegister == b.temperatureRegister
           && a.temperatureScale == b.temperatureScale && a.humidityRegister == b.humidityRegister
           && a.humidityScale == b.humidityScale && a.sensorModel == b.sensorModel;
}

/**
 * @brief Check whether the baud rate, parity and stop bit count are supported.
 * @param[in] config Candidate wire settings.
 * @return True if the settings are in the supported ranges.
 */
inline bool modbus_meteo_valid_bus(const ModbusMeteoBusConfig& config)
{
    using fcplcn::modbus_rtu::Parity;
    return config.baudRate >= 1200 && config.baudRate <= 115200 && config.stopBits >= 1
           && config.stopBits <= 2
           && (config.parity == Parity::None || config.parity == Parity::Even
               || config.parity == Parity::Odd);
}

/**
 * @brief Validate one polling binding against the selected sensor model and register limits.
 * @param[in] binding Candidate register mapping and scales.
 * @return True when the binding can be scheduled.
 */
inline bool modbus_meteo_valid_binding(const ModbusMeteoBinding& binding)
{
    using Model = ModbusMeteoSensorModel;
    if (binding.sensorModel == Model::Fcplcn
        && (binding.channel > kModbusMeteoServerChannels || binding.function != 4
            || binding.temperatureRegister != binding.channel - 1
            || binding.humidityRegister >= kModbusMeteoServerChannels
            || binding.temperatureScale != 0.1 || binding.humidityScale != 0.1))
        return false;
    return binding.slaveAddress >= 1 && binding.slaveAddress <= 247 && binding.channel >= 1
           && binding.channel <= 247 && (binding.function == 3 || binding.function == 4)
           && binding.humidityRegister >= -1 && binding.humidityRegister <= UINT16_MAX
           && (binding.sensorModel != Model::Ntc10k || binding.humidityRegister == -1)
           && std::isfinite(binding.temperatureScale) && binding.temperatureScale > 0
           && binding.temperatureScale <= 1000 && std::isfinite(binding.humidityScale)
           && binding.humidityScale > 0 && binding.humidityScale <= 1000;
}

/**
 * @brief Start the Modbus task once after activation of the board profile.
 * @return ESP_OK on startup or when the board has no supported RS-485 port.
 */
esp_err_t modbus_meteo_init();

/**
 * @brief Update the active role and bindings without waiting for the UART.
 * @param active Whether the Meteo module requests polling.
 * @param bus Shared serial settings, validated by the controller.
 * @param configurations Stable unique item IDs and their device register bindings.
 * @param server Server role with input register and coil mappings. Takes precedence over polling.
 */
void modbus_meteo_configure(bool active,
                            const ModbusMeteoBusConfig& bus,
                            const std::vector<ModbusMeteoConfig>& configurations,
                            const ModbusMeteoServerConfig& server = {});

/** @brief Check whether a captured UART job belongs to the applied configuration.
 * @param generation Generation captured when the job started.
 * @return True when the snapshot generation is still current.
 * @note Performs no UART work and may be called with the controller mutex held.
 */
bool modbus_meteo_generation_current(std::uint64_t generation);

/** @brief Snapshot one server request from the selected Meteo and chip temperature sources.
 * @param server Configuration associated with the request.
 * @param first Zero-based register offset.
 * @param[out] values Buffer of `count` registers. Unavailable readings use 0x8000.
 * @param count Number of consecutive registers requested.
 */
void modbus_meteo_server_read_channels(const ModbusMeteoServerConfig& server,
                                       std::uint16_t first,
                                       std::uint16_t* values,
                                       std::size_t count);

/** @brief Snapshot the confirmed states of a consecutive range of assigned coils.
 * @param server Configuration associated with the request.
 * @param first Zero-based coil offset.
 * @param[out] packed Bytes of LSB-first coil states, initially cleared.
 * @param count Number of coils requested.
 * @return Zero for success, a Modbus exception code, or 0xff to suppress a stale response.
 */
std::uint8_t modbus_meteo_server_read_coils(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint8_t* packed,
                                            std::size_t count);

/** @brief Apply one addressed coil write through its owning controller.
 * @param server Configuration associated with the request.
 * @param offset Zero-based coil offset.
 * @param value Explicit output state requested by the client.
 * @param deadlineUs Absolute monotonic command deadline in microseconds.
 * @param generation Generation captured by the worker for the received request.
 * @return Zero for success, a Modbus exception code, or 0xff to suppress a stale response.
 */
std::uint8_t modbus_meteo_server_write_coil(const ModbusMeteoServerConfig& server,
                                            std::uint16_t offset,
                                            bool value,
                                            std::int64_t deadlineUs,
                                            std::uint64_t generation);

/** @brief Queue a local physical button action for the exclusive UART worker.
 * @param address Target Modbus address, 1–247.
 * @param channel One-based coil number, 1–32.
 * @param action Explicit on/off or read-then-toggle.
 * @return A nonzero request ticket, or zero when unavailable or busy.
 * @note Performs no UART work and may be called with the controller mutex held.
 */
std::uint32_t modbus_meteo_queue_control(std::uint8_t address,
                                         std::uint8_t channel,
                                         ModbusMeteoControlAction action);

/** @brief Check whether the button and binding for a queued command are still current.
 * @param ticket Request ticket from the queue.
 * @return True when the local controller still authorizes the command.
 */
bool modbus_meteo_control_current(std::uint32_t ticket);

/** @brief Publish the terminal result back to the owning button.
 * @param ticket Request ticket from the queue.
 * @param error Borrowed diagnostic, empty after confirmed success.
 */
void modbus_meteo_control_completed(std::uint32_t ticket, std::string_view error);

/**
 * @brief Return a cached sample without reading the UART.
 * @param[in] id Stable Meteo item identifier.
 * @return Owned sample with failed or stale data marked unavailable.
 */
ModbusMeteoReading modbus_meteo_read(std::string_view id);

/**
 * @brief Snapshot the applied bus role, activity and latest probe without UART I/O.
 * @return Owned diagnostics for the current role.
 */
ModbusMeteoDiagnostics modbus_meteo_diagnostics();

/** @brief Queue one FC03/FC04 read in CLIENT mode without changing the configured bindings.
 * @param address Target Modbus address, 1–247.
 * @param function Read function, 3 or 4.
 * @param registerOffset Zero-based register offset.
 * @param[out] accepted Accepted probe, including its identifier, on success.
 * @return ESP_OK, INVALID_ARG for invalid input, INVALID_STATE for an unavailable client, or
 * NOT_FINISHED when a diagnostic probe is already in progress.
 */
esp_err_t modbus_meteo_probe(std::uint8_t address,
                             std::uint8_t function,
                             std::uint16_t registerOffset,
                             ModbusMeteoProbe& accepted);

#ifdef FCPLCN_MODBUS_METEO_TESTING
/**
 * @brief Execute one production task iteration synchronously in the host test.
 * @return True if a due job was processed.
 */
bool modbus_meteo_test_step();
#endif
