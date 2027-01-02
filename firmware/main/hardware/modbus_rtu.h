/**
 * @file modbus_rtu.h
 * @brief Modbus RTU client and server on the active board's half-duplex RS-485 port.
 */
#pragma once

#include "modbus_rtu_codec.h"
#include "esp_err.h"
#include <optional>

namespace fcplcn::modbus_rtu {

/** @brief Parity bit configuration for an eight-bit serial character. */
enum class Parity {
    None,  ///< No parity bit.
    Even,  ///< Total number of set bits including parity is even.
    Odd  ///< Total number of set bits including parity is odd.
};

/** @brief Wire settings applied to the active half-duplex port. */
struct SerialConfig {
    std::uint32_t baudRate = 9600;  ///< Symbols per second, from 1200 through 115200.
    Parity parity = Parity::Even;  ///< UART parity mode.
    std::uint8_t stopBits = 1;  ///< One or two stop bits per character.
};

/** @brief Transport outcome and response validation result for one exchange. */
struct ExchangeResult {
    /** ESP_OK means a reply was received. Check its status before using data. */
    esp_err_t transportError;
    std::optional<Response> reply{};  ///< Decode result borrowing the caller's receive frame.
};

/** @brief Optional check that a queued command may still be transmitted after waiting for idle. */
struct ExchangeGuard {
    std::int64_t deadlineUs = 0;  ///< Absolute monotonic transmission deadline in microseconds.
    /** @brief Optional predicate that must still hold immediately before transmission. */
    bool (*current)(void* context) = nullptr;
    void* context = nullptr;  ///< Borrowed predicate context. Must outlive exchange().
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
 * @param[in] guard Optional deadline and binding check before transmission.
 * @return Transport error or the separately validated Modbus reply, including exceptions.
 * @note Concurrent calls return INVALID_STATE. Do not call from an ISR or while holding
 * a controller/I/O lock. No implicit writes, broadcast requests or automatic retries.
 */
ExchangeResult exchange(const Request& request,
                        Frame& received,
                        std::uint32_t responseTimeoutMs = 500,
                        const ExchangeGuard& guard = {});

/**
 * @brief Listen for and handle at most one frame on the configured port.
 * @param address This server's unicast address, from 1 through 247.
 * @param registerCount Number of readable input registers starting at offset zero.
 * @param reader Non-owning callback that fills one validated read range.
 * @param context Borrowed callback context, valid until the call returns.
 * @param listenTimeoutMs Wait for bus activity, 1–5000 ms. An active frame has
 * a separate bounded receive budget based on the configured baud rate.
 * @param coils Optional addressed output state and SET handlers.
 * @param generation Server configuration generation. Change this on every role or mapping
 * change to discard frames queued for a previous configuration, even at unchanged baud.
 * @return ESP_OK after replying or ignoring a frame, ESP_ERR_TIMEOUT with no
 * complete frame, or a UART/configuration error.
 * @note Runs on a background task without holding an application lock. The
 * callback must not perform UART operations or wait for fresh measurements.
 */
esp_err_t serve_once(std::uint8_t address,
                     std::uint16_t registerCount,
                     InputRegistersReader reader,
                     void* context,
                     std::uint32_t listenTimeoutMs = 100,
                     const ServerCoils& coils = {},
                     std::uint64_t generation = 0);

}  // namespace fcplcn::modbus_rtu
