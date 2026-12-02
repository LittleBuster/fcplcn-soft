/**
 * @file microsd_monitor.cpp
 * @brief Detect, mount and release profile-provided microSD cards off the PLC control loop.
 */
#include "microsd_monitor.h"

#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>

#include "board_profile.h"
#include "microsd.h"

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

void publish(Observation next)
{
    const std::lock_guard<std::mutex> lock(observation_mutex);
    observation = next;
}

bool no_card_response(esp_err_t error)
{
    return error == ESP_ERR_TIMEOUT || error == ESP_ERR_NOT_FOUND;
}

void report_failure(esp_err_t error, std::optional<bool> present)
{
    publish({State::Error, present, std::nullopt, esp_err_to_name(error)});
    monitor.nextActionUs = esp_timer_get_time() + kRetryUs;
}

/** Require two consecutive detect samples before changing the mount decision. */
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

esp_err_t detach()
{
    const auto error = sd::unmount();
    monitor.mounted = false;
    monitor.detachPending = error != ESP_OK;
    return error;
}

void mount_card()
{
    if (monitor.detected == true)
        publish({State::Mounting, true, std::nullopt});

    bool responded = false;
    const auto error = sd::mount(&responded);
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

void poll(const BoardSdSpi& socket)
{
    const auto now = esp_timer_get_time();
    if (socket.detectGpio >= 0) {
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
        if (error != ESP_OK) {
            const auto cleanup = detach();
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
    if (error != ESP_OK) {
        detach();
        report_failure(error, monitor.detected);
        return;
    }
    publish({State::Mounted, true, info});
    monitor.nextActionUs = esp_timer_get_time() + kVolumePollUs;
}

void worker(void*)
{
    const auto& socket = *board_profile_active().sdSpi;
    while (true) {
        poll(socket);
        vTaskDelay(pdMS_TO_TICKS(kPollMs));
    }
}
}  // namespace

esp_err_t microsd_monitor_start()
{
    const auto& board = board_profile_active();
    if (!board.sdSpi)
        return ESP_OK;
    if (board.w5500.present && board.w5500.spiBus == board.sdSpi->spiBus) {
        report_failure(ESP_ERR_NOT_SUPPORTED, std::nullopt);
        return ESP_ERR_NOT_SUPPORTED;
    }
    if (xTaskCreate(worker, "fcplcn_sd", 4096, nullptr, 1, nullptr) == pdPASS)
        return ESP_OK;
    report_failure(ESP_ERR_NO_MEM, std::nullopt);
    return ESP_ERR_NO_MEM;
}

bool microsd_monitor_add_status(cJSON* snapshot)
{
    if (!board_profile_active().sdSpi)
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
void microsd_monitor_test_poll()
{
    if (const auto& socket = board_profile_active().sdSpi)
        poll(*socket);
}
#endif
