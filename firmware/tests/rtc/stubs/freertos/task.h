/**
 * @file task.h
 * @brief Scheduler functions used by simulated firmware workers.
 */
#pragma once
#include "FreeRTOS.h"
using TaskHandle_t = void*;
using TaskFunction_t = void (*)(void*);
/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @param worker Worker entry point supplied by the driver.
 * @param name Name supplied to the scheduler.
 * @param stack Requested task stack size.
 * @param arg Argument passed to the worker.
 * @param priority Requested worker priority.
 * @param handle Destination for the simulated task handle.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t xTaskCreate(TaskFunction_t worker,
                       const char* name,
                       std::uint32_t stack,
                       void* arg,
                       UBaseType_t priority,
                       TaskHandle_t* handle);
/**
 * @brief Simulate a FreeRTOS worker delay.
 * @param ticks FreeRTOS ticks to wait.
 */
void vTaskDelay(TickType_t ticks);
