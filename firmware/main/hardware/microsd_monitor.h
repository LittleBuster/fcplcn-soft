/**
 * @file microsd_monitor.h
 * @brief Automatic mounting and cached microSD diagnostics for the active board.
 */
#pragma once

#include "esp_err.h"

struct cJSON;

/** @brief Start the background task once for a fitted microSD slot. */
esp_err_t microsd_monitor_start();

/** @brief Add live microSD status to the hardware snapshot when a slot is fitted. */
bool microsd_monitor_add_status(cJSON* snapshot);

#ifdef FCPLCN_HARDWARE_IO_TESTING
void microsd_monitor_test_poll();
#endif
