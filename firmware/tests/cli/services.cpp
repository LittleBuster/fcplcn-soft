/**
 * @file services.cpp
 * @brief Service adapters behind the USB configuration commands.
 */
// Stand-ins for the ESP32 services. No host clock, network or serial port is modified.
#include "services.h"
#include "esp_system.h"
#include "config/config.h"
#include "hardware/hardware_io.h"
#include "network/management_routes.h"
#include "network/network.h"
#include "system/system_metrics.h"
#include "time/rtc_clock.h"
#include "time/time_service.h"
#include <stdexcept>

/** @brief Record a console restart request without exiting the host process. */
void esp_restart()
{
    ++cli_test::restarts;
}

/** @brief Record a deferred clock configuration change. */
void time_service_schedule_apply()
{
    ++cli_test::timeApplies;
}

/** @brief Record a deferred network configuration change. */
void network_schedule_apply()
{
    ++cli_test::networkApplies;
}

/**
 * @brief Supply a network status fixture to the management interface.
 * @return Simulated network status document.
 */
cJSON* network_status_json()
{
    return cJSON_Parse(R"({"wifi":{"ip":"192.0.2.10"},"ethernet":{},"linux":{}})");
}

/**
 * @brief Supply the device summary requested by the console.
 * @return Simulated device status snapshot.
 */
cJSON* device_status_snapshot_json()
{
    return cJSON_Parse(R"({"firmwareVersion":"test-build","uptimeSec":60})");
}

/**
 * @brief Supply the board I/O status expected by diagnostic commands.
 * @return Simulated I/O status document.
 */
cJSON* hardware_io_status_json()
{
    return cJSON_Parse(R"({"relays":[],"inputs":[],"sensors":[]})");
}

/**
 * @brief Supply resource counters to status requests.
 * @return Simulated system metrics document.
 */
cJSON* system_metrics_json(bool)
{
    return cJSON_Parse(R"({"memory":{"freeBytes":321123}})");
}

/**
 * @brief Model appending flash usage to a metrics snapshot.
 * @param snapshot Snapshot receiving the requested data.
 * @return True if the simulated flash fields were added.
 */
bool system_metrics_add_flash(cJSON* snapshot)
{
    return cJSON_AddObjectToObject(snapshot, "flash") != nullptr;
}

/**
 * @brief Expose the test RTC state to the management interface.
 * @return Simulated RTC status document.
 */
cJSON* rtc_clock_status_json()
{
    return cJSON_Parse(R"({"present":true,"valid":true})");
}

/**
 * @brief Expose clock and synchronization settings for service tests.
 * @return Simulated time service status document.
 */
cJSON* time_service_status_json()
{
    auto* status = cJSON_CreateObject();
    cJSON_AddNumberToObject(status, "unixTime", cli_test::lastEpoch);
    cJSON_AddItemToObject(status, "rtc", rtc_clock_status_json());
    return status;
}

/**
 * @brief Record the requested test clock adjustment.
 * @param seconds Requested Unix time in seconds.
 * @param expected Expected time zone used to detect conflicting changes.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t time_service_set_unix(std::int64_t seconds, std::optional<std::string_view> expected)
{
    if (expected && config_get().time.timezone != *expected)
        return ESP_ERR_INVALID_VERSION;
    ++cli_test::clockWrites;
    cli_test::lastEpoch = seconds;
    cli_test::expectedZone = expected.value_or("");
    return ESP_OK;
}

/**
 * @brief Handle a console command using the simulated service registry.
 * @param request Incoming request under test.
 * @return Routing result returned to the console.
 */
ManagementRouteResult management_dispatch(const ManagementRequest& request,
                                          const ManagementRouteHooks&)
{
    if (request.method != "GET" || request.path != "/network/rs485/diagnostics")
        throw std::runtime_error("Unexpected service request");
    return {200, cJSON_Parse(R"({"addresses":[{"crcErrors":0}]})"), {}};
}
