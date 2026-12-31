/**
 * @file usb_serial_jtag.h
 * @brief In-memory USB serial transport for console tests.
 */
#pragma once
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include <deque>
#include <string>

namespace usb_test {
inline unsigned ticks = 0, link_at = 0, writes = 0;
inline std::deque<int> results;
inline std::string sent;
}  // namespace usb_test

/**
 * @brief Advance simulated USB time while waiting for the host.
 * @param ticks FreeRTOS ticks to wait.
 */
inline void usb_test_delay(TickType_t ticks)
{
    usb_test::ticks += ticks;
}

struct usb_serial_jtag_driver_config_t {
    std::size_t tx_buffer_size, rx_buffer_size;
};

/**
 * @brief Accept a test USB serial driver installation.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
inline esp_err_t usb_serial_jtag_driver_install(const usb_serial_jtag_driver_config_t*)
{
    return ESP_OK;
}

/**
 * @brief Compare the simulated time with the scheduled USB connection.
 * @return True if the virtual console is connected.
 */
inline bool usb_serial_jtag_is_connected()
{
    return usb_test::ticks >= usb_test::link_at;
}

/**
 * @brief Simulate an idle USB receive queue.
 * @return Number of bytes read from the test input.
 */
inline int usb_serial_jtag_read_bytes(void*, std::size_t, TickType_t)
{
    return 0;
}

/**
 * @brief Capture transmitted bytes using the scripted partial-write count.
 * @param data Buffer used for the test transfer.
 * @param size Number of bytes.
 * @return Number of bytes written to the captured console.
 */
inline int usb_serial_jtag_write_bytes(const void* data, std::size_t size, TickType_t)
{
    using namespace usb_test;
    ++writes;
    int n = static_cast<int>(size);
    if (!results.empty()) {
        n = results.front();
        results.pop_front();
    }
    if (n > 0)
        sent.append(static_cast<const char*>(data), n);
    return n;
}
