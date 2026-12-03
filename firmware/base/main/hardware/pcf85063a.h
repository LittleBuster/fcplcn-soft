/**
 * @file pcf85063a.h
 * @brief PCF85063A/ATL external real-time clock on the shared I²C bus.
 */
#pragma once

#include "rtc_driver.h"

/**
 * @brief Configure the crystal load and disable unused outputs and timer.
 * @param[in] rtc Profile bus and RTC address.
 * @param[out] present Whether the device responded to the initial register read.
 * @return ESP_OK after configuration or an I²C error.
 * @note The caller serializes access.
 */
esp_err_t pcf85063a_configure(const BoardRtc& rtc, bool& present);

/**
 * @brief Read and validate a battery-backed PCF85063A/ATL calendar.
 * @param[in] rtc Profile bus and RTC address.
 * @param[out] time Calendar and integrity flags, unchanged on I²C error.
 * @return ESP_OK after a successful transfer, even if the calendar is invalid, or an I²C error.
 * @note The caller serializes access.
 */
esp_err_t pcf85063a_read_time(const BoardRtc& rtc, RtcTime& time);

/**
 * @brief Pause the clock, write and verify the calendar, then restart the clock.
 * @param[in] rtc Profile bus and RTC address.
 * @param[in] unix_time New UTC epoch seconds in the supported 2000–2099 range.
 * @return Status and stage of the write operation.
 * @note The caller serializes access. Failed calendar writes or verification leave STOP set.
 */
RtcWriteResult pcf85063a_write_time(const BoardRtc& rtc, std::int64_t unix_time);
