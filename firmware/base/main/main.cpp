/**
 * @file main.cpp
 * @brief Firmware entry point and fail-closed boot sequencing.
 * @details Load the atomic settings bundle and validate/activate its board before profile GPIO
 * setup. Initialize safe outputs, local sensors and autonomous controller policies
 * before networking and HTTP. Optional peripheral failures remain diagnostic; NVS,
 * authentication and unknown-profile errors stop startup. Network recovery retains
 * the account and unrelated local control settings.
 */
#include "security/auth.h"
#include "hardware/board_gpio.h"
#include "hardware/board_profile.h"
#include "hardware/can_bus.h"
#include "hardware/ch32v003.h"
#include "config/config.h"
#include "hardware/hardware_io.h"
#include "hardware/imu.h"
#include "hardware/microsd_monitor.h"
#include "sensors/meteo_sensors.h"
#include "sensors/modbus_meteo.h"
#include "network/network.h"
#include "product_identity.h"
#include "time/rtc_clock.h"
#include "controllers/socket_controller.h"
#include "config/settings_store.h"
#include "system/system_metrics.h"
#include "system/lcd_boot.h"
#include "system/oled_boot.h"
#include "system/firmware_update.h"
#include "platform/runtime_supervisor.h"
#include "system/recovery_mode.h"
#include "time/time_service.h"
#include "web/web_server.h"

#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"

namespace {
RecoveryBootState boot_state{};

/**
 * @brief Return to the previous confirmed image after a critical failure of a trial OTA boot.
 * @note The SDK restarts on successful rollback. If no valid fallback exists, preserve recovery
 * mode.
 */
void rollback_failed_trial()
{
    esp_ota_img_states_t state{};
    const auto* running = esp_ota_get_running_partition();
    if (running && esp_ota_get_state_partition(running, &state) == ESP_OK
        && state == ESP_OTA_IMG_PENDING_VERIFY)
        esp_ota_mark_app_invalid_rollback_and_reboot();
}

/**
 * @brief Stop critical early startup in the isolated, non-destructive recovery mode on failure.
 * @param[in] stage Static stage identifier retained in diagnostics.
 * @param[in] result SDK operation result; ESP_OK continues startup.
 * @pre I/O and controller tasks have not started, so their drivers cannot release safe reset.
 */
void require_boot(const char* stage, esp_err_t result)
{
    if (result != ESP_OK) {
        rollback_failed_trial();
        recovery_mode_run(stage, result, boot_state);
    }
}

/**
 * @brief Retain a noncritical service failure while local control loops continue running.
 * @param[in] stage Static stage identifier retained in diagnostics.
 * @param[in] result SDK operation result; ESP_OK is ignored.
 */
void service_result(const char* stage, esp_err_t result)
{
    if (result == ESP_OK)
        return;
    runtime_supervisor_record_error(stage, result);
    ESP_LOGW(FCPLCN_PRODUCT_NAME,
             "%s: %s; autonomous services continue",
             stage,
             esp_err_to_name(result));
}

/**
 * @brief Start the one display interface selected by the active hardware profile.
 * @param[in] board Active immutable profile.
 * @pre Board I2C is initialized and SDMMC has not taken the LCD command pins.
 */
void start_board_display(const BoardProfile& board)
{
    switch (board.displayUi) {
        case BoardDisplayUi::None:
            return;
        case BoardDisplayUi::OledBoot:
            service_result("oled", oled_boot_start());
            return;
        case BoardDisplayUi::MeteoDashboard:
            service_result("lcd", lcd_boot_start());
            return;
    }
}
}  // namespace

/**
 * @brief Initialize safe autonomous operation and supervise the physical network-recovery gesture.
 * @details Storage resolves the persisted board before any profile-bound GPIO is driven.
 * After activation, safe levels precede authentication and peripheral/task initialization.
 * Critical early errors retain settings and enter isolated recovery without guessing a pin map;
 * later service failures are diagnostic and do not abort autonomous control loops.
 * No automatic NVS erase is performed, including NO_FREE_PAGES or NEW_VERSION_FOUND errors.
 */
extern "C" void app_main()
{
    ESP_LOGI(FCPLCN_PRODUCT_NAME, "%s | %s", FCPLCN_PRODUCT_NAME, FCPLCN_PRODUCT_FULL_NAME);
    require_boot("runtime_supervisor", runtime_supervisor_init());
    require_boot("nvs_flash_init", nvs_flash_init());
    require_boot("settings_store", settings_store_init());
    require_boot("device_config", config_init());
    require_boot("board_profile",
                 board_profile_activate(config_get().hardware.boardId) ? ESP_OK
                                                                       : ESP_ERR_INVALID_ARG);
    const auto& board = board_profile_active();
    boot_state.boardId = board.id;
    boot_state.safeGpiosAttempted = true;
    const auto safe_gpio =
        board_gpio_prepare_safe_outputs(board, boot_state.expanderResetRequested);
    boot_state.safeGpiosConfigured = safe_gpio == ESP_OK;
    require_boot("safe_gpio", safe_gpio);
    ESP_LOGI(FCPLCN_PRODUCT_NAME, "Board: %s (%s)", board.name, board.id);
    require_boot("authentication", auth_init());
    hardware_io_init();
    if (board.ch32v003)
        service_result("board_io_helper", fcplcn::ch32v003::init());
    // ST7701 commands and native SDMMC share the clock and data pins.
    start_board_display(board);
    service_result("microsd", microsd_monitor_start());
    service_result("imu", imu_init());
    if (board.can)
        service_result("can", fcplcn::can::start(500'000));
    service_result("meteo", meteo_sensors_init());
    service_result("modbus_meteo", modbus_meteo_init());
    const auto controls = controllers_init();
    service_result("controllers", controls);
    rtc_clock_init();
    hardware_io_request_scan();
    system_metrics_init();
    const auto netif = esp_netif_init();
    service_result("network_core", netif);
    const auto events = netif == ESP_OK ? esp_event_loop_create_default() : netif;
    service_result("event_loop", events);
    if (netif == ESP_OK && events == ESP_OK) {
        service_result("network", network_init());
        service_result("time", time_service_init());
        service_result("http", web_server_start());
    }
    esp_ota_img_states_t state;
    const auto* running = esp_ota_get_running_partition();
    bool pending_ota = esp_ota_get_state_partition(running, &state) == ESP_OK
                       && state == ESP_OTA_IMG_PENDING_VERIFY;
    const auto& recovery = board.recoveryButton;
    const auto recovery_button = board_gpio_setup_recovery_button(recovery);
    service_result("recovery_button", recovery_button.direction);
    service_result("recovery_button_pull", recovery_button.pull);
    unsigned held_ms = 0;
    bool recovered = false;
    const auto trial_started_us = esp_timer_get_time();
    std::int64_t next_accept_us = 0;
    std::int64_t next_rollback_us = trial_started_us + 30'000'000;
    bool trial_failure_reported = false;
    while (true) {
        firmware_update_poll();
        const auto now_us = esp_timer_get_time();
        if (pending_ota && controls == ESP_OK && runtime_supervisor_control_ready()
            && now_us >= next_accept_us) {
            // Do not accept a boot merely because tasks were created. Both critical workers
            // must have completed useful work; this check is retried after scheduler yields.
            const auto accepted = esp_ota_mark_app_valid_cancel_rollback();
            pending_ota = accepted != ESP_OK;
            next_accept_us = now_us + 1'000'000;
            service_result("ota_accept", accepted);
        }
        if (pending_ota && now_us >= next_rollback_us) {
            rollback_failed_trial();
            next_rollback_us = now_us + 1'000'000;
            if (!trial_failure_reported) {
                trial_failure_reported = true;
                service_result("ota_trial_timeout", ESP_ERR_TIMEOUT);
            }
            // A failed SDK rollback must not start early-boot recovery on top of active tasks.
            // Continue supervising the existing outputs and retry while this trial is unconfirmed.
        }
        vTaskDelay(pdMS_TO_TICKS(100));
        if (recovery_button.direction != ESP_OK || recovery_button.pull != ESP_OK)
            continue;
        const bool pressed = board_gpio_recovery_button_pressed(recovery);
        if (!pressed) {
            held_ms = 0;
            recovered = false;
        } else if (!recovered)
            held_ms += 100;
        if (pressed && !recovered && held_ms >= recovery.holdMs) {
            recovered = true;
            ESP_LOGW(FCPLCN_PRODUCT_NAME,
                     "BOOT held: restore AP and Ethernet DHCP; keep user credentials");
            const auto reset = config_reset_networks();
            service_result("network_recovery", reset);
            if (reset == ESP_OK)
                network_schedule_apply();
        }
    }
}
