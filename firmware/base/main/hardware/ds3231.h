/**
 * @file ds3231.h
 * @brief Profile-bound DS3231M configuration and calendar access.
 */
#pragma once

#include "rtc_driver.h"

/**
 * @brief Enable battery-backed timekeeping and disable unused outputs and alarms.
 * @param[in] rtc Active profile's RTC connection.
 * @param[out] present Whether the initial control and status registers could be read.
 * @return ESP_OK after configuration, or the first I2C error.
 * @note OSF is retained. The caller serializes operations on the RTC.
 */
esp_err_t ds3231_configure(const BoardRtc& rtc, bool& present);

/**
 * @brief Read calendar registers and check oscillator status.
 * @param[in] rtc Active profile's RTC connection.
 * @param[out] time Calendar and status on a successful transfer, unchanged on I2C error.
 * @return ESP_OK on a successful transfer, even if the calendar is invalid, or an I2C error.
 * @note The caller serializes operations on the RTC.
 */
esp_err_t ds3231_read_time(const BoardRtc& rtc, RtcTime& time);

/**
 * @brief Write the calendar and clear OSF after calendar readback matches.
 * @param[in] rtc Active profile's RTC connection.
 * @param[in] unix_time Authorized UTC epoch seconds in the chip's calendar range.
 * @return Result and operation for diagnosing a failed write.
 * @note The caller serializes operations on the RTC.
 */
RtcWriteResult ds3231_write_time(const BoardRtc& rtc, std::int64_t unix_time);
