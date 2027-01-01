/**
 * @file platform.h
 * @brief Host test controls for HTTP headers, time, credentials and persistent authentication
 * state.
 */
#pragma once

#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace auth_test {
extern std::int64_t now_us;
extern std::map<std::string, std::vector<unsigned char>> storage;
extern bool fail_next_commit;
}  // namespace auth_test
