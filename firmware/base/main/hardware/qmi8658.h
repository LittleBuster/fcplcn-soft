/**
 * @file qmi8658.h
 * @brief QMI8658 accelerometer, gyroscope and die temperature.
 */
#pragma once

#include <array>
#include "esp_err.h"

struct BoardImu;

/** @brief Acceleration, angular rate and die temperature from one coherent sample. */
struct Qmi8658Reading {
    std::array<float, 3> accelerationG{};  ///< Sensor X/Y/Z axes, in g.
    std::array<float, 3> angularRateDps{};  ///< Sensor X/Y/Z axes, in degrees per second.
    float temperatureC = 0.0F;  ///< Internal die temperature, in degrees Celsius.
};

/**
 * @brief Verify chip identity and configure coherent 6-axis sampling.
 * @param[in] imu Profile bus and IMU address.
 * @param[out] present Whether the expected chip ID was read.
 * @return ESP_OK after configuration and readback or a driver error.
 */
esp_err_t qmi8658_configure(const BoardImu& imu, bool& present);

/**
 * @brief Read the newest coherent sample.
 * @param[in] imu Profile bus and IMU address.
 * @param[out] reading Converted measurements, unchanged on error.
 * @return ESP_OK, ESP_ERR_NOT_FINISHED if no new sample is available, or an I²C error.
 */
esp_err_t qmi8658_read(const BoardImu& imu, Qmi8658Reading& reading);
