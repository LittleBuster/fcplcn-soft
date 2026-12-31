/**
 * @file esp_log.h
 * @brief Host substitute for ESP-IDF logging.
 */
#pragma once

/** @brief Handle native logging without an ESP console. */
inline void native_esp_log(const char*, const char*, ...)
{
}

#define ESP_LOGE(...) native_esp_log(__VA_ARGS__)
