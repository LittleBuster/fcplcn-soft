/**
 * @file oled_boot.cpp
 * @brief Refresh an optional startup display without delaying local automation or network startup.
 */
#include "system/oled_boot.h"

#include <optional>
#include <string>
#include <utility>

#include "hardware/board_profile.h"
#include "hardware/ssd1306.h"
#include "network/network.h"
#include "platform/plc_log.h"
#include "product_identity.h"
#include "system/oled_boot_frame.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {

/**
 * @brief Keep the active profile's OLED up to date with the device's network address.
 * @pre The profile has an SSD1306 descriptor of process lifetime.
 */
void display_worker(void*)
{
    const auto& display = *board_profile_active().ssd1306;
    const Ssd1306Config config{display.i2cBusId,
                               display.address,
                               static_cast<Ssd1306Height>(display.height),
                               display.externalVcc ? Ssd1306Supply::ExternalVcc
                                                   : Ssd1306Supply::ChargePump};
    const auto frame_size = display.width * display.height / 8;
    fcplcn::oled_boot::Frame frame{};
    std::optional<std::string> displayed_ip;
    bool initialized = false;
    esp_err_t last_error = ESP_OK;

    while (true) {
        auto error = initialized ? ESP_OK : ssd1306_init(config);
        if (error == ESP_OK) {
            initialized = true;
            auto ip = network_ipv4_address();
            if (!displayed_ip || *displayed_ip != ip) {
                fcplcn::oled_boot::render(frame, FCPLCN_PRODUCT_NAME, ip, display.height);
                error = ssd1306_flush(config, frame.data(), frame_size);
                if (error == ESP_OK)
                    displayed_ip = std::move(ip);
            }
        }
        if (error != ESP_OK) {
            if (error != last_error)
                fcplcn::log::write(
                    fcplcn::log::Level::Warning, "oled", "Экран: %s", esp_err_to_name(error));
            initialized = false;
            displayed_ip.reset();
        }
        last_error = error;
        vTaskDelay(pdMS_TO_TICKS(error == ESP_OK ? 1000 : 5000));
    }
}
}  // namespace

/**
 * @brief Check the active OLED wiring and start the network-status worker.
 * @return ESP_OK or the profile, geometry, or task allocation error.
 */
esp_err_t oled_boot_start()
{
    const auto& display = board_profile_active().ssd1306;
    if (!display)
        return ESP_ERR_INVALID_STATE;
    if (display->i2cBusId == nullptr || display->width != fcplcn::oled_boot::kWidth
        || (display->height != 32 && display->height != fcplcn::oled_boot::kHeight))
        return ESP_ERR_NOT_SUPPORTED;

    return xTaskCreate(display_worker, "fcplcn_oled", 4096, nullptr, 1, nullptr) == pdPASS
               ? ESP_OK
               : ESP_ERR_NO_MEM;
}
