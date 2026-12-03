/**
 * @file lcd_boot.h
 * @brief Prepare optional RGB display and touch before shared microSD signals change ownership.
 */
#pragma once

#include "esp_err.h"

/** @brief Configure RGB and touch, then start the splash screen and local Meteo dashboard. */
esp_err_t lcd_boot_start();
