/**
 * @file meteo_sensors.cpp
 * @brief In-memory weather sensor readings and discovery responses.
 */
// Cached sensor boundary only. Production sensor timing/CRC/RMT has its own suite.
#include "meteo_fake.h"
#include <algorithm>
#include <map>
#include <mutex>

namespace {
std::mutex mutex;
bool active = false;
unsigned configurations = 0, scans = 0;
std::vector<MeteoSensorConfig> ports;
std::map<std::string, MeteoPortReading> values;
std::map<std::string, MeteoScanSnapshot> searches;
}  // namespace

namespace meteo_fake {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset()
{
    std::lock_guard<std::mutex> lock(mutex);
    active = false;
    configurations = scans = 0;
    ports.clear();
    values.clear();
    searches.clear();
}

/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param port Port assigned to the test device.
 * @param value Sample to make available to the controller.
 */
void reading(std::string_view port, const MeteoPortReading& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    values[std::string(port)] = value;
}

/**
 * @brief Supply a discovery response for the test bus.
 * @param port Port assigned to the test device.
 * @param value Discovery result returned by the fake driver.
 */
void scan(std::string_view port, const MeteoScanSnapshot& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    searches[std::string(port)] = value;
}

/**
 * @brief Inspect the last sensor configuration accepted by the fake driver.
 * @return Last set of configured sensor assignments.
 */
std::vector<MeteoSensorConfig> configured()
{
    std::lock_guard<std::mutex> lock(mutex);
    return ports;
}

/**
 * @brief Report whether the simulated sensor module is active.
 * @return True if the tested service is enabled.
 */
bool enabled()
{
    std::lock_guard<std::mutex> lock(mutex);
    return active;
}

/**
 * @brief Count sensor reconfiguration attempts.
 * @return Number of configuration calls observed by the fixture.
 */
unsigned configure_calls()
{
    std::lock_guard<std::mutex> lock(mutex);
    return configurations;
}

/**
 * @brief Count explicit discovery requests since reset.
 * @return Number of scans requested from the simulated driver.
 */
unsigned scan_calls()
{
    std::lock_guard<std::mutex> lock(mutex);
    return scans;
}
}  // namespace meteo_fake

/**
 * @brief Initialize the host weather sensor adapter.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t meteo_sensors_init()
{
    return ESP_OK;
}

/**
 * @brief Record the requested sensor assignments and enable state.
 * @param enabled Whether to enable the requested feature.
 * @param requested Requested sensor or port selection.
 */
void meteo_sensors_configure(bool enabled, const std::vector<MeteoSensorConfig>& requested)
{
    std::lock_guard<std::mutex> lock(mutex);
    active = enabled;
    ports = requested;
    ++configurations;
}

/**
 * @brief Look up the last sample for a physical sensor port.
 * @param port Port assigned to the test device.
 * @return Last reading supplied for the requested port.
 */
MeteoPortReading meteo_sensors_read(std::string_view port)
{
    std::lock_guard<std::mutex> lock(mutex);
    const auto found = values.find(std::string(port));
    if (found != values.end())
        return found->second;
    MeteoPortReading result;
    result.error = "No cached reading";
    return result;
}

/**
 * @brief Find a device reading by bus and ROM.
 * @param port Port assigned to the test device.
 * @param address ROM address of the 1-Wire device to query.
 * @return Matching 1-Wire reading if present.
 */
std::optional<MeteoDeviceReading> meteo_sensors_read_onewire(std::string_view port,
                                                             std::string_view address)
{
    std::lock_guard lock(mutex);
    const auto found = values.find(std::string(port));
    if (found == values.end())
        return std::nullopt;
    const auto& reading = found->second;
    const auto selected =
        std::find_if(reading.devices.begin(), reading.devices.end(), [address](const auto& device) {
            return device.address == address;
        });
    if (selected == reading.devices.end())
        return std::nullopt;
    auto result = *selected;
    result.available &= reading.available;
    if (result.error.empty())
        result.error = reading.error;
    return result;
}

/**
 * @brief Record a 1-Wire discovery request.
 * @param port Port assigned to the test device.
 * @param refresh Whether to refresh the discovery results.
 * @param result Destination for the result of the operation.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t meteo_sensors_request_scan(std::string_view port, bool refresh, MeteoScanSnapshot& result)
{
    std::lock_guard<std::mutex> lock(mutex);
    ++scans;
    auto& scan = searches[std::string(port)];
    if (refresh || (!scan.busy && !scan.complete)) {
        scan.busy = true;
        scan.complete = false;
        scan.error.clear();
    }
    result = scan;
    return ESP_OK;
}
