/**
 * @file can_bus.h
 * @brief Bounded Classic CAN transport over the board's TWAI transceiver.
 */
#pragma once

#include <array>
#include <cstdint>
#include "esp_err.h"

struct cJSON;

namespace fcplcn::can {
/** @brief Classic CAN data frame or remote transmission request. */
struct Frame {
    std::uint32_t id = 0;  ///< 11-bit standard or 29-bit extended identifier.
    std::array<std::uint8_t, 8> data{};  ///< Payload storage for data frames.
    std::uint8_t length = 0;  ///< Payload length or requested response length in bytes.
    bool extended = false;  ///< True for a 29-bit identifier.
    bool remote = false;  ///< True for a request without a transmitted payload.
};

/** @brief Start the active profile's CAN transport. Listen-only mode sends no ACK or frames. */
esp_err_t start(std::uint32_t bitrate, bool listenOnly = true);
esp_err_t stop();

/** @brief Read the next frame from a bounded FIFO without blocking. */
esp_err_t receive(Frame& frame);

/** @brief Transmit one frame and wait for completion. A timed-out frame may still be in flight. */
esp_err_t transmit(const Frame& frame, std::uint32_t timeoutMs);

/** @brief Build an owned transport status snapshot without removing pending frames. */
cJSON* status_json();
}  // namespace fcplcn::can
