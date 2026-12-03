/**
 * @file rtc_driver.h
 * @brief Profile-selected external real-time clock access.
 */
#pragma once

#include <cstdint>
#include <optional>
#include "esp_err.h"

struct BoardRtc;

inline constexpr std::int64_t kRtcUnixEnd = 4102444800;  ///< 2100-01-01 UTC, exclusive.

/** @brief Validated calendar and hardware clock-integrity indication. */
struct RtcTime {
    std::optional<std::int64_t> unixTime;  ///< UTC epoch seconds, absent if untrusted.
    bool oscillatorStopped = false;  ///< Hardware clock has stopped or lost integrity.
};

/** @brief Operation reported with a failed calendar write. */
enum class RtcWriteStage {
    StopClock,
    WriteCalendar,
    ReadCalendar,
    VerifyCalendar,
    ClearOscillatorStop,
    ResumeClock,
};

/** @brief Result of writing and confirming an RTC calendar. */
struct RtcWriteResult {
    esp_err_t error;  ///< SDK status for the reported stage.
    RtcWriteStage stage;  ///< Last completed or failed stage, depending on error.
};

/**
 * @brief Configure clock operation and report initial bus presence.
 * @param[in] rtc Profile connection and RTC model.
 * @param[out] present Whether the device responded to the initial register read.
 * @return ESP_OK after configuration or the selected driver's error.
 * @note The caller serializes access.
 */
esp_err_t rtc_configure(const BoardRtc& rtc, bool& present);

/**
 * @brief Read the calendar and its integrity flag.
 * @param[in] rtc Profile connection and RTC model.
 * @param[out] time Calendar and integrity status after a successful transfer.
 * @return ESP_OK after a successful transfer or the selected driver's error.
 * @note The caller serializes access.
 */
esp_err_t rtc_read_time(const BoardRtc& rtc, RtcTime& time);

/**
 * @brief Write and verify a UTC calendar.
 * @param[in] rtc Profile connection and RTC model.
 * @param[in] unix_time New UTC epoch seconds in the supported 2000–2099 range.
 * @return Status and stage of the selected driver's write operation.
 * @note The caller serializes access.
 */
RtcWriteResult rtc_write_time(const BoardRtc& rtc, std::int64_t unix_time);
