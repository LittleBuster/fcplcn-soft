/**
 * @file pcf85063a.h
 * @brief PCF85063A/ATL external real-time clock on the shared I²C bus.
 */
#pragma once

#include "rtc_driver.h"

/** @brief Configure the Waveshare crystal and disable clock/interrupt output. */
esp_err_t pcf85063a_configure(const BoardRtc& rtc, bool& present);

/** @brief Read and validate a battery-backed PCF85063A/ATL calendar. */
esp_err_t pcf85063a_read_time(const BoardRtc& rtc, RtcTime& time);

/** @brief Hold the calendar stopped until its replacement has been fully verified. */
RtcWriteResult pcf85063a_write_time(const BoardRtc& rtc, std::int64_t unix_time);
