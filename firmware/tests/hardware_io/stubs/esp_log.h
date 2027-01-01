/**
 * @file esp_log.h
 * @brief Host substitute for ESP-IDF logging.
 */
#pragma once

/** @brief Capture ESP driver log output in the host fixture. */
template <typename... Args> inline void fcplcn_test_log(Args&&...)
{
}

#define ESP_LOGI(...) fcplcn_test_log(__VA_ARGS__)
#define ESP_LOGW(...) fcplcn_test_log(__VA_ARGS__)
#define ESP_LOGE(...) fcplcn_test_log(__VA_ARGS__)
#define ESP_LOGD(...) fcplcn_test_log(__VA_ARGS__)
