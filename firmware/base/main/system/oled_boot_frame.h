/**
 * @file oled_boot_frame.h
 * @brief Monochrome startup screen shared by profile-selected 128-column OLED panels.
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string_view>

namespace fcplcn::oled_boot {
inline constexpr std::size_t kWidth = 128;  ///< Supported panel width in pixels.
inline constexpr std::size_t kHeight = 64;  ///< Height of the largest supported panel in pixels.
/** @brief Packed page-order buffer for a full 128 × 64 frame. */
using Frame = std::array<std::uint8_t, kWidth * kHeight / 8>;

/**
 * @brief Draw centered product, foundation and IP lines on the OLED.
 * @param[out] frame Caller-owned page-order pixel buffer.
 * @param[in] productName Borrowed product label.
 * @param[in] ip Borrowed IPv4 address text, empty when unavailable.
 * @param[in] height Panel height in pixels, either 32 or 64.
 */
void render(Frame& frame,
            std::string_view productName,
            std::string_view ip,
            std::size_t height = kHeight);
}  // namespace fcplcn::oled_boot
