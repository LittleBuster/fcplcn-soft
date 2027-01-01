/**
 * @file gpio.h
 * @brief GPIO types and functions provided by the simulated driver.
 */
#pragma once
#include <cstdint>
#include "esp_err.h"
using gpio_num_t = int;
constexpr int GPIO_NUM_NC = -1;

enum gpio_mode_t {
    GPIO_MODE_DISABLE = 0,
    GPIO_MODE_INPUT = 1,
    GPIO_MODE_OUTPUT = 2,
    GPIO_MODE_OUTPUT_OD = 6,
    GPIO_MODE_INPUT_OUTPUT = 3,
    GPIO_MODE_INPUT_OUTPUT_OD = 7
};

enum gpio_pullup_t { GPIO_PULLUP_DISABLE = 0, GPIO_PULLUP_ENABLE = 1 };

enum gpio_pulldown_t { GPIO_PULLDOWN_DISABLE = 0, GPIO_PULLDOWN_ENABLE = 1 };

enum gpio_pull_mode_t { GPIO_PULLUP_ONLY = 0, GPIO_FLOATING = 3 };

enum gpio_int_type_t { GPIO_INTR_DISABLE = 0 };

struct gpio_config_t {
    std::uint64_t pin_bit_mask;
    gpio_mode_t mode;
    gpio_pullup_t pull_up_en;
    gpio_pulldown_t pull_down_en;
    gpio_int_type_t intr_type;
};

/**
 * @brief Accept a pin configuration in the host GPIO model.
 * @param config Configuration supplied by the code under test.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_config(const gpio_config_t* config);
/**
 * @brief Model a digital output level change.
 * @param gpio GPIO number in the board profile.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level);
/**
 * @brief Sample a simulated GPIO level.
 * @param gpio GPIO number in the board profile.
 * @return Zero for low or one for high.
 */
int gpio_get_level(gpio_num_t gpio);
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
