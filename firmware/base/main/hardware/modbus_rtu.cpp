/**
 * @file modbus_rtu.cpp
 * @brief Serialize RTU traffic over the ESP32-S3 UART and its RS-485 transceiver.
 */
#include "modbus_rtu.h"

#include <algorithm>
#include <mutex>

#include "board_profile.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_rom_gpio.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "hal/uart_ll.h"
#include "soc/gpio_sig_map.h"

namespace fcplcn::modbus_rtu {
namespace {

constexpr int kRxBufferBytes = 512;
constexpr int kTxBufferBytes = 1024;
constexpr int kEventQueueLength = 16;
constexpr int kFifoThreshold = 64;
constexpr int kPollTimeoutUs = 100000;
constexpr std::uint32_t kDirectionSetupUs = 5;

struct Timing {
    std::uint32_t bitsPerCharacter;
    std::uint16_t interCharacterBits;
    std::uint32_t interFrameUs;
};

struct Port {
    uart_port_t uart;
    int txGpio;
    int directionGpio;
    QueueHandle_t events;
    std::size_t emptyTxSpace;
    SerialConfig config;
    Timing timing;
};

std::mutex exchangeMutex;
std::optional<Port> port;
std::int64_t discardUntilUs = 0;

/**
 * @brief Divide a bounded nonnegative value rounding up.
 * @param[in] value Numerator with room for divisor minus one.
 * @param[in] divisor Positive denominator.
 * @return Quotient rounded toward the next integer.
 */
constexpr std::uint32_t ceil_div(std::uint32_t value, std::uint32_t divisor)
{
    return (value + divisor - 1) / divisor;
}

/**
 * @brief Calculate line timings from the actual character format and baud rate.
 * @param[in] config Validated serial settings.
 * @return RTU gap thresholds and bits required for one character.
 */
Timing line_timing(const SerialConfig& config)
{
    const std::uint32_t bits = 9 + (config.parity != Parity::None) + config.stopBits;
    const auto gapBits =
        config.baudRate > 19200 ? ceil_div(750 * config.baudRate, 1000000) : ceil_div(3 * bits, 2);
    const auto frameUs =
        config.baudRate > 19200 ? 1750U : ceil_div(3500000 * bits, config.baudRate);
    return {bits, static_cast<std::uint16_t>(gapBits), frameUs};
}

/**
 * @brief Round a positive wait up to a FreeRTOS tick.
 * @param[in] microseconds Remaining wait budget.
 * @return At least one tick.
 */
TickType_t wait_ticks(std::int64_t microseconds)
{
    constexpr auto tickUs = 1000000 / configTICK_RATE_HZ;
    return static_cast<TickType_t>((microseconds + tickUs - 1) / tickUs);
}

/**
 * @brief Leave the transceiver receiving before and after releasing the UART.
 * @param[in] uart Port owned by this driver.
 * @param[in] txGpio Transmit pin held at mark idle for an automatic transceiver.
 * @param[in] directionGpio Output that enables the RS-485 transmitter when HIGH,
 * or a negative value for a transceiver that controls direction in hardware.
 */
void release_port(uart_port_t uart, int txGpio, int directionGpio)
{
    const bool automaticDirection = directionGpio < 0;
    const auto idlePin = static_cast<gpio_num_t>(automaticDirection ? txGpio : directionGpio);
    gpio_set_level(idlePin, automaticDirection ? 1 : 0);
    esp_rom_gpio_connect_out_signal(idlePin, SIG_GPIO_OUT_IDX, false, false);
    gpio_set_direction(idlePin, GPIO_MODE_OUTPUT);
    uart_driver_delete(uart);
    // The UART driver disables its retired GPIO outputs during deletion.
    gpio_set_direction(idlePin, GPIO_MODE_OUTPUT);
}

/**
 * @brief Wait for an event bounded by a monotonic deadline rather than a tick count.
 * @param[in] line Configured port.
 * @param[in] deadlineUs Latest time to start a wait.
 * @param[out] event Next available UART event.
 * @return True when an event was dequeued, including one that wakes the task late.
 */
bool next_event(const Port& line, std::int64_t deadlineUs, uart_event_t& event)
{
    while (true) {
        const auto remaining = deadlineUs - esp_timer_get_time();
        if (remaining <= 0)
            return false;
        if (xQueueReceive(line.events, &event, wait_ticks(remaining)) == pdTRUE)
            return true;
    }
}

/**
 * @brief Clear both receive buffers and notifications before sending.
 * @param[in] line Configured port with a single queue consumer.
 * @return Result of flushing the UART receive path.
 */
esp_err_t discard_input(const Port& line)
{
    const auto error = uart_flush_input(line.uart);
    xQueueReset(line.events);
    return error;
}

/**
 * @brief Include bytes still in the UART, below the software event threshold.
 * @param[in] line Configured port.
 * @return True if the receiver has activity or its idle state cannot be verified.
 */
bool rx_in_progress(const Port& line)
{
    std::size_t buffered = 0;
    auto* uart = UART_LL_GET_HW(line.uart);
    return uart_get_buffered_data_len(line.uart, &buffered) != ESP_OK || buffered != 0
           || uart_ll_get_rxfifo_len(uart) != 0 || uart->fsm_status.st_urx_out != 0
           || uxQueueMessagesWaiting(line.events) != 0;
}

/**
 * @brief Drop stale input and require a full silent interval before owning the bus.
 * @param[in] line Configured port, still receiving with its transmitter disabled.
 * @return ESP_OK after silence, or a timeout or UART error.
 */
esp_err_t wait_for_idle(const Port& line)
{
    const auto notBefore = std::max(discardUntilUs, esp_timer_get_time());
    const auto deadline = notBefore + kPollTimeoutUs;
    while (true) {
        const auto error = discard_input(line);
        if (error != ESP_OK)
            return error;
        const auto quiet = std::max(notBefore, esp_timer_get_time()) + line.timing.interFrameUs;
        if (quiet > deadline)
            return ESP_ERR_TIMEOUT;
        uart_event_t ignored{};
        // During the recovery interval wait without repeatedly flushing an actively noisy bus.
        if (esp_timer_get_time() < notBefore) {
            if (next_event(line, notBefore, ignored) || rx_in_progress(line))
                continue;
        }
        if (!next_event(line, quiet, ignored) && !rx_in_progress(line))
            return ESP_OK;
    }
}

/**
 * @brief Drain a single RTU frame delimited by the UART receive idle interrupt.
 * @param[in] line Configured port.
 * @param[in] deadline Latest time to capture the end of the candidate frame.
 * @param[out] frame Empty destination for the captured bytes.
 * @return ESP_OK for a delimited frame, or a timeout, line or size error.
 */
esp_err_t read_frame(const Port& line, std::int64_t deadline, Frame& frame)
{
    uart_event_t event{};
    while (next_event(line, deadline, event)) {
        if (esp_timer_get_time() > deadline)
            return ESP_ERR_TIMEOUT;
        if (event.type != UART_DATA)
            return ESP_ERR_INVALID_RESPONSE;
        if (event.size > frame.bytes.size() - frame.size)
            return ESP_ERR_INVALID_SIZE;
        const auto count =
            uart_read_bytes(line.uart, frame.bytes.data() + frame.size, event.size, 0);
        if (count < 0 || static_cast<std::size_t>(count) != event.size)
            return ESP_ERR_INVALID_RESPONSE;
        frame.size += event.size;
        if (event.timeout_flag) {
            // The first interrupt marks t1.5. Require a full quiet window before
            // accepting this candidate, including any bytes not yet in the RX ring.
            const auto quiet = esp_timer_get_time() + line.timing.interFrameUs;
            if (next_event(line, quiet, event) || rx_in_progress(line))
                return ESP_ERR_INVALID_RESPONSE;
            return frame.size > 0 ? ESP_OK : ESP_ERR_INVALID_SIZE;
        }
    }
    return ESP_ERR_TIMEOUT;
}

/**
 * @brief Wait for the buffered bytes to reach the UART and for the last stop bit.
 * @param[in] line Configured port.
 * @param[in] outgoing Frame already queued for UART transmission.
 * @return ESP_OK after returning to receive, or a timeout or UART error.
 */
esp_err_t wait_for_tx(const Port& line, const Frame& outgoing)
{
    const auto wireUs =
        ceil_div(outgoing.size * line.timing.bitsPerCharacter * 1000000U, line.config.baudRate);
    const auto deadline = esp_timer_get_time() + wireUs + kPollTimeoutUs;
    while (true) {
        const auto remaining = deadline - esp_timer_get_time();
        if (remaining <= 0)
            return ESP_ERR_TIMEOUT;
        std::size_t space = 0;
        const auto error = uart_get_tx_buffer_free_size(line.uart, &space);
        if (error != ESP_OK)
            return error;
        // The SDK's TX_DONE fast path can see an idle UART before its ISR has loaded
        // the ring's first bytes. Require the empty ring before waiting for TX_DONE.
        if (space == line.emptyTxSpace) {
            const auto sent = uart_wait_tx_done(line.uart, wait_ticks(remaining));
            return sent == ESP_OK && line.directionGpio >= 0 ? uart_set_rts(line.uart, 1) : sent;
        }
        vTaskDelay(1);
    }
}

/**
 * @brief Wait out a possible late response before issuing another request.
 * @param[in] responseTimeoutMs Reply budget used for the failed exchange.
 */
void require_resynchronization(std::uint32_t responseTimeoutMs)
{
    // RTU has no transaction ID. Give a timed-out device another full reply window
    // to finish while we are still receiving, before allowing any new request.
    discardUntilUs = esp_timer_get_time() + 1000LL * responseTimeoutMs;
}

}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Configure the fitted active port and leave the transceiver in receive mode.
 * @param[in] config Requested bus-wide UART format.
 * @return ESP_OK after configuration, or a profile, ownership, format or driver error.
 * @endcond
 */
esp_err_t configure(const SerialConfig& config)
{
    const auto& wiring = board_profile_active().rs485;
    if (!wiring || !wiring->driverImplemented)
        return ESP_ERR_NOT_SUPPORTED;
    if (config.baudRate < 1200 || config.baudRate > 115200 || config.stopBits < 1
        || config.stopBits > 2)
        return ESP_ERR_INVALID_ARG;
    if (config.parity != Parity::None && config.parity != Parity::Even
        && config.parity != Parity::Odd)
        return ESP_ERR_INVALID_ARG;

    std::unique_lock lock(exchangeMutex, std::try_to_lock);
    if (!lock.owns_lock())
        return ESP_ERR_INVALID_STATE;
    if (port) {
        const auto& current = port->config;
        if (current.baudRate == config.baudRate && current.parity == config.parity
            && current.stopBits == config.stopBits)
            return ESP_OK;
        release_port(port->uart, port->txGpio, port->directionGpio);
        port.reset();
    }

    const auto uart = static_cast<uart_port_t>(wiring->uart);
    const bool manualDirection = wiring->directionGpio >= 0;
    if (uart_is_driver_installed(uart))
        return ESP_ERR_INVALID_STATE;
    QueueHandle_t events = nullptr;
    auto error =
        uart_driver_install(uart, kRxBufferBytes, kTxBufferBytes, kEventQueueLength, &events, 0);
    if (error != ESP_OK)
        return error;

    uart_config_t device{};
    device.baud_rate = static_cast<int>(config.baudRate);
    device.data_bits = UART_DATA_8_BITS;
    device.parity = config.parity == Parity::Even  ? UART_PARITY_EVEN
                    : config.parity == Parity::Odd ? UART_PARITY_ODD
                                                   : UART_PARITY_DISABLE;
    device.stop_bits = config.stopBits == 2 ? UART_STOP_BITS_2 : UART_STOP_BITS_1;
    device.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
    device.source_clk = UART_SCLK_DEFAULT;
    error = uart_param_config(uart, &device);
    if (error == ESP_OK)
        error = uart_set_mode(uart, manualDirection ? UART_MODE_RS485_HALF_DUPLEX : UART_MODE_UART);
    if (error == ESP_OK && manualDirection)
        error = uart_set_rts(uart, 1);
    if (error == ESP_OK)
        error = uart_set_rx_full_threshold(uart, kFifoThreshold);
    if (error == ESP_OK)
        error = uart_disable_rx_intr(uart);
    const auto timing = line_timing(config);
    if (error == ESP_OK) {
        // The public IDF API accepts whole symbols. ESP32-S3's threshold is in bit
        // times, which lets us capture t1.5 without a 10-ms FreeRTOS tick.
        uart_ll_set_rx_tout(UART_LL_GET_HW(uart), timing.interCharacterBits);
        uart_set_always_rx_timeout(uart, true);
        error = uart_enable_rx_intr(uart);
    }
    if (error == ESP_OK)
        error = uart_enable_intr_mask(uart, UART_INTR_FRAM_ERR);
    std::size_t emptyTxSpace = 0;
    if (error == ESP_OK)
        error = uart_get_tx_buffer_free_size(uart, &emptyTxSpace);
    if (error == ESP_OK)
        error = uart_set_pin(uart,
                             wiring->txGpio,
                             wiring->rxGpio,
                             manualDirection ? wiring->directionGpio : UART_PIN_NO_CHANGE,
                             UART_PIN_NO_CHANGE);
    if (error != ESP_OK) {
        release_port(uart, wiring->txGpio, wiring->directionGpio);
        return error;
    }
    port = Port{uart, wiring->txGpio, wiring->directionGpio, events, emptyTxSpace, config, timing};
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Execute a single validated RTU request without retrying.
 * @param[in] request Modbus function, destination, address range and optional write data.
 * @param[out] received Caller-owned reply storage.
 * @param[in] responseTimeoutMs Maximum wait for a complete frame after transmission.
 * @return UART result and the separately decoded Modbus reply, if captured.
 * @endcond
 */
ExchangeResult exchange(const Request& request, Frame& received, std::uint32_t responseTimeoutMs)
{
    received.size = 0;
    Frame outgoing;
    if (responseTimeoutMs == 0 || responseTimeoutMs > 5000 || !encode_request(request, outgoing))
        return {ESP_ERR_INVALID_ARG};
    if (!board_profile_active().rs485)
        return {ESP_ERR_NOT_SUPPORTED};
    std::unique_lock lock(exchangeMutex, std::try_to_lock);
    if (!lock.owns_lock() || !port)
        return {ESP_ERR_INVALID_STATE};
    const auto& line = *port;

    auto error = wait_for_idle(line);
    if (error != ESP_OK)
        return {error};
    if (line.directionGpio >= 0) {
        error = uart_set_rts(line.uart, 0);  // Physical HIGH enables the transmitter.
        if (error == ESP_OK)
            esp_rom_delay_us(kDirectionSetupUs);
    }
    if (error == ESP_OK) {
        const auto written = uart_write_bytes(line.uart, outgoing.bytes.data(), outgoing.size);
        error = written >= 0 && static_cast<std::size_t>(written) == outgoing.size
                    ? wait_for_tx(line, outgoing)
                    : ESP_FAIL;
    }
    if (error != ESP_OK) {
        release_port(line.uart, line.txGpio, line.directionGpio);
        port.reset();
        require_resynchronization(responseTimeoutMs);
        return {error};
    }
    const auto deadline = esp_timer_get_time() + 1000LL * responseTimeoutMs;
    error = read_frame(line, deadline, received);
    if (error != ESP_OK) {
        received.size = 0;
        require_resynchronization(responseTimeoutMs);
        return {error};
    }
    auto sent = request;
    if (sent.writeSize != 0) {
        // Writes end with data followed by the CRC. Use the transmitted copy even if
        // the caller reused the receive buffer as input.
        sent.writeData = outgoing.bytes.data() + outgoing.size - 2 - sent.writeSize;
    }
    const auto response = decode_response(sent, received);
    if (response.status != ResponseStatus::Ok && response.status != ResponseStatus::Exception)
        require_resynchronization(responseTimeoutMs);
    return {ESP_OK, response};
}

}  // namespace fcplcn::modbus_rtu
