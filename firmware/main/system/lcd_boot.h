/**
 * @file lcd_boot.h
 * @brief Prepare optional RGB display and touch before shared microSD signals change ownership.
 */
#pragma once

#include "esp_err.h"

/** @brief Initialize the panel and release command pins needed by the SDMMC socket. */
esp_err_t lcd_boot_prepare();

/**
 * @brief Configure RGB and touch, then start the splash screen and local Meteo dashboard.
 * @return ESP_OK, a panel initialization error, or an allocation error.
 * @note Touch failures are recorded independently of display startup.
 */
esp_err_t lcd_boot_start();
