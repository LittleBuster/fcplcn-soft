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

void esp_restart()
{
    ++cli_test::restarts;
}

void time_service_schedule_apply()
{
    ++cli_test::timeApplies;
}

void network_schedule_apply()
{
    ++cli_test::networkApplies;
}

cJSON* network_status_json()
{
    return cJSON_Parse(R"({"wifi":{"ip":"192.0.2.10"},"ethernet":{},"linux":{}})");
}

cJSON* device_status_snapshot_json()
{
    return cJSON_Parse(R"({"firmwareVersion":"test-build","uptimeSec":60})");
}

cJSON* hardware_io_status_json()
{
    return cJSON_Parse(R"({"relays":[],"inputs":[],"sensors":[]})");
}

cJSON* system_metrics_json(bool)
{
    return cJSON_Parse(R"({"memory":{"freeBytes":321123}})");
}

bool system_metrics_add_flash(cJSON* snapshot)
{
    return cJSON_AddObjectToObject(snapshot, "flash") != nullptr;
}

cJSON* rtc_clock_status_json()
{
    return cJSON_Parse(R"({"present":true,"valid":true})");
}

cJSON* time_service_status_json()
{
    auto* status = cJSON_CreateObject();
    cJSON_AddNumberToObject(status, "unixTime", cli_test::lastEpoch);
    cJSON_AddItemToObject(status, "rtc", rtc_clock_status_json());
    return status;
}

esp_err_t time_service_set_unix(std::int64_t seconds, std::optional<std::string_view> expected)
{
    if (expected && config_get().time.timezone != *expected)
        return ESP_ERR_INVALID_VERSION;
    ++cli_test::clockWrites;
    cli_test::lastEpoch = seconds;
    cli_test::expectedZone = expected.value_or("");
    return ESP_OK;
}

ManagementRouteResult management_dispatch(const ManagementRequest& request,
                                          const ManagementRouteHooks&)
{
    if (request.method != "GET" || request.path != "/network/rs485/diagnostics")
        throw std::runtime_error("Unexpected service request");
    return {200, cJSON_Parse(R"({"addresses":[{"crcErrors":0}]})"), {}};
}
