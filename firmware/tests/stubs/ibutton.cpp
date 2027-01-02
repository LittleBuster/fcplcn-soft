/**
 * @file ibutton.cpp
 * @brief Simulated iButton presence, release and enrollment scans.
 */
// Cached iButton boundary only. Production CRC/RMT/touch timing has its own sensor suite.
#include "ibutton_fake.h"

#include <algorithm>
#include <atomic>
#include <mutex>

#include "esp_timer.h"
#include "hardware/board_profile.h"
#include "platform/checksum.h"

namespace {
std::mutex mutex;
std::atomic<void (*)()> next_read_hook{nullptr};
std::string port;
IbuttonReading current;
IbuttonScanSnapshot discovery;
bool physical_present = false;
bool auto_fresh = true;
bool ready = true;
unsigned scans = 0;

/**
 * @brief Read elapsed time from the simulated monotonic clock.
 * @return Current fixture time in milliseconds.
 */
std::int64_t now_ms()
{
    return esp_timer_get_time() / 1000;
}

/**
 * @brief Check whether the board exposes the requested key reader.
 * @param id Identifier of the selected device or channel.
 * @return True if the selected port exists on the fixture board.
 */
bool known_port(std::string_view id)
{
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.sensorPortCount; ++i)
        if (id == board.sensorPorts[i].name)
            return true;
    return false;
}
}  // namespace

namespace ibutton_fake {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset()
{
    std::lock_guard<std::mutex> lock(mutex);
    next_read_hook = nullptr;
    port.clear();
    current = {};
    current.available = true;
    current.updatedAtMs = now_ms();
    discovery = {};
    physical_present = false;
    auto_fresh = ready = true;
    scans = 0;
}

/**
 * @brief Run a fixture callback before the next simulated reader snapshot.
 * @param hook One-shot callback, or nullptr to cancel a pending callback.
 */
void on_next_read(void (*hook)())
{
    next_read_hook = hook;
}

/**
 * @brief Present a known key to the simulated reader.
 * @param address ROM identifier of the presented iButton.
 */
void key(std::string_view address)
{
    std::lock_guard<std::mutex> lock(mutex);
    std::array<std::uint8_t, 8> bytes{};
    if (!ibutton_parse_address(address, bytes)) {
        current.available = false;
        current.error = "Invalid test iButton ROM";
        ready = false;
        return;
    }
    std::string canonical(address);
    std::transform(canonical.begin(), canonical.end(), canonical.begin(), [](char c) {
        return c >= 'A' && c <= 'F' ? static_cast<char>(c - 'A' + 'a') : c;
    });
    const auto startedMs = current.present && !physical_present ? current.updatedAtMs : now_ms();
    current.available = true;
    current.error.clear();
    current.present = true;
    current.addresses = {canonical};
    current.updatedAtMs = now_ms();
    if (!physical_present && ready) {
        ++current.eventSequence;
        current.eventAddress = canonical;
        current.eventStartedAtMs = startedMs;
        current.eventAtMs = now_ms();
    }
    physical_present = true;
    ready = false;
    auto_fresh = true;
}

/**
 * @brief Present an unconfirmed key before debounce completes.
 * @param address ROM address to present during iButton enrollment.
 */
void candidate(std::string_view address)
{
    std::lock_guard<std::mutex> lock(mutex);
    std::array<std::uint8_t, 8> bytes{};
    if (!ibutton_parse_address(address, bytes))
        return;
    current.available = true;
    current.present = true;
    current.addresses = {std::string(address)};
    current.updatedAtMs = now_ms();
    current.error.clear();
    physical_present = false;
    ready = auto_fresh = true;
}

/** @brief Simulate removing a key from the reader. */
void release()
{
    std::lock_guard<std::mutex> lock(mutex);
    physical_present = false;
    current.available = true;
    current.present = false;
    current.addresses.clear();
    current.error.clear();
    current.updatedAtMs = now_ms();
    ready = auto_fresh = true;
}

/**
 * @brief Inject a failure into the simulated device.
 * @param error Failure code returned or injected by the fixture.
 */
void fail(std::string_view error)
{
    std::lock_guard<std::mutex> lock(mutex);
    current.available = false;
    current.error = error;
    current.updatedAtMs = now_ms();
    ready = false;
    auto_fresh = true;
}

/**
 * @brief Supply the next sensor sample to the controller under test.
 * @param value Sample to make available to the controller.
 */
void reading(const IbuttonReading& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    current = value;
    physical_present = value.present;
    ready = !value.present;
    auto_fresh = false;
}

/**
 * @brief Supply a discovery response for the test bus.
 * @param addresses Simulated device addresses returned by discovery.
 */
void scan(const std::vector<std::string>& addresses)
{
    std::lock_guard<std::mutex> lock(mutex);
    discovery = {};
    discovery.complete = true;
    discovery.addresses = addresses;
    discovery.updatedAtMs = now_ms();
}

/**
 * @brief Supply a discovery response for the test bus.
 * @param value Discovery result returned by the fake driver.
 */
void scan(const IbuttonScanSnapshot& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    discovery = value;
}

/**
 * @brief Inspect the iButton port assigned by the controller.
 * @return Configured reader port.
 */
std::string configured()
{
    std::lock_guard<std::mutex> lock(mutex);
    return port;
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
}  // namespace ibutton_fake

/**
 * @brief Initialize the host reader state.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t ibutton_init()
{
    return ESP_OK;
}

/**
 * @brief Capture the selected reader port for test assertions.
 * @param requested Requested sensor or port selection.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t ibutton_configure(std::string_view requested)
{
    if (!requested.empty() && !known_port(requested))
        return ESP_ERR_NOT_FOUND;
    std::lock_guard<std::mutex> lock(mutex);
    if (port == requested)
        return ESP_OK;
    port = requested;
    ++current.generation;
    current.available = true;
    current.present = physical_present;
    current.updatedAtMs = now_ms();
    current.eventAddress.clear();
    current.eventStartedAtMs = -1;
    current.eventAtMs = -1;
    current.error.clear();
    ready = !physical_present;
    return ESP_OK;
}

/**
 * @brief Return the latest simulated touch state.
 * @return Reader state and the last observed key.
 */
IbuttonReading ibutton_read()
{
    if (auto hook = next_read_hook.exchange(nullptr))
        hook();
    std::lock_guard<std::mutex> lock(mutex);
    auto result = current;
    result.waitingForRelease = !ready;
    if (auto_fresh)
        result.updatedAtMs = now_ms();
    if (port.empty()) {
        result.available = false;
        result.error = "iButton reader not assigned";
    } else if (result.updatedAtMs < 0 || now_ms() < result.updatedAtMs
               || now_ms() - result.updatedAtMs > 1500) {
        result.available = false;
        result.error = "Stale iButton reader";
    }
    return result;
}

/**
 * @brief Record a key enrollment scan request.
 * @param requested Requested sensor or port selection.
 * @param snapshot Snapshot receiving the requested data.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t ibutton_request_scan(std::string_view requested, bool, IbuttonScanSnapshot& snapshot)
{
    if (!known_port(requested))
        return ESP_ERR_NOT_FOUND;
    std::lock_guard<std::mutex> lock(mutex);
    ++scans;
    snapshot = discovery;
    if (!snapshot.complete && !snapshot.busy) {
        snapshot.complete = true;
        snapshot.updatedAtMs = now_ms();
    }
    return ESP_OK;
}

/**
 * @brief Convert a textual key ROM into its binary representation.
 * @param text Textual iButton ROM identifier.
 * @param bytes Buffer for the eight decoded ROM bytes.
 * @return True if the address has been decoded successfully.
 */
bool ibutton_parse_address(std::string_view text, std::array<std::uint8_t, 8>& bytes)
{
    if (text.size() != 16)
        return false;
    std::array<std::uint8_t, 8> parsed{};
    for (std::size_t i = 0; i < text.size(); ++i) {
        const char c = text[i];
        const int nibble = c >= '0' && c <= '9'   ? c - '0'
                           : c >= 'a' && c <= 'f' ? c - 'a' + 10
                           : c >= 'A' && c <= 'F' ? c - 'A' + 10
                                                  : -1;
        if (nibble < 0)
            return false;
        parsed[i / 2] = static_cast<std::uint8_t>((parsed[i / 2] << 4) | nibble);
    }
    if (parsed[0] != 1 || fcplcn::util::crc8_dallas(parsed.data(), parsed.size()) != 0)
        return false;
    bytes = parsed;
    return true;
}

/**
 * @brief Keep the host reader idle until the fixture supplies a sample.
 * @return False because the fixture has no background worker.
 */
bool ibutton_worker_step()
{
    return false;
}

/** @brief Cancel outstanding enrollment requests. */
void ibutton_cancel_scans()
{
    std::lock_guard<std::mutex> lock(mutex);
    discovery = {};
}

/** @brief Block repeated acceptance of the same continuous touch. */
void ibutton_require_release()
{
    std::lock_guard<std::mutex> lock(mutex);
    ++current.generation;
    current.eventAddress.clear();
    current.eventStartedAtMs = -1;
    current.eventAtMs = -1;
    ready = false;
}
