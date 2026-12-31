/**
 * @file temperature_sensor.h
 * @brief Host implementation contract for the temperature sensor driver.
 */
#pragma once

#include <cstdint>
#include "esp_err.h"

struct temperature_sensor_obj_t;
using temperature_sensor_handle_t = temperature_sensor_obj_t*;

enum temperature_sensor_clk_src_t { TEMPERATURE_SENSOR_CLK_SRC_DEFAULT = 0 };

struct temperature_sensor_config_t {
    int range_min;
    int range_max;
    temperature_sensor_clk_src_t clk_src;

    struct {
        std::uint32_t allow_pd;
    } flags;
};

#define TEMPERATURE_SENSOR_CONFIG_DEFAULT(minimum, maximum)                                        \
    {(minimum), (maximum), TEMPERATURE_SENSOR_CLK_SRC_DEFAULT, {0}}

/**
 * @brief Simulate allocating the ESP temperature sensor handle.
 * @param config Configuration supplied by the code under test.
 * @param output Destination for the simulated sensor handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t temperature_sensor_install(const temperature_sensor_config_t* config,
                                     temperature_sensor_handle_t* output);
/**
 * @brief Simulate enabling the installed chip sensor.
 * @param sensor Installed sensor handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t temperature_sensor_enable(temperature_sensor_handle_t sensor);
/**
 * @brief Release the simulated chip temperature sensor.
 * @param sensor Installed sensor handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t temperature_sensor_uninstall(temperature_sensor_handle_t sensor);
/**
 * @brief Supply the configured temperature sample or a driver error.
 * @param sensor Installed sensor handle.
 * @param output Destination for the chip temperature in degrees Celsius.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t temperature_sensor_get_celsius(temperature_sensor_handle_t sensor, float* output);
