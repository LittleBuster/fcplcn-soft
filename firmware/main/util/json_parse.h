#pragma once

#include <cstddef>
#include <mutex>
#include "cJSON.h"

/** @brief Serialize access to cJSON's global parse error state, even on successful parses. */
inline cJSON*
parse_json(const char* data, std::size_t size, const char** end, bool require_terminator)
{
    static std::mutex parse_mutex;
    std::lock_guard<std::mutex> lock(parse_mutex);
    return cJSON_ParseWithLengthOpts(data, size, end, require_terminator);
}
