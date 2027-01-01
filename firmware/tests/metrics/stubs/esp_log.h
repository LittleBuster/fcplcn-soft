/**
 * @file esp_log.h
 * @brief Host substitute for ESP-IDF logging.
 */
#pragma once

/**
 * @brief Record a warning raised by the metrics collector.
 * @param tag Log source.
 * @param format Log message format.
 */
void metrics_test_log_warning(const char* tag, const char* format, ...);
#define ESP_LOGW(...) metrics_test_log_warning(__VA_ARGS__)
