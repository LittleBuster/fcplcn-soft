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
int xQueueReceive(QueueHandle_t queue, void* result, TickType_t ticks);
int xQueueReset(QueueHandle_t queue);
unsigned uxQueueMessagesWaiting(QueueHandle_t queue);
void vTaskDelay(TickType_t ticks);

using gpio_num_t = int;
inline constexpr int GPIO_MODE_OUTPUT = 2;
inline constexpr int SIG_GPIO_OUT_IDX = 256;
esp_err_t gpio_set_direction(gpio_num_t gpio, int mode);
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level);
void esp_rom_gpio_connect_out_signal(std::uint32_t gpio,
                                     std::uint32_t signal,
                                     bool invert,
                                     bool invertEnable);
void esp_rom_delay_us(std::uint32_t us);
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

uart_dev_t* UART_LL_GET_HW(uart_port_t uart);
void uart_ll_set_rx_tout(uart_dev_t* uart, std::uint16_t threshold);
std::uint32_t uart_ll_get_rxfifo_len(uart_dev_t* uart);

bool uart_is_driver_installed(uart_port_t uart);
esp_err_t uart_driver_install(
    uart_port_t uart, int rx, int tx, int queueLength, QueueHandle_t* queue, int flags);
esp_err_t uart_driver_delete(uart_port_t uart);
esp_err_t uart_param_config(uart_port_t uart, const uart_config_t* config);
esp_err_t uart_set_mode(uart_port_t uart, int mode);
esp_err_t uart_set_rx_full_threshold(uart_port_t uart, int threshold);
esp_err_t uart_disable_rx_intr(uart_port_t uart);
esp_err_t uart_enable_rx_intr(uart_port_t uart);
void uart_set_always_rx_timeout(uart_port_t uart, bool enabled);
esp_err_t uart_enable_intr_mask(uart_port_t uart, std::uint32_t enableMask);
esp_err_t uart_set_pin(uart_port_t uart, int tx, int rx, int rts, int cts);
esp_err_t uart_flush_input(uart_port_t uart);
esp_err_t uart_get_buffered_data_len(uart_port_t uart, std::size_t* length);
esp_err_t uart_set_rts(uart_port_t uart, int level);
esp_err_t uart_get_tx_buffer_free_size(uart_port_t uart, std::size_t* size);
int uart_write_bytes(uart_port_t uart, const void* bytes, std::size_t size);
int uart_read_bytes(uart_port_t uart, void* bytes, std::uint32_t size, TickType_t ticks);
esp_err_t uart_wait_tx_done(uart_port_t uart, TickType_t ticks);
esp_err_t uart_get_collision_flag(uart_port_t uart, bool* collision);
