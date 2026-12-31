/**
 * @file esp_app_desc.h
 * @brief Application metadata supplied to host firmware services.
 */
#pragma once

struct esp_app_desc_t {
    char version[32];
};

/**
 * @brief Provide the application metadata used by identity checks.
 * @return Application descriptor used by the test.
 */
const esp_app_desc_t* esp_app_get_description();
