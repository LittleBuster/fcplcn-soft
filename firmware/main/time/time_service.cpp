/**
 * @file time_service.cpp
 * @brief System wall-clock source selection and deferred NTP/RTC synchronization.
 * @details Boot can restore a plausible RTC value before NTP is available. The NTP callback only
 * marks a pending RTC write; a worker performs serialized reconfiguration and bounded
 * retry spacing. Manual system time remains useful when the optional RTC is offline.
 */
#include "time/time_service.h"
#include "platform/plc_log.h"
#include "platform/operation_context.h"
#include "platform/runtime_supervisor.h"
#include "hardware/board_profile.h"
#include "config/config.h"
#include "time/rtc_clock.h"
#include "time/process_timezone.h"

#include <atomic>
#include <ctime>
#include <memory>
#include <mutex>
#include <string>
#include <sys/time.h>
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
using fcplcn::log::Level;
using fcplcn::log::write;
std::mutex time_mutex;
// Serializes manual clock changes with RTC writes. SNTP never waits for I2C.
std::mutex rtc_sync_mutex;
std::atomic<int> source{0};
std::atomic<bool> rtc_sync_pending{false};
std::atomic<TaskHandle_t> task{nullptr};
bool initialized = false;
std::string server;

struct ManualTime {
    std::int64_t unixTime;
    OperationContext operation;
};

/**
 * @brief Record a completed SNTP synchronization and defer its RTC write.
 * @note The callback ignores the supplied timeval and never writes to the RTC directly.
 */
void synchronized(struct timeval*)
{
    if (source.exchange(2) != 2)
        write(Level::Info, "time", "Время синхронизировано по NTP");
    rtc_sync_pending.store(true);
}

/**
 * @brief Seed an unset system clock from a fresh, plausible optional RTC sample.
 * @note The final check and clock change run in the same context as SNTP clock updates.
 */
void restore_rtc_time()
{
    if (source.load() != 0 || std::time(nullptr) >= 1704067200)
        return;
    auto rtc_time = rtc_clock_get_unix();
    if (!rtc_time)
        return;
    esp_netif_tcpip_exec(
        [](void* context) -> esp_err_t {
            std::lock_guard<std::mutex> lock(time_mutex);
            if (source.load() != 0 || std::time(nullptr) >= 1704067200)
                return ESP_OK;
            timeval value{static_cast<time_t>(*static_cast<std::int64_t*>(context)), 0};
            if (settimeofday(&value, nullptr) != 0)
                return ESP_FAIL;
            source.store(3);
            write(Level::Info, "time", "Системное время восстановлено из RTC");
            return ESP_OK;
        },
        &*rtc_time);
}

/**
 * @brief Replace the optional SNTP client in the same context as its callbacks.
 * @param[in] context Borrowed TimeConfig valid through the synchronous TCP/IP dispatch.
 * @return ESP_OK on successful initialization or when SNTP is disabled, or the SDK error.
 */
esp_err_t apply_sntp(void* context)
{
    const auto& c = *static_cast<const TimeConfig*>(context);
    if (initialized) {
        esp_netif_sntp_deinit();
        initialized = false;
    }
    if (!c.ntpEnabled)
        return ESP_OK;
    server = c.ntpServer;
    esp_sntp_config_t settings = ESP_NETIF_SNTP_DEFAULT_CONFIG(server.c_str());
    settings.sync_cb = synchronized;
    const auto result = esp_netif_sntp_init(&settings);
    initialized = result == ESP_OK;
    return result;
}

/**
 * @brief Publish the PLC timezone before restoring wall time or starting SNTP.
 * @param[in] timezone Saved POSIX timezone specification.
 */
void apply_timezone(const std::string& timezone)
{
    std::lock_guard<std::mutex> lock(time_mutex);
    if (const auto error = fcplcn::time::set_process_timezone(timezone); error != ESP_OK)
        write(
            Level::Error, "time", "Не удалось применить часовой пояс: %s", esp_err_to_name(error));
}

/**
 * @brief Apply the saved timezone, then dispatch SNTP reconfiguration from the time worker.
 */
void apply()
{
    auto c = config_get().time;
    apply_timezone(c.timezone);
    // Drop time_mutex before waiting for the TCP/IP context.
    const auto error = esp_netif_tcpip_exec(apply_sntp, &c);
    if (error != ESP_OK)
        write(Level::Error, "time", "Не удалось запустить NTP: %s", esp_err_to_name(error));
}

/**
 * @brief Handle deferred time configuration, RTC boot restore and rate-limited RTC synchronization.
 * @note The unused task argument is ignored. RTC failures retry no faster than every five seconds.
 */
void worker(void*)
{
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    runtime_task_observe(RuntimeTask::Time);
    apply();
    std::int64_t next_rtc_sync = 0;
    while (true) {
        if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000))) {
            vTaskDelay(pdMS_TO_TICKS(300));
            apply();
        }
        restore_rtc_time();
        if (esp_timer_get_time() >= next_rtc_sync && rtc_sync_pending.load()) {
            std::lock_guard<std::mutex> lock(rtc_sync_mutex);
            if (rtc_sync_pending.exchange(false)) {
                const auto result =
                    rtc_clock_set_unix(static_cast<std::int64_t>(std::time(nullptr)));
                if (result != ESP_OK)
                    rtc_sync_pending.store(true);
                next_rtc_sync = esp_timer_get_time() + 5'000'000;
            }
        }
    }
}

/**
 * @brief Request deferred SNTP reconfiguration when a station or Ethernet address becomes usable.
 * @param[in] id IP-event identifier; unrelated events are ignored.
 * @note Unnamed handler context, event base and payload are unused; no network lifecycle runs here.
 */
void ip_event(void*, esp_event_base_t, int32_t id, void*)
{
    if (id == IP_EVENT_ETH_GOT_IP || id == IP_EVENT_STA_GOT_IP)
        time_service_schedule_apply();
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Restore plausible RTC time and start the time configuration worker.
 * @return ESP_OK, a task allocation error or event registration error.
 * @pre Configuration, board, RTC/hardware and the default event loop are initialized.
 * @note Call once at startup. Autonomous controllers use monotonic freshness separately.
 * @endcond
 */
esp_err_t time_service_init()
{
    apply_timezone(config_get().time.timezone);
    restore_rtc_time();
    TaskHandle_t created = nullptr;
    if (xTaskCreate(worker, "fcplcn_time", 4096, nullptr, 3, &created) != pdPASS)
        return ESP_ERR_NO_MEM;
    task.store(created);
    xTaskNotifyGive(created);
    return esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, ip_event, nullptr);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Request deferred timezone/NTP reconfiguration from current persisted settings.
 * @note Thread-safe task-context notification; repeated requests are coalesced.
 * @endcond
 */
void time_service_schedule_apply()
{
    if (const auto handle = task.load())
        xTaskNotifyGive(handle);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Report system wall time, its source and the optional external RTC status.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on allocation failure.
 * @note Thread-safe after initialization; formatting uses the configured POSIX timezone.
 * @endcond
 */
cJSON* time_service_status_json()
{
    std::unique_lock<std::mutex> lock(time_mutex);
    const std::time_t now = std::time(nullptr);
    const bool valid = now >= 1704067200;
    struct tm local{};
    localtime_r(&now, &local);
    char formatted[80]{};
    if (valid)
        std::strftime(formatted, sizeof(formatted), "%Y-%m-%d %H:%M:%S %z", &local);
    const auto clock_source = source.load();
    lock.unlock();  // RTC diagnostics may wait for an in-progress I2C transaction.
    using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
    Json json(cJSON_CreateObject(), cJSON_Delete);
    const auto* name = !valid              ? "unset"
                       : clock_source == 2 ? "ntp"
                       : clock_source == 3 ? "rtc"
                                           : "manual";
    if (!json || !cJSON_AddNumberToObject(json.get(), "unixTime", static_cast<double>(now))
        || !cJSON_AddBoolToObject(json.get(), "valid", valid)
        || !cJSON_AddStringToObject(json.get(), "localTime", formatted)
        || !cJSON_AddStringToObject(json.get(), "source", name))
        return nullptr;
    Json rtc(rtc_clock_status_json(), cJSON_Delete);
    if (!rtc
        || !cJSON_AddBoolToObject(
            json.get(),
            "externalRtcPresent",
            cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(rtc.get(), "present")))
        || !cJSON_AddItemToObject(json.get(), "rtc", rtc.get()))
        return nullptr;
    rtc.release();
    return json.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set system wall time and attempt a verified optional RTC update.
 * @param[in] unix_time UTC epoch seconds in the supported 2024..2099 range.
 * @param[in] expected_timezone Optional saved timezone that the caller used to compute the epoch.
 * @return ESP_OK once set, INVALID_ARG for range, INVALID_VERSION for a stale timezone,
 * INVALID_STATE for an expired remote request, or an SDK error.
 * @note Thread-safe. RTC failure does not undo system time; a worker retries the RTC update.
 * @endcond
 */
esp_err_t time_service_set_unix(std::int64_t unix_time,
                                std::optional<std::string_view> expected_timezone)
{
    if (unix_time < 1704067200 || unix_time > 4102444799LL)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> sync_lock(rtc_sync_mutex);
    if (expected_timezone && config_get().time.timezone != *expected_timezone)
        return ESP_ERR_INVALID_VERSION;
    ManualTime request{unix_time,
                       active_operation_context ? *active_operation_context : OperationContext{}};
    const auto result = esp_netif_tcpip_exec(
        [](void* context) -> esp_err_t {
            const auto& request = *static_cast<const ManualTime*>(context);
            const ScopedOperationContext operation(request.operation);
            std::lock_guard<std::mutex> lock(time_mutex);
            if (!operation_permitted())
                return ESP_ERR_INVALID_STATE;
            timeval value{static_cast<time_t>(request.unixTime), 0};
            if (settimeofday(&value, nullptr) != 0)
                return ESP_FAIL;
            source.store(1);
            return ESP_OK;
        },
        &request);
    if (result != ESP_OK)
        return result;
    write(Level::Info, "time", "Время установлено вручную");
    // ESP time remains usable if an optional/offline RTC could not be updated.
    const auto rtc_result = rtc_clock_set_unix(unix_time);
    if (rtc_result != ESP_OK && board_profile_active().rtc) {
        rtc_sync_pending.store(true);
        write(Level::Warning, "time", "Запись в RTC отложена: %s", esp_err_to_name(rtc_result));
    }
    return ESP_OK;
}
