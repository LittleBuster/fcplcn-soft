/**
 * @file gpio.h
 * @brief GPIO types and functions provided by the simulated driver.
 */
#pragma once
#include <cstdint>
#include "esp_err.h"
using gpio_num_t = int;

enum gpio_mode_t { GPIO_MODE_INPUT = 1, GPIO_MODE_INPUT_OUTPUT_OD = 7 };

enum gpio_pull_mode_t { GPIO_FLOATING = 0 };

/**
 * @brief Model a digital output level change.
 * @param gpio GPIO number in the board profile.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level);
/**
 * @brief Record the direction selected for a modeled GPIO pin.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_direction(gpio_num_t gpio, gpio_mode_t mode);
/**
 * @brief Model a GPIO pull resistor selection.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_pull_mode(gpio_num_t gpio, gpio_pull_mode_t mode);
/**
 * @brief Sample a simulated GPIO level.
 * @param gpio GPIO number in the board profile.
 * @return Zero for low or one for high.
 */
int gpio_get_level(gpio_num_t gpio);
