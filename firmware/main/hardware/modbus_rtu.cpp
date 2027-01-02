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
constexpr std::int64_t kRxStatePollUs = 25;

struct Timing {
    std::uint32_t bitsPerCharacter;
    std::uint16_t interCharacterBits;
    std::uint32_t interFrameUs;
    std::uint32_t frameTailUs;
};

struct Port {
    uart_port_t uart;
    int txGpio;
    int directionGpio;
    QueueHandle_t events;
    std::size_t emptyTxSpace;
    SerialConfig config;
    Timing timing;
    std::uint64_t serverGeneration = 0;
};

std::mutex exchangeMutex;
std::optional<Port> port;
std::int64_t discardUntilUs = 0;
bool serverNeedsIdle = false;  // Client traffic or a broken frame may have unread bytes.
Frame lastServerReply;  // Automatic transceivers can loop their own transmission into RX.

/** @brief Compare complete ADUs for local echo filtering.
 * @param a First complete frame. @param b Second complete frame.
 * @return True when both frames carry the same bytes and length.
 */
bool same_frame(const Frame& a, const Frame& b)
{
    return a.size == b.size && std::equal(a.bytes.data(), a.bytes.data() + a.size, b.bytes.data());
}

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
    const auto characterTimeoutUs = ceil_div(gapBits * 1000000, config.baudRate);
    return {bits, static_cast<std::uint16_t>(gapBits), frameUs, frameUs - characterTimeoutUs};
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
 * @brief Verify the remainder of t3.5 without consuming the next UART event.
 * @param line Configured port, including the actual programmed t1.5 threshold.
 * @param timeoutUs Monotonic time when the UART idle notification was observed.
 * @return True when no new receive activity was observed before the boundary.
 */
bool frame_gap_elapsed(const Port& line, std::int64_t timeoutUs)
{
    const auto boundary = timeoutUs + line.timing.frameTailUs;
    while (true) {
        const auto remaining = boundary - esp_timer_get_time();
        if (remaining <= 0)
            return true;
        if (rx_in_progress(line))
            return false;
        // A tick exceeds the entire guard at common baud rates. Inspect the
        // UART state directly so the next legal frame stays in the RX queue.
        constexpr auto tickUs = 1000000 / configTICK_RATE_HZ;
        if (remaining > tickUs + kRxStatePollUs)
            vTaskDelay(1);
        else {
            // Take a final sample immediately before the boundary when the
            // receiver is still quiet.
            const auto until = boundary - esp_timer_get_time();
            if (until > 0)
                esp_rom_delay_us(std::clamp<std::int64_t>(until - 1, 1, kRxStatePollUs));
        }
    }
}

/**
 * @brief Drop stale input and require a full silent interval before owning the bus.
 * @param[in] line Configured port, still receiving with its transmitter disabled.
 * @param[in] listenDeadline Optional server wait limit, including recovery time.
 * @return ESP_OK after silence, or a timeout or UART error.
 */
esp_err_t wait_for_idle(const Port& line, std::optional<std::int64_t> listenDeadline = std::nullopt)
{
    const auto notBefore = std::max(discardUntilUs, esp_timer_get_time());
    const auto recoveryDeadline = notBefore + kPollTimeoutUs;
    const auto deadline = std::min(recoveryDeadline, listenDeadline.value_or(recoveryDeadline));
    while (true) {
        const auto error = discard_input(line);
        if (error != ESP_OK)
            return error;
        const auto quiet = std::max(notBefore, esp_timer_get_time()) + line.timing.interFrameUs;
        if (quiet > deadline) {
            // If recovery outlasts one server listen, yield until its budget expires.
            const auto remaining = deadline - esp_timer_get_time();
            if (listenDeadline && remaining > 0)
                vTaskDelay(wait_ticks(remaining));
            return ESP_ERR_TIMEOUT;
        }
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
 * @param[in] deadline Latest time to capture the frame or detect activity in server mode.
 * @param[out] frame Empty destination for the captured bytes.
 * @param[in] finishServerRequest Give an active frame its own bounded receive budget.
 * @param[in] localEcho Optional client's transmitted frame already observed at TX completion.
 * @return ESP_OK for a delimited frame, or a timeout, line or size error.
 */
esp_err_t read_frame(const Port& line,
                     std::int64_t deadline,
                     Frame& frame,
                     bool finishServerRequest = false,
                     const Frame* localEcho = nullptr)
{
    uart_event_t event{};
    while (true) {
        const bool received = next_event(line, deadline, event);
        if (finishServerRequest && (received || rx_in_progress(line))) {
            // A short request may still be entirely below the FIFO interrupt
            // threshold at the end of the idle wait. Let it finish without
            // extending the deadline again when subsequent bytes arrive.
            const auto byteWithGapUs =
                ceil_div((line.timing.bitsPerCharacter + line.timing.interCharacterBits) * 1000000U,
                         line.config.baudRate);
            deadline = esp_timer_get_time()
                       + static_cast<std::int64_t>(kMaxFrameBytes) * byteWithGapUs
                       + line.timing.interFrameUs;
            finishServerRequest = false;
            if (!received)
                continue;
        }
        const auto receivedAt = esp_timer_get_time();
        if (!received || receivedAt > deadline)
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
            if (localEcho && same_frame(frame, *localEcho)) {
                frame.size = 0;
                localEcho = nullptr;
                continue;
            }
            if (!frame_gap_elapsed(line, receivedAt))
                return ESP_ERR_INVALID_RESPONSE;
            return frame.size > 0 ? ESP_OK : ESP_ERR_INVALID_SIZE;
        }
    }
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
 * @brief Transmit a frame and return the configured transceiver to receive mode.
 * @param[in] line Configured port with no other UART owner.
 * @param[in] outgoing Complete ADU ready for transmission.
 * @return ESP_OK after the final stop bit, or the UART or timeout error.
 */
esp_err_t send_frame(const Port& line, const Frame& outgoing)
{
    if (line.directionGpio >= 0) {
        const auto error = uart_set_rts(line.uart, 0);  // Physical HIGH enables TX.
        if (error != ESP_OK)
            return error;
        esp_rom_delay_us(kDirectionSetupUs);
    }
    const auto written = uart_write_bytes(line.uart, outgoing.bytes.data(), outgoing.size);
    return written >= 0 && static_cast<std::size_t>(written) == outgoing.size
               ? wait_for_tx(line, outgoing)
               : ESP_FAIL;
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
    lastServerReply.size = 0;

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
 * @param[in] guard Optional deadline and binding validity check before transmission.
 * @return UART result and the separately decoded Modbus reply, if captured.
 * @endcond
 */
ExchangeResult exchange(const Request& request,
                        Frame& received,
                        std::uint32_t responseTimeoutMs,
                        const ExchangeGuard& guard)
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
    serverNeedsIdle = true;
    lastServerReply.size = 0;

    auto error =
        wait_for_idle(line, guard.deadlineUs > 0 ? std::optional{guard.deadlineUs} : std::nullopt);
    if (error != ESP_OK)
        return {error};
    if ((guard.current && !guard.current(guard.context))
        || (guard.deadlineUs > 0 && esp_timer_get_time() >= guard.deadlineUs))
        return {ESP_ERR_INVALID_STATE};
    error = send_frame(line, outgoing);
    if (error != ESP_OK) {
        release_port(line.uart, line.txGpio, line.directionGpio);
        port.reset();
        require_resynchronization(responseTimeoutMs);
        return {error};
    }
    const auto deadline = esp_timer_get_time() + 1000LL * responseTimeoutMs;
    const bool mayEcho = line.directionGpio < 0 && rx_in_progress(line);
    error = read_frame(line, deadline, received, false, mayEcho ? &outgoing : nullptr);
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

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Receive and handle at most one frame on a port owned by this worker.
 * @param[in] address Unicast address from 1 through 247.
 * @param[in] registerCount Number of readable input registers.
 * @param[in] reader Non-owning callback invoked for a valid range.
 * @param[in,out] context Borrowed opaque callback context.
 * @param[in] listenTimeoutMs Idle receive budget before a candidate starts.
 * @param[in] coils Optional addressed output state and SET handlers.
 * @param[in] generation Server role and mapping generation, independent of the UART format.
 * @return ESP_OK after handling or discarding a frame, or a timeout or port error.
 * @endcond
 */
esp_err_t serve_once(std::uint8_t address,
                     std::uint16_t registerCount,
                     InputRegistersReader reader,
                     void* context,
                     std::uint32_t listenTimeoutMs,
                     const ServerCoils& coils,
                     std::uint64_t generation)
{
    if (address < 1 || address > 247 || registerCount == 0 || reader == nullptr
        || listenTimeoutMs == 0 || listenTimeoutMs > 5000)
        return ESP_ERR_INVALID_ARG;
    const auto& wiring = board_profile_active().rs485;
    if (!wiring || !wiring->driverImplemented)
        return ESP_ERR_NOT_SUPPORTED;

    std::unique_lock lock(exchangeMutex, std::try_to_lock);
    if (!lock.owns_lock() || !port)
        return ESP_ERR_INVALID_STATE;
    auto& line = *port;
    const auto deadline = esp_timer_get_time() + 1000LL * listenTimeoutMs;
    if (line.serverGeneration != generation) {
        // A dormant client leaves RX running. Never apply an old FC05 to a new coil map.
        // Keep the idle requirement across timeouts until both RX queues have been drained.
        line.serverGeneration = generation;
        lastServerReply.size = 0;
        serverNeedsIdle = true;
    }
    if (serverNeedsIdle) {
        const auto error = wait_for_idle(line, deadline);
        if (error != ESP_OK)
            return error;
        serverNeedsIdle = false;
    }

    Frame request;
    auto error = read_frame(line, deadline, request, true);
    if (error != ESP_OK) {
        // Never start parsing the tail of a damaged or truncated frame as a new request.
        serverNeedsIdle = error != ESP_ERR_TIMEOUT || request.size != 0 || rx_in_progress(line);
        return error == ESP_ERR_TIMEOUT ? error : ESP_OK;
    }
    const bool echoed = same_frame(request, lastServerReply);
    lastServerReply.size = 0;
    if (echoed)
        return ESP_OK;

    Frame reply;
    if (!encode_server_reply(request, address, registerCount, reader, context, reply, coils))
        return ESP_OK;
    // The application may have needed time to copy a sample. If a new frame
    // already started, drop the reply instead of driving a busy bus.
    if (rx_in_progress(line))
        return ESP_OK;

    error = send_frame(line, reply);
    if (error == ESP_OK) {
        // A successful FC05 response equals its request. Suppress only an echo
        // observed during TX, so a later identical SET is still acknowledged.
        if (reply.bytes[1] != static_cast<std::uint8_t>(Function::WriteSingleCoil)
            || (line.directionGpio < 0 && rx_in_progress(line)))
            lastServerReply = reply;
    } else {
        serverNeedsIdle = true;
        release_port(line.uart, line.txGpio, line.directionGpio);
        port.reset();
    }
    return error;
}

}  // namespace fcplcn::modbus_rtu
