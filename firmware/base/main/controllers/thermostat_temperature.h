/** @file Bounded MQTT input for temperatures measured by other local PLCs. */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string_view>

struct cJSON;

inline constexpr std::size_t kThermostatTemperatureReplyMaxBytes = 768;

/** @brief Invalidate old requests and measurements on a connection transition. */
void thermostat_temperature_connection(bool connected);

/** @brief Start a request with the current boot identity and monotonic send time. */
cJSON* thermostat_temperature_request(std::string_view bootId, std::int64_t nowUs);

/** @brief Read binding-checked local temperatures and their remaining validity. */
cJSON* thermostat_temperature_source(std::string_view bootId);

/** @brief Accept one complete live response to the newest outstanding request. */
bool thermostat_temperature_receive(std::string_view payload,
                                    bool retained,
                                    std::string_view ownId,
                                    std::string_view bootId,
                                    std::int64_t nowUs);
