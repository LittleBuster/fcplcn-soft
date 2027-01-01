/** @file usb_console.h @brief Bounded USB Serial/JTAG transport shared with the log console. */
#pragma once
#include <cstddef>
#include <string_view>
#include "esp_err.h"

namespace fcplcn::usb {
/** @brief Transport counters since boot. Only the USB console worker accesses them. */
struct Diagnostics {
    unsigned recovered = 0;  ///< Brief link drops resolved within the confirmation interval.
    unsigned disconnects = 0;  ///< Confirmed transitions from attached to disconnected.
    unsigned retries = 0;  ///< Transmit retries after the driver queued zero bytes.
    unsigned failures = 0;  ///< Blocks the driver failed to accept in full.
};

/** @brief Snapshot the link and write counters without recording terminal input. */
Diagnostics diagnostics();
/** @brief Attach an interrupt-driven driver to the default USB console. */
esp_err_t init();
/** @brief Confirm a missing host over several ticks before invalidating a session. */
bool connected();
/** @brief Receive a block, returning zero periodically to let the caller check idle time. */
std::size_t receive(char* data, std::size_t size);
/** @brief A stalled reader can miss output without disconnecting the USB host. */
enum class SendResult { Sent, WriteFailed, Disconnected };
/** @brief Send a bounded chunk without waiting indefinitely for an absent reader. */
SendResult send(std::string_view bytes);
}  // namespace fcplcn::usb
