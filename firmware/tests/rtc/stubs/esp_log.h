/**
 * @file esp_log.h
 * @brief Host substitute for ESP-IDF logging.
 */
#pragma once
/**
 * @brief Capture messages emitted by the RTC driver.
 * @param tag Log source.
 * @param format Log message format.
 */
void rtc_test_log(const char* tag, const char* format, ...);
#define ESP_LOGW(...) rtc_test_log(__VA_ARGS__)
