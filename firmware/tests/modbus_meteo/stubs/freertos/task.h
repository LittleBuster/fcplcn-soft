#pragma once

#include "../../../rtc/stubs/freertos/task.h"

inline constexpr BaseType_t pdTRUE = 1;
inline constexpr TickType_t portMAX_DELAY = UINT32_MAX;

std::uint32_t ulTaskNotifyTake(BaseType_t clear, TickType_t ticks);
void xTaskNotifyGive(TaskHandle_t task);
