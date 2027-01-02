/** @file services.cpp @brief Host-only nonmutating network/clock/diagnostic adapters. */
#include "network/network.h"
#include "config/config.h"
#include "hardware/hardware_io.h"
#include "time/rtc_clock.h"
#include "time/time_service.h"
#include "system/system_metrics.h"
#include "system/firmware_update.h"
#include "platform/operation_context.h"
#include "esp_app_desc.h"
#include "esp_system.h"
#include <functional>

namespace management_test {
unsigned scans = 0;
std::int64_t unix_time = 0;
std::function<void()> during_hardware_read;
}  // namespace management_test

/**
 * @brief Return fake LAN observations without broker credentials.
 * @return Simulated network status document.
 */
cJSON* network_status_json()
{
    return cJSON_CreateObject();
}

/**
 * @brief Return a fake hardware envelope; actual state mutations use the shared driver fixture.
 * @return Simulated I/O status document.
 */
cJSON* hardware_io_status_json()
{
    if (management_test::during_hardware_read)
        management_test::during_hardware_read();
    return cJSON_CreateObject();
}

/** @brief Count asynchronous scan requests without performing host I2C operations. */
void hardware_io_request_scan()
{
    ++management_test::scans;
}

/**
 * @brief Return a fake optional RTC observation.
 * @return Simulated RTC status document.
 */
cJSON* rtc_clock_status_json()
{
    return cJSON_CreateObject();
}

/**
 * @brief Return a fake ESP wall-clock observation.
 * @return Simulated time service status document.
 */
cJSON* time_service_status_json()
{
    return cJSON_CreateObject();
}

/**
 * @brief Apply a fake clock value only while the same remote context remains valid.
 * @param value Requested Unix time in seconds.
 * @param expected_timezone Expected time zone used to detect conflicting changes.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t time_service_set_unix(std::int64_t value,
                                std::optional<std::string_view> expected_timezone)
{
    if (expected_timezone && config_get().time.timezone != *expected_timezone)
        return ESP_ERR_INVALID_VERSION;
    if (!operation_permitted())
        return ESP_ERR_INVALID_STATE;
    management_test::unix_time = value;
    return ESP_OK;
}

/**
 * @brief Return fake CPU/heap metrics without replacing business storage or controllers.
 * @return Simulated system metrics document.
 */
cJSON* system_metrics_json(bool)
{
    return cJSON_CreateObject();
}

/**
 * @brief Skip ESP-only flash measurements in host tests.
 * @return True if the simulated flash fields were added.
 */
bool system_metrics_add_flash(cJSON*)
{
    return true;
}

/**
 * @brief Return the host test firmware version.
 * @return Application descriptor used by the test.
 */
const esp_app_desc_t* esp_app_get_description()
{
    static const esp_app_desc_t description{"host-test"};
    return &description;
}

/**
 * @brief Return a fixed host heap diagnostic.
 * @return Simulated free heap size in bytes.
 */
std::uint32_t esp_get_free_heap_size()
{
    return 100'000;
}

/**
 * @brief Isolate flash SDK from service-route tests; production OTA has dedicated native tests.
 * @return Result of the simulated firmware operation.
 */
FirmwareUpdateResult
firmware_update_request(std::string_view, std::string_view, const cJSON*, bool (*)())
{
    auto* data = cJSON_CreateObject();
    cJSON_AddStringToObject(data, "error", "OTA flash adapter is covered by test-base-ota");
    return {503, data, false};
}

/**
 * @brief Keep unrelated route regressions outside a simulated upload.
 * @return True while an update transaction is in progress.
 */
bool firmware_update_busy()
{
    return false;
}

/**
 * @brief Permit reboot reservation in unrelated storage/controller route regressions.
 * @return True if the simulated restart reservation was granted.
 */
bool firmware_update_prepare_restart(bool)
{
    return true;
}

/** @brief Release a fake reservation with no hardware side effect. */
void firmware_update_cancel_restart()
{
}
