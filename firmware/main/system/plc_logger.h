/**
 * @file plc_logger.h
 * @brief Initialization of the PLC's USB and microSD event sinks.
 */
#pragma once

#include "esp_err.h"

/** @brief Start the bounded logger worker once, then enable the producer API. */
esp_err_t plc_logger_start();

/** @brief Start the microSD sink for the active profile after logger initialization. */
void plc_logger_enable_sd(bool enabled);

/** @brief Pause only USB log delivery while a local operator uses the terminal. */
void plc_logger_pause_usb(bool paused);
