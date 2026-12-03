/**
 * @file thermostat_temperature.h
 * @brief Bounded MQTT input for temperatures measured by other local PLCs.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string_view>

struct cJSON;

/** @brief Maximum byte length of one remote temperature reply payload. */
inline constexpr std::size_t kThermostatTemperatureReplyMaxBytes = 768;

/**
 * @brief Invalidate old requests and measurements on a connection transition.
 * @param[in] connected Whether the local MQTT connection is live.
 */
void thermostat_temperature_connection(bool connected);

/**
 * @brief Start a new challenge and prioritize remote sensors bound by thermostats.
 * @param[in] bootId Identity of the requesting PLC boot.
 * @param[in] nowUs Request preparation time on the monotonic uptime clock, in microseconds.
 * @return Owned JSON request for publication, or nullptr if unavailable.
 */
cJSON* thermostat_temperature_request(std::string_view bootId, std::int64_t nowUs);

/**
 * @brief Read binding-checked local temperatures and their remaining validity.
 * @param[in] bootId Identity of the PLC boot supplying the readings.
 * @return Owned JSON snapshot, or nullptr if allocation fails.
 */
cJSON* thermostat_temperature_source(std::string_view bootId);

/**
 * @brief Accept one live reply matching the current boot and request.
 * @param[in] payload Borrowed bounded JSON response bytes.
 * @param[in] retained Whether the MQTT broker marked the message as retained.
 * @param[in] ownId Identifier of the local PLC, excluded as a remote source.
 * @param[in] bootId Expected identity of the requesting PLC boot.
 * @param[in] nowUs Local monotonic time of packet reception in microseconds.
 * @return True when the catalogue accepted the temperature observation for the current request.
 */
bool thermostat_temperature_receive(std::string_view payload,
                                    bool retained,
                                    std::string_view ownId,
                                    std::string_view bootId,
                                    std::int64_t nowUs);
