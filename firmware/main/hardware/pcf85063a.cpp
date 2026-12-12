/**
 * @file pcf85063a.cpp
 * @brief PCF85063A calendar layout and verified I²C access.
 */
#include "pcf85063a.h"
#include "board_profile.h"
#include "hardware_io.h"
#include "rtc_codec.h"

namespace {
constexpr std::uint8_t kControl1 = 0x00;
constexpr std::uint8_t kCalendar = 0x04;
constexpr std::uint8_t kTimerMode = 0x11;
constexpr std::uint8_t kStop = 0x20;
constexpr std::uint8_t kTwelveHour = 0x02;
constexpr std::uint8_t kLoadCapacitance = 0x01;  // 12.5 pF selected by the Waveshare example.
constexpr std::uint8_t kDisableClockOutput = 0x07;
constexpr std::uint8_t kOscillatorStop = 0x80;

/**
 * @brief Convert the PCF85063A calendar layout for the common BCD codec.
 * @param[in] calendar Calendar registers from seconds through year.
 * @param[in] twelve_hour Whether the chip uses the 12-hour format.
 * @param[out] unix_time UTC epoch seconds on success.
 * @return True when the calendar fields represent a valid time.
 */
bool decode(const std::uint8_t (&calendar)[7], bool twelve_hour, std::int64_t& unix_time)
{
    if (calendar[2] & 0xc0 || calendar[4] > 6)
        return false;
    const std::uint8_t common[] = {
        calendar[0],
        calendar[1],
        static_cast<std::uint8_t>(calendar[2] | (twelve_hour ? 0x40 : 0)),
        static_cast<std::uint8_t>(calendar[4] + 1U),
        calendar[3],
        calendar[5],
        calendar[6]};
    return rtc_decode_calendar(common, 0, unix_time);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Select the crystal load and disable unused outputs and the timer.
 * @param[in] rtc Active profile's RTC connection.
 * @param[out] present Whether the initial control registers could be read.
 * @return ESP_OK after configuration, or the first I²C error.
 * @note The caller serializes access. The existing STOP bit and hour format are preserved.
 * @endcond
 */
esp_err_t pcf85063a_configure(const BoardRtc& rtc, bool& present)
{
    std::uint8_t controls[2]{};
    auto error =
        hardware_i2c_read(rtc.i2cBusId, rtc.address, kControl1, controls, sizeof(controls));
    present = error == ESP_OK;
    if (!present)
        return error;

    // Retain STOP after an interrupted write and keep the existing hour convention.
    const std::uint8_t desired[] = {
        static_cast<std::uint8_t>((controls[0] & (kStop | kTwelveHour)) | kLoadCapacitance),
        kDisableClockOutput,
    };
    if (controls[0] != desired[0] || controls[1] != desired[1])
        error = hardware_i2c_write(rtc.i2cBusId, rtc.address, kControl1, desired, sizeof(desired));

    std::uint8_t timer = 0;
    if (error == ESP_OK)
        error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kTimerMode, &timer, 1);
    if (error == ESP_OK && timer != 0) {
        timer = 0;
        error = hardware_i2c_write(rtc.i2cBusId, rtc.address, kTimerMode, &timer, 1);
    }
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the calendar and check the STOP and oscillator integrity flags.
 * @param[in] rtc Active profile's RTC connection.
 * @param[out] time Calendar and integrity status, unchanged on I²C error.
 * @return ESP_OK after a successful transfer, including when the calendar is invalid.
 * @note The caller serializes access.
 * @endcond
 */
esp_err_t pcf85063a_read_time(const BoardRtc& rtc, RtcTime& time)
{
    std::uint8_t control = 0;
    std::uint8_t calendar[7]{};
    auto error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kControl1, &control, 1);
    if (error == ESP_OK)
        error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kCalendar, calendar, sizeof(calendar));
    if (error != ESP_OK)
        return error;

    time.oscillatorStopped = (calendar[0] & kOscillatorStop) != 0 || (control & kStop) != 0;
    std::int64_t unix_time = 0;
    time.unixTime =
        !time.oscillatorStopped && decode(calendar, (control & kTwelveHour) != 0, unix_time)
            ? std::optional<std::int64_t>(unix_time)
            : std::nullopt;
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Pause the clock, write and verify the calendar, then confirm clock restart.
 * @param[in] rtc Active profile's RTC connection.
 * @param[in] unix_time UTC epoch seconds in the supported 2000–2099 range.
 * @return Status and stage of the write operation.
 * @note The caller serializes access. A failed calendar write or verification leaves STOP set.
 * @endcond
 */
RtcWriteResult pcf85063a_write_time(const BoardRtc& rtc, std::int64_t unix_time)
{
    std::uint8_t common[7]{};
    if (!rtc_encode_calendar(unix_time, common))
        return {ESP_ERR_INVALID_ARG, RtcWriteStage::WriteCalendar};
    const std::uint8_t calendar[] = {common[0],
                                     common[1],
                                     common[2],
                                     common[4],
                                     static_cast<std::uint8_t>(common[3] - 1U),
                                     common[5],
                                     common[6]};
    // If any write/readback fails, STOP remains a durable invalid-calendar indicator.
    const std::uint8_t stopped = kStop | kLoadCapacitance;
    auto error = hardware_i2c_write(rtc.i2cBusId, rtc.address, kControl1, &stopped, 1);
    if (error != ESP_OK)
        return {error, RtcWriteStage::StopClock};
    std::uint8_t control = 0;
    error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kControl1, &control, 1);
    if (error != ESP_OK || control != stopped)
        return {error == ESP_OK ? ESP_ERR_INVALID_RESPONSE : error, RtcWriteStage::StopClock};

    error = hardware_i2c_write(rtc.i2cBusId, rtc.address, kCalendar, calendar, sizeof(calendar));
    if (error != ESP_OK)
        return {error, RtcWriteStage::WriteCalendar};
    std::uint8_t readback[7]{};
    error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kCalendar, readback, sizeof(readback));
    if (error != ESP_OK)
        return {error, RtcWriteStage::ReadCalendar};
    if (readback[0] & kOscillatorStop)
        return {ESP_ERR_INVALID_RESPONSE, RtcWriteStage::ClearOscillatorStop};
    std::int64_t verified = 0;
    if (!decode(readback, false, verified) || verified != unix_time)
        return {ESP_ERR_INVALID_RESPONSE, RtcWriteStage::VerifyCalendar};

    error = hardware_i2c_write(rtc.i2cBusId, rtc.address, kControl1, &kLoadCapacitance, 1);
    if (error == ESP_OK)
        error = hardware_i2c_read(rtc.i2cBusId, rtc.address, kControl1, &control, 1);
    if (error == ESP_OK && control != kLoadCapacitance)
        error = ESP_ERR_INVALID_RESPONSE;
    return {error, RtcWriteStage::ResumeClock};
}
