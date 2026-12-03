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
 * @brief Program ST7701 and release the shared serial GPIOs without allocating RGB resources.
 * @param wiring Profile RGB and serial command GPIOs.
 * @return ESP_OK after releasing the command lines, or a panel-control error.
 * @pre First call after CH32 initialization and before SDMMC starts.
 */
esp_err_t prepare(const BoardRgbLcd& wiring);

/** @brief Start RGB DMA scanout after prepare(), without driving the serial GPIOs. */
esp_err_t start(const BoardRgbLcd& wiring);

/** @brief Release scanout resources while preserving the previous serial pin handoff. */
esp_err_t stop();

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
