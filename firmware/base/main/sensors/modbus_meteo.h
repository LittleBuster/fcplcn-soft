/**
 * @file modbus_meteo.h
 * @brief Asynchronous Modbus RTU temperature and humidity acquisition.
 */
#pragma once

#include <cmath>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "hardware/modbus_rtu.h"

using ModbusMeteoBusConfig = fcplcn::modbus_rtu::SerialConfig;

struct ModbusMeteoBinding {
    std::uint8_t slaveAddress = 1;
    std::uint8_t channel = 1;  ///< Logical channel. Register addresses select the wire data.
    std::uint8_t function = 4;
    std::uint16_t temperatureRegister = 0;
    double temperatureScale = 0.1;
    std::int32_t humidityRegister = -1;  ///< -1 leaves humidity unassigned.
    double humidityScale = 0.1;
};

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

inline bool modbus_meteo_same_bus(const ModbusMeteoBusConfig& a, const ModbusMeteoBusConfig& b)
{
    return a.baudRate == b.baudRate && a.parity == b.parity && a.stopBits == b.stopBits;
}

inline bool operator==(const ModbusMeteoBinding& a, const ModbusMeteoBinding& b)
{
    return a.slaveAddress == b.slaveAddress && a.channel == b.channel && a.function == b.function
           && a.temperatureRegister == b.temperatureRegister
           && a.temperatureScale == b.temperatureScale && a.humidityRegister == b.humidityRegister
           && a.humidityScale == b.humidityScale;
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
    return binding.slaveAddress >= 1 && binding.slaveAddress <= 247 && binding.channel >= 1
           && binding.channel <= 247 && (binding.function == 3 || binding.function == 4)
           && binding.humidityRegister >= -1 && binding.humidityRegister <= UINT16_MAX
           && std::isfinite(binding.temperatureScale) && binding.temperatureScale > 0
           && binding.temperatureScale <= 1000 && std::isfinite(binding.humidityScale)
           && binding.humidityScale > 0 && binding.humidityScale <= 1000;
}

/**
 * @brief Start the isolated polling task once after activation of the board profile.
 * @return ESP_OK on startup or when the board has no supported RS-485 port.
 */
esp_err_t modbus_meteo_init();

/**
 * @brief Update the active bindings without acquiring the UART or waiting for a poll.
 * @param active Whether the Meteo module requests polling.
 * @param bus Shared serial settings, validated by the controller.
 * @param configurations Stable unique item IDs and their device register bindings.
 */
void modbus_meteo_configure(bool active,
                            const ModbusMeteoBusConfig& bus,
                            const std::vector<ModbusMeteoConfig>& configurations);

/** @brief Return an owned sample snapshot. Failed or stale data is unavailable. */
ModbusMeteoReading modbus_meteo_read(std::string_view id);

#ifdef FCPLCN_MODBUS_METEO_TESTING
/** @brief Execute one due production poll synchronously in the host test. */
bool modbus_meteo_test_step();
#endif
