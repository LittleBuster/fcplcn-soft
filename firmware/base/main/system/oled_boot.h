/**
 * @file oled_boot.h
 * @brief Optional local startup display.
 */
#pragma once

#include "esp_err.h"

/** @brief Start the status screen only if the active board profile specifies an SSD1306 panel.
 * @pre Call once after hardware_io_init(); networking may still be starting.
 */
esp_err_t oled_boot_start();
