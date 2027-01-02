/**
 * @file modbus_rtu_driver_test.cpp
 * @brief Modbus RTU timing, framing and direction on a simulated UART.
 */
#include "hardware/board_profile.h"
#include "hardware/modbus_rtu.h"
#include "mock_idf.h"

#include <algorithm>
#include <array>
#include <deque>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {
using namespace fcplcn::modbus_rtu;

#define CHECK(condition)                                                                           \
    do {                                                                                           \
        if (!(condition))                                                                          \
            throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__)        \
                                     + ": " #condition);                                           \
    } while (false)

constexpr int kUart = 1;
constexpr int kDirection = 48;
constexpr int kAutomaticTx = 39;
constexpr std::int64_t kTickUs = 1000000 / configTICK_RATE_HZ;
constexpr std::size_t kEmptyTxSpace = 480;
constexpr Request kRead{0x11, Function::ReadHoldingRegisters, 0x006b, 3};
const std::vector<std::uint8_t> kReadWire{0x11, 0x03, 0x00, 0x6b, 0x00, 0x03, 0x76, 0x87};
const std::vector<std::uint8_t> kReply{
    0x11, 0x03, 0x06, 0xae, 0x41, 0x56, 0x52, 0x43, 0x40, 0x49, 0xad};
constexpr Request kServerRead{17, Function::ReadInputRegisters, 1, 2};

struct Chunk {
    std::int64_t atUs;
    bool idle;
    std::vector<std::uint8_t> bytes;
    int type = UART_DATA;
};

BoardProfile board{};
uart_dev_t peripheral{};

struct MockUart {
    std::int64_t timeUs = 0;
    std::int64_t lastTxCompleteUs = 0;
    std::int64_t lastTxStartUs = 0;
    std::int64_t rxOnWireFromUs = 0;
    std::int64_t rxInFifoFromUs = 0;
    std::int64_t rxInFifoUntilUs = 0;
    bool installed = false;
    bool directionHigh = false;
    bool directionMuxed = false;
    bool txIdleHigh = false;
    bool txStalled = false;
    bool txWaitFault = false;
    bool receiveDirectionFault = false;
    bool alwaysRxTimeout = false;
    bool echoRxDuringTx = false;
    int mode = -1;
    std::uint32_t interruptMask = 0;
    int threshold = 0;
    std::uint16_t characterGapBits = 0;
    unsigned installs = 0;
    unsigned sends = 0;
    unsigned waitsForTxDone = 0;
    unsigned releases = 0;
    unsigned ringChecksBeforeEmpty = 0;
    std::array<int, 4> pins{};
    uart_config_t config{};
    std::vector<std::uint8_t> expectedWrite = kReadWire;
    std::deque<Chunk> replyPlan;
    std::deque<Chunk> scheduled;
    std::deque<std::uint8_t> rxRing;
} uart;

/** @brief Choose the board profile with the required RS-485 interface. */
void select_modern_board()
{
    board.id = kCurrentBoardProfileId;
    board.rs485 = BoardRs485{kUart, 8, 47, kDirection, true, true};
}

/** @brief Set up the simulated RS-485 port for the next exchange. */
void configure_port()
{
    Frame received;
    board.id = kFcplc080806BoardProfileId;
    CHECK(configure({}) == ESP_ERR_NOT_SUPPORTED);
    CHECK(exchange(kRead, received).transportError == ESP_ERR_NOT_SUPPORTED);
    CHECK(uart.installs == 0 && uart.sends == 0);

    select_modern_board();
    CHECK(exchange(kRead, received).transportError == ESP_ERR_INVALID_STATE);
    CHECK(configure({1199, Parity::Even, 1}) == ESP_ERR_INVALID_ARG);
    CHECK(configure({9600, Parity::Even, 0}) == ESP_ERR_INVALID_ARG);
    CHECK(configure({}) == ESP_OK);
    CHECK(uart.installed && uart.installs == 1 && !uart.directionHigh && uart.directionMuxed);
    CHECK((uart.pins == std::array<int, 4>{8, 47, kDirection, UART_PIN_NO_CHANGE}));
    CHECK(uart.config.baud_rate == 9600 && uart.config.data_bits == UART_DATA_8_BITS);
    CHECK(uart.config.parity == UART_PARITY_EVEN && uart.config.stop_bits == UART_STOP_BITS_1);
    CHECK(uart.threshold > 0 && uart.alwaysRxTimeout && uart.characterGapBits == 17);
    CHECK((uart.interruptMask & UART_INTR_FRAM_ERR) != 0);
    CHECK(configure({}) == ESP_OK && uart.installs == 1 && uart.sends == 0);

    CHECK(configure({115200, Parity::None, 2}) == ESP_OK);
    CHECK(uart.releases == 1 && uart.installs == 2 && !uart.directionHigh);
    CHECK(uart.config.baud_rate == 115200 && uart.config.parity == UART_PARITY_DISABLE);
    CHECK(uart.config.stop_bits == UART_STOP_BITS_2 && uart.characterGapBits == 87);
}

/** @brief Check matching of RTU responses to outstanding transactions. */
void replies()
{
    select_modern_board();
    CHECK(configure({}) == ESP_OK);
    Frame received;
    uart.replyPlan = {{4000, false, {kReply.begin(), kReply.begin() + 4}},
                      {8000, true, {kReply.begin() + 4, kReply.end()}}};
    const auto good = exchange(kRead, received, 50);
    CHECK(good.transportError == ESP_OK && good.reply && good.reply->status == ResponseStatus::Ok);
    CHECK(good.reply->data == received.bytes.data() + 3 && good.reply->size == 6);
    CHECK(received.size == kReply.size() && !uart.directionHigh);
    CHECK(uart.sends == 1 && uart.waitsForTxDone == 1);

    auto badCrc = kReply;
    badCrc.back() ^= 1;
    uart.replyPlan = {{8000, true, std::move(badCrc)}};
    const auto damaged = exchange(kRead, received, 50);
    CHECK(damaged.transportError == ESP_OK && damaged.reply);
    CHECK(damaged.reply->status == ResponseStatus::CrcMismatch && !uart.directionHigh);

    uart.replyPlan = {{8000, false, {}, UART_FRAME_ERR}};
    const auto framingError = exchange(kRead, received, 50);
    CHECK(framingError.transportError == ESP_ERR_INVALID_RESPONSE);
    CHECK(!framingError.reply && received.size == 0 && !uart.directionHigh);
}

/** @brief Check automatic bus direction changes during RTU exchanges. */
void automatic_direction()
{
    board.rs485 = BoardRs485{kUart, kAutomaticTx, 38, UART_PIN_NO_CHANGE, false, true};
    CHECK(configure({}) == ESP_OK);
    CHECK(uart.mode == UART_MODE_UART);
    CHECK((uart.pins
           == std::array<int, 4>{kAutomaticTx, 38, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE}));
    CHECK(!uart.directionHigh && !uart.directionMuxed);

    Frame received;
    uart.replyPlan = {{4000, true, kReply}};
    const auto good = exchange(kRead, received, 50);
    CHECK(good.transportError == ESP_OK && good.reply && good.reply->status == ResponseStatus::Ok);
    CHECK(uart.sends == 1 && uart.waitsForTxDone == 1);

    uart.txWaitFault = true;
    CHECK(exchange(kRead, received, 50).transportError == ESP_FAIL);
    CHECK(!uart.installed && uart.releases == 1 && uart.txIdleHigh);
    uart.txWaitFault = false;
    CHECK(configure({}) == ESP_OK && uart.installs == 2);
}

/** @brief Check termination of an RTU exchange without a valid reply. */
void timeout()
{
    select_modern_board();
    CHECK(configure({}) == ESP_OK);
    Frame received;
    auto late = kReply;
    late[3] = 0x42;
    const auto checksum = crc16(late.data(), late.size() - 2);
    late[late.size() - 2] = static_cast<std::uint8_t>(checksum);
    late.back() = static_cast<std::uint8_t>(checksum >> 8);
    uart.replyPlan = {{65000, true, late}};
    const auto missing = exchange(kRead, received, 50);
    CHECK(missing.transportError == ESP_ERR_TIMEOUT && !missing.reply);
    CHECK(uart.sends == 1 && uart.installed && !uart.directionHigh && received.size == 0);
    const auto failedTxCompleteUs = uart.lastTxCompleteUs;
    uart.replyPlan = {{8000, true, kReply}};
    const auto clean = exchange(kRead, received, 50);
    CHECK(clean.transportError == ESP_OK && clean.reply
          && clean.reply->status == ResponseStatus::Ok);
    CHECK(clean.reply->data[0] == kReply[3] && uart.sends == 2);
    CHECK(uart.lastTxStartUs > failedTxCompleteUs + 100000 && !uart.directionHigh);

    uart.txStalled = true;
    const auto stalled = exchange(kRead, received, 50);
    CHECK(stalled.transportError == ESP_ERR_TIMEOUT && !stalled.reply);
    CHECK(uart.waitsForTxDone == 2 && !uart.directionHigh && !uart.directionMuxed
          && !uart.installed);
    CHECK(exchange(kRead, received, 50).transportError == ESP_ERR_INVALID_STATE);

    uart.txStalled = false;
    CHECK(configure({}) == ESP_OK);
    uart.txWaitFault = true;
    const auto failedTx = exchange(kRead, received, 50);
    CHECK(failedTx.transportError == ESP_FAIL && !failedTx.reply);
    CHECK(!uart.directionHigh && !uart.directionMuxed && !uart.installed);

    uart.txWaitFault = false;
    CHECK(configure({}) == ESP_OK);
    uart.receiveDirectionFault = true;
    const auto failedRx = exchange(kRead, received, 50);
    CHECK(failedRx.transportError == ESP_FAIL && !failedRx.reply);
    CHECK(!uart.directionHigh && !uart.directionMuxed && !uart.installed);
}

/**
 * @brief Supply register values to the simulated RTU server.
 * @param first First address in the requested range.
 * @param values Register values transferred by the server.
 * @param count Number of entries to process.
 * @param context Callback state supplied by the caller.
 * @return True when the register buffer is ready.
 */
bool register_reader(std::uint16_t first, std::uint16_t* values, std::size_t count, void* context)
{
    CHECK(first == 1 && count == 2);
    ++*static_cast<int*>(context);
    values[0] = 0xff9c;
    values[1] = 0x8000;
    return true;
}

/**
 * @brief Construct a test RTU request in wire order.
 * @return Encoded RTU request bytes.
 */
std::vector<std::uint8_t> server_request()
{
    Frame frame;
    CHECK(encode_request(kServerRead, frame));
    return {frame.bytes.begin(), frame.bytes.begin() + frame.size};
}

/**
 * @brief Build the expected RTU server response.
 * @return Captured RTU response bytes.
 */
std::vector<std::uint8_t> server_reply()
{
    std::vector<std::uint8_t> data{17, 4, 4, 0xff, 0x9c, 0x80, 0x00};
    const auto crc = crc16(data.data(), data.size());
    data.push_back(static_cast<std::uint8_t>(crc));
    data.push_back(static_cast<std::uint8_t>(crc >> 8));
    return data;
}

/** @brief Verify RTU server replies and exception handling. */
void server()
{
    board.rs485 = BoardRs485{kUart, kAutomaticTx, 38, UART_PIN_NO_CHANGE, false, true};
    CHECK(configure({}) == ESP_OK && uart.mode == UART_MODE_UART);
    uart.expectedWrite = server_reply();
    int calls = 0;

    auto corrupt = server_request();
    corrupt.back() ^= 1;
    uart.scheduled.push_back({uart.timeUs + 8000, true, corrupt});
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 0 && uart.sends == 0);

    const auto split = server_request();
    uart.scheduled.push_back({uart.timeUs + 8000, true, {split.begin(), split.begin() + 4}});
    uart.scheduled.push_back({uart.timeUs + 10000, true, {split.begin() + 4, split.end()}});
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 0 && uart.sends == 0);

    uart.scheduled.push_back({uart.timeUs + 16000, true, server_request()});
    uart.replyPlan = {{4000, true, uart.expectedWrite}};
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 1 && uart.sends == 1 && !uart.directionHigh);

    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 1 && uart.sends == 1);
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_ERR_TIMEOUT);
    CHECK(calls == 1 && uart.sends == 1);
}

/** @brief Check response selection on a bus with multiple slave addresses. */
void server_multidrop()
{
    select_modern_board();
    CHECK(configure({}) == ESP_OK);
    uart.expectedWrite = server_reply();
    int calls = 0;

    // Another slave's response finishes first. The next master request starts
    // exactly t3.5 later; the receiver must keep its UART events for the next call.
    constexpr std::int64_t characterUs = (11 * 1000000 + 9599) / 9600;
    constexpr std::int64_t frameGapUs = (35 * 11 * 100000 + 9599) / 9600;
    const auto timeoutUs = (uart.characterGapBits * 1000000 + 9599) / 9600;
    const auto previousEndUs = uart.timeUs + 8000;
    const auto requestStartUs = previousEndUs + frameGapUs;
    const auto requestEndUs = requestStartUs + 8 * characterUs;
    uart.rxOnWireFromUs = requestStartUs;
    uart.rxInFifoFromUs = requestStartUs + characterUs;
    uart.rxInFifoUntilUs = requestEndUs + timeoutUs;
    uart.scheduled.push_back({previousEndUs + timeoutUs, true, kReply});
    uart.scheduled.push_back({uart.rxInFifoUntilUs, true, server_request()});
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(uart.timeUs == requestStartUs && calls == 0 && uart.sends == 0);
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(uart.lastTxStartUs >= requestEndUs + frameGapUs && calls == 1 && uart.sends == 1);

    // Application work can continue while another legal request starts. Do
    // not transmit the late reply over that request or flush it on the next call.
    const auto slowReader =
        [](std::uint16_t first, std::uint16_t* values, std::size_t count, void* context) {
            uart.timeUs += 12000;
            return register_reader(first, values, count, context);
        };
    const auto firstEndUs = uart.timeUs + 8000;
    uart.rxOnWireFromUs = firstEndUs + frameGapUs;
    uart.rxInFifoFromUs = uart.rxOnWireFromUs + characterUs;
    uart.rxInFifoUntilUs = uart.rxOnWireFromUs + 8 * characterUs + timeoutUs;
    uart.scheduled.push_back({firstEndUs + timeoutUs, true, server_request()});
    uart.scheduled.push_back({uart.rxInFifoUntilUs, true, server_request()});
    CHECK(serve_once(17, 3, slowReader, &calls, 70) == ESP_OK);
    CHECK(calls == 2 && uart.sends == 1);
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 3 && uart.sends == 2);

    // A CRC-valid request followed by activity between t1.5 and t3.5 is
    // malformed. It must not reach the application even before the next byte
    // moves through the UART FIFO and posts a notification.
    const auto damagedEndUs = uart.timeUs + 8000;
    uart.rxOnWireFromUs = damagedEndUs + frameGapUs - 1;
    uart.rxInFifoFromUs = uart.rxOnWireFromUs + characterUs;
    uart.rxInFifoUntilUs = uart.rxInFifoFromUs + timeoutUs;
    uart.scheduled.push_back({damagedEndUs + timeoutUs, true, server_request()});
    uart.scheduled.push_back({uart.rxInFifoUntilUs, true, {0xff}});
    CHECK(serve_once(17, 3, register_reader, &calls, 70) == ESP_OK);
    CHECK(calls == 3 && uart.sends == 2);
}

/** @brief Check handoff between server receive and response phases. */
void server_handoff()
{
    select_modern_board();
    CHECK(configure({}) == ESP_OK);
    Frame received;
    uart.replyPlan = {{65000, true, kReply}};
    CHECK(exchange(kRead, received, 50).transportError == ESP_ERR_TIMEOUT);
    const auto failedTxCompleteUs = uart.lastTxCompleteUs;
    const auto initialListenUs = uart.timeUs;
    int calls = 0;
    CHECK(serve_once(17, 3, register_reader, &calls, 10) == ESP_ERR_TIMEOUT);
    CHECK(uart.timeUs >= initialListenUs + 10000 && calls == 0 && uart.sends == 1);

    uart.expectedWrite = server_reply();
    uart.scheduled.push_back({failedTxCompleteUs + 120000, true, server_request()});
    CHECK(serve_once(17, 3, register_reader, &calls, 100) == ESP_OK);
    CHECK(uart.lastTxStartUs > failedTxCompleteUs + 100000 && !uart.directionHigh);
    CHECK(calls == 1 && uart.sends == 2);
}

/** @brief Check rejection of a delayed server frame. */
void server_late_frame()
{
    select_modern_board();
    CHECK(configure({1200, Parity::Even, 1}) == ESP_OK);
    uart.expectedWrite = server_reply();
    int calls = 0;

    constexpr std::int64_t frameGapUs = (35 * 11 * 100000 + 1199) / 1200;
    for (const std::int64_t startOffsetUs : {90000, 95000}) {
        const auto startUs = uart.timeUs + startOffsetUs;
        const auto lastByteUs = startUs + (8 * 11 * 1000000 + 1199) / 1200;
        uart.rxOnWireFromUs = startUs;
        uart.rxInFifoFromUs = startUs + (11 * 1000000 + 1199) / 1200;
        uart.rxInFifoUntilUs = lastByteUs + (uart.characterGapBits * 1000000 + 1199) / 1200;
        uart.scheduled.push_back({uart.rxInFifoUntilUs, true, server_request()});

        CHECK(serve_once(17, 3, register_reader, &calls, 100) == ESP_OK);
        CHECK(uart.lastTxStartUs >= lastByteUs + frameGapUs);
        CHECK(uart.lastTxStartUs < lastByteUs + 60000);
    }
    CHECK(calls == 2 && uart.sends == 2);
}

/** @brief Check Modbus write-coil echo against the original request. */
void coil_echo()
{
    board.rs485 = BoardRs485{kUart, kAutomaticTx, 38, UART_PIN_NO_CHANGE, false, true};
    CHECK(configure({}) == ESP_OK);
    const std::uint8_t on[]{0xff, 0};
    const Request set{17, Function::WriteSingleCoil, 0, 1, on, 2};
    Frame encoded;
    CHECK(encode_request(set, encoded));
    uart.expectedWrite.assign(encoded.bytes.data(), encoded.bytes.data() + encoded.size);
    const auto request = uart.expectedWrite;
    int calls = 0;
    const ServerCoils coils{1, nullptr, [](std::uint16_t offset, bool value, void* context) {
                                CHECK(offset == 0 && value);
                                ++*static_cast<int*>(context);
                                return std::uint8_t{0};
                            }};
    std::uint64_t generation = 1;
    const auto serve = [&] {
        return serve_once(17, 3, register_reader, &calls, 70, coils, generation);
    };
    CHECK(serve() == ESP_ERR_TIMEOUT);
    // The disabled server has no client transactions to flush its receive queue.
    uart.scheduled.push_back({uart.timeUs + 8000, true, request});
    uart.timeUs += 10'000'000;
    ++generation;
    CHECK(configure({}) == ESP_OK && uart.installs == 1);
    CHECK(serve() == ESP_ERR_TIMEOUT && calls == 0 && uart.sends == 0);
    // Queued requests from the current configuration must still reach the handler.
    for (unsigned i = 0; i < 2; ++i) {
        uart.scheduled.push_back({uart.timeUs + 8000, true, request});
        uart.timeUs += 8000;
        CHECK(serve() == ESP_OK);
    }
    CHECK(calls == 2 && uart.sends == 2);  // An identical later SET is a real request.
    uart.echoRxDuringTx = true;
    uart.scheduled.push_back({uart.timeUs + 8000, true, request});
    uart.replyPlan = {{4000, true, request}};
    CHECK(serve() == ESP_OK && calls == 3 && uart.sends == 3);
    CHECK(serve() == ESP_OK && calls == 3 && uart.sends == 3);  // Local response copy.

    Frame received;
    uart.replyPlan = {{4000, true, request}};
    CHECK(exchange(set, received, 50).transportError == ESP_ERR_TIMEOUT);
    uart.replyPlan = {{4000, true, request}, {18000, true, request}};
    const auto result = exchange(set, received, 50);
    CHECK(result.transportError == ESP_OK && result.reply
          && result.reply->status == ResponseStatus::Ok);

    const auto sends = uart.sends;
    const auto deadline = uart.timeUs + 1000;
    CHECK(exchange(set, received, 50, {deadline}).transportError == ESP_ERR_TIMEOUT);
    CHECK(exchange(set,
                   received,
                   50,
                   {0,
                    [](void*) {
                        return false;
                    }})
              .transportError
          == ESP_ERR_INVALID_STATE);
    CHECK(uart.sends == sends);
}
}  // namespace

/**
 * @brief Supply the board capabilities used by the test driver.
 * @return Board profile selected for the test.
 */
const BoardProfile& board_profile_active()
{
    return board;
}

/**
 * @brief Retrieve the next simulated event within the supplied timeout.
 * @param queue Handle of the simulated event queue.
 * @param result Destination for the result of the operation.
 * @param ticks FreeRTOS ticks to wait.
 * @return FreeRTOS status indicating whether a queued event was read.
 */
int xQueueReceive(QueueHandle_t queue, void* result, TickType_t ticks)
{
    CHECK(queue == &uart);
    const auto expires = uart.timeUs + kTickUs * ticks;
    if (uart.scheduled.empty() || uart.scheduled.front().atUs > expires) {
        uart.timeUs = expires;
        return pdFALSE;
    }
    const auto chunk = std::move(uart.scheduled.front());
    uart.scheduled.pop_front();
    uart.timeUs = std::max(uart.timeUs, chunk.atUs);
    uart.rxRing.insert(uart.rxRing.end(), chunk.bytes.begin(), chunk.bytes.end());
    *static_cast<uart_event_t*>(result) = {chunk.type, chunk.bytes.size(), chunk.idle};
    return pdTRUE;
}

/**
 * @brief Clear pending UART events.
 * @param queue Handle of the simulated event queue.
 * @return FreeRTOS status of the queue reset.
 */
int xQueueReset(QueueHandle_t queue)
{
    CHECK(queue == &uart);
    while (!uart.scheduled.empty() && uart.scheduled.front().atUs <= uart.timeUs)
        uart.scheduled.pop_front();
    return pdTRUE;
}

/**
 * @brief Count UART events waiting for the driver.
 * @param queue Handle of the simulated event queue.
 * @return Number of events waiting in the simulated queue.
 */
unsigned uxQueueMessagesWaiting(QueueHandle_t queue)
{
    CHECK(queue == &uart);
    return !uart.scheduled.empty() && uart.scheduled.front().atUs <= uart.timeUs;
}

/**
 * @brief Simulate a FreeRTOS worker delay.
 * @param ticks FreeRTOS ticks to wait.
 */
void vTaskDelay(TickType_t ticks)
{
    uart.timeUs += kTickUs * ticks;
}

/**
 * @brief Record the direction selected for a modeled GPIO pin.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_direction(gpio_num_t gpio, int mode)
{
    CHECK(mode == GPIO_MODE_OUTPUT);
    CHECK(gpio == (uart.mode == UART_MODE_UART ? kAutomaticTx : kDirection));
    return ESP_OK;
}

/**
 * @brief Model a digital output level change.
 * @param gpio GPIO number in the board profile.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level)
{
    if (uart.mode == UART_MODE_UART) {
        CHECK(gpio == kAutomaticTx && level == 1);
        uart.txIdleHigh = true;
    } else {
        CHECK(gpio == kDirection && level == 0);
        uart.directionHigh = false;
    }
    return ESP_OK;
}

/**
 * @brief Record the GPIO signal used for hardware direction control.
 * @param gpio GPIO number in the board profile.
 * @param signal Peripheral output signal assigned to the GPIO.
 * @param invert Whether to invert the output signal.
 * @param invertEnable Whether to invert the output enable signal.
 */
void esp_rom_gpio_connect_out_signal(std::uint32_t gpio,
                                     std::uint32_t signal,
                                     bool invert,
                                     bool invertEnable)
{
    CHECK(signal == SIG_GPIO_OUT_IDX && !invert && !invertEnable);
    if (uart.mode == UART_MODE_UART) {
        CHECK(gpio == kAutomaticTx && uart.txIdleHigh);
    } else {
        CHECK(gpio == kDirection && !uart.directionHigh);
        uart.directionMuxed = false;
    }
}

/**
 * @brief Model a ROM delay using the host fixture clock.
 * @param us Duration in microseconds.
 */
void esp_rom_delay_us(std::uint32_t us)
{
    uart.timeUs += us;
}

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    return uart.timeUs;
}

/**
 * @brief Resolve the simulated UART register block.
 * @param port Port assigned to the test device.
 * @return Simulated hardware registers for the requested UART.
 */
uart_dev_t* UART_LL_GET_HW(uart_port_t port)
{
    CHECK(port == kUart);
    peripheral.fsm_status.st_urx_out =
        uart.rxOnWireFromUs <= uart.timeUs && uart.timeUs < uart.rxInFifoFromUs;
    return &peripheral;
}

/**
 * @brief Record the receive timeout threshold.
 * @param device Simulated device register block.
 * @param threshold Trigger level for the UART hardware.
 */
void uart_ll_set_rx_tout(uart_dev_t* device, std::uint16_t threshold)
{
    CHECK(device == &peripheral);
    uart.characterGapBits = threshold;
}

/**
 * @brief Inspect the number of bytes waiting in the simulated FIFO.
 * @param device Simulated device register block.
 * @return Number of bytes available in the modeled receive FIFO.
 */
std::uint32_t uart_ll_get_rxfifo_len(uart_dev_t* device)
{
    CHECK(device == &peripheral);
    return uart.rxInFifoFromUs <= uart.timeUs && uart.timeUs < uart.rxInFifoUntilUs ? 1 : 0;
}

/**
 * @brief Check the current driver installation state.
 * @param port Port assigned to the test device.
 * @return True when the test UART driver is installed.
 */
bool uart_is_driver_installed(uart_port_t port)
{
    CHECK(port == kUart);
    return uart.installed;
}

/**
 * @brief Create a simulated UART and its event queue.
 * @param port Port assigned to the test device.
 * @param rx Receive pin or receive buffer capacity.
 * @param tx Transmit pin or transmit buffer capacity.
 * @param queueLength Event queue capacity.
 * @param queue Handle of the simulated event queue.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t
uart_driver_install(uart_port_t port, int rx, int tx, int queueLength, QueueHandle_t* queue, int)
{
    CHECK(port == kUart && rx > 256 && tx > 256 && queueLength > 0 && !uart.installed);
    uart.installed = true;
    ++uart.installs;
    uart.ringChecksBeforeEmpty = 0;
    *queue = &uart;
    return ESP_OK;
}

/**
 * @brief Remove the simulated serial driver.
 * @param port Port assigned to the test device.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_driver_delete(uart_port_t port)
{
    CHECK(port == kUart && uart.installed && !uart.directionMuxed && !uart.directionHigh);
    uart.installed = false;
    ++uart.releases;
    return ESP_OK;
}

/**
 * @brief Record the selected UART framing parameters.
 * @param port Port assigned to the test device.
 * @param config Configuration supplied by the code under test.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_param_config(uart_port_t port, const uart_config_t* config)
{
    CHECK(port == kUart && config->flow_ctrl == UART_HW_FLOWCTRL_DISABLE);
    uart.config = *config;
    return ESP_OK;
}

/**
 * @brief Apply the selected simulated UART mode.
 * @param port Port assigned to the test device.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_mode(uart_port_t port, int mode)
{
    const bool manualDirection = board.rs485->directionGpio >= 0;
    CHECK(port == kUart
          && mode == (manualDirection ? UART_MODE_RS485_HALF_DUPLEX : UART_MODE_UART));
    uart.mode = mode;
    return ESP_OK;
}

/**
 * @brief Record the receive FIFO interrupt threshold.
 * @param port Port assigned to the test device.
 * @param threshold Trigger level for the UART hardware.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_rx_full_threshold(uart_port_t port, int threshold)
{
    CHECK(port == kUart);
    uart.threshold = threshold;
    return ESP_OK;
}

/**
 * @brief Suspend receive interrupt delivery in the test model.
 * @param port Port assigned to the test device.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_disable_rx_intr(uart_port_t port)
{
    CHECK(port == kUart);
    return ESP_OK;
}

/**
 * @brief Resume receive interrupt delivery in the test model.
 * @param port Port assigned to the test device.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_enable_rx_intr(uart_port_t port)
{
    CHECK(port == kUart);
    return ESP_OK;
}

/**
 * @brief Record whether the driver requests idle receive timeouts.
 * @param port Port assigned to the test device.
 * @param enabled Whether to enable the requested feature.
 */
void uart_set_always_rx_timeout(uart_port_t port, bool enabled)
{
    CHECK(port == kUart);
    uart.alwaysRxTimeout = enabled;
}

/**
 * @brief Apply the selected set of interrupt sources.
 * @param port Port assigned to the test device.
 * @param enableMask Bitmask of UART interrupt sources.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_enable_intr_mask(uart_port_t port, std::uint32_t enableMask)
{
    CHECK(port == kUart);
    uart.interruptMask |= enableMask;
    return ESP_OK;
}

/**
 * @brief Record the serial line pin assignments.
 * @param port Port assigned to the test device.
 * @param tx Transmit pin or transmit buffer capacity.
 * @param rx Receive pin or receive buffer capacity.
 * @param rts Pin assigned to the direction output.
 * @param cts Pin assigned to clear-to-send.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_pin(uart_port_t port, int tx, int rx, int rts, int cts)
{
    CHECK(port == kUart && !uart.directionHigh);
    uart.pins = {tx, rx, rts, cts};
    uart.directionMuxed = rts != UART_PIN_NO_CHANGE;
    return ESP_OK;
}

/**
 * @brief Discard bytes waiting in the simulated UART.
 * @param port Port assigned to the test device.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_flush_input(uart_port_t port)
{
    CHECK(port == kUart && !uart.directionHigh);
    uart.rxRing.clear();
    return ESP_OK;
}

/**
 * @brief Inspect the pending receive byte count.
 * @param port Port assigned to the test device.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_buffered_data_len(uart_port_t port, std::size_t* length)
{
    CHECK(port == kUart);
    *length = uart.rxRing.size();
    return ESP_OK;
}

/**
 * @brief Record a change of the serial direction line.
 * @param port Port assigned to the test device.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_rts(uart_port_t port, int level)
{
    CHECK(port == kUart && uart.mode == UART_MODE_RS485_HALF_DUPLEX && (level == 0 || level == 1));
    if (level == 1 && uart.receiveDirectionFault)
        return ESP_FAIL;
    uart.directionHigh = level == 0;
    return ESP_OK;
}

/**
 * @brief Inspect the simulated transmit capacity.
 * @param port Port assigned to the test device.
 * @param size Number of bytes.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_tx_buffer_free_size(uart_port_t port, std::size_t* size)
{
    CHECK(port == kUart);
    *size = kEmptyTxSpace;
    if (uart.ringChecksBeforeEmpty > 0) {
        *size -= uart.expectedWrite.size();
        if (!uart.txStalled)
            --uart.ringChecksBeforeEmpty;
    }
    return ESP_OK;
}

/**
 * @brief Capture the RTU request transmitted to the test port.
 * @param port Port assigned to the test device.
 * @param bytes Binary payload for this operation.
 * @param size Number of bytes.
 * @return Number of bytes accepted by the simulated transmitter.
 */
int uart_write_bytes(uart_port_t port, const void* bytes, std::size_t size)
{
    CHECK(port == kUart && uart.installed);
    CHECK(uart.mode == UART_MODE_UART || uart.directionHigh);
    CHECK(size == uart.expectedWrite.size());
    CHECK(std::equal(uart.expectedWrite.begin(),
                     uart.expectedWrite.end(),
                     static_cast<const std::uint8_t*>(bytes)));
    ++uart.sends;
    uart.lastTxStartUs = uart.timeUs;
    uart.ringChecksBeforeEmpty = 2;
    return static_cast<int>(size);
}

/**
 * @brief Consume bytes from the scripted RTU reply.
 * @param port Port assigned to the test device.
 * @param bytes Binary payload for this operation.
 * @param size Number of bytes.
 * @param ticks FreeRTOS ticks to wait.
 * @return Number of bytes copied into the destination buffer.
 */
int uart_read_bytes(uart_port_t port, void* bytes, std::uint32_t size, TickType_t ticks)
{
    CHECK(port == kUart && !uart.directionHigh && ticks == 0);
    CHECK(size <= uart.rxRing.size());
    std::copy_n(uart.rxRing.begin(), size, static_cast<std::uint8_t*>(bytes));
    uart.rxRing.erase(uart.rxRing.begin(), uart.rxRing.begin() + size);
    return static_cast<int>(size);
}

/**
 * @brief Model the completion or timeout of a transmission.
 * @param port Port assigned to the test device.
 * @param ticks FreeRTOS ticks to wait.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_wait_tx_done(uart_port_t port, TickType_t ticks)
{
    CHECK(port == kUart && ticks > 0 && uart.ringChecksBeforeEmpty == 0);
    CHECK(uart.mode == UART_MODE_UART || uart.directionHigh);
    CHECK(uart.timeUs - uart.lastTxStartUs >= 2 * kTickUs);
    ++uart.waitsForTxDone;
    if (uart.txWaitFault)
        return ESP_FAIL;
    uart.timeUs += 9000;
    uart.lastTxCompleteUs = uart.timeUs;
    if (uart.echoRxDuringTx && !uart.replyPlan.empty()) {
        uart.rxInFifoFromUs = uart.timeUs - 1;
        uart.rxInFifoUntilUs = uart.timeUs + uart.replyPlan.front().atUs;
    }
    while (!uart.replyPlan.empty()) {
        auto chunk = std::move(uart.replyPlan.front());
        uart.replyPlan.pop_front();
        chunk.atUs += uart.timeUs;
        CHECK(uart.scheduled.empty() || chunk.atUs >= uart.scheduled.back().atUs);
        uart.scheduled.push_back(std::move(chunk));
    }
    return ESP_OK;
}

/**
 * @brief Expose a scripted RS-485 collision indication.
 * @param port Port assigned to the test device.
 * @param collision Destination for the simulated collision flag.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_collision_flag(uart_port_t port, bool* collision)
{
    CHECK(port == kUart);
    *collision = false;
    return ESP_OK;
}

/**
 * @brief Replay the selected RTU exchange through the simulated UART.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    try {
        CHECK(argc == 2);
        const std::string_view name = argv[1];
        if (name == "configure")
            configure_port();
        else if (name == "replies")
            replies();
        else if (name == "automatic-direction")
            automatic_direction();
        else if (name == "timeout")
            timeout();
        else if (name == "server")
            server();
        else if (name == "server-multidrop")
            server_multidrop();
        else if (name == "server-handoff")
            server_handoff();
        else if (name == "server-late-frame")
            server_late_frame();
        else if (name == "coil-echo")
            coil_echo();
        else
            throw std::runtime_error("Unknown test: " + std::string(name));
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
