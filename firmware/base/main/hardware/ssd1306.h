/**
 * @file ssd1306.h
 * @brief Monochrome 128-column SSD1306 OLED driver on the profile-selected I2C bus.
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string_view>
#include "esp_err.h"

/** @brief Supported display panel wiring. */
enum class Ssd1306Height : std::uint8_t {
    Rows32 = 32,  ///< 128 × 32 module with sequential COM wiring.
    Rows64 = 64,  ///< 128 × 64 module with alternate COM wiring.
};

/** @brief Panel supply selection already provided by the module hardware. */
enum class Ssd1306Supply {
    ChargePump,  ///< Enable the on-chip charge pump while the display is on.
    ExternalVcc,  ///< Disable the charge pump for panels with a separate VCC supply.
};

/** @brief I2C connection and the geometry of the attached OLED module. */
struct Ssd1306Config {
    std::string_view i2cBusId;  ///< Identifier of the display's board-profile I2C bus.
    std::uint8_t address = 0x3c;  ///< Seven-bit I2C slave address 0x3c or 0x3d.
    Ssd1306Height height = Ssd1306Height::Rows64;  ///< Number of visible rows.
    Ssd1306Supply supply = Ssd1306Supply::ChargePump;  ///< Panel supply circuit selection.
};

/**
 * @brief Configure and turn on a blank SSD1306 display.
 * @param[in] config Connection and panel settings.
 * @return ESP_OK, an invalid argument, or the first I2C error.
 * @pre The module has completed its hardware power-on/reset sequence.
 * @details GDDRAM is cleared before display ON. The operation serializes with other
 * SSD1306 calls, while the shared I2C lock is held for each transfer only.
 */
esp_err_t ssd1306_init(const Ssd1306Config& config);

/**
 * @brief Write the full page-packed monochrome framebuffer.
 * @param[in] config The same connection and panel settings as initialization.
 * @param[in] pixels Borrowed array of 128 bytes per 8-row page, page by page.
 * Each byte represents one column of its page, with its top pixel in bit 0.
 * @param[in] length Exactly 512 bytes for 128 × 32 or 1024 for 128 × 64.
 * @return ESP_OK, an invalid argument, or the first I2C error.
 * @pre Initialize the display before flushing.
 * @details A transfer failure can leave a partial image. The next flush resets the
 * addressing window and rewrites the entire image.
 */
esp_err_t
ssd1306_flush(const Ssd1306Config& config, const std::uint8_t* pixels, std::size_t length);

/**
 * @brief Turn display output on or off while retaining its framebuffer.
 * @param[in] config Connection and panel settings.
 * @param[in] enabled True to display the contents of GDDRAM, false for display sleep.
 * @return ESP_OK, an invalid argument, or an I2C error.
 */
esp_err_t ssd1306_set_display_enabled(const Ssd1306Config& config, bool enabled);

/**
 * @brief Adjust the contrast current setting.
 * @param[in] config Connection and panel settings.
 * @param[in] contrast SSD1306 contrast command value, 0 to 255.
 * @return ESP_OK, an invalid argument, or an I2C error.
 */
esp_err_t ssd1306_set_contrast(const Ssd1306Config& config, std::uint8_t contrast);
