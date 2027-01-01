/**
 * @file task.h
 * @brief Scheduler functions used by simulated firmware workers.
 */
#pragma once
#include "freertos/FreeRTOS.h"
using TaskHandle_t = void*;
using TaskFunction_t = void (*)(void*);
/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t*);
/** @brief Simulate a FreeRTOS worker delay. */
void vTaskDelay(TickType_t);
