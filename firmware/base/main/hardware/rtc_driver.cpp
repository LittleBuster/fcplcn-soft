/**
 * @file rtc_driver.cpp
 * @brief Dispatch external real-time clock operations by immutable board profile.
 */
#include "rtc_driver.h"
#include "board_profile.h"
#include "ds3231.h"
#include "pcf85063a.h"

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Configure the selected RTC for timekeeping.
 * @param[in] rtc Active profile's RTC connection and chip type.
 * @param[out] present Whether the chip responded to the initial register read.
 * @return ESP_OK after configuration, or the selected driver's error.
 * @note The caller serializes access.
 * @endcond
 */
esp_err_t rtc_configure(const BoardRtc& rtc, bool& present)
{
    return rtc.kind == BoardRtcKind::Pcf85063a ? pcf85063a_configure(rtc, present)
                                               : ds3231_configure(rtc, present);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the selected RTC's calendar and integrity status.
 * @param[in] rtc Active profile's RTC connection and chip type.
 * @param[out] time Validated calendar and integrity status after a successful transfer.
 * @return ESP_OK after a successful transfer, or the selected driver's error.
 * @note The caller serializes access.
 * @endcond
 */
esp_err_t rtc_read_time(const BoardRtc& rtc, RtcTime& time)
{
    return rtc.kind == BoardRtcKind::Pcf85063a ? pcf85063a_read_time(rtc, time)
                                               : ds3231_read_time(rtc, time);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Write and verify a UTC calendar on the selected RTC.
 * @param[in] rtc Active profile's RTC connection and chip type.
 * @param[in] unix_time UTC epoch seconds in the supported 2000–2099 range.
 * @return Status and stage of the selected driver's write operation.
 * @note The caller serializes access.
 * @endcond
 */
RtcWriteResult rtc_write_time(const BoardRtc& rtc, std::int64_t unix_time)
{
    return rtc.kind == BoardRtcKind::Pcf85063a ? pcf85063a_write_time(rtc, unix_time)
                                               : ds3231_write_time(rtc, unix_time);
}
