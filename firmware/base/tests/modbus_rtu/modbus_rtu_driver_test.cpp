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

void select_modern_board()
{
    board.id = kCurrentBoardProfileId;
    board.rs485 = BoardRs485{kUart, 8, 47, kDirection, true, true};
}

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

bool register_reader(std::uint16_t first, std::uint16_t* values, std::size_t count, void* context)
{
    CHECK(first == 1 && count == 2);
    ++*static_cast<int*>(context);
    values[0] = 0xff9c;
    values[1] = 0x8000;
    return true;
}

std::vector<std::uint8_t> server_request()
{
    Frame frame;
    CHECK(encode_request(kServerRead, frame));
    return {frame.bytes.begin(), frame.bytes.begin() + frame.size};
}

std::vector<std::uint8_t> server_reply()
{
    std::vector<std::uint8_t> data{17, 4, 4, 0xff, 0x9c, 0x80, 0x00};
    const auto crc = crc16(data.data(), data.size());
    data.push_back(static_cast<std::uint8_t>(crc));
    data.push_back(static_cast<std::uint8_t>(crc >> 8));
    return data;
}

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
    const auto serve = [&] {
        return serve_once(17, 3, register_reader, &calls, 70, coils);
    };
    for (unsigned i = 0; i < 2; ++i) {
        uart.scheduled.push_back({uart.timeUs + 8000, true, request});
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

const BoardProfile& board_profile_active()
{
    return board;
}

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

int xQueueReset(QueueHandle_t queue)
{
    CHECK(queue == &uart);
    while (!uart.scheduled.empty() && uart.scheduled.front().atUs <= uart.timeUs)
        uart.scheduled.pop_front();
    return pdTRUE;
}

unsigned uxQueueMessagesWaiting(QueueHandle_t queue)
{
    CHECK(queue == &uart);
    return !uart.scheduled.empty() && uart.scheduled.front().atUs <= uart.timeUs;
}

void vTaskDelay(TickType_t ticks)
{
    uart.timeUs += kTickUs * ticks;
}

esp_err_t gpio_set_direction(gpio_num_t gpio, int mode)
{
    CHECK(mode == GPIO_MODE_OUTPUT);
    CHECK(gpio == (uart.mode == UART_MODE_UART ? kAutomaticTx : kDirection));
    return ESP_OK;
}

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

void esp_rom_delay_us(std::uint32_t us)
{
    uart.timeUs += us;
}

std::int64_t esp_timer_get_time()
{
    return uart.timeUs;
}

uart_dev_t* UART_LL_GET_HW(uart_port_t port)
{
    CHECK(port == kUart);
    peripheral.fsm_status.st_urx_out =
        uart.rxOnWireFromUs <= uart.timeUs && uart.timeUs < uart.rxInFifoFromUs;
    return &peripheral;
}

void uart_ll_set_rx_tout(uart_dev_t* device, std::uint16_t threshold)
{
    CHECK(device == &peripheral);
    uart.characterGapBits = threshold;
}

std::uint32_t uart_ll_get_rxfifo_len(uart_dev_t* device)
{
    CHECK(device == &peripheral);
    return uart.rxInFifoFromUs <= uart.timeUs && uart.timeUs < uart.rxInFifoUntilUs ? 1 : 0;
}

bool uart_is_driver_installed(uart_port_t port)
{
    CHECK(port == kUart);
    return uart.installed;
}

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

esp_err_t uart_driver_delete(uart_port_t port)
{
    CHECK(port == kUart && uart.installed && !uart.directionMuxed && !uart.directionHigh);
    uart.installed = false;
    ++uart.releases;
    return ESP_OK;
}

esp_err_t uart_param_config(uart_port_t port, const uart_config_t* config)
{
    CHECK(port == kUart && config->flow_ctrl == UART_HW_FLOWCTRL_DISABLE);
    uart.config = *config;
    return ESP_OK;
}

esp_err_t uart_set_mode(uart_port_t port, int mode)
{
    const bool manualDirection = board.rs485->directionGpio >= 0;
    CHECK(port == kUart
          && mode == (manualDirection ? UART_MODE_RS485_HALF_DUPLEX : UART_MODE_UART));
    uart.mode = mode;
    return ESP_OK;
}

esp_err_t uart_set_rx_full_threshold(uart_port_t port, int threshold)
{
    CHECK(port == kUart);
    uart.threshold = threshold;
    return ESP_OK;
}

esp_err_t uart_disable_rx_intr(uart_port_t port)
{
    CHECK(port == kUart);
    return ESP_OK;
}

esp_err_t uart_enable_rx_intr(uart_port_t port)
{
    CHECK(port == kUart);
    return ESP_OK;
}

void uart_set_always_rx_timeout(uart_port_t port, bool enabled)
{
    CHECK(port == kUart);
    uart.alwaysRxTimeout = enabled;
}

esp_err_t uart_enable_intr_mask(uart_port_t port, std::uint32_t enableMask)
{
    CHECK(port == kUart);
    uart.interruptMask |= enableMask;
    return ESP_OK;
}

esp_err_t uart_set_pin(uart_port_t port, int tx, int rx, int rts, int cts)
{
    CHECK(port == kUart && !uart.directionHigh);
    uart.pins = {tx, rx, rts, cts};
    uart.directionMuxed = rts != UART_PIN_NO_CHANGE;
    return ESP_OK;
}

esp_err_t uart_flush_input(uart_port_t port)
{
    CHECK(port == kUart && !uart.directionHigh);
    uart.rxRing.clear();
    return ESP_OK;
}

esp_err_t uart_get_buffered_data_len(uart_port_t port, std::size_t* length)
{
    CHECK(port == kUart);
    *length = uart.rxRing.size();
    return ESP_OK;
}

esp_err_t uart_set_rts(uart_port_t port, int level)
{
    CHECK(port == kUart && uart.mode == UART_MODE_RS485_HALF_DUPLEX && (level == 0 || level == 1));
    if (level == 1 && uart.receiveDirectionFault)
        return ESP_FAIL;
    uart.directionHigh = level == 0;
    return ESP_OK;
}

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

int uart_read_bytes(uart_port_t port, void* bytes, std::uint32_t size, TickType_t ticks)
{
    CHECK(port == kUart && !uart.directionHigh && ticks == 0);
    CHECK(size <= uart.rxRing.size());
    std::copy_n(uart.rxRing.begin(), size, static_cast<std::uint8_t*>(bytes));
    uart.rxRing.erase(uart.rxRing.begin(), uart.rxRing.begin() + size);
    return static_cast<int>(size);
}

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

esp_err_t uart_get_collision_flag(uart_port_t port, bool* collision)
{
    CHECK(port == kUart);
    *collision = false;
    return ESP_OK;
}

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
