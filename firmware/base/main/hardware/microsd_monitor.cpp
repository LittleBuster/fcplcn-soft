/**
 * @file microsd_monitor.cpp
 * @brief Detect, mount and release profile-provided microSD cards off the PLC control loop.
 */
#include "microsd_monitor.h"

#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string_view>

#include "board_profile.h"
#include "microsd.h"
#include "plc_log.h"

#include "cJSON.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
namespace sd = fcplcn::microsd;
constexpr int kPollMs = 200;
constexpr std::int64_t kVolumePollUs = 2'000'000;
constexpr std::int64_t kRetryUs = 5'000'000;

enum class State { Checking, Absent, Mounting, Mounted, Error };

struct Observation {
    State state = State::Checking;
    std::optional<bool> present;
    std::optional<sd::FileSystemInfo> volume;
    const char* error = "";
};

struct Monitor {
    bool detectReady = false;
    std::optional<bool> lastDetect;
    std::optional<bool> detected;
    bool mounted = false;
    bool detachPending = false;
    std::int64_t nextActionUs = 0;
} monitor;

std::mutex observation_mutex;
Observation observation;
Observation last_reported;

/**
 * @brief Translate a monitor state to its JSON identifier.
 * @param[in] state State from the latest observation.
 * @return Static identifier for the Hardware page.
 */
const char* state_id(State state)
{
    switch (state) {
        case State::Absent:
            return "absent";
        case State::Mounting:
            return "mounting";
        case State::Mounted:
            return "mounted";
        case State::Error:
            return "error";
        case State::Checking:
            return "checking";
    }
    return "checking";
}

/**
 * @brief Replace the Hardware API observation and log stable card-state transitions.
 * @param[in] next Complete observation from the monitor task.
 */
void publish(Observation next)
{
    Observation previous;
    {
        const std::lock_guard<std::mutex> lock(observation_mutex);
        observation = next;
        if (next.state == State::Checking || next.state == State::Mounting)
            return;
        previous = last_reported;
        last_reported = next;
    }

    if (previous.state == next.state && previous.present == next.present
        && std::string_view(previous.error) == next.error)
        return;
    if (next.state == State::Mounted)
        fcplcn::log::write(fcplcn::log::Level::Info, "microSD", "Том FAT подключён");
    else if (next.state == State::Absent && previous.present == true)
        fcplcn::log::write(fcplcn::log::Level::Info, "microSD", "Карта извлечена");
    else if (next.state == State::Error)
        fcplcn::log::write(fcplcn::log::Level::Warning, "microSD", "Ошибка карты: %s", next.error);
}

/**
 * @brief Classify a transport error for a socket without a detect switch.
 * @param[in] error Result of a card initialization or status command.
 * @return True when the card did not respond.
 */
bool no_card_response(esp_err_t error)
{
    return error == ESP_ERR_TIMEOUT || error == ESP_ERR_NOT_FOUND;
}

/**
 * @brief Publish a card failure and delay the next attempt.
 * @param[in] error Result to report in Hardware diagnostics.
 * @param[in] present Known card presence, or no value when undetermined.
 */
void report_failure(esp_err_t error, std::optional<bool> present)
{
    publish({State::Error, present, std::nullopt, esp_err_to_name(error)});
    monitor.nextActionUs = esp_timer_get_time() + kRetryUs;
}

/**
 * @brief Debounce a fitted detect switch before changing the mount decision.
 * @param[in] now Monotonic time in microseconds.
 * @return ESP_OK while waiting or after sampling, or the GPIO error.
 */
esp_err_t sample_detect(std::int64_t now)
{
    if (!monitor.detectReady) {
        if (now < monitor.nextActionUs)
            return ESP_OK;
        const auto error = sd::init_card_detect();
        if (error != ESP_OK)
            return error;
        monitor.detectReady = true;
    }

    bool inserted = false;
    const auto error = sd::card_present(inserted);
    if (error != ESP_OK) {
        monitor.detectReady = false;
        monitor.lastDetect.reset();
        monitor.detected.reset();
        return error;
    }
    if (monitor.lastDetect == inserted && monitor.detected != inserted) {
        monitor.detected = inserted;
        monitor.nextActionUs = 0;
    }
    monitor.lastDetect = inserted;
    return ESP_OK;
}

/**
 * @brief Unmount the volume and remember failed cleanup for a retry.
 * @return ESP_OK or the first release error.
 */
esp_err_t detach()
{
    const auto error = sd::unmount();
    if (error != ESP_ERR_NOT_FINISHED)
        monitor.mounted = false;
    monitor.detachPending = error != ESP_OK;
    return error;
}

/** @brief Attempt a mount and classify no response, invalid media and driver failures. */
void mount_card()
{
    if (monitor.detected == true)
        publish({State::Mounting, true, std::nullopt});

    bool responded = false;
    const auto error = sd::mount(&responded);
    if (error == ESP_ERR_NOT_FINISHED)
        return;
    monitor.mounted = error == ESP_OK;
    if (monitor.mounted)
        return;

    if (!monitor.detected && !responded && no_card_response(error)) {
        publish({State::Absent, false, std::nullopt});
    } else if (responded && error == ESP_ERR_NOT_SUPPORTED) {
        publish({State::Error, true, std::nullopt, "Нужна файловая система FAT16 или FAT32."});
    } else {
        report_failure(error, responded ? std::optional<bool>{true} : monitor.detected);
        return;
    }
    monitor.nextActionUs = esp_timer_get_time() + kRetryUs;
}

/**
 * @brief Advance card detection, mount recovery and capacity sampling by one step.
 * @param[in] hasDetect Whether the profile provides a hardware detect switch.
 * @pre Call only from the monitor worker or from a single-threaded test.
 */
void poll(bool hasDetect)
{
    const auto now = esp_timer_get_time();
    if (hasDetect) {
        const auto error = sample_detect(now);
        if (error != ESP_OK)
            report_failure(error, std::nullopt);
        if (error != ESP_OK || !monitor.detected.has_value())
            return;
    }
    if (now < monitor.nextActionUs)
        return;

    if (monitor.detected == false || monitor.detachPending) {
        if (monitor.mounted || monitor.detachPending) {
            const auto error = detach();
            if (error == ESP_ERR_NOT_FINISHED)
                return;
            if (error != ESP_OK) {
                report_failure(error, monitor.detected);
                return;
            }
        }
        if (monitor.detected == false) {
            publish({State::Absent, false, std::nullopt});
            return;
        }
    }

    if (!monitor.mounted) {
        mount_card();
        if (!monitor.mounted)
            return;
    } else {
        const auto error = sd::probe_mounted_card();
        if (error == ESP_ERR_NOT_FINISHED)
            return;
        if (error != ESP_OK) {
            const auto cleanup = detach();
            if (cleanup == ESP_ERR_NOT_FINISHED)
                return;
            if (!monitor.detected && cleanup == ESP_OK && no_card_response(error)) {
                publish({State::Absent, false, std::nullopt});
                monitor.nextActionUs = esp_timer_get_time() + kRetryUs;
            } else {
                report_failure(error, monitor.detected);
            }
            return;
        }
    }

    sd::FileSystemInfo info;
    const auto error = sd::info(info);
    if (error == ESP_ERR_NOT_FINISHED)
        return;
    if (error != ESP_OK) {
        detach();
        report_failure(error, monitor.detected);
        return;
    }
    publish({State::Mounted, true, info});
    monitor.nextActionUs = esp_timer_get_time() + kVolumePollUs;
}

/** @brief FreeRTOS task that monitors the active profile's socket. */
void worker(void*)
{
    const auto& socket = board_profile_active().sdSpi;
    const auto hasDetect = socket && socket->detectGpio >= 0;
    while (true) {
        poll(hasDetect);
        vTaskDelay(pdMS_TO_TICKS(kPollMs));
    }
}
}  // namespace

/**
 * @brief Start the periodic monitor if the active profile has a compatible socket.
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED for a shared SPI host, or ESP_ERR_NO_MEM.
 * @pre Call once at startup after the LCD has released any shared command pins.
 */
esp_err_t microsd_monitor_start()
{
    const auto& board = board_profile_active();
    if (!board.sdSpi && !board.sdMmc)
        return ESP_OK;
    if (board.sdSpi && board.w5500.present && board.w5500.spiBus == board.sdSpi->spiBus) {
        report_failure(ESP_ERR_NOT_SUPPORTED, std::nullopt);
        return ESP_ERR_NOT_SUPPORTED;
    }
    if (xTaskCreate(worker, "fcplcn_sd", 4096, nullptr, 1, nullptr) == pdPASS)
        return ESP_OK;
    report_failure(ESP_ERR_NO_MEM, std::nullopt);
    return ESP_ERR_NO_MEM;
}

/**
 * @brief Append current microSD diagnostics for a fitted socket without accessing the card.
 * @param[in,out] snapshot Existing Hardware API JSON object.
 * @return True when the snapshot is complete or no socket is fitted.
 */
bool microsd_monitor_add_status(cJSON* snapshot)
{
    const auto& board = board_profile_active();
    if (!board.sdSpi && !board.sdMmc)
        return true;
    Observation current;
    {
        const std::lock_guard<std::mutex> lock(observation_mutex);
        current = observation;
    }
    std::unique_ptr<cJSON, decltype(&cJSON_Delete)> card(cJSON_CreateObject(), cJSON_Delete);
    if (!card || !cJSON_AddStringToObject(card.get(), "state", state_id(current.state))
        || !(current.present.has_value()
                 ? cJSON_AddBoolToObject(card.get(), "present", *current.present)
                 : cJSON_AddNullToObject(card.get(), "present"))
        || !(current.volume
                 ? cJSON_AddNumberToObject(card.get(), "totalBytes", current.volume->totalBytes)
                 : cJSON_AddNullToObject(card.get(), "totalBytes"))
        || !(current.volume
                 ? cJSON_AddNumberToObject(card.get(), "freeBytes", current.volume->freeBytes)
                 : cJSON_AddNullToObject(card.get(), "freeBytes"))
        || !cJSON_AddStringToObject(card.get(), "error", current.error)
        || !cJSON_AddItemToObject(snapshot, "sdCard", card.get()))
        return false;
    card.release();
    return true;
}

#ifdef FCPLCN_HARDWARE_IO_TESTING
/** @brief Advance the active profile's monitor deterministically in a host test. */
void microsd_monitor_test_poll()
{
    const auto& board = board_profile_active();
    if (board.sdSpi || board.sdMmc)
        poll(board.sdSpi && board.sdSpi->detectGpio >= 0);
}
#endif
