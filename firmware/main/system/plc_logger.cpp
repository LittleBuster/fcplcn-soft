/**
 * @file plc_logger.cpp
 * @brief Copy events out of control tasks and deliver them to USB and daily FAT logs.
 */
#include "system/plc_logger.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <memory>
#include <mutex>
#include <string_view>
#include <sys/time.h>
#include <utility>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "hardware/microsd.h"
#include "hardware/microsd_logs.h"
#include "platform/plc_log.h"
#include "product_identity.h"

namespace {
std::atomic<bool> usb_paused{false};
using fcplcn::log::Level;
constexpr std::size_t kQueueDepth = 48;
constexpr std::size_t kUsbQueueDepth = 16;
constexpr std::size_t kSdFallbackDepth = 32;
constexpr std::size_t kSdPsramBytes = 256 * 1024;
constexpr std::size_t kBatchDepth = 8;
constexpr std::int64_t kSdRetryUs = 1'000'000;
constexpr std::int64_t kSdErrorRetryUs = 5'000'000;
constexpr std::int64_t kLossReportIntervalUs = 5'000'000;

struct Event {
    timeval wall{};
    std::int64_t uptimeMs = 0;
    Level level = Level::Info;
    char module[24]{};
    char message[224]{};
};

struct Line {
    std::int64_t uptimeMs = 0;
    char day[11]{};
    char text[320]{};
    std::size_t length = 0;
};

constexpr std::size_t kSdPsramDepth = kSdPsramBytes / sizeof(Line);
static_assert(kSdPsramDepth > kSdFallbackDepth);

struct SdBacklog {
    std::array<Line, kSdFallbackDepth> fallback;
    Line* lines = fallback.data();
    std::size_t capacity = fallback.size();
    std::mutex mutex;
    std::size_t first = 0;
    std::size_t count = 0;
    std::uint32_t overwritten = 0;
};

struct SdBatch {
    std::int64_t firstUptimeMs = 0;
    char day[sizeof(Line::day)]{};
    std::array<char, kBatchDepth * sizeof(Line::text)> data;
    std::size_t bytes = 0;
    std::size_t count = 0;
    std::int64_t retryAt = 0;
    std::int64_t nextLossReportAt = 0;
    esp_err_t lastError = ESP_OK;
    std::uint32_t unconfirmed = 0;
};

QueueHandle_t queue = nullptr;
std::atomic<QueueHandle_t> usb_queue{nullptr};
TaskHandle_t sd_task = nullptr;
std::atomic<bool> sd_enabled{true};
std::atomic<std::uint32_t> dropped{0};
std::atomic<std::uint32_t> usb_dropped{0};
SdBacklog backlog;
SdBatch pending;

/**
 * @brief Append current wall and monotonic times to an event at its source.
 * @param[out] event Event owned by this producer or diagnostic writer.
 */
void capture_time(Event& event)
{
    event.uptimeMs = esp_timer_get_time() / 1000;
    if (gettimeofday(&event.wall, nullptr) != 0)
        event.wall = {};
}

/**
 * @brief Keep each event on one line and finish a truncated UTF-8 message cleanly.
 * @param[in,out] text Null-terminated mutable buffer.
 * @param[in] truncated True when formatting hit the output limit.
 */
void sanitize(char* text, bool truncated)
{
    auto length = std::strlen(text);
    if (truncated && length != 0) {
        auto start = length - 1;
        const auto byte = [&](std::size_t index) {
            return static_cast<unsigned char>(text[index]);
        };
        while (start != 0 && (byte(start) & 0xc0U) == 0x80U)
            --start;
        const auto lead = byte(start);
        const auto expected = lead < 0x80U ? 1U : lead < 0xe0U ? 2U : lead < 0xf0U ? 3U : 4U;
        if (length - start < expected)
            length = start;
        std::memcpy(text + length, "...", 4);
        length += 3;
    }
    for (std::size_t i = 0; i < length; ++i) {
        const auto value = static_cast<unsigned char>(text[i]);
        if (value < 0x20U || value == 0x7fU)
            text[i] = ' ';
    }
}

/**
 * @brief Copy a bounded event into the queue without waiting for space or a sink.
 * @param[in] level Event severity.
 * @param[in] module Caller module, copied synchronously.
 * @param[in] format Trusted printf format string.
 * @param[in] arguments Arguments consumed synchronously while caller values are valid.
 */
void enqueue(Level level, const char* module, const char* format, std::va_list arguments)
{
    Event event;
    capture_time(event);
    event.level = level;
    constexpr auto suffix = 3;
    const auto tag_length =
        std::snprintf(event.module, sizeof(event.module) - suffix, "%s", module ? module : "plc");
    const auto length =
        std::vsnprintf(event.message, sizeof(event.message) - suffix, format, arguments);
    sanitize(event.module, tag_length >= static_cast<int>(sizeof(event.module) - suffix));
    if (length < 0)
        std::snprintf(
            event.message, sizeof(event.message), "%s", "Ошибка форматирования сообщения");
    else
        sanitize(event.message, length >= static_cast<int>(sizeof(event.message) - suffix));
    if (xQueueSend(queue, &event, 0) != pdTRUE)
        dropped.fetch_add(1, std::memory_order_relaxed);
}

/**
 * @brief Translate the event severity into the stable text stored in both sinks.
 * @param[in] level Event severity.
 * @return Static severity label.
 */
const char* level_name(Level level)
{
    switch (level) {
        case Level::Warning:
            return "WARN";
        case Level::Error:
            return "ERROR";
        case Level::Info:
            return "INFO";
    }
    return "INFO";
}

/**
 * @brief Format one complete UTF-8 line and its local-date filename.
 * @param[in] event Snapshot taken when the event occurred.
 * @return Line with bracketed local date, time, severity and uppercase module.
 * Unsynchronized events use uptime in the time field.
 */
Line format_event(const Event& event)
{
    Line line;
    line.uptimeMs = event.uptimeMs;
    std::tm local{};
    char clock[24]{};
    const char* date = line.day;
    const auto timestamp = event.wall.tv_sec;
    const bool synchronized = fcplcn::microsd::log_local_time(timestamp, local)
                              && std::strftime(line.day, sizeof(line.day), "%Y-%m-%d", &local) == 10
                              && std::strftime(clock, sizeof(clock), "%H:%M:%S", &local) == 8;
    if (!synchronized) {
        std::memcpy(line.day, "unsynced", sizeof("unsynced"));
        date = "UNSYNCED";
        std::snprintf(clock, sizeof(clock), "+%lldms", static_cast<long long>(event.uptimeMs));
    }

    char module[sizeof(event.module)];
    std::memcpy(module, event.module, sizeof(module));
    for (auto& character : module) {
        if (character >= 'a' && character <= 'z')
            character = static_cast<char>(character - 'a' + 'A');
    }
    const auto length = std::snprintf(line.text,
                                      sizeof(line.text),
                                      "[%s][%s][%s][%s] %s\n",
                                      date,
                                      clock,
                                      level_name(event.level),
                                      module,
                                      event.message);
    line.length = static_cast<std::size_t>(std::max(length, 0));
    if (line.length >= sizeof(line.text)) {
        line.text[sizeof(line.text) - 2] = '\n';
        line.length = sizeof(line.text) - 1;
    }
    return line;
}

/**
 * @brief Write one line to the board's USB serial console.
 * @param[in] line Formatted event, including new line terminator.
 */
void print_usb(const Line& line)
{
    if (usb_paused.load())
        return;
    if (std::fwrite(line.text, 1, line.length, stdout) != line.length)
        std::clearerr(stdout);
}

/**
 * @brief Move the existing SD backlog into optional PSRAM, preserving chronological order.
 * @note Only the startup task calls this, after starting the SD writer. The fallback stays active
 * on allocation failure.
 */
void expand_sd_backlog()
{
    auto* lines = static_cast<Line*>(
        heap_caps_malloc(kSdPsramDepth * sizeof(Line), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!lines)
        return;
    std::uninitialized_default_construct_n(lines, kSdPsramDepth);

    std::lock_guard lock(backlog.mutex);
    for (std::size_t i = 0; i < backlog.count; ++i)
        lines[i] = backlog.lines[(backlog.first + i) % backlog.capacity];
    backlog.lines = lines;
    backlog.capacity = kSdPsramDepth;
    backlog.first = 0;
}

/**
 * @brief Keep the latest records for the SD writer in a bounded ring.
 * @param[in] line Captured line and filename.
 */
void keep_for_sd(const Line& line)
{
    std::lock_guard lock(backlog.mutex);
    if (backlog.count == backlog.capacity) {
        backlog.first = (backlog.first + 1) % backlog.capacity;
        --backlog.count;
        ++backlog.overwritten;
    }
    backlog.lines[(backlog.first + backlog.count) % backlog.capacity] = line;
    ++backlog.count;
}

/**
 * @brief Try to deliver one formatted line without blocking the SD backlog or formatter.
 * @param[in] line Formatted line copied by FreeRTOS on success.
 * @return True when USB is disabled or the line was queued, false on USB queue overflow.
 */
bool queue_for_usb(const Line& line)
{
    const auto target = usb_queue.load(std::memory_order_acquire);
    return target == nullptr || xQueueSend(target, &line, 0) == pdTRUE;
}

/**
 * @brief Format an aggregated sink diagnostic without recursing through the event queue.
 * @param[in] level Event severity.
 * @param[in] format Trusted printf format string.
 * @param[in] ... Format arguments.
 * @return Formatted line with its observation timestamp and date.
 */
[[gnu::format(printf, 2, 3)]] Line diagnostic(Level level, const char* format, ...)
{
    Event event;
    capture_time(event);
    event.level = level;
    std::memcpy(event.module, "logger", sizeof("logger"));
    std::va_list arguments;
    va_start(arguments, format);
    std::vsnprintf(event.message, sizeof(event.message), format, arguments);
    va_end(arguments);
    return format_event(event);
}

/**
 * @brief Transfer up to eight same-date lines into the SD worker's private batch.
 * @note The short backlog lock is released before any card access.
 */
void collect_sd_batch()
{
    if (pending.count != 0)
        return;
    std::lock_guard lock(backlog.mutex);
    if (backlog.count == 0)
        return;
    std::memcpy(pending.day, backlog.lines[backlog.first].day, sizeof(pending.day));
    pending.firstUptimeMs = backlog.lines[backlog.first].uptimeMs;
    pending.bytes = 0;
    while (pending.count < kBatchDepth && backlog.count != 0) {
        const auto& line = backlog.lines[backlog.first];
        // An undated startup backlog may span weeks on a PLC without a usable clock.
        if (std::strcmp(line.day, pending.day) != 0 || line.uptimeMs - pending.firstUptimeMs > 1000)
            break;
        std::memcpy(pending.data.data() + pending.bytes, line.text, line.length);
        pending.bytes += line.length;
        ++pending.count;
        backlog.first = (backlog.first + 1) % backlog.capacity;
        --backlog.count;
    }
}

/**
 * @brief Commit a private batch, retaining it only when the failed append wrote no bytes.
 * @param[in] now Monotonic time in microseconds for retry pacing.
 */
void flush_sd(std::int64_t now)
{
    if (now < pending.retryAt)
        return;
    collect_sd_batch();
    if (pending.count == 0)
        return;
    if (now / 1000 - pending.firstUptimeMs >= fcplcn::microsd::kLogLifetimeMs) {
        pending.count = 0;
        return;
    }
    const auto result = fcplcn::microsd::append_log(
        pending.day, std::string_view(pending.data.data(), pending.bytes));
    if (result.error == ESP_ERR_INVALID_STATE) {
        pending.retryAt = now + kSdRetryUs;
        return;
    }
    if (result.error != ESP_OK) {
        if (pending.lastError != result.error)
            queue_for_usb(diagnostic(Level::Warning,
                                     "Запись журнала на microSD: %s (%s, событий: %u)",
                                     esp_err_to_name(result.error),
                                     result.mayHaveAppended ? "запись не подтверждена"
                                                            : "запись будет повторена",
                                     static_cast<unsigned>(pending.count)));
        // A partial append or an unsuccessful sync can leave bytes on the card.
        if (result.mayHaveAppended)
            pending.unconfirmed += std::exchange(pending.count, 0);
        pending.lastError = result.error;
        pending.retryAt = now + kSdErrorRetryUs;
        return;
    }

    pending.count = 0;
    if (std::exchange(pending.lastError, ESP_OK) != ESP_OK)
        queue_for_usb(diagnostic(Level::Info, "Запись журнала на microSD восстановлена"));
}

/**
 * @brief Append a rate-limited loss summary even if no more events arrive after an error.
 * @param[in] now Monotonic time in microseconds.
 * @note Loss counters are consumed only after a confirmed append. A failed diagnostic is not
 * counted as another lost event. New losses during the append remain for the next summary.
 */
void report_sd_losses(std::int64_t now)
{
    if (now < pending.retryAt || now < pending.nextLossReportAt)
        return;
    std::uint32_t overwritten;
    {
        std::lock_guard lock(backlog.mutex);
        overwritten = backlog.overwritten;
    }
    const auto unconfirmed = pending.unconfirmed;
    if (overwritten == 0 && unconfirmed == 0)
        return;
    pending.nextLossReportAt = now + kLossReportIntervalUs;
    const auto line =
        diagnostic(Level::Warning,
                   "Журнал microSD: вытеснено событий %u, запись событий не подтверждена %u",
                   static_cast<unsigned>(overwritten),
                   static_cast<unsigned>(unconfirmed));
    const auto result =
        fcplcn::microsd::append_log(line.day, std::string_view(line.text, line.length));
    if (result.error == ESP_OK) {
        {
            std::lock_guard lock(backlog.mutex);
            backlog.overwritten -= overwritten;
        }
        pending.unconfirmed -= unconfirmed;
        queue_for_usb(line);
    }
}

/**
 * @brief Write daily batches in a separate task, independently of USB delivery.
 */
void sd_worker(void*)
{
    while (true) {
        if (sd_enabled.load(std::memory_order_relaxed)) {
            const auto now = esp_timer_get_time();
            const auto cleanup = fcplcn::microsd::maintain_logs(now / 1000);
            if (cleanup != ESP_ERR_INVALID_STATE) {
                if (cleanup != ESP_OK)
                    queue_for_usb(diagnostic(
                        Level::Warning, "Очистка журнала microSD: %s", esp_err_to_name(cleanup)));
                flush_sd(now);
                report_sd_losses(now);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
}

/**
 * @brief Independently consume the USB queue, including bounded waits inside the console driver.
 * @param[in] argument Owned startup queue used only by this console task and its publishers.
 */
void usb_worker(void* argument)
{
    const auto source = static_cast<QueueHandle_t>(argument);
    Line line;
    while (true) {
        auto received = xQueueReceive(source, &line, portMAX_DELAY);
        for (std::size_t i = 0; received == pdTRUE && i < kBatchDepth; ++i) {
            print_usb(line);
            if (i + 1 < kBatchDepth)
                received = xQueueReceive(source, &line, 0);
        }
        if (std::fflush(stdout) != 0)
            std::clearerr(stdout);
    }
}

/**
 * @brief Format event messages for both sinks without waiting for either device.
 * @note Runs outside control tasks for the lifetime of the firmware.
 */
void worker(void*)
{
    Event event;
    std::int64_t next_loss_report_at = 0;
    while (true) {
        auto received = xQueueReceive(queue, &event, pdMS_TO_TICKS(200));
        const bool sd = sd_enabled.load(std::memory_order_relaxed);
        for (std::size_t i = 0; received == pdTRUE && i < kBatchDepth; ++i) {
            const auto line = format_event(event);
            if (sd)
                keep_for_sd(line);
            if (!queue_for_usb(line))
                usb_dropped.fetch_add(1, std::memory_order_relaxed);
            if (i + 1 < kBatchDepth)
                received = xQueueReceive(queue, &event, 0);
        }

        const auto now = esp_timer_get_time();
        if (now >= next_loss_report_at) {
            const auto lost = dropped.exchange(0, std::memory_order_relaxed);
            const auto console_lost = usb_dropped.exchange(0, std::memory_order_relaxed);
            if (lost != 0 || console_lost != 0) {
                next_loss_report_at = now + kLossReportIntervalUs;
                const auto line = diagnostic(
                    Level::Warning,
                    "Переполнение очередей журнала: потеряно на входе %u, только на USB %u",
                    static_cast<unsigned>(lost),
                    static_cast<unsigned>(console_lost));
                if (sd)
                    keep_for_sd(line);
                if (!queue_for_usb(line) && !sd) {
                    // This is the only destination for the summary on profiles without SD.
                    dropped.fetch_add(lost, std::memory_order_relaxed);
                    usb_dropped.fetch_add(console_lost, std::memory_order_relaxed);
                }
            }
        }
    }
}
}  // namespace

/**
 * @brief Allocate the worker/queue and make logging available after successful initialization.
 * @return ESP_OK or ESP_ERR_NO_MEM. Call once from startup.
 */
esp_err_t plc_logger_start()
{
    if (queue)
        return ESP_OK;
    queue = xQueueCreate(kQueueDepth, sizeof(Event));
    if (!queue)
        return ESP_ERR_NO_MEM;
    if (xTaskCreate(worker, "fcplcn_log", 6144, nullptr, 1, nullptr) != pdPASS) {
        vQueueDelete(queue);
        queue = nullptr;
        return ESP_ERR_NO_MEM;
    }
    auto console = xQueueCreate(kUsbQueueDepth, sizeof(Line));
    if (console
        && xTaskCreate(usb_worker, "fcplcn_log_usb", 4096, console, tskIDLE_PRIORITY, nullptr)
               != pdPASS) {
        vQueueDelete(console);
        console = nullptr;
    }
    usb_queue.store(console, std::memory_order_release);
    fcplcn::log::install_sink(enqueue);
    if (!console) {
        ESP_LOGW(FCPLCN_PRODUCT_NAME ".logger", "Cannot start the USB log worker");
        fcplcn::log::write(Level::Warning, "logger", "Не удалось запустить журнал USB");
    }
    return ESP_OK;
}

/**
 * @brief Enable SD buffering only for boot profiles with a microSD transport.
 * @param[in] enabled Whether the active profile supports a card.
 */
void plc_logger_enable_sd(bool enabled)
{
    sd_enabled.store(enabled, std::memory_order_relaxed);
    if (!enabled || !queue || sd_task)
        return;
    if (xTaskCreate(sd_worker, "fcplcn_log_sd", 4096, nullptr, 1, &sd_task) == pdPASS) {
        expand_sd_backlog();
    } else {
        sd_enabled.store(false, std::memory_order_relaxed);
        fcplcn::log::write(
            Level::Error, "logger", "Не удалось запустить запись журнала на microSD");
    }
}

/** @brief Yield the USB log sink to the local terminal without affecting microSD.
 * @param paused Whether the command terminal is active.
 */
void plc_logger_pause_usb(bool paused)
{
    usb_paused.store(paused);
}
