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
void reset()
{
    std::lock_guard<std::mutex> lock(mutex);
    active = false;
    configurations = scans = 0;
    ports.clear();
    values.clear();
    searches.clear();
}

void reading(std::string_view port, const MeteoPortReading& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    values[std::string(port)] = value;
}

void scan(std::string_view port, const MeteoScanSnapshot& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    searches[std::string(port)] = value;
}

std::vector<MeteoSensorConfig> configured()
{
    std::lock_guard<std::mutex> lock(mutex);
    return ports;
}

bool enabled()
{
    std::lock_guard<std::mutex> lock(mutex);
    return active;
}

unsigned configure_calls()
{
    std::lock_guard<std::mutex> lock(mutex);
    return configurations;
}

unsigned scan_calls()
{
    std::lock_guard<std::mutex> lock(mutex);
    return scans;
}
}  // namespace meteo_fake

esp_err_t meteo_sensors_init()
{
    return ESP_OK;
}

void meteo_sensors_configure(bool enabled, const std::vector<MeteoSensorConfig>& requested)
{
    std::lock_guard<std::mutex> lock(mutex);
    active = enabled;
    ports = requested;
    ++configurations;
}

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
