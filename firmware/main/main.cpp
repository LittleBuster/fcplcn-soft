/**
 * @file main.cpp
 * @brief Firmware entry point and fail-closed boot sequencing.
 * @details Activate the trusted board and safe GPIO mapping before opening a removable startup
 * config. Initialize local sensors and autonomous controller policies
 * before networking and HTTP. Optional peripheral failures remain diagnostic; NVS,
 * authentication and unknown-profile errors stop startup. Network recovery retains
 * the account and unrelated local control settings.
 */
#include "security/auth.h"
#include "cli/console.h"
#include "hardware/board_gpio.h"
#include "hardware/board_profile.h"
#include "hardware/can_bus.h"
#include "hardware/ch32v003.h"
#include "config/config.h"
#include "config/startup_config_codec.h"
#include "hardware/hardware_io.h"
#include "hardware/imu.h"
#include "hardware/microsd_monitor.h"
#include "hardware/microsd.h"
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
#include "platform/plc_log.h"
#include "platform/operation_context.h"
#include "system/plc_logger.h"
#include "system/recovery_mode.h"
#include "time/time_service.h"
#include "web/web_server.h"

#include "cJSON.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_psram.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include <utility>

namespace {
using fcplcn::log::Level;
using fcplcn::log::write;
RecoveryBootState boot_state{};
constexpr auto kDisplayRetryUs = 1'000'000;

/**
 * @brief Check whether the running firmware is an unconfirmed OTA trial.
 * @return True when the running partition is pending verification.
 */
bool ota_trial_pending()
{
    esp_ota_img_states_t state{};
    const auto* running = esp_ota_get_running_partition();
    return running && esp_ota_get_state_partition(running, &state) == ESP_OK
           && state == ESP_OTA_IMG_PENDING_VERIFY;
}

/**
 * @brief Return to the previous confirmed image after a critical failure of a trial OTA boot.
 * @note The SDK restarts on successful rollback. If no valid fallback exists, preserve recovery
 * mode.
 */
void rollback_failed_trial()
{
    if (ota_trial_pending())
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
        write(Level::Error, "startup", "Сбой запуска (%s): %s", stage, esp_err_to_name(result));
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
    write(Level::Warning, "startup", "Служба %s: %s", stage, esp_err_to_name(result));
}

/**
 * @brief Prepare the LCD and release the native SDMMC clock and command pins.
 * @param board Active immutable profile with shared LCD and SDMMC pins.
 * @return ESP_OK after the pin handoff, or the helper or panel error.
 * @pre Board I2C is installed and the host has not started SDMMC.
 */
esp_err_t prepare_lcd_card_pins(const BoardProfile& board)
{
    const auto helper = board.ch32v003 ? fcplcn::ch32v003::init() : ESP_OK;
    return helper == ESP_OK ? lcd_boot_prepare() : helper;
}

/**
 * @brief Start the display and card services selected by the hardware profile.
 * @param board Active immutable profile.
 * @pre Board I2C is initialized and any shared LCD command pins have been released.
 */
void start_board_display_and_card(const BoardProfile& board)
{
    switch (board.displayUi) {
        case BoardDisplayUi::None:
            break;
        case BoardDisplayUi::OledBoot:
            service_result("oled", oled_boot_start());
            break;
        case BoardDisplayUi::MeteoDashboard:
            service_result("lcd", lcd_boot_start());
            break;
    }
    plc_logger_enable_sd(board.sdSpi.has_value() || board.sdMmc.has_value());
    service_result("microsd", microsd_monitor_start());
}

esp_err_t write_card_startup(const SettingsSnapshot& snapshot);

/**
 * @brief Try the fitted card before loading runtime settings, account or controllers.
 * @param[in] board Active trusted profile.
 * @note Call before starting the card monitor and card log writer. An empty, absent or invalid
 * startup file leaves the Flash fallback untouched.
 */
void try_card_startup(const BoardProfile& board)
{
    namespace sd = fcplcn::microsd;
    if (board.sdSpi && board.w5500.present && board.sdSpi->spiBus == board.w5500.spiBus)
        return;
    if (board.sdSpi && board.sdSpi->detectGpio >= 0) {
        bool present = false;
        auto result = sd::init_card_detect();
        if (result == ESP_OK)
            result = sd::card_present(present);
        if (result != ESP_OK) {
            service_result("startup_card_detect", result);
            return;
        }
        if (!present)
            return;
    }

    bool responded = false;
    auto result = sd::mount(&responded);
    if (result != ESP_OK) {
        if (responded)
            service_result("startup_card_mount", result);
        return;
    }
    SettingsSnapshot fallback, selected;
    result = settings_store_snapshot(fallback);
    if (result == ESP_OK && fallback.factoryCardPending) {
        const auto synchronized =
            settings_store_sync_factory_card({sd::mounted_volume_available, write_card_startup});
        service_result("startup_card_factory_reset", synchronized);
        return;
    }
    std::string json;
    if (result == ESP_OK)
        result = sd::read_startup_config(json, kStartupConfigMaxBytes);
    if (result == ESP_ERR_NOT_FOUND)
        return;
    if (result == ESP_OK)
        result = startup_config_decode(json, fallback, selected);
    if (result == ESP_OK)
        result = settings_store_load_card(std::move(selected));
    if (result != ESP_OK) {
        write(Level::Warning,
              "config",
              "startup-config.json не применён (%s), загружены настройки из NVS",
              esp_err_to_name(result));
        return;
    }
    write(Level::Info, "config", "Настройки загружены из startup-config.json на microSD");
}

/**
 * @brief Persist a verified snapshot to the mounted card selected for this save.
 * @param[in] snapshot Candidate snapshot from the settings store.
 * @return Card or encoding result.
 */
esp_err_t write_card_startup(const SettingsSnapshot& snapshot)
{
    std::string json;
    auto result = startup_config_encode(snapshot, json);
    if (result != ESP_OK)
        return result;
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        if (!operation_permitted())
            return ESP_ERR_INVALID_STATE;
        result = fcplcn::microsd::write_startup_config(json);
        if (result != ESP_ERR_NOT_FINISHED)
            return result;
        if (attempt != 3)
            vTaskDelay(pdMS_TO_TICKS(20));
    }
    return result;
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
    // A hardware snapshot contains hundreds of small nodes. The default allocator
    // puts each one in internal RAM, which Wi-Fi also needs for PHY timers. Set
    // process-wide hooks once, before any JSON is created or service tasks start.
    if (esp_psram_is_initialized()) {
        cJSON_Hooks hooks{};
        hooks.malloc_fn = [](std::size_t size) {
            return heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        };
        hooks.free_fn = heap_caps_free;
        cJSON_InitHooks(&hooks);
    }
    require_boot("nvs_flash_init", nvs_flash_init());
    std::string boot_board;
    bool first_ap = false;
    bool pending_ota = ota_trial_pending();
    const auto profile_result = config_boot_board(boot_board, &first_ap, pending_ota);
    if (profile_result == ESP_ERR_NVS_NOT_FOUND)
        board_setup_run();
    require_boot("boot_profile", profile_result);

    const auto log_result = plc_logger_start();
    if (log_result != ESP_OK)
        ESP_LOGE(FCPLCN_PRODUCT_NAME, "Logger startup: %s", esp_err_to_name(log_result));
    write(Level::Info,
          "startup",
          "%s | %s, причина сброса: %d",
          FCPLCN_PRODUCT_NAME,
          FCPLCN_PRODUCT_FULL_NAME,
          static_cast<int>(esp_reset_reason()));
    require_boot("runtime_supervisor", runtime_supervisor_init());
    require_boot("settings_store", settings_store_init());
    require_boot("board_profile",
                 board_profile_activate(boot_board) ? ESP_OK : ESP_ERR_INVALID_ARG);
    const auto& board = board_profile_active();
    boot_state.boardId = board.id;
    boot_state.safeGpiosAttempted = true;
    const auto safe_gpio =
        board_gpio_prepare_safe_outputs(board, boot_state.expanderResetRequested);
    boot_state.safeGpiosConfigured = safe_gpio == ESP_OK;
    require_boot("safe_gpio", safe_gpio);
    if (first_ap)
        require_boot("setup_ap", config_prepare_first_ap());
    write(Level::Info, "startup", "Плата %s (%s)", board.name, board.id);
    const bool has_card = board.sdSpi.has_value() || board.sdMmc.has_value();
    const bool shared_card_pins = board.sdMmc.has_value() && board.rgbLcd.has_value();
    esp_err_t lcd_pins_error = ESP_OK;
    if (shared_card_pins) {
        // Prepare just I2C and the panel before reading the card's startup config.
        hardware_io_prepare_i2c();
        lcd_pins_error = prepare_lcd_card_pins(board);
        service_result("startup_lcd", lcd_pins_error);
    }
    if (has_card && lcd_pins_error == ESP_OK)
        try_card_startup(board);
    bool device_config_loaded = false;
    require_boot("device_config", config_init(first_ap, &device_config_loaded));
    require_boot("authentication", auth_init());
    hardware_io_init();
    if (board.ch32v003 && !shared_card_pins)
        service_result("board_io_helper", fcplcn::ch32v003::init());
    if (lcd_pins_error == ESP_OK)
        start_board_display_and_card(board);
    service_result("imu", imu_init());
    if (board.can)
        service_result("can", fcplcn::can::start(500'000));
    service_result("meteo", meteo_sensors_init());
    service_result("modbus_meteo", modbus_meteo_init());
    esp_err_t controller_configuration = ESP_ERR_INVALID_STATE;
    const auto controls = controllers_init(&controller_configuration);
    service_result("controllers", controls);
    if (has_card)
        settings_store_configure_card(
            {fcplcn::microsd::mounted_volume_available, write_card_startup});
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
    service_result("usb_cli", fcplcn::cli::start());
    write(controls == ESP_OK ? Level::Info : Level::Warning,
          "startup",
          "Запуск завершён, контроллеры: %s, минимум свободного стека main: %u байт",
          esp_err_to_name(controls),
          static_cast<unsigned>(uxTaskGetStackHighWaterMark(nullptr)));
    const auto& recovery = board.recoveryButton;
    const auto recovery_button = board_gpio_setup_recovery_button(recovery);
    service_result("recovery_button", recovery_button.direction);
    service_result("recovery_button_pull", recovery_button.pull);
    unsigned held_ms = 0;
    bool recovered = false;
    const auto trial_started_us = esp_timer_get_time();
    std::int64_t next_accept_us = 0;
    std::int64_t next_rollback_us = trial_started_us + 30'000'000;
    auto next_display_retry_us = trial_started_us + kDisplayRetryUs;
    bool trial_failure_reported = false;
    while (true) {
        firmware_update_poll();
        const auto now_us = esp_timer_get_time();
        if (lcd_pins_error != ESP_OK && now_us >= next_display_retry_us) {
            next_display_retry_us = now_us + kDisplayRetryUs;
            const auto result = prepare_lcd_card_pins(board);
            if (result != lcd_pins_error)
                service_result("startup_lcd", result);
            lcd_pins_error = result;
            if (result == ESP_OK) {
                // The startup settings are already active. The recovered socket only mounts.
                write(Level::Info, "startup", "Экран и microSD готовы после восстановления I2C");
                start_board_display_and_card(board);
            }
        }
        if (pending_ota && device_config_loaded && controller_configuration == ESP_OK
            && controls == ESP_OK && runtime_supervisor_control_ready()
            && now_us >= next_accept_us) {
            const auto accepted = esp_ota_mark_app_valid_cancel_rollback();
            pending_ota = accepted != ESP_OK;
            next_accept_us = now_us + 1'000'000;
            if (!pending_ota)
                write(Level::Info, "ota", "Запуск новой прошивки подтверждён");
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
            write(Level::Warning, "network", "Кнопка BOOT запросила восстановление сети");
            const auto reset = config_reset_networks();
            service_result("network_recovery", reset);
            if (reset == ESP_OK)
                network_schedule_apply();
        }
    }
}
