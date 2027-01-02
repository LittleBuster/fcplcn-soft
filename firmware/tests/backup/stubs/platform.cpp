/**
 * @file platform.cpp
 * @brief Storage and hardware fixture for startup, migration and restore.
 */
#include "test_platform.h"
#include "hardware/hardware_io.h"
#include "hardware/board_profile.h"
#include "hardware/state_memory.h"
#include "nvs.h"
#include "esp_mac.h"
#include "freertos/task.h"
#include <array>
#include <cstring>
#include <map>
#include <set>
#include <mutex>
#include <vector>

namespace {
std::mutex mutex;
std::int64_t now = 1'000'000;
std::array<HardwareIoChannelState, 16> relays, inputs;
std::array<HardwareRelayRecovery, 16> recovery_policies{};
std::array<std::int64_t, 16> pulse_ends{};
unsigned recovery_policy_call_count = 0;
using Bytes = std::vector<unsigned char>;
using Values = std::map<std::string, Bytes>;

struct Handle {
    std::string ns;
    nvs_open_mode_t mode;
    Values pending;
    std::set<std::string> erased;
};

std::map<std::string, Values> storage;
std::map<nvs_handle_t, Handle> handles;
nvs_handle_t next_handle = 1;
bool commit_error = false, write_error = false;
unsigned commit_count = 0, fram_commit_count = 0, memory_access_count = 0;
bool power_lost = false;
std::array<std::uint8_t, 8192> fram_bytes{};
bool fram_present = true, fram_commit_error = false;
bool guard_extension_timeout = false;
constexpr std::array<std::uint8_t, 8> fram_commit_marker = {
    0x46, 0x43, 0x43, 0x4d, 0x54, 0x30, 0x31, 0xa5};
unsigned mac_suffix = 0x112233;
std::vector<std::string> event_log;
bool buzzer_alarm_requested = false;

/**
 * @brief Resolve a hardware channel identifier to the corresponding array index.
 * @param id Identifier of the selected device or channel.
 * @param relay Relay selected for this controller.
 * @return Zero-based channel index or -1 for an unknown identifier.
 */
int index(std::string_view id, bool relay)
{
    const auto& p = board_profile_active();
    const auto* ports = relay ? p.relays : p.inputs;
    const auto count = relay ? p.relayCount : p.inputCount;
    for (std::size_t i = 0; i < count; ++i)
        if (id == ports[i].name)
            return static_cast<int>(i);
    return -1;
}

/** @brief Populate simulated input and relay state for the selected board. */
void initialize_channels()
{
    buzzer_alarm_requested = false;
    pulse_ends.fill(0);
    for (auto* group : {&relays, &inputs})
        for (auto& c : *group) {
            const auto generation = c.generation + 1;
            c = {};
            c.valid = true;
            c.fresh = true;
            c.updatedAtUs = now;
            c.generation = generation;
            c.error = ESP_OK;
        }
    for (auto& c : inputs)
        c.value = c.level = true;
}

/**
 * @brief Copy a simulated hardware channel into the requested status structure.
 * @param id Identifier of the selected device or channel.
 * @param output Destination for the requested result.
 * @param relay Relay selected for this controller.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t read_channel(std::string_view id, HardwareIoChannelState& output, bool relay)
{
    std::lock_guard<std::mutex> lock(mutex);
    const int i = index(id, relay);
    if (i < 0)
        return ESP_ERR_NOT_FOUND;
    output = (relay ? relays : inputs)[i];
    output.fresh = output.valid && now - output.updatedAtUs <= 300'000;
    return ESP_OK;
}
}  // namespace

namespace backup_test {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset()
{
    std::lock_guard<std::mutex> lock(mutex);
    storage.clear();
    handles.clear();
    next_handle = 1;
    commit_error = write_error = false;
    commit_count = fram_commit_count = memory_access_count = 0;
    power_lost = false;
    fram_bytes.fill(0xff);
    fram_present = true;
    fram_commit_error = false;
    guard_extension_timeout = false;
    recovery_policy_call_count = 0;
    recovery_policies.fill(HardwareRelayRecovery::Buffered);
    event_log.clear();
    now = 1'000'000;
    initialize_channels();
}

/** @brief Let the blocked writer unwind without changing either durable image after the cut. */
void cut_power()
{
    std::lock_guard<std::mutex> lock(mutex);
    power_lost = true;
}

/**
 * @brief Count all external-memory operations, including attempts while disconnected.
 * @return Number of attempted memory operations since the test reset.
 */
unsigned memory_accesses()
{
    std::lock_guard<std::mutex> lock(mutex);
    return memory_access_count;
}

/**
 * @brief Count successful NVS opens, including read-only access.
 * @return Number of handles allocated by the fake NVS backend.
 */
unsigned nvs_opens()
{
    std::lock_guard<std::mutex> lock(mutex);
    return next_handle - 1;
}

/** @brief Reset volatile I/O state without erasing persisted configuration. */
void reboot_hardware()
{
    std::lock_guard<std::mutex> lock(mutex);
    power_lost = false;
    initialize_channels();
}

/**
 * @brief Move the fixture clock forward to exercise timed transitions.
 * @param us Duration in microseconds.
 * @param sample Whether to update the simulated input samples.
 */
void advance(std::int64_t us, bool sample)
{
    std::lock_guard<std::mutex> lock(mutex);
    now += us;
    for (std::size_t i = 0; i < relays.size(); ++i) {
        if (pulse_ends[i] != 0 && now >= pulse_ends[i]) {
            pulse_ends[i] = 0;
            relays[i].value = relays[i].level = false;
            relays[i].updatedAtUs = now;
            event_log.push_back("relay:rly-0/" + std::to_string(i + 1) + ":off");
        }
    }
    if (sample)
        for (auto* group : {&relays, &inputs})
            for (auto& c : *group)
                if (c.valid)
                    c.updatedAtUs = now;
}

/**
 * @brief Supply an input level and its validity to the controller.
 * @param i Zero-based channel index.
 * @param value Logical input level to report.
 * @param valid Whether the simulated reading is trustworthy.
 */
void input(unsigned i, bool value, bool valid)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto& c = inputs.at(i);
    if (c.valid != valid)
        ++c.generation;
    c.valid = valid;
    c.value = c.level = value;
    c.updatedAtUs = now;
    c.error = valid ? ESP_OK : ESP_FAIL;
}

/**
 * @brief Set whether the hardware can confirm a relay state.
 * @param i Zero-based channel index.
 * @param valid Whether the simulated reading is trustworthy.
 */
void relay_valid(unsigned i, bool valid)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto& c = relays.at(i);
    if (c.valid != valid)
        ++c.generation;
    c.valid = valid;
    c.updatedAtUs = now;
    c.error = valid ? ESP_OK : ESP_FAIL;
}

/** @brief Inject a persistence failure when the controller commits state. */
void fail_commit()
{
    std::lock_guard<std::mutex> lock(mutex);
    commit_error = true;
}

/** @brief Inject a rejected relay write. */
void fail_write()
{
    std::lock_guard<std::mutex> lock(mutex);
    write_error = true;
}

/** @brief Damage persisted state to exercise recovery at startup. */
void corrupt_storage()
{
    std::lock_guard<std::mutex> lock(mutex);
    for (auto& ns : storage)
        for (auto& value : ns.second)
            value.second = {'b', 'a', 'd'};
}

/**
 * @brief Read the simulated repeating alarm independently of one-shot confirmations.
 * @return True while the controller requests a repeating alarm.
 */
bool buzzer_alarm()
{
    std::lock_guard<std::mutex> lock(mutex);
    return buzzer_alarm_requested;
}

/**
 * @brief Inspect the physical level of one simulated relay.
 * @param i Zero-based channel index.
 * @return Current level of the modeled relay.
 */
bool relay(unsigned i)
{
    std::lock_guard<std::mutex> lock(mutex);
    return relays.at(i).value;
}

/**
 * @brief Inspect the recovery policy assigned to a relay.
 * @param i Zero-based channel index.
 * @return Recovery policy applied to the simulated output.
 */
HardwareRelayRecovery recovery_policy(unsigned i)
{
    std::lock_guard<std::mutex> lock(mutex);
    return recovery_policies.at(i);
}

/**
 * @brief Count changes to relay recovery policy.
 * @return Number of recovery policy changes requested.
 */
unsigned recovery_policy_calls()
{
    std::lock_guard<std::mutex> lock(mutex);
    return recovery_policy_call_count;
}

/**
 * @brief Count storage commits observed by the controller fixture.
 * @return Number of recorded persistence operations.
 */
unsigned commits()
{
    std::lock_guard<std::mutex> lock(mutex);
    return commit_count + fram_commit_count;
}

/**
 * @brief Count writes committed to emulated NVS.
 * @return Number of commits to simulated NVS.
 */
unsigned nvs_commits()
{
    std::lock_guard<std::mutex> lock(mutex);
    return commit_count;
}

/**
 * @brief Count writes committed to simulated FRAM.
 * @return Number of commits to simulated FRAM.
 */
unsigned fram_commits()
{
    std::lock_guard<std::mutex> lock(mutex);
    return fram_commit_count;
}

/** @brief Inject a FRAM persistence error. */
void fail_fram_commit()
{
    std::lock_guard<std::mutex> lock(mutex);
    fram_commit_error = true;
}

/** @brief Time out the next read of the journal's guard-zone extension. */
void timeout_guard_extension()
{
    std::lock_guard<std::mutex> lock(mutex);
    guard_extension_timeout = true;
}

/**
 * @brief Attach or detach the simulated external memory.
 * @param value Sample or setting supplied to the fixture.
 */
void set_fram_present(bool value)
{
    std::lock_guard<std::mutex> lock(mutex);
    fram_present = value;
}

/** @brief Damage a stored FRAM record for integrity checks. */
void corrupt_fram()
{
    std::lock_guard<std::mutex> lock(mutex);
    fram_bytes.fill(0x55);
}

/** @brief Replace persistent FRAM contents with erased bytes. */
void erase_fram()
{
    std::lock_guard<std::mutex> lock(mutex);
    fram_bytes.fill(0xff);
}

/**
 * @brief Read the sequence of recorded platform events.
 * @return Events recorded in execution order.
 */
std::vector<std::string> events()
{
    std::lock_guard<std::mutex> lock(mutex);
    return event_log;
}

/**
 * @brief Select the simulated board identity for restore tests.
 * @param suffix Suffix identifying the simulated board.
 */
void set_mac_suffix(unsigned suffix)
{
    std::lock_guard<std::mutex> lock(mutex);
    mac_suffix = suffix;
}

/**
 * @brief Insert bytes into test storage without configuration validation.
 * @param ns Storage namespace containing the key.
 * @param key Name of the requested entry.
 * @param bytes Binary payload for this operation.
 */
void raw_put(const std::string& ns, const std::string& key, const std::vector<unsigned char>& bytes)
{
    std::lock_guard<std::mutex> lock(mutex);
    storage[ns][key] = bytes;
}

/**
 * @brief Read the exact stored bytes for migration checks.
 * @param ns Storage namespace containing the key.
 * @param key Name of the requested entry.
 * @return Raw bytes from the selected settings entry.
 */
std::vector<unsigned char> raw_get(const std::string& ns, const std::string& key)
{
    std::lock_guard<std::mutex> lock(mutex);
    return storage.at(ns).at(key);
}

/**
 * @brief Check the presence of a raw namespace entry.
 * @param ns Storage namespace containing the key.
 * @param key Name of the requested entry.
 * @return True if the selected entry exists in the underlying store.
 */
bool raw_has(const std::string& ns, const std::string& key)
{
    std::lock_guard<std::mutex> lock(mutex);
    return storage.count(ns) && storage.at(ns).count(key);
}

/** @brief Discard uncommitted changes to simulated storage. */
void clear_pending()
{
    std::lock_guard<std::mutex> lock(mutex);
    handles.clear();
}
}  // namespace backup_test

/**
 * @brief Supply the simulated device address for identity checks.
 * @param output Destination for the requested result.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t esp_read_mac(std::uint8_t* output, esp_mac_type_t)
{
    std::lock_guard<std::mutex> lock(mutex);
    const std::uint8_t mac[] = {0xaa,
                                0xbb,
                                0xcc,
                                static_cast<std::uint8_t>(mac_suffix >> 16),
                                static_cast<std::uint8_t>(mac_suffix >> 8),
                                static_cast<std::uint8_t>(mac_suffix)};
    std::memcpy(output, mac, 6);
    return ESP_OK;
}

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    std::lock_guard<std::mutex> lock(mutex);
    return now;
}

/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t*)
{
    return pdPASS;
}

/** @brief Simulate a FreeRTOS worker delay. */
void vTaskDelay(TickType_t)
{
}

/**
 * @brief Format an ESP error code for host diagnostics.
 * @param e ESP-IDF status to describe.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t e)
{
    return e == ESP_OK ? "ESP_OK" : "TEST_ERROR";
}

/**
 * @brief Return the observed relay state from the host board.
 * @param id Identifier of the selected device or channel.
 * @param c Simulated channel state.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_read_relay(std::string_view id, HardwareIoChannelState& c)
{
    return read_channel(id, c, true);
}

/**
 * @brief Read one simulated discrete input.
 * @param id Identifier of the selected device or channel.
 * @param c Simulated channel state.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_read_input(std::string_view id, HardwareIoChannelState& c)
{
    return read_channel(id, c, false);
}

/**
 * @brief Record each buzzer request alongside persistence and relay operations.
 * @param pattern Confirmation pattern requested by the controller.
 */
void hardware_io_beep(HardwareBuzzerPattern pattern)
{
    std::lock_guard<std::mutex> lock(mutex);
    event_log.push_back("beep:" + std::to_string(static_cast<unsigned>(pattern)));
}

/**
 * @brief Track the alarm requested by the security controller.
 * @param active Whether the local buzzer should repeat until disarmed.
 */
void hardware_io_set_buzzer_alarm(bool active)
{
    std::lock_guard<std::mutex> lock(mutex);
    buzzer_alarm_requested = active;
}

/**
 * @brief Record the requested relay policy for hardware recovery.
 * @param id Identifier of the selected device or channel.
 * @param policy Relay state to apply after hardware recovery.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_set_relay_recovery(std::string_view id, HardwareRelayRecovery policy)
{
    std::lock_guard<std::mutex> lock(mutex);
    const int i = index(id, true);
    if (i < 0)
        return ESP_ERR_NOT_FOUND;
    if (policy != HardwareRelayRecovery::Buffered && policy != HardwareRelayRecovery::Controller)
        return ESP_ERR_INVALID_ARG;
    ++recovery_policy_call_count;
    if (recovery_policies[i] != policy)
        event_log.push_back(
            std::string("policy:") + std::string(id)
            + (policy == HardwareRelayRecovery::Controller ? ":controller" : ":buffered"));
    recovery_policies[i] = policy;
    return ESP_OK;
}

/**
 * @brief Update the simulated relay subject to injected faults.
 * @param id Identifier of the selected device or channel.
 * @param on Requested output state.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_set_relay(std::string_view id, bool on)
{
    std::lock_guard<std::mutex> lock(mutex);
    const int i = index(id, true);
    if (i < 0)
        return ESP_ERR_NOT_FOUND;
    if (write_error) {
        write_error = false;
        return ESP_FAIL;
    }
    if (!relays[i].valid)
        return ESP_ERR_INVALID_STATE;
    event_log.push_back(std::string("relay:") + std::string(id) + (on ? ":on" : ":off"));
    if (!on)
        pulse_ends[i] = 0;
    relays[i].value = relays[i].level = on;
    relays[i].updatedAtUs = now;
    return ESP_OK;
}

/**
 * @brief Attempt a simulated relay update within its allowed deadline.
 * @param id Identifier of the selected device or channel.
 * @param on Requested output state.
 * @param deadlineUs Absolute deadline in microseconds.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_set_relay_until(std::string_view id, bool on, std::int64_t deadlineUs)
{
    if (esp_timer_get_time() >= deadlineUs)
        return ESP_ERR_TIMEOUT;
    return hardware_io_set_relay(id, on);
}

#include "../../stubs/guarded_relay.inc"

/**
 * @brief Simulate a bounded relay pulse.
 * @param id Identifier of the selected device or channel.
 * @param expiresAtUs Pulse expiration time in microseconds.
 * @param cutUs Cutoff time in microseconds.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_io_pulse_relay(std::string_view id, std::int64_t expiresAtUs, std::int64_t cutUs)
{
    {
        std::lock_guard<std::mutex> lock(mutex);
        const int i = index(id, true);
        if (i < 0)
            return ESP_ERR_NOT_FOUND;
        if (cutUs <= 0 || cutUs > 60'000'000)
            return ESP_ERR_INVALID_ARG;
        if (recovery_policies[i] != HardwareRelayRecovery::Controller || pulse_ends[i] != 0)
            return ESP_ERR_INVALID_STATE;
    }
    const auto result = hardware_io_set_relay_until(id, true, expiresAtUs);
    if (result != ESP_OK) {
        if (result != ESP_ERR_TIMEOUT)
            hardware_io_set_relay(id, false);
        return result;
    }
    std::lock_guard<std::mutex> lock(mutex);
    pulse_ends[index(id, true)] = now + cutUs;
    return ESP_OK;
}

/**
 * @brief Resolve a namespace and allocate a simulated NVS handle.
 * @param ns Storage namespace containing the key.
 * @param mode Requested namespace access mode.
 * @param out Buffer receiving the result.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_open(const char* ns, nvs_open_mode_t mode, nvs_handle_t* out)
{
    std::lock_guard<std::mutex> lock(mutex);
    if (mode == NVS_READONLY && !storage.count(ns))
        return ESP_ERR_NVS_NOT_FOUND;
    *out = next_handle++;
    handles.emplace(*out, Handle{ns, mode, {}, {}});
    return ESP_OK;
}

/**
 * @brief Read a binary setting or query the required buffer size.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param out Buffer receiving the result.
 * @param len Byte count for the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_blob(nvs_handle_t id, const char* key, void* out, std::size_t* len)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto h = handles.find(id);
    if (h == handles.end())
        return ESP_ERR_INVALID_ARG;
    auto ns = storage.find(h->second.ns);
    if (ns == storage.end() || !ns->second.count(key))
        return ESP_ERR_NVS_NOT_FOUND;
    const auto& b = ns->second.at(key);
    if (!out) {
        *len = b.size();
        return ESP_OK;
    }
    if (*len < b.size()) {
        *len = b.size();
        return ESP_ERR_NVS_INVALID_LENGTH;
    }
    std::memcpy(out, b.data(), b.size());
    *len = b.size();
    return ESP_OK;
}

/**
 * @brief Stage a binary setting on the selected handle.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param in Data supplied to the simulated device.
 * @param len Byte count for the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_blob(nvs_handle_t id, const char* key, const void* in, std::size_t len)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto h = handles.find(id);
    if (h == handles.end())
        return ESP_ERR_INVALID_ARG;
    const auto* p = static_cast<const unsigned char*>(in);
    h->second.pending[key] = Bytes(p, p + len);
    return ESP_OK;
}

/**
 * @brief Read a string or query its required size with the terminator.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param out Buffer receiving the result.
 * @param len Byte count for the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_get_str(nvs_handle_t id, const char* key, char* out, std::size_t* len)
{
    return nvs_get_blob(id, key, out, len);
}

/**
 * @brief Stage a NUL-terminated setting in the emulated namespace.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @param text Text to parse or send.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_set_str(nvs_handle_t id, const char* key, const char* text)
{
    return nvs_set_blob(id, key, text, std::strlen(text) + 1);
}

/**
 * @brief Remove a setting from the test namespace.
 * @param id Identifier of the selected device or channel.
 * @param key Name of the requested entry.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_erase_key(nvs_handle_t id, const char* key)
{
    std::lock_guard<std::mutex> lock(mutex);
    auto& h = handles.at(id);
    if (!storage.count(h.ns) || !storage.at(h.ns).count(key))
        return ESP_ERR_NVS_NOT_FOUND;
    h.erased.insert(key);
    return ESP_OK;
}

/**
 * @brief Apply staged writes subject to the configured failure mode.
 * @param id Identifier of the selected device or channel.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t nvs_commit(nvs_handle_t id)
{
    std::lock_guard<std::mutex> lock(mutex);
    if (power_lost)
        return ESP_FAIL;
    if (commit_error) {
        commit_error = false;
        return ESP_FAIL;
    }
    auto& h = handles.at(id);
    for (auto& pair : h.pending)
        storage[h.ns][pair.first] = pair.second;
    for (auto& key : h.erased)
        storage[h.ns].erase(key);
    h.pending.clear();
    h.erased.clear();
    ++commit_count;
    event_log.push_back("commit");
    return ESP_OK;
}

/**
 * @brief Release the simulated namespace handle.
 * @param id Identifier of the selected device or channel.
 */
void nvs_close(nvs_handle_t id)
{
    std::lock_guard<std::mutex> lock(mutex);
    handles.erase(id);
}

/**
 * @brief Read a range from the test state-memory image.
 * @param offset Starting position in the selected data.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t state_memory_read(std::uint16_t offset, std::uint8_t* data, std::size_t length)
{
    std::lock_guard<std::mutex> lock(mutex);
    ++memory_access_count;
    if (power_lost || !fram_present)
        return ESP_ERR_NOT_FOUND;
    if (!data || offset > fram_bytes.size() || length > fram_bytes.size() - offset)
        return ESP_ERR_INVALID_ARG;
    // The guard-zone mask and its CRC are read independently of the payload.
    if (guard_extension_timeout && length == sizeof(std::uint16_t) + sizeof(std::uint32_t)) {
        guard_extension_timeout = false;
        return ESP_ERR_TIMEOUT;
    }
    std::memcpy(data, fram_bytes.data() + offset, length);
    return ESP_OK;
}

/**
 * @brief Apply a write to the test state-memory image.
 * @param offset Starting position in the selected data.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t state_memory_write(std::uint16_t offset, const std::uint8_t* data, std::size_t length)
{
    std::lock_guard<std::mutex> lock(mutex);
    ++memory_access_count;
    if (power_lost || !fram_present)
        return ESP_ERR_NOT_FOUND;
    if (!data || offset > fram_bytes.size() || length > fram_bytes.size() - offset)
        return ESP_ERR_INVALID_ARG;
    const bool commit = offset % 256 == 248 && length == fram_commit_marker.size()
                        && std::memcmp(data, fram_commit_marker.data(), length) == 0;
    if (commit && fram_commit_error) {
        fram_commit_error = false;
        return ESP_FAIL;
    }
    std::memcpy(fram_bytes.data() + offset, data, length);
    if (commit) {
        ++fram_commit_count;
        event_log.push_back("commit");
    }
    return ESP_OK;
}
