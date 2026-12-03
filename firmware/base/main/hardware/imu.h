/**
 * @file imu.h
 * @brief Independent sampling and diagnostics for the active board IMU.
 */
#pragma once

#include "esp_err.h"

struct cJSON;

/**
 * @brief Start the IMU sampling worker after shared I²C setup.
 * @return ESP_OK when the worker starts or no IMU is fitted, or ESP_ERR_NO_MEM.
 */
esp_err_t imu_init();

/**
 * @brief Read cached IMU diagnostics with null measurement values after one second.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr without an IMU or on allocation failure.
 */
cJSON* imu_status_json();
