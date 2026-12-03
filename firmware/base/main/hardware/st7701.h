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
inline constexpr int kWidth = 480;  ///< Native panel width in pixels.
inline constexpr int kHeight = 480;  ///< Native panel height in pixels.

/**
 * @brief Reset/configure ST7701 and start continuous RGB scanout.
 * @param[in] wiring Profile RGB and serial command GPIOs.
 * @return ESP_OK after startup, a panel control error, or an SDK scanout error.
 * @pre Call during startup, after the CH32 and before any driver that shares command GPIOs.
 * @note Leaves CS high and releases clock/data GPIOs before returning.
 *       Once successful, repeated calls leave running scanout and shared GPIOs alone.
 */
esp_err_t init(const BoardRgbLcd& wiring);

/**
 * @brief Report whether the RGB panel was initialized successfully this boot.
 * @return True when the panel has been initialized.
 */
bool ready();

/**
 * @brief Copy a tightly packed RGB565 rectangle into the panel-owned framebuffer.
 * @param[in] x Left pixel coordinate.
 * @param[in] y Top pixel coordinate.
 * @param[in] width Rectangle width in pixels.
 * @param[in] height Rectangle height in pixels.
 * @param[in] pixels Borrowed row-major pixel data retained only for this call.
 * @param[in] count Number of pixels, exactly width × height.
 * @return ESP_OK, an invalid argument or state error, or a panel draw error.
 * @note The scanout is continuous and a draw can become visible on the next refresh.
 */
esp_err_t
write_rgb565(int x, int y, int width, int height, const std::uint16_t* pixels, std::size_t count);
}  // namespace fcplcn::st7701
