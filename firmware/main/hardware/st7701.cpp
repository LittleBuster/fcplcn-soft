/**
 * @file st7701.cpp
 * @brief Waveshare V4 RGB panel command startup followed by ESP-IDF DMA scanout.
 */
#include "st7701.h"

#include <atomic>
#include <mutex>
#include "driver/gpio.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "board_profile.h"
#include "ch32v003.h"

namespace fcplcn::st7701 {
namespace {
struct RegisterCommand {
    std::uint8_t command;
    std::uint16_t delayMs;
    std::uint8_t count;
    std::uint8_t data[16];
};

// Register values from the Waveshare ESP32-S3-Touch-LCD-4 V4.0 BSP, version 3.0.0
// (Apache-2.0). The panel takes an 18-bit RGB mode while 16 pins carry RGB565.
constexpr RegisterCommand kPanelSetup[] = {
    {0x01, 120, 0, {}},
    {0x11, 120, 0, {}},
    {0xff, 0, 5, {0x77, 0x01, 0x00, 0x00, 0x10}},
    {0xc0, 0, 2, {0x3b, 0x00}},
    {0xc1, 0, 2, {0x0d, 0x02}},
    {0xc2, 0, 2, {0x21, 0x08}},
    {0xcd, 0, 1, {0x08}},
    {0xb0,
     0,
     16,
     {0x00,
      0x11,
      0x18,
      0x0e,
      0x11,
      0x06,
      0x07,
      0x08,
      0x07,
      0x22,
      0x04,
      0x12,
      0x0f,
      0xaa,
      0x31,
      0x18}},
    {0xb1,
     0,
     16,
     {0x00,
      0x11,
      0x19,
      0x0e,
      0x12,
      0x07,
      0x08,
      0x08,
      0x08,
      0x22,
      0x04,
      0x11,
      0x11,
      0xa9,
      0x32,
      0x18}},
    {0xff, 0, 5, {0x77, 0x01, 0x00, 0x00, 0x11}},
    {0xb0, 0, 1, {0x60}},
    {0xb1, 0, 1, {0x30}},
    {0xb2, 0, 1, {0x87}},
    {0xb3, 0, 1, {0x80}},
    {0xb5, 0, 1, {0x49}},
    {0xb7, 0, 1, {0x85}},
    {0xb8, 0, 1, {0x21}},
    {0xc1, 0, 1, {0x78}},
    {0xc2, 20, 1, {0x78}},
    {0xe0, 0, 3, {0x00, 0x1b, 0x02}},
    {0xe1, 0, 11, {0x08, 0xa0, 0x00, 0x00, 0x07, 0xa0, 0x00, 0x00, 0x00, 0x44, 0x44}},
    {0xe2, 0, 12, {0x11, 0x11, 0x44, 0x44, 0xed, 0xa0, 0x00, 0x00, 0xec, 0xa0, 0x00, 0x00}},
    {0xe3, 0, 4, {0x00, 0x00, 0x11, 0x11}},
    {0xe4, 0, 2, {0x44, 0x44}},
    {0xe5,
     0,
     16,
     {0x0a,
      0xe9,
      0xd8,
      0xa0,
      0x0c,
      0xeb,
      0xd8,
      0xa0,
      0x0e,
      0xed,
      0xd8,
      0xa0,
      0x10,
      0xef,
      0xd8,
      0xa0}},
    {0xe6, 0, 4, {0x00, 0x00, 0x11, 0x11}},
    {0xe7, 0, 2, {0x44, 0x44}},
    {0xe8,
     0,
     16,
     {0x09,
      0xe8,
      0xd8,
      0xa0,
      0x0b,
      0xea,
      0xd8,
      0xa0,
      0x0d,
      0xec,
      0xd8,
      0xa0,
      0x0f,
      0xee,
      0xd8,
      0xa0}},
    {0xeb, 0, 7, {0x02, 0x00, 0xe4, 0xe4, 0x88, 0x00, 0x40}},
    {0xec, 0, 2, {0x3c, 0x00}},
    {0xed,
     0,
     16,
     {0xab,
      0x89,
      0x76,
      0x54,
      0x02,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0x20,
      0x45,
      0x67,
      0x98,
      0xba}},
    {0xff, 0, 5, {0x77, 0x01, 0x00, 0x00, 0x00}},
    {0x36, 0, 1, {0x00}},
    {0x3a, 0, 1, {0x66}},
    {0x21, 120, 0, {}},
    {0x29, 0, 0, {}},
};

std::mutex mutex;
std::atomic<esp_lcd_panel_handle_t> panel{nullptr};
bool prepared = false;

/**
 * @brief Clock one command or data word into the ST7701 serial interface.
 * @param[in] clock Valid LCD serial clock GPIO.
 * @param[in] data Valid LCD serial data GPIO.
 * @param[in] word Eight-bit value with the command/data selector in bit eight.
 * @pre The caller owns the command GPIOs and has asserted chip select.
 */
void send_word(gpio_num_t clock, gpio_num_t data, std::uint16_t word)
{
    // Bit 8 selects command (0) or data (1). The panel samples on rising SCK.
    for (std::uint16_t bit = 0x100; bit != 0; bit >>= 1) {
        gpio_set_level(data, (word & bit) != 0);
        esp_rom_delay_us(1);
        gpio_set_level(clock, 1);
        esp_rom_delay_us(1);
        gpio_set_level(clock, 0);
    }
}

/**
 * @brief Reset the panel, program its registers and release the shared serial lines.
 * @param[in] wiring Panel descriptor with the three serial GPIOs.
 * @return ESP_OK or the first GPIO or CH32 reset error.
 * @pre Hold the panel mutex before SDMMC owns any serial GPIO.
 */
esp_err_t program_panel(const BoardRgbLcd& wiring)
{
    if (!GPIO_IS_VALID_OUTPUT_GPIO(wiring.commandCsGpio)
        || !GPIO_IS_VALID_OUTPUT_GPIO(wiring.commandClockGpio)
        || !GPIO_IS_VALID_OUTPUT_GPIO(wiring.commandDataGpio)
        || wiring.commandCsGpio == wiring.commandClockGpio
        || wiring.commandCsGpio == wiring.commandDataGpio
        || wiring.commandClockGpio == wiring.commandDataGpio)
        return ESP_ERR_INVALID_ARG;
    const auto cs = static_cast<gpio_num_t>(wiring.commandCsGpio);
    const auto clock = static_cast<gpio_num_t>(wiring.commandClockGpio);
    const auto data = static_cast<gpio_num_t>(wiring.commandDataGpio);
    gpio_set_level(cs, 1);
    gpio_set_level(clock, 0);
    gpio_set_level(data, 0);
    gpio_config_t lines{};
    lines.pin_bit_mask = (1ULL << cs) | (1ULL << clock) | (1ULL << data);
    lines.mode = GPIO_MODE_OUTPUT;
    auto error = gpio_config(&lines);
    if (error == ESP_OK)
        error = ch32v003::set_lcd_reset(true);
    if (error == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(200));
        error = ch32v003::set_lcd_reset(false);
    }
    if (error == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(200));
        for (const auto& entry : kPanelSetup) {
            gpio_set_level(cs, 0);
            send_word(clock, data, entry.command);
            gpio_set_level(cs, 1);
            if (entry.count != 0) {
                esp_rom_delay_us(1);
                gpio_set_level(cs, 0);
                for (std::size_t i = 0; i < entry.count; ++i)
                    send_word(clock, data, 0x100U | entry.data[i]);
                gpio_set_level(cs, 1);
            }
            if (entry.delayMs)
                vTaskDelay(pdMS_TO_TICKS(entry.delayMs));
        }
    }

    // SDMMC owns GPIO1/2 next. Deselect LCD before releasing those lines.
    gpio_set_level(cs, 1);
    const auto clock_result = gpio_reset_pin(clock);
    const auto data_result = gpio_reset_pin(data);
    if (error != ESP_OK)
        return error;
    if (clock_result != ESP_OK)
        return clock_result;
    return data_result;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Program panel commands once and release the serial lines for SDMMC.
 * @param wiring Activated board descriptor with the RGB and serial GPIOs.
 * @return ESP_OK after the serial pins are released, or a panel-control error.
 * @pre Call initially before SDMMC owns any shared serial GPIOs.
 * @endcond
 */
esp_err_t prepare(const BoardRgbLcd& wiring)
{
    const std::lock_guard lock(mutex);
    if (prepared)
        return ESP_OK;
    const auto error = program_panel(wiring);
    prepared = error == ESP_OK;
    return error;
}

/**
 * @brief Start continuous RGB scanout without touching the serial command GPIOs.
 * @param wiring Activated board descriptor with the RGB and serial GPIOs.
 * @return ESP_OK when scanout is running, or an SDK/initialization error.
 * @pre Prepare the serial panel commands first.
 */
esp_err_t start(const BoardRgbLcd& wiring)
{
    const std::lock_guard lock(mutex);
    if (panel.load() != nullptr)
        return ESP_OK;
    if (!prepared)
        return ESP_ERR_INVALID_STATE;

    esp_lcd_rgb_panel_config_t config{};
    config.clk_src = LCD_CLK_SRC_DEFAULT;
    config.timings.pclk_hz = 16'000'000;
    config.timings.h_res = kWidth;
    config.timings.v_res = kHeight;
    config.timings.hsync_pulse_width = 10;
    config.timings.hsync_back_porch = 10;
    config.timings.hsync_front_porch = 20;
    config.timings.vsync_pulse_width = 10;
    config.timings.vsync_back_porch = 10;
    config.timings.vsync_front_porch = 10;
    config.data_width = wiring.dataGpios.size();
    config.in_color_format = LCD_COLOR_FMT_RGB565;
    config.out_color_format = LCD_COLOR_FMT_RGB565;
    config.dma_burst_size = 64;
    config.num_fbs = 1;
    config.bounce_buffer_size_px = kWidth * 20;
    config.flags.fb_in_psram = true;
    config.hsync_gpio_num = static_cast<gpio_num_t>(wiring.hsyncGpio);
    config.vsync_gpio_num = static_cast<gpio_num_t>(wiring.vsyncGpio);
    config.de_gpio_num = static_cast<gpio_num_t>(wiring.deGpio);
    config.pclk_gpio_num = static_cast<gpio_num_t>(wiring.pclkGpio);
    config.disp_gpio_num = GPIO_NUM_NC;
    for (std::size_t i = 0; i < wiring.dataGpios.size(); ++i)
        config.data_gpio_nums[i] = static_cast<gpio_num_t>(wiring.dataGpios[i]);

    esp_lcd_panel_handle_t created = nullptr;
    auto error = esp_lcd_new_rgb_panel(&config, &created);
    if (error == ESP_OK)
        error = esp_lcd_panel_init(created);
    if (error != ESP_OK) {
        if (created != nullptr)
            esp_lcd_panel_del(created);
        return error;
    }
    panel.store(created);
    return ESP_OK;
}

/**
 * @brief Stop scanout and release RGB resources without taking back the SDMMC pins.
 * @return ESP_OK when stopped, or an error while the panel remains owned.
 */
esp_err_t stop()
{
    const std::lock_guard lock(mutex);
    const auto active = panel.load();
    if (active == nullptr)
        return ESP_OK;
    const auto error = esp_lcd_panel_del(active);
    if (error == ESP_OK)
        panel.store(nullptr);
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Report whether startup installed a running RGB panel.
 * @return True after successful initialization. Thread-safe without I/O.
 * @endcond
 */
bool ready()
{
    return panel.load() != nullptr;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy one rectangle into the panel-owned RGB565 framebuffer.
 * @param[in] x Left pixel coordinate.
 * @param[in] y Top pixel coordinate.
 * @param[in] width Rectangle width in pixels.
 * @param[in] height Rectangle height in pixels.
 * @param[in] pixels Borrowed row-major pixel data for the whole rectangle.
 * @param[in] count Number of pixels available at pixels.
 * @return ESP_OK, an invalid argument or state error, or a panel draw error.
 * @endcond
 */
esp_err_t
write_rgb565(int x, int y, int width, int height, const std::uint16_t* pixels, std::size_t count)
{
    if (x < 0 || y < 0 || x >= kWidth || y >= kHeight || width <= 0 || height <= 0
        || width > kWidth - x || height > kHeight - y || pixels == nullptr
        || count != static_cast<std::size_t>(width) * height)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(mutex);
    const auto active = panel.load();
    if (active == nullptr)
        return ESP_ERR_INVALID_STATE;
    return esp_lcd_panel_draw_bitmap(active, x, y, x + width, y + height, pixels);
}
}  // namespace fcplcn::st7701
