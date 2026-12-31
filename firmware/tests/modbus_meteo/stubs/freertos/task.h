/**
 * @file task.h
 * @brief Scheduler functions used by simulated firmware workers.
 */
#pragma once

#include "../../../rtc/stubs/freertos/task.h"

inline constexpr BaseType_t pdTRUE = 1;
inline constexpr TickType_t portMAX_DELAY = UINT32_MAX;

/**
 * @brief Simulate a worker waiting for a notification.
 * @param clear Whether the wait clears the notification count.
 * @param ticks FreeRTOS ticks to wait.
 * @return Simulated task notification count.
 */
std::uint32_t ulTaskNotifyTake(BaseType_t clear, TickType_t ticks);
/**
 * @brief Record a notification to the simulated worker.
 * @param task Worker task being notified.
 */
void xTaskNotifyGive(TaskHandle_t task);
