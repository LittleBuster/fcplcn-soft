/**
 * @file dht.h
 * @brief Simulated temperature and humidity driver API.
 */
#pragma once
#include <cstdint>
#include "driver/gpio.h"

enum dht_sensor_type_t { DHT_TYPE_AM2301 = 1 };

/**
 * @brief Read the scripted humidity and temperature values.
 * @param type Selected device or operation type.
 * @param pin GPIO selected for the simulated sensor.
 * @param humidity Output for the simulated humidity reading.
 * @param temperature Temperature reading used by the sensor model.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t dht_read_data(dht_sensor_type_t type,
                        gpio_num_t pin,
                        std::int16_t* humidity,
                        std::int16_t* temperature);
