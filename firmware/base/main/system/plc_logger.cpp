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
#include <mutex>
#include <string_view>
#include <sys/time.h>

#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "hardware/microsd.h"
#include "platform/plc_log.h"

namespace {
using fcplcn::log::Level;
constexpr std::size_t kQueueDepth = 48;
constexpr std::size_t kSdHistoryDepth = 32;
constexpr std::size_t kBatchDepth = 8;
constexpr std::time_t kFirstValidUnix = 1704067200;  // 2024-01-01 UTC.
constexpr std::time_t kLastValidUnix = 4102444799LL;  // 2099-12-31 UTC.
constexpr std::int64_t kSdRetryUs = 1'000'000;
constexpr std::int64_t kSdErrorRetryUs = 5'000'000;

struct Event {
    timeval wall{};
    std::int64_t uptimeMs = 0;
    Level level = Level::Info;
    char module[24]{};
    char message[224]{};
};

struct Line {
    char day[11]{};
    char text[320]{};
    std::size_t length = 0;
};

struct SdBacklog {
    std::array<Line, kSdHistoryDepth> lines;
    std::mutex mutex;
    std::size_t first = 0;
    std::size_t count = 0;
    std::uint32_t overwritten = 0;
};

struct SdBatch {
    char day[sizeof(Line::day)]{};
    std::array<char, kBatchDepth * sizeof(Line::text)> data;
    std::size_t bytes = 0;
    std::size_t count = 0;
    std::int64_t retryAt = 0;
    esp_err_t lastError = ESP_OK;
    std::uint32_t unconfirmed = 0;
};

QueueHandle_t queue = nullptr;
TaskHandle_t sd_task = nullptr;
std::atomic<bool> sd_enabled{true};
std::atomic<std::uint32_t> dropped{0};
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
    std::tm local{};
    char clock[24]{};
    const char* date = line.day;
    const auto timestamp = event.wall.tv_sec;
    const bool synchronized = timestamp >= kFirstValidUnix && timestamp <= kLastValidUnix
                              && localtime_r(&timestamp, &local) != nullptr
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
    if (std::fwrite(line.text, 1, line.length, stdout) != line.length)
        std::clearerr(stdout);
}

/**
 * @brief Report a sink diagnostic without feeding the failing sink back into the queue.
 * @param[in] level Event severity.
 * @param[in] format Trusted printf format string.
 * @param[in] ... Format arguments.
 */
[[gnu::format(printf, 2, 3)]] void report(Level level, const char* format, ...)
{
    Event event;
    capture_time(event);
    event.level = level;
    std::memcpy(event.module, "logger", sizeof("logger"));
    std::va_list arguments;
    va_start(arguments, format);
    std::vsnprintf(event.message, sizeof(event.message), format, arguments);
    va_end(arguments);
    print_usb(format_event(event));
}

/**
 * @brief Keep the latest records for the SD writer in a bounded ring.
 * @param[in] line Captured line and filename.
 */
void keep_for_sd(const Line& line)
{
    std::lock_guard lock(backlog.mutex);
    if (backlog.count == kSdHistoryDepth) {
        backlog.first = (backlog.first + 1) % kSdHistoryDepth;
        --backlog.count;
        ++backlog.overwritten;
    }
    backlog.lines[(backlog.first + backlog.count) % kSdHistoryDepth] = line;
    ++backlog.count;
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
    pending.bytes = 0;
    while (pending.count < kBatchDepth && backlog.count != 0) {
        const auto& line = backlog.lines[backlog.first];
        if (std::strcmp(line.day, pending.day) != 0)
            break;
        std::memcpy(pending.data.data() + pending.bytes, line.text, line.length);
        pending.bytes += line.length;
        ++pending.count;
        backlog.first = (backlog.first + 1) % kSdHistoryDepth;
        --backlog.count;
    }
}

/**
 * @brief Commit a private batch, retaining it only when the append was definitely not attempted.
 * @param[in] now Monotonic time in microseconds for retry pacing.
 */
void flush_sd(std::int64_t now)
{
    if (now < pending.retryAt)
        return;
    collect_sd_batch();
    if (pending.count == 0)
        return;
    const auto result = fcplcn::microsd::append_log(
        pending.day, std::string_view(pending.data.data(), pending.bytes));
    if (result == ESP_ERR_INVALID_STATE) {
        pending.retryAt = now + kSdRetryUs;
        return;
    }
    // An I/O error can mean a partial append. Do not retry the same bytes.
    const auto count = pending.count;
    pending.count = 0;
    if (result != ESP_OK) {
        pending.unconfirmed += count;
        if (pending.lastError != result)
            report(Level::Warning,
                   "Запись журнала на microSD: %s (%u событий в пакете)",
                   esp_err_to_name(result),
                   static_cast<unsigned>(count));
        pending.retryAt = now + kSdErrorRetryUs;
    } else {
        if (pending.lastError != ESP_OK) {
            report(Level::Info,
                   "Запись журнала на microSD восстановлена. Не подтверждено событий: %u",
                   static_cast<unsigned>(pending.unconfirmed));
            pending.unconfirmed = 0;
        }
        std::uint32_t overwritten;
        {
            std::lock_guard lock(backlog.mutex);
            overwritten = backlog.overwritten;
            backlog.overwritten = 0;
        }
        if (overwritten != 0)
            report(Level::Warning,
                   "Очередь microSD переполнялась, вытеснено событий: %u",
                   static_cast<unsigned>(overwritten));
    }
    pending.lastError = result;
}

/**
 * @brief Write daily batches in a separate task, independently of USB delivery.
 */
void sd_worker(void*)
{
    while (true) {
        if (sd_enabled.load(std::memory_order_relaxed))
            flush_sd(esp_timer_get_time());
        vTaskDelay(pdMS_TO_TICKS(200));
    }
}

/**
 * @brief Drain event messages into USB and the RAM-only card backlog.
 * @note Runs outside control tasks for the lifetime of the firmware.
 */
void worker(void*)
{
    Event event;
    while (true) {
        auto received = xQueueReceive(queue, &event, pdMS_TO_TICKS(200));
        const bool sd = sd_enabled.load(std::memory_order_relaxed);
        for (std::size_t i = 0; received == pdTRUE && i < kBatchDepth; ++i) {
            const auto line = format_event(event);
            print_usb(line);
            if (sd)
                keep_for_sd(line);
            if (i + 1 < kBatchDepth)
                received = xQueueReceive(queue, &event, 0);
        }

        const auto lost = dropped.exchange(0, std::memory_order_relaxed);
        if (lost != 0)
            report(Level::Warning,
                   "Очередь журнала заполнена, пропущено событий: %u",
                   static_cast<unsigned>(lost));
        if (std::fflush(stdout) != 0)
            std::clearerr(stdout);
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
    fcplcn::log::install_sink(enqueue);
    return ESP_OK;
}

/**
 * @brief Enable SD buffering only for boot profiles with a microSD transport.
 * @param[in] enabled Whether the active profile supports a card.
 */
void plc_logger_enable_sd(bool enabled)
{
    sd_enabled.store(enabled, std::memory_order_relaxed);
    if (enabled && queue && !sd_task
        && xTaskCreate(sd_worker, "fcplcn_log_sd", 4096, nullptr, 1, &sd_task) != pdPASS) {
        sd_enabled.store(false, std::memory_order_relaxed);
        fcplcn::log::write(
            Level::Error, "logger", "Не удалось запустить запись журнала на microSD");
    }
}
