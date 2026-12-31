/**
 * @file test_platform.h
 * @brief Host test controls for calendar registers and deterministic bus fault injection.
 */
#pragma once
#include <cstdint>
#include <thread>
#include <vector>

namespace rtc_test {
struct Event {
    bool write;
    std::uint8_t reg;
    std::vector<std::uint8_t> bytes;
    std::thread::id thread;
};

/** @brief Restore register defaults and clear scheduled RTC faults. */
void reset_model();
/**
 * @brief Seed the RTC calendar registers with a known timestamp.
 * @param unix_time Unix time in seconds.
 * @param status Status register value for this calendar.
 */
void calendar(std::int64_t unix_time, std::uint8_t status = 0);
/**
 * @brief Write a raw register in the RTC fixture.
 * @param reg Peripheral register address.
 * @param value Byte to store in the modeled register.
 */
void set_register(std::uint8_t reg, std::uint8_t value);
/**
 * @brief Inspect one raw register in the RTC fixture.
 * @param reg Peripheral register address.
 * @return Byte stored at the selected register.
 */
std::uint8_t get_register(std::uint8_t reg);
/**
 * @brief Select whether the simulated clock responds.
 * @param value Whether the modeled RTC should respond.
 */
void present(bool value);
/**
 * @brief Set simulated monotonic time independently of the RTC.
 * @param microseconds Elapsed time in microseconds.
 */
void now(std::int64_t microseconds);
/**
 * @brief Inject a failure on the selected register access.
 * @param write True to fail writes or false to fail reads.
 * @param reg Register address that triggers the injected failure.
 * @param matching_call Ordinal of the matching register access to fail.
 */
void fail(bool write, std::uint8_t reg, int matching_call = 1);
/**
 * @brief Drop the selected RTC register write.
 * @param reg Peripheral register address.
 */
void ignore_write(std::uint8_t reg);
/**
 * @brief Inject invalid calendar data during write verification.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_calendar_readback(bool value);
/**
 * @brief Advance the clock by a specified amount during verification.
 * @param seconds Time delta in seconds.
 */
void readback_offset(int seconds);
/** @brief Discard the captured sequence of RTC transactions. */
void clear_trace();
/**
 * @brief Inspect the recorded RTC operations.
 * @return Trace of simulated device operations.
 */
std::vector<Event> trace();
/**
 * @brief Inspect the largest observed overlap of RTC transactions.
 * @return Largest number of overlapping transactions.
 */
int max_parallel_transactions();
/**
 * @brief Count clock worker creation requests.
 * @return Number of tasks recorded by the simulated scheduler.
 */
int task_count();
}  // namespace rtc_test
