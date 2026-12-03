/**
 * @file controller_item_id.h
 * @brief Identity rules shared by controller items and their saved references.
 */
#pragma once

#include <algorithm>
#include <cstddef>
#include <string_view>

namespace fcplcn {
/** @brief Maximum encoded bytes in a local controller item ID. */
inline constexpr std::size_t kControllerItemIdBytes = 32;

/**
 * @brief Validate a local controller item identifier.
 * @param[in] id Borrowed candidate identifier.
 * @return True for nonempty ASCII letters, digits, dashes or underscores up to the item ID limit.
 */
inline bool valid_controller_item_id(std::string_view id)
{
    return !id.empty() && id.size() <= kControllerItemIdBytes
           && std::all_of(id.begin(), id.end(), [](unsigned char c) {
                  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                         || c == '-' || c == '_';
              });
}
}  // namespace fcplcn
