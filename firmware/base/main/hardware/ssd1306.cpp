/**
 * @file ssd1306.cpp
 * @brief SSD1306 command and page-packed framebuffer transfers on shared I2C.
 */
#include "ssd1306.h"
#include "hardware_io.h"

#include <array>
#include <mutex>

namespace {
// Solomon Systech SSD1306 Rev 1.1, sections 8.1.5, 9.1 and 10.1.
constexpr std::uint8_t kCommands = 0x00;
constexpr std::uint8_t kData = 0x40;
constexpr std::uint8_t kDisplayOff = 0xae;
constexpr std::uint8_t kDisplayOn = 0xaf;
constexpr std::uint8_t kContrast = 0x81;
constexpr std::size_t kWidth = 128;
constexpr std::size_t kRowsPerPage = 8;
// Keep each bus lock short at the profile's 100 kHz while a frame is transferred.
constexpr std::array<std::uint8_t, 64> kBlankChunk{};
std::mutex display_mutex;

/**
 * @brief Check the SSD1306 address and supported panel settings.
 * @param[in] config Requested connection and geometry.
 * @return True when the driver can issue transactions for this configuration.
 */
bool valid(const Ssd1306Config& config)
{
    return !config.i2cBusId.empty() && (config.address == 0x3c || config.address == 0x3d)
           && (config.height == Ssd1306Height::Rows32 || config.height == Ssd1306Height::Rows64)
           && (config.supply == Ssd1306Supply::ChargePump
               || config.supply == Ssd1306Supply::ExternalVcc);
}

/**
 * @brief Return the number of eight-row pages used by the panel.
 * @param[in] config Validated display configuration.
 * @return Four pages for 32 rows or eight pages for 64 rows.
 */
std::size_t pages(const Ssd1306Config& config)
{
    return static_cast<std::uint8_t>(config.height) / kRowsPerPage;
}

/**
 * @brief Transfer a full image or clear GDDRAM while holding the display lock.
 * @param[in] config Validated display configuration.
 * @param[in] pixels Complete page-packed image, or nullptr to write zeros.
 * @return ESP_OK or the first I2C error. A failed transfer can leave a partial image.
 * @pre Hold display_mutex and select horizontal addressing on the device.
 */
esp_err_t write_frame_locked(const Ssd1306Config& config, const std::uint8_t* pixels)
{
    const auto page_count = pages(config);
    const std::uint8_t window[] = {
        0x21,
        0,
        static_cast<std::uint8_t>(kWidth - 1),  // Columns.
        0x22,
        0,
        static_cast<std::uint8_t>(page_count - 1),  // Pages.
    };
    auto error =
        hardware_i2c_write(config.i2cBusId, config.address, kCommands, window, sizeof(window));
    const std::size_t length = kWidth * page_count;
    for (std::size_t offset = 0; error == ESP_OK && offset < length; offset += kBlankChunk.size()) {
        const auto* chunk = pixels == nullptr ? kBlankChunk.data() : pixels + offset;
        error =
            hardware_i2c_write(config.i2cBusId, config.address, kData, chunk, kBlankChunk.size());
    }
    return error;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Configure and turn on a blank SSD1306 display.
 * @param[in] config Connection and panel settings.
 * @return ESP_OK, an invalid argument, or the first I2C error.
 * @pre The module has completed its hardware power-on/reset sequence.
 * @endcond
 */
esp_err_t ssd1306_init(const Ssd1306Config& config)
{
    if (!valid(config))
        return ESP_ERR_INVALID_ARG;
    const bool charge_pump = config.supply == Ssd1306Supply::ChargePump;
    const bool rows64 = config.height == Ssd1306Height::Rows64;
    const auto mux_ratio = static_cast<std::uint8_t>(static_cast<std::uint8_t>(config.height) - 1);
    const std::uint8_t setup[] = {
        kDisplayOff,  // Blank the panel until RAM is initialized.
        0xd5,        0x80,  // Oscillator and clock division.
        0xa8,        mux_ratio,  // One COM output per visible row.
        0xd3,        0x00,  // Display offset.
        0x40,  // Display start line zero.
        0x8d,        static_cast<std::uint8_t>(charge_pump ? 0x14 : 0x10),  // Panel supply.
        0x20,        0x00,  // Horizontal GDDRAM addressing.
        0xa1,        0xc8,  // Segment remap and descending COM scan.
        0xda,        static_cast<std::uint8_t>(rows64 ? 0x12 : 0x02),  // COM wiring.
        kContrast,   0x7f,  // Default brightness.
        0xd9,        static_cast<std::uint8_t>(charge_pump ? 0xf1 : 0x22),  // Pre-charge period.
        0xdb,        0x20,  // VCOMH deselect voltage.
        0xa4,  // Display the RAM contents.
        0xa6,  // Normal polarity.
        0x2e,  // Disable scrolling.
    };

    std::lock_guard<std::mutex> lock(display_mutex);
    auto error =
        hardware_i2c_write(config.i2cBusId, config.address, kCommands, setup, sizeof(setup));
    if (error == ESP_OK)
        error = write_frame_locked(config, nullptr);
    if (error == ESP_OK)
        error = hardware_i2c_write(config.i2cBusId, config.address, kCommands, &kDisplayOn, 1);
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Write a full page-packed framebuffer after resetting the addressing window.
 * @param[in] config Connection and panel settings.
 * @param[in] pixels Borrowed complete page-packed image.
 * @param[in] length Exact byte size of the visible panel framebuffer.
 * @return ESP_OK, an invalid argument, or the first I2C error.
 * @endcond
 */
esp_err_t ssd1306_flush(const Ssd1306Config& config, const std::uint8_t* pixels, std::size_t length)
{
    if (!valid(config) || pixels == nullptr || length != kWidth * pages(config))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(display_mutex);
    return write_frame_locked(config, pixels);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Toggle display output without modifying its framebuffer.
 * @param[in] config Connection and panel settings.
 * @param[in] enabled True to enable the OLED output, false to enter display sleep.
 * @return ESP_OK, an invalid argument, or an I2C error.
 * @endcond
 */
esp_err_t ssd1306_set_display_enabled(const Ssd1306Config& config, bool enabled)
{
    if (!valid(config))
        return ESP_ERR_INVALID_ARG;
    const auto command = enabled ? kDisplayOn : kDisplayOff;
    std::lock_guard<std::mutex> lock(display_mutex);
    return hardware_i2c_write(config.i2cBusId, config.address, kCommands, &command, 1);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Send the SSD1306 contrast setting.
 * @param[in] config Connection and panel settings.
 * @param[in] contrast SSD1306 contrast command value, 0 to 255.
 * @return ESP_OK, an invalid argument, or an I2C error.
 * @endcond
 */
esp_err_t ssd1306_set_contrast(const Ssd1306Config& config, std::uint8_t contrast)
{
    if (!valid(config))
        return ESP_ERR_INVALID_ARG;
    const std::uint8_t commands[] = {kContrast, contrast};
    std::lock_guard<std::mutex> lock(display_mutex);
    return hardware_i2c_write(
        config.i2cBusId, config.address, kCommands, commands, sizeof(commands));
}
