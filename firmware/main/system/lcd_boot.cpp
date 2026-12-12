/**
 * @file lcd_boot.cpp
 * @brief Prepare the optional LCD and run the live, touch-operated Meteo display.
 */
#include "system/lcd_boot.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include "config/config.h"
#include "controllers/meteo_readings.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hardware/board_profile.h"
#include "hardware/ch32v003.h"
#include "hardware/gt911.h"
#include "hardware/st7701.h"
#include "network/network.h"
#include "platform/runtime_supervisor.h"
#include "platform/plc_log.h"
#include "product_identity.h"
#include "system/lcd_dashboard_frame.h"
#include "system/oled_boot_frame.h"

namespace {
namespace mono = fcplcn::oled_boot;
namespace panel = fcplcn::st7701;
namespace dashboard = fcplcn::lcd_dashboard;
namespace touch = fcplcn::gt911;
constexpr int kScale = 3;
constexpr int kWidth = static_cast<int>(mono::kWidth) * kScale;
constexpr int kHeight = static_cast<int>(mono::kHeight) * kScale;
constexpr auto kPixels = static_cast<std::size_t>(kWidth) * kHeight;
constexpr auto kDashboardPixels = static_cast<std::size_t>(panel::kWidth) * panel::kHeight;
constexpr auto kSplashDurationUs = 2'000'000;
constexpr auto kRefreshIntervalUs = 1'000'000;
constexpr auto kTouchRetryUs = 1'000'000;
static_assert(kWidth <= panel::kWidth && kHeight <= panel::kHeight);
static_assert(panel::kWidth == dashboard::kWidth && panel::kHeight == dashboard::kHeight);

/**
 * @brief Scale the shared monochrome startup drawing into centered RGB pixels.
 * @param[out] pixels Worker buffer of kPixels RGB565 values.
 * @param[in] ip IPv4 address or empty to leave that line blank.
 * @return Result of drawing the rectangle on the initialized panel.
 */
esp_err_t show(std::uint16_t* pixels, const std::string& ip)
{
    mono::Frame frame{};
    mono::render(frame, FCPLCN_PRODUCT_NAME, ip);
    for (int y = 0; y < kHeight; ++y) {
        const auto source_y = y / kScale;
        const auto page = source_y / 8;
        const auto bit = 1U << (source_y % 8);
        for (int x = 0; x < kWidth; ++x) {
            const auto background = (frame[page * mono::kWidth + x / kScale] & bit) == 0;
            pixels[y * kWidth + x] = background ? 0x0000 : 0xe7bf;
        }
    }
    return panel::write_rgb565((panel::kWidth - kWidth) / 2,
                               (panel::kHeight - kHeight) / 2,
                               kWidth,
                               kHeight,
                               pixels,
                               kPixels);
}

/**
 * @brief Convert a bounded sensor value to one decimal digit for the display.
 * @param[in] value Valid optional engineering-unit reading supplied by the controller.
 * @return Rounded tenths, or an empty result for a missing reading.
 */
std::optional<int> tenths(const std::optional<double>& value)
{
    if (!value)
        return std::nullopt;
    return static_cast<int>(std::lround(*value * 10));
}

/**
 * @brief Copy selected sensor names, status, readings and IP to the dashboard frame.
 * @param[in,out] frame Frame owned by the display worker; navigation stays intact.
 * @note The config and controller locks are acquired in separate calls, before any display I/O.
 */
void refresh_readings(dashboard::Frame& frame)
{
    const auto settings = display_config_get(board_profile_active().id);
    auto sensors = controller_meteo_display_readings(settings.roomSensorId, settings.floorSensorId);
    frame.room = {
        std::move(sensors.room.name),
        sensors.room.status,
        tenths(sensors.room.temperatureC),
        tenths(sensors.room.humidityPct),
    };
    frame.floor = {std::move(sensors.floor.name),
                   sensors.floor.status,
                   tenths(sensors.floor.temperatureC),
                   {}};
    if ((frame.screen == dashboard::Screen::Room
         && frame.room.status == dashboard::Status::Unassigned)
        || (frame.screen == dashboard::Screen::Floor
            && frame.floor.status == dashboard::Status::Unassigned))
        frame.screen = dashboard::Screen::Home;
    frame.ipv4 = network_ipv4_address();
}

/**
 * @brief Navigate once per single-finger contact using the native GT911 orientation.
 * @param[in,out] frame Frame with the current screen.
 * @param[in,out] pressed Contact latch, cleared only by a new release frame.
 * @note Missing or failed I2C frames leave the latch and selection intact.
 */
void handle_touch(dashboard::Frame& frame, bool& pressed)
{
    if (!touch::ready())
        return;
    touch::Sample sample;
    if (touch::read(sample) != ESP_OK || !sample.updated)
        return;
    if (sample.count == 1 && !pressed) {
        const auto& point = sample.points.front();
        frame.screen = dashboard::tap(frame, point.x, point.y);
    }
    pressed = sample.count != 0;
}

/**
 * @brief Show the boot identity, then refresh live readings and handle touch navigation.
 * @param[in] buffer Transferred ownership of a full RGB565 screen buffer in PSRAM.
 * @note Redraws only when the rounded values, availability, address or screen change.
 */
void display_worker(void* buffer)
{
    auto* pixels = static_cast<std::uint16_t*>(buffer);
    const auto dashboard_at = esp_timer_get_time() + kSplashDurationUs;
    std::int64_t next_refresh = 0;
    std::int64_t next_draw = 0;
    std::int64_t next_touch_attempt = 0;
    esp_err_t touch_error = ESP_OK;
    const auto& touch_wiring = board_profile_active().touch;
    std::optional<std::string> displayed_ip;
    std::optional<dashboard::Frame> displayed;
    dashboard::Frame frame;
    bool pressed = false;
    bool lit = false;
    esp_err_t last_error = ESP_OK;
    while (true) {
        const auto now = esp_timer_get_time();
        const bool show_dashboard = now >= dashboard_at;
        if (touch_wiring && !touch::ready() && now >= next_touch_attempt) {
            next_touch_attempt = now + kTouchRetryUs;
            const auto result = touch::init(*touch_wiring);
            if (result != touch_error && result != ESP_OK)
                runtime_supervisor_record_error("touch", result);
            touch_error = result;
        }
        esp_err_t error = ESP_OK;
        if (show_dashboard) {
            if (now >= next_refresh) {
                refresh_readings(frame);
                next_refresh = now + kRefreshIntervalUs;
            }
            handle_touch(frame, pressed);
            if (now >= next_draw && (!displayed || !(*displayed == frame))) {
                dashboard::render(pixels, frame, FCPLCN_PRODUCT_NAME);
                error = panel::write_rgb565(
                    0, 0, panel::kWidth, panel::kHeight, pixels, kDashboardPixels);
                if (error == ESP_OK)
                    displayed = frame;
            }
        } else if (now >= next_refresh) {
            auto ip = network_ipv4_address();
            if (!displayed_ip || *displayed_ip != ip) {
                error = show(pixels, ip);
                if (error == ESP_OK)
                    displayed_ip = std::move(ip);
            }
            next_refresh = std::min(now + kRefreshIntervalUs, dashboard_at);
        }
        if (error == ESP_OK && !lit && (displayed_ip || displayed) && now >= next_draw) {
            error = fcplcn::ch32v003::set_backlight(100);
            lit = error == ESP_OK;
        }
        if (error != ESP_OK) {
            if (error != last_error)
                fcplcn::log::write(
                    fcplcn::log::Level::Warning, "lcd", "Экран: %s", esp_err_to_name(error));
            last_error = error;
            next_draw = now + kRefreshIntervalUs;
        } else if (now >= next_draw) {
            last_error = ESP_OK;
        }
        vTaskDelay(pdMS_TO_TICKS(show_dashboard ? 50 : 250));
    }
}
}  // namespace

/**
 * @brief Initialize the RGB panel before the SD socket takes shared command lines.
 * @return ESP_OK or a wiring/driver error.
 * @pre Board I2C and the CH32V003 helper are initialized.
 */
esp_err_t lcd_boot_prepare()
{
    const auto& wiring = board_profile_active().rgbLcd;
    return wiring ? panel::prepare(*wiring) : ESP_ERR_INVALID_STATE;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Initialize optional RGB and touch peripherals and start the display worker.
 * @return ESP_OK, a panel initialization error, or an allocation error.
 * @pre The profile and helper are active. If SDMMC has started, the panel is already prepared.
 * @note The display worker initializes and retries touch independently of RGB startup.
 * @endcond
 */
esp_err_t lcd_boot_start()
{
    const auto& board = board_profile_active();
    if (!board.rgbLcd)
        return ESP_ERR_INVALID_STATE;
    // Serial setup may already have handed off GPIO1/2 to SDMMC.
    auto error = lcd_boot_prepare();
    if (error != ESP_OK)
        return error;

    std::unique_ptr<void, decltype(&std::free)> pixels(
        heap_caps_malloc(kDashboardPixels * sizeof(std::uint16_t),
                         MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT),
        std::free);
    if (!pixels)
        return ESP_ERR_NO_MEM;
    error = panel::start(*board.rgbLcd);
    if (error != ESP_OK)
        return error;
    if (xTaskCreate(display_worker, "fcplcn_lcd", 6144, pixels.get(), 1, nullptr) != pdPASS) {
        const auto released = panel::stop();
        if (released != ESP_OK)
            runtime_supervisor_record_error("lcd_stop", released);
        return ESP_ERR_NO_MEM;
    }
    pixels.release();
    return ESP_OK;
}
