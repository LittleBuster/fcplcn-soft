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

using ModbusMeteoBusConfig = fcplcn::modbus_rtu::SerialConfig;

enum class ModbusMeteoSensorModel : std::uint8_t { Generic = 0, Ntc10k = 1, Fcplcn = 2 };

struct ModbusMeteoBinding {
    std::uint8_t slaveAddress = 1;
    std::uint8_t channel = 1;  ///< Logical channel. Register addresses select the wire data.
    std::uint8_t function = 4;
    std::uint16_t temperatureRegister = 0;
    double temperatureScale = 0.1;
    std::int32_t humidityRegister = -1;  ///< -1 leaves humidity unassigned.
    double humidityScale = 0.1;
    ModbusMeteoSensorModel sensorModel = ModbusMeteoSensorModel::Generic;
};

inline constexpr std::uint16_t kModbusMeteoServerChannels = 32;
inline constexpr std::uint16_t kModbusMeteoUnavailable = 0x8000;

enum class ModbusMeteoMetric { Temperature, Humidity };
enum class ModbusMeteoSource { Meteo, Cpu, Controller };
enum class ModbusMeteoControlKind : std::uint8_t {
    Lights = 1,
    Sockets = 2,
    Thermostats = 3,
    Tanks = 4,
    Irrigation = 5,
};
enum class ModbusMeteoControlAction : std::uint8_t { On = 1, Off = 2, Toggle = 3 };

struct ModbusMeteoControlChannel {
    std::uint8_t channel = 0;  ///< One-based Modbus coil number.
    ModbusMeteoControlKind kind = ModbusMeteoControlKind::Lights;
    std::string itemId;

    bool operator==(const ModbusMeteoControlChannel& other) const
    {
        return channel == other.channel && kind == other.kind && itemId == other.itemId;
    }
};

struct ModbusMeteoServerChannel {
    std::uint8_t channel;
    std::string meteoId;
    ModbusMeteoMetric metric;
    ModbusMeteoSource source = ModbusMeteoSource::Meteo;
    std::string controller{};
    std::string itemId{};  ///< Empty for module-wide state, zoneId/sensorId for a leak sensor.
    std::string statusMetric{};
};

inline bool operator==(const ModbusMeteoServerChannel& a, const ModbusMeteoServerChannel& b)
{
    return a.channel == b.channel && a.meteoId == b.meteoId && a.metric == b.metric
           && a.source == b.source && a.controller == b.controller && a.itemId == b.itemId
           && a.statusMetric == b.statusMetric;
}

struct ModbusMeteoServerConfig {
    bool enabled = false;  ///< Selects the server role on the single RS-485 port.
    std::uint8_t address = 1;
    std::vector<ModbusMeteoServerChannel> channels;
    std::vector<ModbusMeteoControlChannel> controls{};
};

inline bool operator==(const ModbusMeteoServerConfig& a, const ModbusMeteoServerConfig& b)
{
    return a.enabled == b.enabled && a.address == b.address && a.channels == b.channels
           && a.controls == b.controls;
}

struct ModbusMeteoConfig {
    std::string id;  ///< Stable Meteo item ID.
    ModbusMeteoBinding binding;
};

struct ModbusMeteoReading {
    bool available = false;
    double temperatureC = 0;
    std::optional<double> humidityPct;
    std::int64_t lastSuccessMs = -1;  ///< Monotonic time of the last valid temperature sample.
    std::string error;  ///< Includes optional humidity failure even when temperature is available.
};

struct ModbusMeteoAddressDiagnostics {
    std::uint8_t address = 0;
    std::uint32_t replies = 0;
    std::uint32_t timeouts = 0;
    std::uint32_t crcErrors = 0;
    std::uint32_t exceptions = 0;
    std::uint32_t otherErrors = 0;
    std::int64_t lastReplyAgeMs =
        -1;  ///< Time since an intact reply, including a Modbus exception.
};

struct ModbusMeteoServerRegister {
    std::uint8_t channel = 0;  ///< One-based configured channel.
    std::optional<std::uint16_t> value;  ///< Raw word, absent when the source is unavailable.
};

struct ModbusMeteoProbe {
    std::uint32_t id = 0;
    std::uint8_t address = 0;
    std::uint8_t function = 0;
    std::uint16_t registerOffset = 0;
    bool pending = false;
    std::optional<std::uint16_t> value;  ///< Raw wire value.
    std::string error;
};

struct ModbusMeteoDiagnostics {
    bool supported = false;
    bool server = false;
    ModbusMeteoBusConfig bus;
    std::string error;
    std::vector<ModbusMeteoAddressDiagnostics> addresses;
    std::vector<ModbusMeteoServerRegister> channels;
    std::optional<ModbusMeteoProbe> probe;
};

inline bool modbus_meteo_same_bus(const ModbusMeteoBusConfig& a, const ModbusMeteoBusConfig& b)
{
    return a.baudRate == b.baudRate && a.parity == b.parity && a.stopBits == b.stopBits;
}

inline bool operator==(const ModbusMeteoBinding& a, const ModbusMeteoBinding& b)
{
    return a.slaveAddress == b.slaveAddress && a.channel == b.channel && a.function == b.function
           && a.temperatureRegister == b.temperatureRegister
           && a.temperatureScale == b.temperatureScale && a.humidityRegister == b.humidityRegister
           && a.humidityScale == b.humidityScale && a.sensorModel == b.sensorModel;
}

inline bool modbus_meteo_valid_bus(const ModbusMeteoBusConfig& config)
{
    using fcplcn::modbus_rtu::Parity;
    return config.baudRate >= 1200 && config.baudRate <= 115200 && config.stopBits >= 1
           && config.stopBits <= 2
           && (config.parity == Parity::None || config.parity == Parity::Even
               || config.parity == Parity::Odd);
}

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
 * @param deadlineUs Absolute monotonic command deadline.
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

/** @brief Return an owned sample snapshot. Failed or stale data is unavailable. */
ModbusMeteoReading modbus_meteo_read(std::string_view id);

/** @brief Snapshot the currently applied bus role, activity and latest probe. No UART I/O. */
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
/** @brief Execute one production task iteration synchronously in the host test. */
bool modbus_meteo_test_step();
#endif
