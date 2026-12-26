/** @file usb_console.cpp @brief USB Serial/JTAG driver and VFS coexistence. */
#include "usb_console.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace fcplcn::usb {
namespace {
Diagnostics counters;
bool online = false;
// In IDF 6.1 the 3 ms SOF tolerance rounds down to zero at 100 Hz.
// Wait at least 40 ms even if the first delay straddles a tick boundary.
constexpr TickType_t kConfirmTicks = pdMS_TO_TICKS(40) + 1;
}  // namespace

/** @brief Read counters owned by the console task.
 * @return Copy of link and transmission statistics.
 */
Diagnostics diagnostics()
{
    return counters;
}

/** @brief Route both standard output and console I/O through the same driver.
 * @return Driver status. No UART pins are used.
 */
esp_err_t init()
{
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    usb_serial_jtag_driver_config_t config{};
    config.tx_buffer_size = 2048;
    config.rx_buffer_size = 2048;
    const auto result = usb_serial_jtag_driver_install(&config);
    if (result == ESP_OK)
        usb_serial_jtag_vfs_use_driver();
    return result;
#else
    return ESP_ERR_NOT_SUPPORTED;
#endif
}

/** @brief Confirm link loss before consuming input or sending an echo.
 * @return False only when the host stays absent throughout the confirmation period.
 */
bool connected()
{
    for (TickType_t tick = 0;; ++tick) {
        if (usb_serial_jtag_is_connected()) {
            if (tick && online)
                ++counters.recovered;
            online = true;
            return true;
        }
        if (tick == kConfirmTicks)
            break;
        vTaskDelay(1);
    }
    if (online)
        ++counters.disconnects;
    online = false;
    return false;
}

/** @brief Wait for a bounded input chunk.
 * @param[out] data Destination bytes.
 * @param size Capacity of the caller buffer.
 * @return Received byte count or zero on timeout.
 */
std::size_t receive(char* data, std::size_t size)
{
    const int n = usb_serial_jtag_read_bytes(data, size, pdMS_TO_TICKS(100));
    return n > 0 ? static_cast<std::size_t>(n) : 0;
}

/** @brief Submit one small data block to the USB transmit ring.
 * @param bytes Borrowed block of up to 256 bytes.
 * @return Delivery to the driver, a transmit failure, or a confirmed disconnect.
 */
SendResult send(std::string_view bytes)
{
    // Split the existing write timeout across two attempts. Only a zero result
    // guarantees that no bytes were queued, so never replay a partial frame.
    for (int attempt = 0; attempt < 2; ++attempt) {
        if (!connected())
            return SendResult::Disconnected;
        if (attempt)
            ++counters.retries;
        const int sent =
            usb_serial_jtag_write_bytes(bytes.data(), bytes.size(), pdMS_TO_TICKS(150));
        if (sent == static_cast<int>(bytes.size()))
            return SendResult::Sent;
        if (sent != 0)
            break;
    }
    ++counters.failures;
    return SendResult::WriteFailed;
}
}  // namespace fcplcn::usb
