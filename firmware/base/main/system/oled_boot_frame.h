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
inline constexpr std::size_t kWidth = 128;
inline constexpr std::size_t kHeight = 64;
using Frame = std::array<std::uint8_t, kWidth * kHeight / 8>;

/** @brief Draw centered startup text, leaving the IP line blank until an address is available. */
void render(Frame& frame,
            std::string_view productName,
            std::string_view ip,
            std::size_t height = kHeight);
}  // namespace fcplcn::oled_boot
