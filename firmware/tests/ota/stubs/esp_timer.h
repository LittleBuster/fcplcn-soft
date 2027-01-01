/** @file esp_timer.h @brief Deterministic monotonic host clock. */
#pragma once
#include <cstdint>
/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time();
