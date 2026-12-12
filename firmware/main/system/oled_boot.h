/**
 * @file oled_boot.h
 * @brief Optional local startup display.
 */
#pragma once

#include "esp_err.h"

/** @brief Start the status screen for the profile's SSD1306 panel.
 * @return ESP_OK or a missing wiring, unsupported display, or task allocation error.
 * @pre The active profile selects the OLED interface and board I2C is initialized.
 */
esp_err_t oled_boot_start();
