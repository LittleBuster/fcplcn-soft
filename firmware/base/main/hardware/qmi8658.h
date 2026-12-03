/**
 * @file qmi8658.h
 * @brief QMI8658 accelerometer, gyroscope and die temperature.
 */
#pragma once

#include <array>
#include "esp_err.h"

struct BoardImu;

struct Qmi8658Reading {
    std::array<float, 3> accelerationG{};  ///< Sensor X/Y/Z axes, in g.
    std::array<float, 3> angularRateDps{};  ///< Sensor X/Y/Z axes, in degrees per second.
    float temperatureC = 0.0F;  ///< Internal die temperature, in degrees Celsius.
};

/** @brief Verify chip identity and configure coherent 6-axis sampling. */
esp_err_t qmi8658_configure(const BoardImu& imu, bool& present);

/** @brief Read the newest coherent sample. ESP_ERR_NOT_FINISHED means no new sample. */
esp_err_t qmi8658_read(const BoardImu& imu, Qmi8658Reading& reading);
