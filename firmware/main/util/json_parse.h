/** @file json_parse.h
 *  @brief Thread-safe access to the shared cJSON parser used by PLC services.
 */
#pragma once

#include <cstddef>
#include <mutex>
#include "cJSON.h"

/**
 * @brief Serialize access to cJSON's global parse error state, even on successful parses.
 * @param[in] data Borrowed JSON buffer.
 * @param[in] size Available bytes, including the terminator when required.
 * @param[out] end Optional destination for the parse end or error position in data.
 * @param[in] require_terminator Require a null byte after the JSON and optional whitespace.
 * @return Caller-owned tree for cJSON_Delete(), or nullptr on parse or allocation failure.
 */
inline cJSON*
parse_json(const char* data, std::size_t size, const char** end, bool require_terminator)
{
    static std::mutex parse_mutex;
    std::lock_guard<std::mutex> lock(parse_mutex);
    return cJSON_ParseWithLengthOpts(data, size, end, require_terminator);
}
