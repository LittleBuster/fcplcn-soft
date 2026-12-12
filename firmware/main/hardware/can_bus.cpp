/**
 * @file can_bus.cpp
 * @brief ESP-IDF TWAI node and bounded handoff between ISR and task context.
 */
#include "can_bus.h"
#include "board_profile.h"

#include <algorithm>
#include <mutex>
#include "cJSON.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

namespace fcplcn::can {
namespace {
constexpr unsigned kReceiveDepth = 16;
std::mutex mutex;
twai_node_handle_t node = nullptr;
QueueHandle_t incoming = nullptr;
QueueHandle_t completed = nullptr;
std::uint32_t bitrate = 0;
bool listen_only = true;
bool tx_pending = false;
Frame tx_buffer;
twai_frame_t tx_wire{};

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy a Classic CAN frame into the bounded receive queue from the TWAI ISR.
 * @param[in] handle Node that received the frame.
 * @return True when queue delivery wakes a higher-priority task.
 * @note A full queue drops the new frame without blocking the ISR.
 * @endcond
 */
bool received(twai_node_handle_t handle, const twai_rx_done_event_data_t*, void*)
{
    Frame frame;
    twai_frame_t wire{};
    wire.buffer = frame.data.data();
    wire.buffer_len = frame.data.size();
    if (twai_node_receive_from_isr(handle, &wire) != ESP_OK || wire.header.fdf)
        return false;
    frame.id = wire.header.id;
    frame.length = std::min<unsigned>(wire.header.dlc, frame.data.size());
    frame.extended = wire.header.ide;
    frame.remote = wire.header.rtr;
    BaseType_t wake = pdFALSE;
    xQueueSendFromISR(incoming, &frame, &wake);
    return wake == pdTRUE;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Hand off the result of the sole in-flight transmission from the TWAI ISR.
 * @param[in] event Borrowed completion information, valid during this callback.
 * @return True when delivery wakes the waiting higher-priority task.
 * @endcond
 */
bool transmitted(twai_node_handle_t, const twai_tx_done_event_data_t* event, void*)
{
    BaseType_t wake = pdFALSE;
    xQueueOverwriteFromISR(completed, &event->is_tx_success, &wake);
    return wake == pdTRUE;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Release the handoff queues and reset the pending transmission flag.
 * @pre Hold the CAN mutex and ensure the TWAI node cannot invoke any callback.
 * @endcond
 */
void release_queues()
{
    if (incoming)
        vQueueDelete(incoming);
    if (completed)
        vQueueDelete(completed);
    incoming = nullptr;
    completed = nullptr;
    tx_pending = false;
}
}  // namespace

/**
 * @brief Start the selected board's Classic CAN node with bounded frame queues.
 * @param[in] rate Nominal bitrate in bits per second.
 * @param[in] listenOnly True to suppress transmissions and acknowledgment.
 * @return ESP_OK for matching active settings or a new node, otherwise an ESP-IDF error.
 */
esp_err_t start(std::uint32_t rate, bool listenOnly)
{
    const auto& wiring = board_profile_active().can;
    if (!wiring)
        return ESP_ERR_NOT_SUPPORTED;
    if (rate == 0 || rate > 1'000'000)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(mutex);
    if (node)
        return rate == bitrate && listenOnly == listen_only ? ESP_OK : ESP_ERR_INVALID_STATE;

    incoming = xQueueCreate(kReceiveDepth, sizeof(Frame));
    completed = xQueueCreate(1, sizeof(bool));
    if (!incoming || !completed) {
        release_queues();
        return ESP_ERR_NO_MEM;
    }

    twai_onchip_node_config_t config{};
    config.io_cfg.tx = static_cast<gpio_num_t>(wiring->txGpio);
    config.io_cfg.rx = static_cast<gpio_num_t>(wiring->rxGpio);
    config.io_cfg.quanta_clk_out = GPIO_NUM_NC;
    config.io_cfg.bus_off_indicator = GPIO_NUM_NC;
    config.bit_timing.bitrate = rate;
    config.fail_retry_cnt = 0;
    config.tx_queue_depth = 1;
    config.flags.enable_listen_only = listenOnly;
    auto result = twai_new_node_onchip(&config, &node);
    if (result == ESP_OK) {
        twai_event_callbacks_t callbacks{};
        callbacks.on_rx_done = received;
        callbacks.on_tx_done = transmitted;
        result = twai_node_register_event_callbacks(node, &callbacks, nullptr);
    }
    if (result == ESP_OK)
        result = twai_node_enable(node);
    if (result != ESP_OK) {
        if (node)
            twai_node_delete(node);
        node = nullptr;
        release_queues();
        return result;
    }
    bitrate = rate;
    listen_only = listenOnly;
    return ESP_OK;
}

/**
 * @brief Stop the CAN node before releasing callback queues and transmission state.
 * @return ESP_OK when inactive or stopped, otherwise the ESP-IDF error.
 */
esp_err_t stop()
{
    std::lock_guard<std::mutex> lock(mutex);
    if (!node)
        return ESP_OK;
    const auto disabled = twai_node_disable(node);
    // ESP-IDF treats a bus-off node as stopped and permits deletion directly.
    if (disabled != ESP_OK && disabled != ESP_ERR_INVALID_STATE)
        return disabled;
    const auto result = twai_node_delete(node);
    if (result == ESP_OK) {
        node = nullptr;
        release_queues();
    }
    return result;
}

/**
 * @brief Read one queued Classic CAN frame without waiting for bus traffic.
 * @param[out] frame Received frame, updated only on success.
 * @return ESP_OK, ESP_ERR_TIMEOUT if the queue is empty, or ESP_ERR_INVALID_STATE if inactive.
 */
esp_err_t receive(Frame& frame)
{
    std::lock_guard<std::mutex> lock(mutex);
    if (!node)
        return ESP_ERR_INVALID_STATE;
    return xQueueReceive(incoming, &frame, 0) == pdTRUE ? ESP_OK : ESP_ERR_TIMEOUT;
}

/**
 * @brief Queue one Classic CAN transmission and wait for its completion callback.
 * @param[in] frame Frame data copied into driver-owned storage before queuing.
 * @param[in] timeoutMs Completion wait in milliseconds, at most 5000.
 * @return ESP_OK after confirmed transmission, otherwise an error or timeout.
 * @note A timed-out transmission retains its frame until the callback or node shutdown.
 */
esp_err_t transmit(const Frame& frame, std::uint32_t timeoutMs)
{
    if (frame.length > frame.data.size() || timeoutMs > 5000
        || frame.id > (frame.extended ? 0x1fffffffU : 0x7ffU))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(mutex);
    if (!node)
        return ESP_ERR_INVALID_STATE;
    if (listen_only)
        return ESP_ERR_NOT_SUPPORTED;

    bool sent = false;
    if (tx_pending && xQueueReceive(completed, &sent, 0) != pdTRUE)
        return ESP_ERR_INVALID_STATE;
    tx_pending = false;
    tx_buffer = frame;
    tx_wire = {};
    tx_wire.header.id = frame.id;
    tx_wire.header.ide = frame.extended;
    tx_wire.header.rtr = frame.remote;
    tx_wire.header.dlc = frame.length;
    tx_wire.buffer = tx_buffer.data.data();
    tx_wire.buffer_len = frame.remote ? 0 : frame.length;
    const auto queued = twai_node_transmit(node, &tx_wire, 0);
    if (queued != ESP_OK)
        return queued;
    tx_pending = true;
    if (xQueueReceive(completed, &sent, pdMS_TO_TICKS(timeoutMs)) != pdTRUE)
        return ESP_ERR_TIMEOUT;
    tx_pending = false;
    return sent ? ESP_OK : ESP_FAIL;
}

/**
 * @brief Snapshot the running CAN settings, receive queue depth and bus error counters.
 * @return Owned JSON object, or nullptr if allocation fails.
 */
cJSON* status_json()
{
    auto* json = cJSON_CreateObject();
    if (!json)
        return nullptr;
    std::lock_guard<std::mutex> lock(mutex);
    cJSON_AddBoolToObject(json, "running", node != nullptr);
    if (node) {
        cJSON_AddNumberToObject(json, "bitrate", bitrate);
        cJSON_AddBoolToObject(json, "listenOnly", listen_only);
        cJSON_AddNumberToObject(json, "pendingFrames", uxQueueMessagesWaiting(incoming));
        twai_node_status_t status{};
        twai_node_record_t statistics{};
        if (twai_node_get_info(node, &status, &statistics) == ESP_OK) {
            cJSON_AddBoolToObject(json, "busOff", status.state == TWAI_ERROR_BUS_OFF);
            cJSON_AddNumberToObject(json, "busErrors", statistics.bus_err_num);
        }
    }
    return json;
}
}  // namespace fcplcn::can
