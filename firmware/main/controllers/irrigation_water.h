/**
 * @file irrigation_water.h
 * @brief Short-lived hub observations of tanks on other local PLCs.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string_view>

struct cJSON;

/** @brief Maximum byte length of one remote tank reply payload. */
inline constexpr std::size_t kIrrigationWaterReplyMaxBytes = 768;

/**
 * @brief Retire all pending requests and water permissions on a connection transition.
 * @param[in] connected Whether the local MQTT connection is live.
 */
void irrigation_water_connection(bool connected);

/**
 * @brief Start a challenge and prioritize remote tanks bound by the irrigation rules.
 * @param[in] bootId Identity of the requesting PLC boot.
 * @param[in] nowUs Request preparation time on the monotonic uptime clock, in microseconds.
 * @return Owned JSON request for publication, or nullptr if unavailable.
 */
cJSON* irrigation_water_request(std::string_view bootId, std::int64_t nowUs);

/**
 * @brief Report water availability for tanks wired to this PLC.
 * @param[in] bootId Identity of the PLC boot supplying the readings.
 * @return Owned JSON snapshot, or nullptr if allocation fails.
 */
cJSON* irrigation_water_source(std::string_view bootId);

/**
 * @brief Accept one live reply matching the current boot and request.
 * @param[in] payload Borrowed bounded JSON response bytes.
 * @param[in] retained Whether the MQTT broker marked the message as retained.
 * @param[in] ownId Identifier of the local PLC, excluded as a remote source.
 * @param[in] bootId Expected identity of the requesting PLC boot.
 * @param[in] nowUs Local monotonic time of packet reception in microseconds.
 * @return True when the catalogue accepted the tank observation for the current request.
 */
bool irrigation_water_receive(std::string_view payload,
                              bool retained,
                              std::string_view ownId,
                              std::string_view bootId,
                              std::int64_t nowUs);
