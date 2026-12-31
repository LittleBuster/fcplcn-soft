/**
 * @file platform.cpp
 * @brief Calendar registers and deterministic bus fault injection.
 */
#include "test_platform.h"
#include "hardware/hardware_io.h"
#include "hardware/rtc_codec.h"
#include "freertos/task.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstring>
#include <mutex>

namespace {
struct Failure {
    bool write;
    std::uint8_t reg;
    int remaining;
};

std::mutex model_mutex;
std::array<std::uint8_t, 256> registers{};
std::vector<rtc_test::Event> events;
std::vector<Failure> failures;
std::atomic<std::int64_t> clock_us{1'000'000};
std::atomic<int> active{0}, max_active{0};
bool device_present = true;
bool corrupt_readback = false;
bool calendar_written = false;
int offset_seconds = 0;
int ignored_reg = -1;
int tasks = 0;

/**
 * @brief Match the address of the simulated RTC.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @return True if the device belongs to the specified bus.
 */
bool device_on_bus(std::string_view bus, std::uint8_t address)
{
    return (bus == "io-expanders" && address == 0x68)
           || (bus == "board-i2c" && (address == 0x51 || address == 0x6b));
}

struct Transaction {
    /** @brief Track a simulated bus transaction until its scope ends. */
    Transaction()
    {
        const auto current = ++active;
        auto maximum = max_active.load();
        while (maximum < current && !max_active.compare_exchange_weak(maximum, current)) {
        }
        std::this_thread::sleep_for(std::chrono::microseconds(100));
    }

    /** @brief Release the fixture's active transaction counter. */
    ~Transaction()
    {
        --active;
    }
};

/**
 * @brief Decide whether this register operation should fail.
 * @param write Whether to match a write instead of a read.
 * @param reg Peripheral register address.
 * @return True if a fault is due for this transaction.
 */
bool fail_transaction(bool write, std::uint8_t reg)
{
    for (auto i = failures.begin(); i != failures.end(); ++i) {
        if (i->write == write && i->reg == reg && --i->remaining == 0) {
            failures.erase(i);
            return true;
        }
    }
    return false;
}
}  // namespace

namespace rtc_test {
/** @brief Restore register defaults and clear scheduled RTC faults. */
void reset_model()
{
    std::lock_guard<std::mutex> lock(model_mutex);
    registers.fill(0);
    events.clear();
    failures.clear();
    device_present = true;
    corrupt_readback = false;
    calendar_written = false;
    offset_seconds = 0;
    ignored_reg = -1;
    clock_us = 1'000'000;
    max_active = 0;
}

/**
 * @brief Seed the RTC calendar registers with a known timestamp.
 * @param unix_time Unix time in seconds.
 * @param status Status register value for this calendar.
 */
void calendar(std::int64_t unix_time, std::uint8_t status)
{
    std::uint8_t bytes[7]{};
    rtc_encode_calendar(unix_time, bytes);
    std::lock_guard<std::mutex> lock(model_mutex);
    std::copy(std::begin(bytes), std::end(bytes), registers.begin());
    registers[0x0f] = status;
    calendar_written = false;
}

/**
 * @brief Write a raw register in the RTC fixture.
 * @param reg Peripheral register address.
 * @param value Byte to store in the modeled register.
 */
void set_register(std::uint8_t reg, std::uint8_t value)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    registers[reg] = value;
}

/**
 * @brief Inspect one raw register in the RTC fixture.
 * @param reg Peripheral register address.
 * @return Byte stored at the selected register.
 */
std::uint8_t get_register(std::uint8_t reg)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    return registers[reg];
}

/**
 * @brief Select whether the simulated clock responds.
 * @param value Whether the modeled RTC should respond.
 */
void present(bool value)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    device_present = value;
}

/**
 * @brief Set simulated monotonic time independently of the RTC.
 * @param us Duration in microseconds.
 */
void now(std::int64_t us)
{
    clock_us = us;
}

/**
 * @brief Inject a failure on the selected register access.
 * @param write True to fail writes or false to fail reads.
 * @param reg Register address that triggers the injected failure.
 * @param matching_call Ordinal of the matching register access to fail.
 */
void fail(bool write, std::uint8_t reg, int matching_call)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    failures.push_back({write, reg, matching_call});
}

/**
 * @brief Drop the selected RTC register write.
 * @param reg Peripheral register address.
 */
void ignore_write(std::uint8_t reg)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    ignored_reg = reg;
}

/**
 * @brief Inject invalid calendar data during write verification.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_calendar_readback(bool value)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    corrupt_readback = value;
}

/**
 * @brief Advance the clock by a specified amount during verification.
 * @param seconds Time delta in seconds.
 */
void readback_offset(int seconds)
{
    std::lock_guard<std::mutex> lock(model_mutex);
    offset_seconds = seconds;
}

/** @brief Discard the captured sequence of RTC transactions. */
void clear_trace()
{
    std::lock_guard<std::mutex> lock(model_mutex);
    events.clear();
    max_active = 0;
}

/**
 * @brief Inspect the recorded RTC operations.
 * @return Trace of simulated device operations.
 */
std::vector<Event> trace()
{
    std::lock_guard<std::mutex> lock(model_mutex);
    return events;
}

/**
 * @brief Inspect the largest observed overlap of RTC transactions.
 * @return Largest number of overlapping transactions.
 */
int max_parallel_transactions()
{
    return max_active;
}

/**
 * @brief Count clock worker creation requests.
 * @return Number of tasks recorded by the simulated scheduler.
 */
int task_count()
{
    return tasks;
}
}  // namespace rtc_test

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    return clock_us.load();
}

/**
 * @brief Format an ESP error code for host diagnostics.
 * @param error Failure code returned or injected by the fixture.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t error)
{
    switch (error) {
        case ESP_OK:
            return "ESP_OK";
        case ESP_FAIL:
            return "ESP_FAIL";
        case ESP_ERR_INVALID_ARG:
            return "ESP_ERR_INVALID_ARG";
        case ESP_ERR_NOT_FOUND:
            return "ESP_ERR_NOT_FOUND";
        case ESP_ERR_NOT_SUPPORTED:
            return "ESP_ERR_NOT_SUPPORTED";
        default:
            return "ESP_ERR_TIMEOUT";
    }
}

/** @brief Capture messages emitted by the RTC driver. */
void rtc_test_log(const char*, const char*, ...)
{
}

/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @param handle Destination for the simulated task handle.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t* handle)
{
    ++tasks;
    if (handle != nullptr)
        *handle = reinterpret_cast<void*>(1);
    return pdPASS;
}

/** @brief Simulate a FreeRTOS worker delay. */
void vTaskDelay(TickType_t)
{
}

/**
 * @brief Read registers from an addressed peripheral in the bus model.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param bytes Binary payload for this operation.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_read(std::string_view bus,
                            std::uint8_t address,
                            std::uint8_t reg,
                            std::uint8_t* bytes,
                            std::size_t length)
{
    Transaction transaction;
    std::lock_guard<std::mutex> lock(model_mutex);
    if (!device_on_bus(bus, address) || bytes == nullptr || length == 0 || length > 256U - reg)
        return ESP_ERR_INVALID_ARG;
    events.push_back({false, reg, {}, std::this_thread::get_id()});
    if (!device_present)
        return ESP_ERR_NOT_FOUND;
    if (fail_transaction(false, reg))
        return ESP_ERR_TIMEOUT;
    std::copy_n(registers.begin() + reg, length, bytes);
    if (address == 0x68 && reg == 0 && length == 7 && calendar_written) {
        if (corrupt_readback)
            bytes[0] = 0x6a;
        else if (offset_seconds != 0) {
            std::uint8_t calendar[7]{};
            std::copy_n(bytes, 7, calendar);
            std::int64_t value = 0;
            if (rtc_decode_calendar(calendar, 0, value)
                && rtc_encode_calendar(value + offset_seconds, calendar))
                std::copy_n(calendar, 7, bytes);
        }
    }
    events.back().bytes.assign(bytes, bytes + length);
    return ESP_OK;
}

/**
 * @brief Apply a register write to the addressed peripheral model.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param bytes Binary payload for this operation.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_write(std::string_view bus,
                             std::uint8_t address,
                             std::uint8_t reg,
                             const std::uint8_t* bytes,
                             std::size_t length)
{
    Transaction transaction;
    std::lock_guard<std::mutex> lock(model_mutex);
    if (!device_on_bus(bus, address) || bytes == nullptr || length == 0 || length > 256U - reg)
        return ESP_ERR_INVALID_ARG;
    events.push_back(
        {true, reg, std::vector<std::uint8_t>(bytes, bytes + length), std::this_thread::get_id()});
    if (!device_present)
        return ESP_ERR_NOT_FOUND;
    if (fail_transaction(true, reg))
        return ESP_ERR_TIMEOUT;
    if (ignored_reg != reg) {
        std::copy_n(bytes, length, registers.begin() + reg);
        if (address == 0x6b && reg == 0x0a)
            registers[0x2d] = bytes[0] == 0x12 && (registers[0x09] & 0x80) ? 0x80 : 0;
    }
    if (address == 0x68 && reg == 0 && length == 7)
        calendar_written = true;
    return ESP_OK;
}
