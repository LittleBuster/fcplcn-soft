/**
 * @file imu.h
 * @brief Independent sampling and diagnostics for the active board IMU.
 */
#pragma once

#include "esp_err.h"

struct cJSON;

/** @brief Start the IMU sampling worker after shared I²C setup. */
esp_err_t imu_init();

/** @brief Read an owned hardware diagnostic snapshot. JSON values expire after one second. */
cJSON* imu_status_json();
