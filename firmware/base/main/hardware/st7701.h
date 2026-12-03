/**
 * @file st7701.h
 * @brief ST7701 startup and RGB565 drawing for the 480 × 480 parallel panel.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include "esp_err.h"

struct BoardRgbLcd;

namespace fcplcn::st7701 {
inline constexpr int kWidth = 480;
inline constexpr int kHeight = 480;

/**
 * @brief Reset/configure ST7701 and start continuous RGB scanout.
 * @pre Call during startup, after the CH32 and before any driver that shares command GPIOs.
 * @note Leaves CS high and releases clock/data GPIOs before returning.
 *       Once successful, repeated calls leave running scanout and shared GPIOs alone.
 */
esp_err_t init(const BoardRgbLcd& wiring);

/** @brief Report whether the RGB panel was initialized successfully this boot. */
bool ready();

/**
 * @brief Copy a tightly packed RGB565 rectangle into the panel-owned framebuffer.
 * @param pixels Borrowed pixels, retained only for this call.
 * @note The scanout is continuous and a draw can become visible on the next refresh.
 */
esp_err_t
write_rgb565(int x, int y, int width, int height, const std::uint16_t* pixels, std::size_t count);
}  // namespace fcplcn::st7701
