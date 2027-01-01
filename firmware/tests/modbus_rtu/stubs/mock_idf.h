/**
 * @file mock_idf.h
 * @brief RTU test controls for the simulated ESP-IDF peripherals.
 */
#pragma once

#include <cstddef>
#include <cstdint>

using esp_err_t = int;
inline constexpr esp_err_t ESP_OK = 0;
inline constexpr esp_err_t ESP_FAIL = -1;
inline constexpr esp_err_t ESP_ERR_INVALID_ARG = 0x102;
inline constexpr esp_err_t ESP_ERR_INVALID_STATE = 0x103;
inline constexpr esp_err_t ESP_ERR_INVALID_SIZE = 0x104;
inline constexpr esp_err_t ESP_ERR_NOT_SUPPORTED = 0x106;
inline constexpr esp_err_t ESP_ERR_TIMEOUT = 0x107;
inline constexpr esp_err_t ESP_ERR_INVALID_RESPONSE = 0x108;

using TickType_t = std::uint32_t;
using QueueHandle_t = void*;
inline constexpr int configTICK_RATE_HZ = 100;
inline constexpr int pdTRUE = 1;
inline constexpr int pdFALSE = 0;
/**
 * @brief Retrieve the next simulated event within the supplied timeout.
 * @param queue Handle of the simulated event queue.
 * @param result Destination for the result of the operation.
 * @param ticks FreeRTOS ticks to wait.
 * @return FreeRTOS status indicating whether a queued event was read.
 */
int xQueueReceive(QueueHandle_t queue, void* result, TickType_t ticks);
/**
 * @brief Clear pending UART events.
 * @param queue Handle of the simulated event queue.
 * @return FreeRTOS status of the queue reset.
 */
int xQueueReset(QueueHandle_t queue);
/**
 * @brief Count UART events waiting for the driver.
 * @param queue Handle of the simulated event queue.
 * @return Number of events waiting in the simulated queue.
 */
unsigned uxQueueMessagesWaiting(QueueHandle_t queue);
/**
 * @brief Simulate a FreeRTOS worker delay.
 * @param ticks FreeRTOS ticks to wait.
 */
void vTaskDelay(TickType_t ticks);

using gpio_num_t = int;
inline constexpr int GPIO_MODE_OUTPUT = 2;
inline constexpr int SIG_GPIO_OUT_IDX = 256;
/**
 * @brief Record the direction selected for a modeled GPIO pin.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_direction(gpio_num_t gpio, int mode);
/**
 * @brief Model a digital output level change.
 * @param gpio GPIO number in the board profile.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level);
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
                                     bool invertEnable);
/**
 * @brief Model a ROM delay using the host fixture clock.
 * @param us Duration in microseconds.
 */
void esp_rom_delay_us(std::uint32_t us);
/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time();

using uart_port_t = int;
inline constexpr int UART_DATA_8_BITS = 3;
inline constexpr int UART_PARITY_DISABLE = 0;
inline constexpr int UART_PARITY_EVEN = 2;
inline constexpr int UART_PARITY_ODD = 3;
inline constexpr int UART_STOP_BITS_1 = 1;
inline constexpr int UART_STOP_BITS_2 = 3;
inline constexpr int UART_HW_FLOWCTRL_DISABLE = 0;
inline constexpr int UART_SCLK_DEFAULT = 0;
inline constexpr int UART_MODE_UART = 0;
inline constexpr int UART_MODE_RS485_HALF_DUPLEX = 1;
inline constexpr int UART_PIN_NO_CHANGE = -1;
inline constexpr std::uint32_t UART_INTR_FRAM_ERR = 1U << 3;
inline constexpr int UART_DATA = 0;
inline constexpr int UART_FRAME_ERR = 3;

struct uart_config_t {
    int baud_rate;
    int data_bits;
    int parity;
    int stop_bits;
    int flow_ctrl;
    int source_clk;
};

struct uart_event_t {
    int type;
    std::size_t size;
    bool timeout_flag;
};

struct uart_dev_t {
    struct FsmStatus {
        unsigned st_urx_out = 0;
    } fsm_status, status;
};

/**
 * @brief Resolve the simulated UART register block.
 * @param uart UART selected for the exchange.
 * @return Simulated hardware registers for the requested UART.
 */
uart_dev_t* UART_LL_GET_HW(uart_port_t uart);
/**
 * @brief Record the receive timeout threshold.
 * @param uart UART selected for the exchange.
 * @param threshold Trigger level for the UART hardware.
 */
void uart_ll_set_rx_tout(uart_dev_t* uart, std::uint16_t threshold);
/**
 * @brief Inspect the number of bytes waiting in the simulated FIFO.
 * @param uart UART selected for the exchange.
 * @return Number of bytes available in the modeled receive FIFO.
 */
std::uint32_t uart_ll_get_rxfifo_len(uart_dev_t* uart);

/**
 * @brief Check the current driver installation state.
 * @param uart UART selected for the exchange.
 * @return True when the test UART driver is installed.
 */
bool uart_is_driver_installed(uart_port_t uart);
/**
 * @brief Create a simulated UART and its event queue.
 * @param uart UART selected for the exchange.
 * @param rx Receive pin or receive buffer capacity.
 * @param tx Transmit pin or transmit buffer capacity.
 * @param queueLength Event queue capacity.
 * @param queue Handle of the simulated event queue.
 * @param flags Flags used by the simulated operation.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_driver_install(
    uart_port_t uart, int rx, int tx, int queueLength, QueueHandle_t* queue, int flags);
/**
 * @brief Remove the simulated serial driver.
 * @param uart UART selected for the exchange.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_driver_delete(uart_port_t uart);
/**
 * @brief Record the selected UART framing parameters.
 * @param uart UART selected for the exchange.
 * @param config Configuration supplied by the code under test.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_param_config(uart_port_t uart, const uart_config_t* config);
/**
 * @brief Apply the selected simulated UART mode.
 * @param uart UART selected for the exchange.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_mode(uart_port_t uart, int mode);
/**
 * @brief Record the receive FIFO interrupt threshold.
 * @param uart UART selected for the exchange.
 * @param threshold Trigger level for the UART hardware.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_rx_full_threshold(uart_port_t uart, int threshold);
/**
 * @brief Suspend receive interrupt delivery in the test model.
 * @param uart UART selected for the exchange.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_disable_rx_intr(uart_port_t uart);
/**
 * @brief Resume receive interrupt delivery in the test model.
 * @param uart UART selected for the exchange.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_enable_rx_intr(uart_port_t uart);
/**
 * @brief Record whether the driver requests idle receive timeouts.
 * @param uart UART selected for the exchange.
 * @param enabled Whether to enable the requested feature.
 */
void uart_set_always_rx_timeout(uart_port_t uart, bool enabled);
/**
 * @brief Apply the selected set of interrupt sources.
 * @param uart UART selected for the exchange.
 * @param enableMask Bitmask of UART interrupt sources.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_enable_intr_mask(uart_port_t uart, std::uint32_t enableMask);
/**
 * @brief Record the serial line pin assignments.
 * @param uart UART selected for the exchange.
 * @param tx Transmit pin or transmit buffer capacity.
 * @param rx Receive pin or receive buffer capacity.
 * @param rts Pin assigned to the direction output.
 * @param cts Pin assigned to clear-to-send.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_pin(uart_port_t uart, int tx, int rx, int rts, int cts);
/**
 * @brief Discard bytes waiting in the simulated UART.
 * @param uart UART selected for the exchange.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_flush_input(uart_port_t uart);
/**
 * @brief Inspect the pending receive byte count.
 * @param uart UART selected for the exchange.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_buffered_data_len(uart_port_t uart, std::size_t* length);
/**
 * @brief Record a change of the serial direction line.
 * @param uart UART selected for the exchange.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_set_rts(uart_port_t uart, int level);
/**
 * @brief Inspect the simulated transmit capacity.
 * @param uart UART selected for the exchange.
 * @param size Number of bytes.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_tx_buffer_free_size(uart_port_t uart, std::size_t* size);
/**
 * @brief Capture the RTU request transmitted to the test port.
 * @param uart UART selected for the exchange.
 * @param bytes Binary payload for this operation.
 * @param size Number of bytes.
 * @return Number of bytes accepted by the simulated transmitter.
 */
int uart_write_bytes(uart_port_t uart, const void* bytes, std::size_t size);
/**
 * @brief Consume bytes from the scripted RTU reply.
 * @param uart UART selected for the exchange.
 * @param bytes Binary payload for this operation.
 * @param size Number of bytes.
 * @param ticks FreeRTOS ticks to wait.
 * @return Number of bytes copied into the destination buffer.
 */
int uart_read_bytes(uart_port_t uart, void* bytes, std::uint32_t size, TickType_t ticks);
/**
 * @brief Model the completion or timeout of a transmission.
 * @param uart UART selected for the exchange.
 * @param ticks FreeRTOS ticks to wait.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_wait_tx_done(uart_port_t uart, TickType_t ticks);
/**
 * @brief Expose a scripted RS-485 collision indication.
 * @param uart UART selected for the exchange.
 * @param collision Destination for the simulated collision flag.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t uart_get_collision_flag(uart_port_t uart, bool* collision);
