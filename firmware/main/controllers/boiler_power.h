/**
 * @file boiler_power.h
 * @brief Reports of local power contacts and short-lived interlocks from other PLCs.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string_view>

struct cJSON;

/** @brief Maximum byte length of one remote power reply. */
inline constexpr std::size_t kBoilerPowerReplyMaxBytes = 768;

/** @brief Retire grants and challenges on a local MQTT connection change.
 * @param ready Whether the subscription can receive new replies.
 */
void boiler_power_connection(bool ready);

/** @brief Prepare a fresh request and prioritize any saved remote selection.
 * @param bootId Identity of the requesting PLC boot.
 * @param nowUs Monotonic time at request preparation.
 * @return Owned JSON request, or nullptr if unavailable.
 */
cJSON* boiler_power_request(std::string_view bootId, std::int64_t nowUs);

/** @brief Publish local power status and its maximum usable lifetime.
 * @param bootId Identity of the source PLC boot.
 * @return Owned JSON source snapshot, or nullptr on allocation failure.
 */
cJSON* boiler_power_source(std::string_view bootId);

/** @brief Accept one reply to the current non-retained request.
 * @param payload Complete bounded JSON response bytes.
 * @param retained Whether the broker marked the packet as retained.
 * @param ownId Local PLC identity, excluded as a remote source.
 * @param bootId Expected identity of the requesting PLC boot.
 * @param nowUs Monotonic time of packet reception.
 * @return True when one catalogue row was accepted.
 */
bool boiler_power_receive(std::string_view payload,
                          bool retained,
                          std::string_view ownId,
                          std::string_view bootId,
                          std::int64_t nowUs);
