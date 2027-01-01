/**
 * @file platform.cpp
 * @brief Configuration storage and board identity fixture.
 */
#include "test_platform.h"
#include "esp_mac.h"
#include "nvs.h"

#include <algorithm>
#include <cstring>
#include <map>

namespace {
using Values = std::map<std::string, std::string>;

struct Handle {
    std::string name;
    nvs_open_mode_t mode;
    Values pending;
};

std::map<std::string, Values> committed;
std::map<nvs_handle_t, Handle> handles;
nvs_handle_t next_handle = 1;
esp_err_t next_commit_error = ESP_OK;
esp_err_t next_mac_error = ESP_OK;
unsigned commits = 0;
}  // namespace

namespace test_platform {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset()
{
    committed.clear();
    handles.clear();
    next_handle = 1;
    next_commit_error = ESP_OK;
    next_mac_error = ESP_OK;
    commits = 0;
}

/**
 * @brief Inject an error on the next NVS commit.
 * @param error Failure code returned or injected by the fixture.
 */
void fail_next_commit(esp_err_t error)
{
    next_commit_error = error;
}

/**
 * @brief Fail the next request for board identity.
 * @param error Failure code returned or injected by the fixture.
 */
void fail_next_mac_read(esp_err_t error)
{
    next_mac_error = error;
}

/**
 * @brief Read the committed configuration directly from the fixture.
 * @return Serialized configuration held by the test store.
 */
std::string stored_config()
{
    const auto ns = committed.find("fcplcn_cfg");
    if (ns == committed.end())
        return {};
    const auto value = ns->second.find("config");
    return value == ns->second.end() ? std::string{} : value->second;
}

/**
 * @brief Replace stored configuration without passing through validation.
 * @param value Sample or setting supplied to the fixture.
 */
void replace_stored_config(const std::string& value)
{
    committed["fcplcn_cfg"]["config"] = value;
}

/**
 * @brief Count NVS commits since the fixture was reset.
 * @return Number of commits observed by the fixture.
 */
unsigned commit_count()
{
    return commits;
}
}  // namespace test_platform

/**
 * @brief Supply the simulated device address for identity checks.
 * @param mac Buffer receiving the simulated MAC address.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t esp_read_mac(std::uint8_t* mac, esp_mac_type_t)
{
    if (next_mac_error != ESP_OK) {
        const auto result = next_mac_error;
        next_mac_error = ESP_OK;
        return result;
    }
    const std::uint8_t expected[6] = {0xaa, 0xbb, 0xcc, 0x11, 0x22, 0x33};
    std::copy(std::begin(expected), std::end(expected), mac);
    return ESP_OK;
}

/**
 * @brief Resolve a namespace and allocate a simulated NVS handle.
 * @param name Name of the requested property.
 * @param mode Requested namespace access mode.
 * @param result Destination for the result of the operation.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_open(const char* name, nvs_open_mode_t mode, nvs_handle_t* result)
{
    if (!name || !result)
        return ESP_ERR_INVALID_ARG;
    if (mode == NVS_READONLY && committed.find(name) == committed.end())
        return ESP_ERR_NVS_NOT_FOUND;
    *result = next_handle++;
    handles.emplace(*result, Handle{name, mode, {}});
    return ESP_OK;
}

/**
 * @brief Read a string or query its required size with the terminator.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param output Destination for the requested result.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_str(nvs_handle_t id, const char* key, char* output, std::size_t* length)
{
    const auto handle = handles.find(id);
    if (handle == handles.end() || !key || !length)
        return ESP_ERR_INVALID_ARG;
    const auto ns = committed.find(handle->second.name);
    if (ns == committed.end())
        return ESP_ERR_NVS_NOT_FOUND;
    const auto value = ns->second.find(key);
    if (value == ns->second.end())
        return ESP_ERR_NVS_NOT_FOUND;
    const std::size_t required = value->second.size() + 1;
    if (!output) {
        *length = required;
        return ESP_OK;
    }
    if (*length < required) {
        *length = required;
        return ESP_ERR_NVS_INVALID_LENGTH;
    }
    std::memcpy(output, value->second.c_str(), required);
    *length = required;
    return ESP_OK;
}

/**
 * @brief Stage a NUL-terminated setting in the emulated namespace.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param value NUL-terminated text to persist.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_str(nvs_handle_t id, const char* key, const char* value)
{
    const auto handle = handles.find(id);
    if (handle == handles.end() || !key || !value)
        return ESP_ERR_INVALID_ARG;
    if (handle->second.mode == NVS_READONLY)
        return ESP_ERR_NVS_READ_ONLY;
    handle->second.pending[key] = value;
    return ESP_OK;
}

/**
 * @brief Read a binary setting or query the required buffer size.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param output Destination for the requested result.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_blob(nvs_handle_t id, const char* key, void* output, std::size_t* length)
{
    const auto handle = handles.find(id);
    if (handle == handles.end() || !key || !length)
        return ESP_ERR_INVALID_ARG;
    const auto ns = committed.find(handle->second.name);
    if (ns == committed.end())
        return ESP_ERR_NVS_NOT_FOUND;
    const auto value = ns->second.find(key);
    if (value == ns->second.end())
        return ESP_ERR_NVS_NOT_FOUND;
    const auto required = value->second.size();
    if (!output) {
        *length = required;
        return ESP_OK;
    }
    if (*length < required) {
        *length = required;
        return ESP_ERR_NVS_INVALID_LENGTH;
    }
    std::memcpy(output, value->second.data(), required);
    *length = required;
    return ESP_OK;
}

/**
 * @brief Stage a binary setting on the selected handle.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param value Raw bytes to persist in the namespace.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_blob(nvs_handle_t id, const char* key, const void* value, std::size_t length)
{
    const auto handle = handles.find(id);
    if (handle == handles.end() || !key || !value)
        return ESP_ERR_INVALID_ARG;
    if (handle->second.mode == NVS_READONLY)
        return ESP_ERR_NVS_READ_ONLY;
    handle->second.pending[key] = std::string(static_cast<const char*>(value), length);
    return ESP_OK;
}

/**
 * @brief Apply staged writes subject to the configured failure mode.
 * @param id Identifier of the selected device or channel.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_commit(nvs_handle_t id)
{
    const auto handle = handles.find(id);
    if (handle == handles.end())
        return ESP_ERR_INVALID_ARG;
    if (next_commit_error != ESP_OK) {
        const auto result = next_commit_error;
        next_commit_error = ESP_OK;
        return result;
    }
    auto& destination = committed[handle->second.name];
    for (const auto& entry : handle->second.pending)
        destination[entry.first] = entry.second;
    handle->second.pending.clear();
    ++commits;
    return ESP_OK;
}

/**
 * @brief Release the simulated namespace handle.
 * @param id Identifier of the selected device or channel.
 */
void nvs_close(nvs_handle_t id)
{
    handles.erase(id);
}
