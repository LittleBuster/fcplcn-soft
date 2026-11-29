/**
 * @file modbus_rtu.h
 * @brief Modbus RTU client on the active board's half-duplex RS-485 port.
 */
#pragma once

#include "modbus_rtu_codec.h"
#include "esp_err.h"
#include <optional>

namespace fcplcn::modbus_rtu {

enum class Parity { None, Even, Odd };

struct SerialConfig {
    std::uint32_t baudRate = 9600;
    Parity parity = Parity::Even;
    std::uint8_t stopBits = 1;
};

struct ExchangeResult {
    /** ESP_OK means a reply was received. Check its status before using data. */
    esp_err_t transportError;
    std::optional<Response> reply{};
};

/**
 * @brief Configure the active board's fitted port in receive mode. Sends no traffic.
 * @param[in] config Bus-wide settings: 8 data bits, 1200–115200 baud, 1 or 2 stop bits.
 * @return ESP_OK, NOT_SUPPORTED for a board without the port, INVALID_STATE while
 * busy, or a UART configuration error. Repeating the same configuration is harmless.
 */
esp_err_t configure(const SerialConfig& config);

/**
 * @brief Run one bounded unicast exchange from a background task.
 * @param[in] request Function, remote address, register range and optional write bytes.
 * @param[out] received Owns the captured frame. The result's data view borrows this storage.
 * @param[in] responseTimeoutMs Deadline to receive the complete frame, 1–5000 ms after TX.
 * @return Transport error or the separately validated Modbus reply, including exceptions.
 * @note Concurrent calls return INVALID_STATE. Do not call from an ISR or while holding
 * a controller/I/O lock. No implicit writes, broadcast requests or automatic retries.
 */
ExchangeResult
exchange(const Request& request, Frame& received, std::uint32_t responseTimeoutMs = 500);

}  // namespace fcplcn::modbus_rtu
