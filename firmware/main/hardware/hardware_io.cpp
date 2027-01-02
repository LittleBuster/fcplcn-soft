/**
 * @file hardware_io.cpp
 * @brief Verified expander I/O, bounded repair and profile GPIO/I2C services.
 * @details Desired recovery intent is distinct from the confirmed output latch
 * and GPIO readback. Responsive readback drift is repaired once immediately;
 * absent/failing devices retry independently on a bounded cadence. Controller
 * ownership revokes ON before any fault repair, while Buffered outputs retain
 * their last confirmed RAM intent. No owner callback runs under the I/O mutex.
 */
#include "hardware_io.h"
#include "operation_context.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <memory>
#include <mutex>
#include <optional>
#include <type_traits>
#include <vector>

#include "analog_inputs.h"
#include "board_profile.h"
#include "ch32v003.h"
#include "microsd_monitor.h"
#ifdef ESP_PLATFORM
#include "can_bus.h"
#include "gt911.h"
#include "imu.h"
#include "st7701.h"
#endif
#include "runtime_supervisor.h"
#include "plc_log.h"
#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
using fcplcn::log::Level;
using fcplcn::log::write;
constexpr int kTransactionTimeoutMs = 20;
// Sample momentary buttons every 20 ms; the worker itself wakes every 10 ms.
constexpr std::int64_t kSampleIntervalUs = 20'000;
constexpr std::int64_t kRecoveryIntervalUs = 1'000'000;
constexpr int kEarlyBusAttempts = 3;
constexpr int kEarlyBusRetryMs = 20;
constexpr std::int64_t kFreshnessUs = 300'000;
constexpr std::int64_t kMaximumRelayPulseUs = 60'000'000;
constexpr std::int64_t kScanLimitUs = 15'000'000;
constexpr std::size_t kMaxTransfer = 128;
constexpr std::size_t kMaxMemoryTransfer = 32;
constexpr std::uint8_t kFirstScanAddress = 0x08;
constexpr std::uint8_t kLastScanAddress = 0x77;
// MCP23017 DS20001952E, BANK=0 sequential register map.
constexpr std::uint8_t kIodir = 0x00;
constexpr std::uint8_t kIpol = 0x02;
constexpr std::uint8_t kGpinten = 0x04;
constexpr std::uint8_t kDefval = 0x06;
constexpr std::uint8_t kIntcon = 0x08;
constexpr std::uint8_t kIocon = 0x0a;
constexpr std::uint8_t kGppu = 0x0c;
constexpr std::uint8_t kGpio = 0x12;
constexpr std::uint8_t kOlat = 0x14;

struct BusState {
    const BoardI2cBus* profile = nullptr;
    i2c_master_bus_handle_t handle = nullptr;
    std::array<i2c_master_dev_handle_t, 128> devices{};
    bool ready = false;
    bool scanning = false;
    std::uint8_t nextAddress = kFirstScanAddress;
    std::int64_t deadlineUs = 0;
    std::int64_t lastInitAttemptUs = -1;
    std::int64_t updatedUs = -1;
    esp_err_t error = ESP_ERR_INVALID_STATE;
    std::vector<std::uint8_t> addresses;
};

/**
 * @brief Independent expander cache, recovery intent and uncertainty epoch.
 * @details desired is the last accepted RAM target, latch is the confirmed relay image and
 * gpio is readback. Invalid reads never replace desired. controllerMask identifies
 * outputs whose ON must be revoked before repair; safeOff handles profile polarity.
 */
struct ExpanderState {
    const BoardIoExpander* profile = nullptr;
    bool valid = false;
    std::uint16_t latch = 0;
    std::uint16_t desired = 0;
    std::uint16_t safeOff = 0;
    std::uint16_t controllerMask = 0;
    std::array<std::int64_t, 16> pulseEndsUs{};
    std::array<std::uint32_t, 16> transitions{};
    std::uint16_t gpio = 0;
    std::int64_t updatedUs = -1;
    std::int64_t lastAttemptUs = -1;
    esp_err_t error = ESP_ERR_INVALID_STATE;
    std::uint32_t generation = 0;
    bool repairNow = false;
};

struct GpioState {
    bool ready = false;
    bool on = false;
    esp_err_t error = ESP_ERR_INVALID_STATE;
};

enum class ExpanderRead {
    Poll,
    BeforeWrite,
    AfterWrite,
};

std::mutex state_mutex;
bool initialized = false;
bool i2c_initialized = false;
bool reset_ready = false;
esp_err_t worker_error = ESP_OK;
std::vector<BusState> buses;
std::vector<ExpanderState> expanders;
std::vector<GpioState> leds;
std::vector<GpioState> sensors;
std::atomic<HardwareBuzzerPattern> requested_pattern{HardwareBuzzerPattern::None};
std::atomic<bool> buzzer_alarm{false};
std::size_t scan_bus = 0;

using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Find the initialized bus state corresponding to a profile bus name.
 * @param[in] id Borrowed semantic I2C bus identifier.
 * @return Borrowed bus entry, or nullptr when no profile bus matches.
 * @pre Hold state_mutex when bus state may be accessed concurrently.
 */
BusState* find_bus(std::string_view id)
{
    if (id == kPeripheralI2cBusId)
        id = board_profile_active().peripheralI2cBusId;
    for (auto& bus : buses)
        if (id == bus.profile->id)
            return &bus;
    return nullptr;
}

/**
 * @brief Identify ports that can only be written by confirmed relay commands.
 * @param bus Resolved physical bus, with state_mutex held.
 * @param address Target seven-bit address on this bus.
 * @return True for a PCF8575 owned by the active board's relay driver.
 */
bool is_managed_pcf8575(const BusState& bus, std::uint8_t address)
{
    const std::string_view bus_id = bus.profile->id;
    for (const auto& expander : expanders) {
        const auto& profile = *expander.profile;
        if (profile.kind == BoardIoExpanderKind::Pcf8575 && profile.address == address
            && bus_id == profile.i2cBusId) {
            return true;
        }
    }
    return false;
}

/**
 * @brief Check address, buffer and register-window bounds before an I2C transfer.
 * @param[in] address Seven-bit nonreserved slave address.
 * @param[in] reg Starting register within the one-byte register space.
 * @param[in] data Borrowed buffer address; this check never dereferences it.
 * @param[in] length Requested byte count, limited to kMaxTransfer.
 * @return True for a nonnull, nonempty transfer that cannot wrap the register index.
 */
bool valid_transfer(std::uint8_t address, std::uint8_t reg, const void* data, std::size_t length)
{
    return address >= kFirstScanAddress && address <= kLastScanAddress && data != nullptr
           && length != 0 && length <= kMaxTransfer && length <= 256U - reg;
}

/**
 * @brief Reject malformed or wrapping 16-bit memory transactions before touching the bus.
 * @param address Seven-bit nonreserved slave address.
 * @param offset First memory byte address.
 * @param data Borrowed buffer address; not dereferenced during validation.
 * @param length Requested byte count, limited to kMaxMemoryTransfer.
 * @return True for a nonempty bounded transfer within the 16-bit address space.
 */
bool valid_memory_transfer(std::uint8_t address,
                           std::uint16_t offset,
                           const void* data,
                           std::size_t length)
{
    return address >= kFirstScanAddress && address <= kLastScanAddress && data != nullptr
           && length != 0 && length <= kMaxMemoryTransfer && length <= 65536U - offset;
}

/**
 * @brief Reuse or lazily register a device handle on a ready profile I2C bus.
 * @param[in,out] bus Bus state whose per-address handle cache may be extended.
 * @param[in] address Validated seven-bit address and cache index.
 * @param[out] device Borrowed cached/new handle on success.
 * @return ESP_OK, INVALID_STATE for an unavailable bus, or an IDF allocation/configuration error.
 * @pre Hold state_mutex; address must index the 128-entry device cache.
 */
esp_err_t device_for(BusState& bus, std::uint8_t address, i2c_master_dev_handle_t& device)
{
    if (!bus.ready || bus.handle == nullptr)
        return ESP_ERR_INVALID_STATE;
    device = bus.devices[address];
    if (device != nullptr)
        return ESP_OK;
    i2c_device_config_t config{};
    config.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    config.device_address = address;
    config.scl_speed_hz = bus.profile->initialClockHz != 0 ? bus.profile->initialClockHz : 100000;
    const esp_err_t error = i2c_master_bus_add_device(bus.handle, &config, &device);
    if (error == ESP_OK)
        bus.devices[address] = device;
    return error;
}

/**
 * @brief Receive raw bytes with state_mutex held.
 * @param bus Resolved profile bus.
 * @param address Validated seven-bit slave address.
 * @param[out] data Destination of at least length bytes.
 * @param length Validated byte count.
 * @return ESP_OK or the device registration/transfer error.
 */
esp_err_t
receive_locked(BusState& bus, std::uint8_t address, std::uint8_t* data, std::size_t length)
{
    i2c_master_dev_handle_t device = nullptr;
    const auto error = device_for(bus, address, device);
    if (error != ESP_OK)
        return error;
    return i2c_master_receive(device, data, length, kTransactionTimeoutMs);
}

/**
 * @brief Transmit raw bytes with state_mutex held.
 * @param bus Resolved profile bus.
 * @param address Validated seven-bit slave address.
 * @param data Borrowed source of at least length bytes.
 * @param length Validated byte count.
 * @return ESP_OK or the device registration/transfer error.
 */
esp_err_t
transmit_locked(BusState& bus, std::uint8_t address, const std::uint8_t* data, std::size_t length)
{
    i2c_master_dev_handle_t device = nullptr;
    const auto error = device_for(bus, address, device);
    if (error != ESP_OK)
        return error;
    return i2c_master_transmit(device, data, length, kTransactionTimeoutMs);
}

/**
 * @brief Perform one bounded combined register-address write and I2C read.
 * @param[in,out] bus Ready bus and its lazily populated device cache.
 * @param[in] address Validated seven-bit slave address.
 * @param[in] reg First register to read.
 * @param[out] data Borrowed writable buffer of at least length bytes.
 * @param[in] length Validated byte count.
 * @return ESP_OK or the device-registration/transaction error.
 * @pre Hold state_mutex and validate transfer bounds before calling.
 */
esp_err_t read_locked(
    BusState& bus, std::uint8_t address, std::uint8_t reg, std::uint8_t* data, std::size_t length)
{
    i2c_master_dev_handle_t device = nullptr;
    const esp_err_t error = device_for(bus, address, device);
    if (error != ESP_OK)
        return error;
    return i2c_master_transmit_receive(device, &reg, 1, data, length, kTransactionTimeoutMs);
}

/**
 * @brief Prefix a bounded payload with its register address and transmit it.
 * @param[in,out] bus Ready bus and its device-handle cache.
 * @param[in] address Validated seven-bit slave address.
 * @param[in] reg First register to write.
 * @param[in] data Borrowed readable payload of at least length bytes.
 * @param[in] length Validated byte count no larger than kMaxTransfer.
 * @return ESP_OK or the device-registration/transaction error.
 * @pre Hold state_mutex and validate transfer bounds before calling.
 */
esp_err_t write_locked(BusState& bus,
                       std::uint8_t address,
                       std::uint8_t reg,
                       const std::uint8_t* data,
                       std::size_t length)
{
    std::array<std::uint8_t, kMaxTransfer + 1> bytes{};
    bytes[0] = reg;
    for (std::size_t i = 0; i < length; ++i)
        bytes[i + 1] = data[i];
    return transmit_locked(bus, address, bytes.data(), length + 1);
}

/**
 * @brief Write a little-endian MCP23017 register pair in BANK=0 sequential mode.
 * @param[in,out] bus Serialized profile bus and handle cache.
 * @param[in] address Expander slave address.
 * @param[in] reg Low-byte register address followed by its high-byte register.
 * @param[in] word Complete A/B register value.
 * @return ESP_OK or the bounded I2C transaction error.
 * @pre Hold state_mutex; BANK/SEQOP normalization has already been verified.
 */
esp_err_t write_word(BusState& bus, std::uint8_t address, std::uint8_t reg, std::uint16_t word)
{
    const std::uint8_t bytes[] = {static_cast<std::uint8_t>(word),
                                  static_cast<std::uint8_t>(word >> 8)};
    return write_locked(bus, address, reg, bytes, sizeof(bytes));
}

/**
 * @brief Write the relay image using the active expander's protocol.
 * @param bus Resolved profile bus, with state_mutex held.
 * @param profile Immutable expander descriptor.
 * @param latch Requested electrical output levels.
 * @return ESP_OK or the device registration/transfer error.
 */
esp_err_t write_expander_latch(BusState& bus, const BoardIoExpander& profile, std::uint16_t latch)
{
    if (profile.kind == BoardIoExpanderKind::Mcp23017)
        return write_word(bus, profile.address, kOlat, latch);
    // The PCF8575 has no direction register. Writing 1 releases an input, so
    // write all non-relay bits HIGH regardless of their observed pin levels.
    const auto port = static_cast<std::uint16_t>(latch | ~profile.relayMask);
    const std::uint8_t bytes[] = {static_cast<std::uint8_t>(port),
                                  static_cast<std::uint8_t>(port >> 8)};
    return transmit_locked(bus, profile.address, bytes, sizeof(bytes));
}

/**
 * @brief Decode one little-endian A/B pair from the MCP23017 register image.
 * @param[in] bytes Complete sequential BANK=0 image through OLATB.
 * @param[in] reg Low-byte offset; reg + 1 must be inside bytes.
 * @return Combined sixteen-bit register value.
 */
std::uint16_t word_at(const std::array<std::uint8_t, 22>& bytes, std::uint8_t reg)
{
    return static_cast<std::uint16_t>(bytes[reg]
                                      | (static_cast<std::uint16_t>(bytes[reg + 1]) << 8));
}

/**
 * @brief Derive the electrical relay-OFF latch from the active board polarity map.
 * @param[in] expander_index Index of the expander in the active profile.
 * @return Bitmask with active-low relay bits HIGH and all other bits LOW.
 * @note Pure profile lookup; it neither changes RAM intent nor writes hardware.
 */
std::uint16_t off_latch(std::size_t expander_index)
{
    const auto& board = board_profile_active();
    std::uint16_t off = 0;
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto& relay = board.relays[i];
        if (relay.expanderIndex == expander_index && !relay.activeHigh && relay.pin < 16) {
            off |= static_cast<std::uint16_t>(1U << relay.pin);
        }
    }
    return off;
}

/**
 * @brief Mark observations unknown and revoke protected ON intent before any repair.
 * @param[in,out] expander Observation, recovery target and uncertainty generation to invalidate.
 * @param[in] error Transport/verification/freshness error retained for diagnostics.
 * @pre Hold state_mutex.
 * @details This operation is RAM-only. Static Buffered intent survives; Controller
 * bits become profile OFF even when a later I2C write cannot yet reach the chip.
 * Epoch changes make a transparent repair visible to input/button consumers.
 */
void invalidate(ExpanderState& expander, esp_err_t error)
{
    if (expander.profile && (expander.valid || expander.error != error))
        write(Level::Warning,
              "io",
              "Расширитель %s (0x%02x): %s",
              expander.profile->reference,
              static_cast<unsigned>(expander.profile->address),
              esp_err_to_name(error));
    if (expander.valid)
        ++expander.generation;
    expander.desired = static_cast<std::uint16_t>((expander.desired & ~expander.controllerMask)
                                                  | (expander.safeOff & expander.controllerMask));
    expander.repairNow |=
        std::any_of(expander.pulseEndsUs.begin(), expander.pulseEndsUs.end(), [](auto end) {
            return end != 0;
        });
    expander.pulseEndsUs.fill(0);
    expander.valid = false;
    expander.error = error;
    expander.lastAttemptUs = esp_timer_get_time();
}

/**
 * @brief Invalidate stale or time-inconsistent observations and request immediate repair.
 * @param[in,out] expander Cached observation and protected recovery intent.
 * @param[in] now Current monotonic ESP timer value in microseconds.
 * @pre Hold state_mutex. Invalidating also revokes Controller-owned ON intent.
 */
void expire_cached(ExpanderState& expander, std::int64_t now)
{
    if (expander.valid
        && (expander.updatedUs < 0 || now < expander.updatedUs
            || now - expander.updatedUs > kFreshnessUs)) {
        invalidate(expander, ESP_ERR_TIMEOUT);
        expander.repairNow = true;
    }
}

/**
 * @brief Verify the MCP23017 register image and extract the current pin levels.
 * @param bus Resolved profile bus, with state_mutex held.
 * @param profile Immutable expander descriptor.
 * @param expected_latch Accepted relay latch image.
 * @param[out] gpio Electrical pin levels extracted from the register image.
 * @return ESP_OK or an I2C/verification error.
 * @details GPIO alone cannot prove the profile survived a MCP reset. A complete,
 * consistent BANK=0 register image is required before publishing fresh inputs.
 */
esp_err_t read_mcp23017(BusState& bus,
                        const BoardIoExpander& profile,
                        std::uint16_t expected_latch,
                        std::uint16_t& gpio)
{
    std::array<std::uint8_t, 22> bytes{};
    const auto error = read_locked(bus, profile.address, 0, bytes.data(), bytes.size());
    if (error != ESP_OK)
        return error;
    const auto expected_direction = static_cast<std::uint16_t>(~profile.relayMask);
    if (word_at(bytes, kIodir) != expected_direction || word_at(bytes, kIpol) != 0
        || word_at(bytes, kGpinten) != 0 || word_at(bytes, kDefval) != 0
        || word_at(bytes, kIntcon) != 0 || bytes[kIocon] != 0 || bytes[kIocon + 1] != 0
        || word_at(bytes, kGppu) != profile.inputPullupMask
        || word_at(bytes, kOlat) != expected_latch) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    gpio = word_at(bytes, kGpio);
    return ESP_OK;
}

/**
 * @brief Read the two PCF8575 port bytes in low-to-high order.
 * @param bus Resolved profile bus, with state_mutex held.
 * @param address Validated seven-bit slave address.
 * @param[out] gpio Electrical pin levels, changed only on success.
 * @return ESP_OK or the device registration/transfer error.
 */
esp_err_t read_pcf8575(BusState& bus, std::uint8_t address, std::uint16_t& gpio)
{
    std::uint8_t bytes[2]{};
    const auto error = receive_locked(bus, address, bytes, sizeof(bytes));
    if (error == ESP_OK)
        gpio = static_cast<std::uint16_t>(bytes[0] | (static_cast<std::uint16_t>(bytes[1]) << 8));
    return error;
}

/**
 * @brief Update the cache only when actual output levels match the accepted image.
 * @param expander Profile binding and confirmed state to update on success.
 * @param expected_latch Previously accepted OFF/desired latch.
 * @param reason Select polling, command preflight or verification of a full write.
 * @return ESP_OK or an I2C/state/verification error.
 * @pre Hold state_mutex.
 * @details The expected latch comes from RAM intent and is never learned from
 * the chip. For PCF8575, LOW on an input during polling requires a write to
 * release the pin before accepting the observation. Command preflight checks
 * outputs only. The ensuing full write already releases every input.
 */
esp_err_t read_expander(ExpanderState& expander, std::uint16_t expected_latch, ExpanderRead reason)
{
    const auto& profile = *expander.profile;
    auto* bus = find_bus(profile.i2cBusId);
    if (bus == nullptr)
        return ESP_ERR_INVALID_STATE;
    const bool pcf = profile.kind == BoardIoExpanderKind::Pcf8575;
    std::uint16_t gpio = 0;
    auto error = pcf ? read_pcf8575(*bus, profile.address, gpio)
                     : read_mcp23017(*bus, profile, expected_latch, gpio);
    if (error != ESP_OK)
        return error;
    const auto outputs_match = [&](std::uint16_t levels) {
        return ((levels ^ expected_latch) & profile.relayMask) == 0;
    };
    if (!outputs_match(gpio))
        return ESP_ERR_INVALID_RESPONSE;
    if (pcf && reason == ExpanderRead::BeforeWrite)
        return ESP_OK;
    if (pcf && reason == ExpanderRead::Poll && (gpio & profile.inputMask) != profile.inputMask) {
        // A PCF8575 read cannot distinguish a real LOW from a corrupted input
        // latch. Release the inputs with the relay image we just verified.
        const auto now = esp_timer_get_time();
        if (std::any_of(expander.pulseEndsUs.begin(), expander.pulseEndsUs.end(), [now](auto end) {
                return end != 0 && now >= end;
            }))
            return ESP_ERR_INVALID_RESPONSE;
        const auto initial = gpio;
        if ((error = write_expander_latch(*bus, profile, expected_latch)) != ESP_OK
            || (error = read_pcf8575(*bus, profile.address, gpio)) != ESP_OK)
            return error;
        // HIGH -> untrusted LOW -> HIGH is an uncertain observation. Repair
        // through the normal OFF-first path and notify input edge detectors.
        const auto uncertain = expander.gpio & ~initial & gpio & profile.inputMask;
        if (!outputs_match(gpio) || uncertain != 0)
            return ESP_ERR_INVALID_RESPONSE;
    }
    if (!expander.valid)
        ++expander.generation;
    // A read made for a relay on the same bank may replace the cached sample
    // before the controller task runs. Count only verified digital input edges.
    const auto changed = (expander.gpio ^ gpio) & profile.inputMask;
    if (changed)
        for (std::size_t pin = 0; pin < expander.transitions.size(); ++pin)
            if (changed & (1u << pin))
                ++expander.transitions[pin];
    expander.gpio = gpio;
    expander.latch = expected_latch;
    expander.valid = true;
    expander.error = ESP_OK;
    expander.updatedUs = esp_timer_get_time();
    return ESP_OK;
}

/**
 * @brief Normalize the MCP23017 register layout and install the OFF profile.
 * @param bus Resolved profile bus.
 * @param profile Immutable expander descriptor.
 * @param off Electrical relay-OFF latch image.
 * @return ESP_OK or an I2C/verification error.
 * @pre Hold state_mutex; a fitted shared reset has been successfully released.
 * @details OLAT is OFF before output direction is restored. No temporary
 * all-input IODIR stage is used because the board uses GPA7/GPB7.
 */
esp_err_t configure_mcp23017(BusState& bus, const BoardIoExpander& profile, std::uint16_t off)
{
    const auto address = profile.address;
    // Address 0x05 is IOCON in BANK=1 or GPINTENB in BANK=0. Writing zero
    // safely establishes BANK=0 even after unexpected register corruption.
    const std::uint8_t zero = 0;
    esp_err_t error = write_locked(bus, address, 0x05, &zero, 1);
    if (error != ESP_OK)
        return error;
    if ((error = write_locked(bus, address, kIocon, &zero, 1)) != ESP_OK)
        return error;
    // Single-byte probes do not depend on SEQOP. At BANK=1, address 0x05 is
    // IOCON and cannot read zero while BANK remains set; 0x0A alone is OLATA.
    for (const auto reg : {std::uint8_t{0x05}, kIocon, std::uint8_t{kIocon + 1}}) {
        std::uint8_t value = 0xff;
        if ((error = read_locked(bus, address, reg, &value, 1)) != ESP_OK)
            return error;
        if (value != 0)
            return ESP_ERR_INVALID_RESPONSE;
    }
    // Keep relay latches OFF before enabling any output direction.
    if ((error = write_word(bus, address, kOlat, off)) != ESP_OK)
        return error;
    if ((error = write_word(bus, address, kIpol, 0)) != ESP_OK)
        return error;
    if ((error = write_word(bus, address, kGpinten, 0)) != ESP_OK)
        return error;
    if ((error = write_word(bus, address, kDefval, 0)) != ESP_OK)
        return error;
    if ((error = write_word(bus, address, kIntcon, 0)) != ESP_OK)
        return error;
    // Modern TLP2363 inputs use external pull-ups; legacy open collectors require
    // the profile's internal pull-ups. Neither policy may enable pulls on relays.
    if ((error = write_word(bus, address, kGppu, profile.inputPullupMask)) != ESP_OK)
        return error;
    if ((error = write_word(bus, address, kIodir, static_cast<std::uint16_t>(~profile.relayMask)))
        != ESP_OK)
        return error;
    return ESP_OK;
}

/**
 * @brief Confirm a safe OFF image before restoring permitted buffered intent.
 * @param index Valid entry index in the initialized expanders vector.
 * @return ESP_OK after readback, or an I2C/state/verification error.
 * @pre Hold state_mutex; a fitted shared reset has been successfully released.
 * @details Controller-owned ON intent was revoked before recovery started.
 */
esp_err_t initialize_expander(std::size_t index)
{
    auto& expander = expanders[index];
    if (expander.valid)
        invalidate(expander, ESP_ERR_INVALID_STATE);
    if (!reset_ready)
        return ESP_ERR_INVALID_STATE;
    const auto& profile = *expander.profile;
    if ((profile.inputPullupMask & ~profile.inputMask) != 0
        || (profile.inputMask & profile.relayMask) != 0)
        return ESP_ERR_INVALID_ARG;
    auto* bus = find_bus(profile.i2cBusId);
    if (bus == nullptr)
        return ESP_ERR_INVALID_STATE;
    const auto off = expander.safeOff;
    auto error = profile.kind == BoardIoExpanderKind::Pcf8575
                     ? write_expander_latch(*bus, profile, off)
                     : configure_mcp23017(*bus, profile, off);
    if (error != ESP_OK)
        return error;
    if ((error = read_expander(expander, off, ExpanderRead::AfterWrite)) != ESP_OK)
        return error;
    if (expander.desired == off)
        return ESP_OK;
    if ((error = write_expander_latch(*bus, profile, expander.desired)) != ESP_OK)
        return error;
    return read_expander(expander, expander.desired, ExpanderRead::AfterWrite);
}

/**
 * @brief Preload a safe output level before enabling the requested GPIO direction.
 * @param[in] gpio ESP GPIO number in the supported bitmask range.
 * @param[in] mode Required input/output/open-drain mode.
 * @param[in] high Initial electrical level, written before the direction changes.
 * @return ESP_OK, INVALID_ARG for an invalid number, or a GPIO driver error.
 * @note Internal pulls and GPIO interrupts are disabled.
 */
esp_err_t configure_gpio(int gpio, gpio_mode_t mode, bool high)
{
    if (gpio < 0 || gpio >= 64)
        return ESP_ERR_INVALID_ARG;
    esp_err_t error = gpio_set_level(static_cast<gpio_num_t>(gpio), high);
    if (error != ESP_OK)
        return error;
    gpio_config_t config{};
    config.pin_bit_mask = 1ULL << gpio;
    config.mode = mode;
    config.pull_up_en = GPIO_PULLUP_DISABLE;
    config.pull_down_en = GPIO_PULLDOWN_DISABLE;
    config.intr_type = GPIO_INTR_DISABLE;
    return gpio_config(&config);
}

/**
 * @brief Probe at most one queued I2C address while rotating fairly across buses.
 * @param[in] now Monotonic microseconds used to enforce each scan deadline.
 * @note Acquires state_mutex for one bounded probe only; callers must not hold it.
 */
void scan_step(std::int64_t now)
{
    // At most one address per iteration, with the shared lock released between
    // addresses. Relay writes, RTC accesses and sampling can interleave freely.
    std::lock_guard<std::mutex> lock(state_mutex);
    for (std::size_t count = 0; count < buses.size(); ++count) {
        const std::size_t index = scan_bus++ % buses.size();
        auto& bus = buses[index];
        if (!bus.scanning)
            continue;
        if (!bus.ready || now >= bus.deadlineUs) {
            bus.error = bus.ready ? ESP_ERR_TIMEOUT : ESP_ERR_INVALID_STATE;
            bus.scanning = false;
            bus.updatedUs = now;
            return;
        }
        const std::uint8_t address = bus.nextAddress++;
        const esp_err_t error = i2c_master_probe(bus.handle, address, kTransactionTimeoutMs);
        if (error == ESP_OK)
            bus.addresses.push_back(address);
        else if (error != ESP_ERR_NOT_FOUND)
            bus.error = error;
        if (address == kLastScanAddress) {
            bus.scanning = false;
            bus.updatedUs = esp_timer_get_time();
        }
        return;
    }
}

/**
 * @brief Attempt to create and clear an unavailable profile bus.
 * @param[in,out] bus Profile bus with an unset or failed driver handle.
 * @param now Current monotonic time in microseconds.
 * @pre Hold state_mutex; the bus has no registered device handles yet.
 */
void recover_bus(BusState& bus, std::int64_t now)
{
    const bool first_attempt = bus.lastInitAttemptUs < 0;
    bus.lastInitAttemptUs = now;
    const auto previous_error = bus.error;
    if (bus.handle == nullptr) {
        i2c_master_bus_config_t config{};
        config.i2c_port = -1;
        config.sda_io_num = static_cast<gpio_num_t>(bus.profile->sdaGpio);
        config.scl_io_num = static_cast<gpio_num_t>(bus.profile->sclGpio);
        config.clk_source = I2C_CLK_SRC_DEFAULT;
        config.glitch_ignore_cnt = 7;
        config.flags.enable_internal_pullup = false;  // Profile buses have external pull-ups.
        i2c_master_bus_handle_t handle = nullptr;
        bus.error = i2c_new_master_bus(&config, &handle);
        if (bus.error == ESP_OK)
            bus.handle = handle;
    }
    if (bus.handle != nullptr)
        bus.error = i2c_master_bus_reset(bus.handle);
    bus.ready = bus.error == ESP_OK;
    if (bus.ready && !first_attempt)
        write(Level::Info, "io", "Восстановлена шина I2C %s", bus.profile->id);
    else if (!bus.ready && (first_attempt || bus.error != previous_error))
        write(Level::Warning, "io", "Шина I2C %s: %s", bus.profile->id, esp_err_to_name(bus.error));
}

/**
 * @brief Revoke expired relay pulses before any subsequent output write.
 * @param[in,out] expander Relay intent and pulse deadlines.
 * @param[in] now Current monotonic time in microseconds.
 * @return True when one or more requested relay states changed to OFF.
 * @pre Hold state_mutex.
 */
bool expire_relay_pulses(ExpanderState& expander, std::int64_t now)
{
    std::uint16_t expired = 0;
    for (std::size_t pin = 0; pin < expander.pulseEndsUs.size(); ++pin) {
        auto& deadline = expander.pulseEndsUs[pin];
        if (deadline != 0 && now >= deadline) {
            expired |= static_cast<std::uint16_t>(1U << pin);
            deadline = 0;
        }
    }
    expander.desired =
        static_cast<std::uint16_t>((expander.desired & ~expired) | (expander.safeOff & expired));
    return expired != 0;
}

/**
 * @brief Apply the OFF intent of expired pulses from the I/O worker.
 * @param[in,out] expander Active expander and its desired OFF bits.
 * @pre Hold state_mutex and revoke expired pulse intent first.
 */
void confirm_expired_pulses_off(ExpanderState& expander)
{
    auto* bus = find_bus(expander.profile->i2cBusId);
    auto error = bus ? read_expander(expander, expander.latch, ExpanderRead::BeforeWrite)
                     : ESP_ERR_INVALID_STATE;
    if (error == ESP_OK)
        error = write_expander_latch(*bus, *expander.profile, expander.desired);
    if (error == ESP_OK)
        error = read_expander(expander, expander.desired, ExpanderRead::AfterWrite);
    if (error != ESP_OK) {
        invalidate(expander, error);
        expander.repairNow = true;
    }
}

/**
 * @brief Advance one buzzer edge without delaying relay or sensor work.
 * @pre Only the I/O worker drives the buzzer after safe GPIO startup.
 */
void buzzer_step()
{
    const int gpio = board_profile_active().buzzerGpio;
    if (gpio < 0)
        return;
    constexpr std::int64_t kShortUs = 100'000;
    constexpr std::int64_t kLongUs = 500'000;
    constexpr std::int64_t kAlarmGapUs = 500'000;
    constexpr std::int64_t kGroupGapUs = 250'000;
    static std::int64_t nextEdgeUs = 0;
    static std::int64_t pulseUs = 0;
    static unsigned remaining = 0;
    static bool on = false;
    static bool fault = false;
    static bool alarm = false;
    const auto now = esp_timer_get_time();
    const bool requested = buzzer_alarm.load();
    if (alarm != requested) {
        alarm = requested;
        remaining = 0;
        // Extend an active confirmation into the first alarm tone. Stop immediately on disarm.
        nextEdgeUs = alarm && on && !fault ? now + kLongUs : 0;
    }
    if (now < nextEdgeUs)
        return;
    if (!on && !remaining) {
        const auto pattern = alarm ? HardwareBuzzerPattern::OneLong
                                   : requested_pattern.exchange(HardwareBuzzerPattern::None);
        if (pattern == HardwareBuzzerPattern::None)
            return;
        const bool twoShort = pattern == HardwareBuzzerPattern::TwoShort;
        remaining = twoShort ? 2 : 1;
        pulseUs = twoShort ? kShortUs : kLongUs;
    }
    const auto error = gpio_set_level(static_cast<gpio_num_t>(gpio), !on);
    if (error != ESP_OK) {
        if (!fault)
            write(Level::Warning, "io", "Ошибка зуммера: %s", esp_err_to_name(error));
        fault = true;
        remaining = 0;
        on = true;  // Uncertain output. Retry only OFF on the next worker tick.
        return;
    }
    fault = false;
    on = !on;
    if (on) {
        --remaining;
        nextEdgeUs = now + pulseUs;
    } else {
        nextEdgeUs = now + (alarm ? kAlarmGapUs : remaining ? kShortUs : kGroupGapUs);
    }
}

/**
 * @brief Recover unavailable buses, sample expanders and interleave an asynchronous scan.
 * @details Responsive readback drift gets one immediate repair attempt; failed
 * repairs fall back to one-second retries. Locks are released between expanders
 * and scan addresses, preserving relay/RTC access without owner callbacks.
 */
void worker_step()
{
    buzzer_step();
    for (auto& bus : buses) {
        std::lock_guard lock(state_mutex);
        const auto now = esp_timer_get_time();
        if (!bus.ready && now - bus.lastInitAttemptUs >= kRecoveryIntervalUs)
            recover_bus(bus, now);
    }
    for (std::size_t i = 0; i < expanders.size(); ++i) {
        std::lock_guard<std::mutex> lock(state_mutex);
        auto& expander = expanders[i];
        const auto now = esp_timer_get_time();
        if (expire_relay_pulses(expander, now) && expander.valid)
            confirm_expired_pulses_off(expander);
        expire_cached(expander, now);
        const auto interval = expander.valid ? kSampleIntervalUs : kRecoveryIntervalUs;
        if (!expander.repairNow && expander.lastAttemptUs >= 0
            && now - expander.lastAttemptUs < interval)
            continue;
        const auto* bus = find_bus(expander.profile->i2cBusId);
        if (bus && !bus->ready)
            continue;
        expander.lastAttemptUs = now;
        expander.repairNow = false;
        const bool was_valid = expander.valid;
        const esp_err_t error = was_valid
                                    ? read_expander(expander, expander.latch, ExpanderRead::Poll)
                                    : initialize_expander(i);
        if (error != ESP_OK) {
            invalidate(expander, error);
            if (was_valid && (error == ESP_ERR_INVALID_RESPONSE || expander.repairNow)) {
                // Responsive chip with changed readback: one immediate bounded
                // repair. Failed repairs fall back to the one-second cadence.
                const auto repair = initialize_expander(i);
                if (repair != ESP_OK)
                    invalidate(expander, repair);
                else
                    write(Level::Info,
                          "io",
                          "Восстановлен расширитель %s",
                          expander.profile->reference);
            }
            expander.repairNow = false;
        } else if (!was_valid) {
            write(Level::Info, "io", "Восстановлен расширитель %s", expander.profile->reference);
        }
    }
    fcplcn::ch32v003::poll();
    scan_step(esp_timer_get_time());
}

/**
 * @brief Run expander health/recovery and scan work from the dedicated I/O task.
 * @note The unused FreeRTOS argument is ignored; this task never returns and yields every 10 ms.
 */
void worker(void*)
{
    const auto watchdog = runtime_task_start(RuntimeTask::Io);
    if (watchdog != ESP_OK)
        write(Level::Warning, "io", "Сторожевой таймер задачи I/O: %s", esp_err_to_name(watchdog));
    while (true) {
        worker_step();
        runtime_task_heartbeat();
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

/**
 * @brief Add a nullable hardware diagnostic without exposing a false success string.
 * @param[in,out] object Borrowed JSON object receiving the error field.
 * @param[in] error ESP_OK emits null; other codes emit their IDF symbolic name.
 * @return True when cJSON allocated and attached the field.
 */
bool add_error(cJSON* object, esp_err_t error)
{
    return error == ESP_OK
               ? cJSON_AddNullToObject(object, "error") != nullptr
               : cJSON_AddStringToObject(object, "error", esp_err_to_name(error)) != nullptr;
}

/**
 * @brief Add a sample timestamp in milliseconds or null when no sample exists.
 * @param[in,out] object Borrowed JSON object receiving updatedAtMs.
 * @param[in] updated Monotonic sample time in microseconds; negative means unknown.
 * @return True when the JSON field was allocated and attached.
 */
bool add_time(cJSON* object, std::int64_t updated)
{
    return updated < 0
               ? cJSON_AddNullToObject(object, "updatedAtMs") != nullptr
               : cJSON_AddNumberToObject(object, "updatedAtMs", updated / 1000.0) != nullptr;
}

/**
 * @brief Serialize a boolean observation as null whenever its hardware state is unknown.
 * @param[in,out] object Borrowed JSON object receiving the field.
 * @param[in] name Borrowed null-terminated JSON field name.
 * @param[in] valid Whether the supplied observation is trustworthy.
 * @param[in] value Boolean observation used only when valid.
 * @return True when the JSON field was allocated and attached.
 */
bool add_value(cJSON* object, const char* name, bool valid, bool value)
{
    return valid ? cJSON_AddBoolToObject(object, name, value) != nullptr
                 : cJSON_AddNullToObject(object, name) != nullptr;
}

/**
 * @brief Serialize relay/input channels from one coherent expander snapshot.
 * @param[in,out] root Borrowed JSON root receiving the named channel array.
 * @param[in] name Borrowed array-field name.
 * @param[in] channels Profile descriptors with stable names, polarity and expander bindings.
 * @param[in] count Number of descriptors readable from channels.
 * @param[in] relay True emits logical relay values; false emits raw digital input levels.
 * @param[in] snapshot Owned expander snapshot, read without the hardware mutex.
 * @return True for a complete array; false for allocation failure or invalid profile indices.
 * @note Unknown observations are null, while their diagnostics and polarity remain visible.
 */
bool add_channels(cJSON* root,
                  const char* name,
                  const BoardExpanderChannel* channels,
                  std::size_t count,
                  bool relay,
                  const std::vector<ExpanderState>& snapshot)
{
    auto* array = cJSON_AddArrayToObject(root, name);
    if (array == nullptr)
        return false;
    for (std::size_t i = 0; i < count; ++i) {
        const auto& channel = channels[i];
        Json item(cJSON_CreateObject(), cJSON_Delete);
        if (!item || channel.expanderIndex >= snapshot.size() || channel.pin >= 16)
            return false;
        const auto& state = snapshot[channel.expanderIndex];
        const bool level = (state.gpio & (1U << channel.pin)) != 0;
        const bool active = level == channel.activeHigh;
        if (!cJSON_AddStringToObject(item.get(), "id", channel.name)
            || !cJSON_AddBoolToObject(item.get(), "valid", state.valid)
            || !cJSON_AddBoolToObject(item.get(), "activeHigh", channel.activeHigh)
            || !add_value(item.get(), "value", state.valid, relay ? active : level)
            || !add_value(item.get(), "level", state.valid, level)
            || !add_value(item.get(), "active", state.valid, active)
            || !cJSON_AddStringToObject(item.get(), "expander", state.profile->reference)
            || !cJSON_AddNumberToObject(item.get(), "address", state.profile->address)
            || !cJSON_AddNumberToObject(item.get(), "pin", channel.pin)
            || !add_error(item.get(), state.error) || !add_time(item.get(), state.updatedUs)
            || !cJSON_AddItemToArray(array, item.get()))
            return false;
        item.release();
    }
    return true;
}

/**
 * @brief Copy a named input/relay observation after expiring stale cache state.
 * @param[in] id Borrowed semantic channel identifier.
 * @param[in] relay Select relay descriptors rather than input descriptors.
 * @param[out] result Reset and populated observation with validity, freshness and generation.
 * @return ESP_OK for a known channel even if unavailable, or ESP_ERR_NOT_FOUND.
 * @pre Hold state_mutex. No I2C transaction or flash write is performed.
 */
esp_err_t read_channel_locked(std::string_view id, bool relay, HardwareIoChannelState& result)
{
    result = HardwareIoChannelState{};
    const auto& board = board_profile_active();
    const auto* channels = relay ? board.relays : board.inputs;
    const auto count = relay ? board.relayCount : board.inputCount;
    for (std::size_t i = 0; i < count; ++i) {
        const auto& channel = channels[i];
        if (id != channel.name)
            continue;
        if (!initialized || channel.expanderIndex >= expanders.size() || channel.pin >= 16)
            return ESP_OK;
        auto& expander = expanders[channel.expanderIndex];
        const auto now = esp_timer_get_time();
        expire_cached(expander, now);
        result.valid = expander.valid && worker_error == ESP_OK;
        result.updatedAtUs = expander.updatedUs;
        result.generation = expander.generation;
        result.transitions = expander.transitions[channel.pin];
        result.fresh = result.valid && result.updatedAtUs >= 0 && now >= result.updatedAtUs
                       && now - result.updatedAtUs <= kFreshnessUs;
        result.level = (expander.gpio & (1U << channel.pin)) != 0;
        result.value = relay ? result.level == channel.activeHigh : result.level;
        result.error = worker_error != ESP_OK ? worker_error
                       : !result.valid        ? expander.error
                       : !result.fresh        ? ESP_ERR_TIMEOUT
                                              : ESP_OK;
        return ESP_OK;
    }
    result.error = ESP_ERR_NOT_FOUND;
    return ESP_ERR_NOT_FOUND;
}

/**
 * @brief Take a serialized snapshot of one hardware channel.
 * @param id Profile channel name.
 * @param relay True for a relay, false for an input.
 * @param[out] result Current channel observation.
 * @return ESP_OK for a known channel, otherwise ESP_ERR_NOT_FOUND.
 */
esp_err_t read_channel(std::string_view id, bool relay, HardwareIoChannelState& result)
{
    std::lock_guard<std::mutex> lock(state_mutex);
    return read_channel_locked(id, relay, result);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read a relay cache without an I2C transaction or JSON allocation.
 * @param id Profile relay name, for example rly-0/1.
 * @param[out] state Observation; inspect valid/fresh even when ESP_OK is returned.
 * @return ESP_OK for a known channel, or ESP_ERR_NOT_FOUND for an unknown name.
 * @endcond
 */
esp_err_t hardware_io_read_relay(std::string_view id, HardwareIoChannelState& state)
{
    return read_channel(id, true, state);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read an input cache and expire stale observations.
 * @param id Profile input name, for example in-0/1.
 * @param[out] state Raw HIGH/LOW observation with validity, age and generation.
 * @return ESP_OK for a known channel, or ESP_ERR_NOT_FOUND for an unknown name.
 * @endcond
 */
esp_err_t hardware_io_read_input(std::string_view id, HardwareIoChannelState& state)
{
    return read_channel(id, false, state);
}

/**
 * @brief Initialize the active profile I2C bus handles once without touching outputs.
 * @pre Hold state_mutex with an immutable active board profile.
 */
static void initialize_i2c_locked()
{
    if (i2c_initialized)
        return;
    i2c_initialized = true;
    const auto& board = board_profile_active();
    buses.resize(board.i2cBusCount);
    for (std::size_t i = 0; i < board.i2cBusCount; ++i) {
        auto& bus = buses[i];
        bus.profile = &board.i2cBuses[i];
        bus.addresses.reserve(kLastScanAddress - kFirstScanAddress + 1);
        recover_bus(bus, esp_timer_get_time());
    }
}

/**
 * @brief Prepare I2C before early display reset and shared-pin SD initialization.
 * @details Retry at most twice before continuing startup with a missing bus.
 * @pre The compiled board profile is active. No expander or sensor worker is started.
 */
void hardware_io_prepare_i2c()
{
    for (int attempt = 0; attempt < kEarlyBusAttempts; ++attempt) {
        {
            std::lock_guard lock(state_mutex);
            initialize_i2c_locked();
            if (attempt > 0) {
                for (auto& bus : buses) {
                    if (!bus.ready)
                        recover_bus(bus, esp_timer_get_time());
                }
            }
            if (std::all_of(buses.begin(), buses.end(), [](const auto& bus) {
                    return bus.ready;
                }))
                return;
        }
        if (attempt + 1 < kEarlyBusAttempts)
            vTaskDelay(pdMS_TO_TICKS(kEarlyBusRetryMs));
    }
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Initialize profile buses, safe pins, expanders and the sampling worker once.
 * @details Call after board activation/safe boot setup and before RTC services.
 * Missing peripherals remain invalid and are retried independently; cold boot
 * starts all relay intents OFF. The active hardware profile must remain immutable.
 * @endcond
 */
void hardware_io_init()
{
    {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (initialized)
            return;
        initialized = true;
        const auto& board = board_profile_active();
        initialize_i2c_locked();
        expanders.resize(board.expanderCount);
        leds.resize(board.ledCount);
        sensors.resize(board.sensorPortCount);
        // A reset GPIO is optional. Every expander still receives its safe OFF
        // image and readback verification before use.
        esp_err_t reset_error = ESP_OK;
        if (board.expanderResetGpio != -1) {
            const auto reset_gpio = static_cast<gpio_num_t>(board.expanderResetGpio);
            reset_error = configure_gpio(board.expanderResetGpio, GPIO_MODE_OUTPUT, false);
            if (reset_error == ESP_OK) {
                esp_rom_delay_us(board.expanderResetMinUs < 100 ? 100 : board.expanderResetMinUs);
                reset_error = gpio_set_level(reset_gpio, 1);
                if (reset_error == ESP_OK)
                    esp_rom_delay_us(1);
            }
        }
        reset_ready = reset_error == ESP_OK;
        for (std::size_t i = 0; i < board.expanderCount; ++i) {
            auto& expander = expanders[i];
            expander.profile = &board.expanders[i];
            expander.safeOff = off_latch(i);
            expander.desired = expander.safeOff;
            expander.lastAttemptUs = esp_timer_get_time();
            const esp_err_t error = reset_ready ? initialize_expander(i) : reset_error;
            if (error != ESP_OK)
                invalidate(expander, error);
        }
        for (std::size_t i = 0; i < board.ledCount; ++i) {
            auto& state = leds[i];
            state.error =
                configure_gpio(board.leds[i].gpio, GPIO_MODE_INPUT_OUTPUT, board.leds[i].activeLow);
            state.ready = state.error == ESP_OK;
        }
        for (std::size_t i = 0; i < board.sensorPortCount; ++i) {
            auto& state = sensors[i];
            const auto mode = board.sensorPorts[i].openDrainRequired ? GPIO_MODE_INPUT_OUTPUT_OD
                                                                     : GPIO_MODE_INPUT;
            state.error = configure_gpio(board.sensorPorts[i].gpio, mode, true);
            state.ready = state.error == ESP_OK;
        }
        if (board.rs485.has_value()) {
            // Keep the port in electrical idle until the RTU client configures it.
            const auto& rs485 = *board.rs485;
            esp_err_t error = ESP_OK;
            if (rs485.directionGpio >= 0)
                error = configure_gpio(rs485.directionGpio, GPIO_MODE_OUTPUT, false);
            if (error == ESP_OK)
                error = configure_gpio(rs485.txGpio, GPIO_MODE_OUTPUT, true);
            if (error == ESP_OK)
                error = configure_gpio(rs485.rxGpio, GPIO_MODE_INPUT, false);
            if (error != ESP_OK)
                write(Level::Warning,
                      "io",
                      "Не удалось подготовить RS-485: %s",
                      esp_err_to_name(error));
        }
    }
    if (xTaskCreate(worker, "fcplcn_io", 4096, nullptr, 4, nullptr) != pdPASS) {
        std::lock_guard<std::mutex> lock(state_mutex);
        worker_error = ESP_ERR_NO_MEM;
        // Without sampling, previously read inputs must not be presented as live.
        for (auto& expander : expanders)
            invalidate(expander, worker_error);
        write(Level::Error, "io", "Не удалось запустить задачу ввода-вывода");
    }
    analog_inputs_init();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read a peripheral register range using the shared serialized I2C bus.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param reg First register; the transfer must not wrap past register 255.
 * @param[out] data Caller-owned buffer of at least length bytes.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 * @details No retries or owner callbacks occur here. RTC/peripheral services use
 * this adapter; callers must respect the target's register and ownership contracts.
 * @endcond
 */
esp_err_t hardware_i2c_read(std::string_view busId,
                            std::uint8_t address,
                            std::uint8_t reg,
                            std::uint8_t* data,
                            std::size_t length)
{
    if (!valid_transfer(address, reg, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || is_managed_pcf8575(*bus, address))
        return ESP_ERR_INVALID_STATE;
    return read_locked(*bus, address, reg, data, length);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Write a peripheral register range using the shared serialized I2C bus.
 * @param busId Profile bus identifier.
 * @param address Seven-bit address 0x08..0x77.
 * @param reg First register; the transfer must not wrap past register 255.
 * @param data Borrowed source buffer, retained only for this call.
 * @param length Transfer size, 1..128 bytes.
 * @return ESP_OK, argument/state error, or the bounded I2C transaction error.
 * @endcond
 */
esp_err_t hardware_i2c_write(std::string_view busId,
                             std::uint8_t address,
                             std::uint8_t reg,
                             const std::uint8_t* data,
                             std::size_t length)
{
    if (!valid_transfer(address, reg, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || is_managed_pcf8575(*bus, address))
        return ESP_ERR_INVALID_STATE;
    return write_locked(*bus, address, reg, data, length);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Receive a bounded raw I2C payload under the shared bus lock.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address.
 * @param[out] data Destination of at least length bytes.
 * @param length Nonzero byte count up to 128.
 * @return ESP_OK or the I2C/argument/state error.
 * @endcond
 */
esp_err_t hardware_i2c_receive(std::string_view busId,
                               std::uint8_t address,
                               std::uint8_t* data,
                               std::size_t length)
{
    if (!valid_transfer(address, 0, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr)
        return ESP_ERR_INVALID_STATE;
    return receive_locked(*bus, address, data, length);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Transmit a bounded raw I2C payload under the shared bus lock.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address.
 * @param data Borrowed source buffer.
 * @param length Nonzero byte count up to 128.
 * @return ESP_OK or the I2C/argument/state error.
 * @endcond
 */
esp_err_t hardware_i2c_transmit(std::string_view busId,
                                std::uint8_t address,
                                const std::uint8_t* data,
                                std::size_t length)
{
    if (!valid_transfer(address, 0, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || is_managed_pcf8575(*bus, address))
        return ESP_ERR_INVALID_STATE;
    return transmit_locked(*bus, address, data, length);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Send one address-only write-direction probe under the shared hardware lock.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param timeoutMs Requested individual transaction wait, 1..20 milliseconds.
 * @return ESP_OK for ACK, ESP_ERR_NOT_FOUND for NACK, or an argument/state/bus error.
 * @endcond
 */
esp_err_t hardware_i2c_probe(std::string_view busId, std::uint8_t address, std::uint32_t timeoutMs)
{
    if (address < kFirstScanAddress || address > kLastScanAddress || timeoutMs == 0
        || timeoutMs > static_cast<std::uint32_t>(kTransactionTimeoutMs))
        return ESP_ERR_INVALID_ARG;
    // ESP-IDF converts this wait with pdMS_TO_TICKS before awaiting the ISR.
    // A sub-tick wait becomes zero and can report timeout before an ordinary ACK.
    auto effective_timeout = timeoutMs;
    while (pdMS_TO_TICKS(effective_timeout) == 0
           && effective_timeout < static_cast<std::uint32_t>(kTransactionTimeoutMs))
        ++effective_timeout;
    if (pdMS_TO_TICKS(effective_timeout) == 0)
        return ESP_ERR_NOT_SUPPORTED;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || !bus->ready)
        return ESP_ERR_INVALID_STATE;
    return i2c_master_probe(bus->handle, address, static_cast<int>(effective_timeout));
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read one bounded transfer with a 16-bit big-endian memory address.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param offset First byte address; the transfer cannot wrap past 65535.
 * @param[out] data Caller-owned destination of at least length bytes.
 * @param length Transfer size, 1..32 bytes.
 * @return ESP_OK, argument/state error, or a bounded I2C transaction error.
 * @endcond
 */
esp_err_t hardware_i2c_memory_read(std::string_view busId,
                                   std::uint8_t address,
                                   std::uint16_t offset,
                                   std::uint8_t* data,
                                   std::size_t length)
{
    if (!valid_memory_transfer(address, offset, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || is_managed_pcf8575(*bus, address))
        return ESP_ERR_INVALID_STATE;
    i2c_master_dev_handle_t device = nullptr;
    const auto error = device_for(*bus, address, device);
    if (error != ESP_OK)
        return error;
    const std::array<std::uint8_t, 2> prefix{static_cast<std::uint8_t>(offset >> 8),
                                             static_cast<std::uint8_t>(offset)};
    return i2c_master_transmit_receive(
        device, prefix.data(), prefix.size(), data, length, kTransactionTimeoutMs);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Write one bounded transfer with a 16-bit big-endian memory address.
 * @param busId Profile bus identifier.
 * @param address Seven-bit slave address 0x08..0x77.
 * @param offset First byte address; the transfer cannot wrap past 65535.
 * @param data Borrowed payload, retained only during this call.
 * @param length Transfer size, 1..32 bytes.
 * @return ESP_OK, argument/state error, or a bounded I2C transaction error.
 * @endcond
 */
esp_err_t hardware_i2c_memory_write(std::string_view busId,
                                    std::uint8_t address,
                                    std::uint16_t offset,
                                    const std::uint8_t* data,
                                    std::size_t length)
{
    if (!valid_memory_transfer(address, offset, data, length))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    auto* bus = find_bus(busId);
    if (bus == nullptr || is_managed_pcf8575(*bus, address))
        return ESP_ERR_INVALID_STATE;
    i2c_master_dev_handle_t device = nullptr;
    const auto error = device_for(*bus, address, device);
    if (error != ESP_OK)
        return error;
    std::array<std::uint8_t, kMaxMemoryTransfer + 2> bytes{};
    bytes[0] = static_cast<std::uint8_t>(offset >> 8);
    bytes[1] = static_cast<std::uint8_t>(offset);
    for (std::size_t i = 0; i < length; ++i)
        bytes[i + 2] = data[i];
    return i2c_master_transmit(device, bytes.data(), length + 2, kTransactionTimeoutMs);
}

namespace {
/**
 * @brief Check every guarded contact, retaining even a transient observed mismatch.
 * @param[in,out] guards Caller-owned required input levels and mismatch flags.
 * @param count Number of entries.
 * @return True only if every contact is fresh, satisfies its guard and retains its epoch.
 * @pre Hold state_mutex throughout the relay transaction.
 */
bool inputs_match_locked(HardwareInputGuard* guards, std::size_t count)
{
    bool matched = true;
    bool inactive_seen = false;
    for (std::size_t i = 0; i < count; ++i) {
        auto& guard = guards[i];
        HardwareIoChannelState input;
        if (read_channel_locked(guard.id, false, input) != ESP_OK || !input.fresh) {
            matched = false;
            continue;
        }
        matched &= guard.matches(input, inactive_seen);
    }
    return matched;
}

/**
 * @brief Check the uninterrupted ON observations required by a dependent relay.
 * @param requiredOn Prerequisite relay identifiers and generations.
 * @param count Number of prerequisites.
 * @return True only for fresh, matching ON feedback from every required relay.
 * @pre Hold state_mutex throughout the relay transaction.
 */
bool relays_match_locked(const HardwareRelayGuard* requiredOn, std::size_t count)
{
    for (std::size_t i = 0; i < count; ++i) {
        HardwareIoChannelState state;
        if (read_channel_locked(requiredOn[i].id, true, state) != ESP_OK || !state.fresh
            || !state.value || state.generation != requiredOn[i].generation)
            return false;
    }
    return true;
}

/**
 * @brief Poll each additional expander used by a guarded ON once before the latch write.
 * @tparam Guard Contact or relay observation required by the command.
 * @param relayBank Index of the expander already sampled by the relay pre-read.
 * @param guards Validated channel bindings for this request.
 * @param count Number of guarded channels.
 * @param deadlineUs Original command and observation deadline in microseconds.
 * @return ESP_OK after fresh observations or a delivery, readback or transport error.
 * @pre Hold state_mutex. Validate the observed levels even if a later bank fails.
 */
template <typename Guard>
esp_err_t refresh_guard_banks_locked(std::size_t relayBank,
                                     const Guard* guards,
                                     std::size_t count,
                                     std::int64_t deadlineUs)
{
    const auto& board = board_profile_active();
    constexpr bool relays = std::is_same_v<Guard, HardwareRelayGuard>;
    const auto* channels = relays ? board.relays : board.inputs;
    const auto channelCount = relays ? board.relayCount : board.inputCount;
    for (std::size_t bank = 0; bank < expanders.size(); ++bank) {
        if (bank == relayBank)
            continue;
        const auto required = [&](const BoardExpanderChannel& channel) {
            return channel.expanderIndex == bank
                   && std::any_of(guards, guards + count, [&](const auto& guard) {
                          return guard.id == channel.name;
                      });
        };
        if (!std::any_of(channels, channels + channelCount, required))
            continue;
        const auto now = esp_timer_get_time();
        if (!operation_permitted() || now >= deadlineUs)
            return ESP_ERR_TIMEOUT;
        auto& source = expanders[bank];
        expire_cached(source, now);
        if (!source.valid)
            return ESP_ERR_INVALID_STATE;
        // A sensor bank may also drive unrelated relays. Verify their confirmed
        // latch and use the normal PCF8575 LOW validation before trusting the pins.
        const auto error = read_expander(source, source.latch, ExpanderRead::Poll);
        if (error != ESP_OK) {
            invalidate(source, error);
            source.repairNow |= error == ESP_ERR_INVALID_RESPONSE;
            return error;
        }
    }
    return ESP_OK;
}

/**
 * @brief Apply one relay command while preserving intent/confirmation separation.
 * @param[in] id Borrowed semantic relay identifier from the active profile.
 * @param[in] on Requested logical relay state, independent of electrical polarity.
 * @param[in] deadlineUs Monotonic acceptance deadline in microseconds; zero disables expiry.
 * @param[in] pulseUs Optional independent OFF deadline interval in microseconds.
 * @param[in] relayGeneration Required output epoch for guarded ON.
 * @param[in,out] guards Optional guard observations for guarded ON.
 * @param[in] count Number of entries in guards or requiredOn.
 * @param[in] requiredOn Optional prerequisite relay observations instead of input guards.
 * @return ESP_OK only for confirmed write/readback, or a name/state/expiry/I2C error.
 * @note Acquires state_mutex across validation and the bounded prerequisite/write/readback
 * sequence.
 * @details A failed OFF revokes recovery ON before validity or bus checks. ON is
 * adopted as desired only after confirmed write/readback. Expiry is checked after
 * the lock and prerequisite read, immediately before writing the relay image.
 * This deadline applies to acceptance and does not limit Buffered recovery.
 * No failed ON is deferred.
 */
esp_err_t set_relay_impl(std::string_view id,
                         bool on,
                         std::int64_t deadlineUs,
                         std::int64_t pulseUs = 0,
                         std::optional<std::uint32_t> relayGeneration = std::nullopt,
                         HardwareInputGuard* guards = nullptr,
                         std::size_t count = 0,
                         const HardwareRelayGuard* requiredOn = nullptr)
{
    std::lock_guard<std::mutex> lock(state_mutex);
    if (!operation_permitted() || (deadlineUs != 0 && esp_timer_get_time() >= deadlineUs))
        return ESP_ERR_TIMEOUT;
    if (!initialized || worker_error != ESP_OK)
        return ESP_ERR_INVALID_STATE;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto& relay = board.relays[i];
        if (id != relay.name)
            continue;
        if (relay.expanderIndex >= expanders.size() || relay.pin >= 16)
            return ESP_ERR_INVALID_ARG;
        auto& expander = expanders[relay.expanderIndex];
        const auto bit = static_cast<std::uint16_t>(1U << relay.pin);
        auto& pulse_end = expander.pulseEndsUs[relay.pin];
        if (on
            && (pulse_end != 0
                || (pulseUs != 0
                    && ((expander.controllerMask & bit) == 0
                        || ((expander.latch ^ expander.safeOff) & bit) != 0))))
            return ESP_ERR_INVALID_STATE;
        const auto previous_desired = expander.desired;
        // A failed OFF must still cancel a pending recovery ON. A failed or
        // expired ON, in contrast, must never become a deferred command.
        if (!on)
            expander.desired = static_cast<std::uint16_t>(
                relay.activeHigh ? expander.desired & ~bit : expander.desired | bit);
        expire_cached(expander, esp_timer_get_time());
        if (!expander.valid)
            return ESP_ERR_INVALID_STATE;
        // Read actual device state before RMW, so a hardware reset cannot turn an
        // old RAM latch into a command that re-enables unrelated relay outputs.
        if ((relayGeneration && expander.generation != *relayGeneration)
            || (guards && !inputs_match_locked(guards, count))
            || (requiredOn && !relays_match_locked(requiredOn, count)))
            return ESP_ERR_INVALID_STATE;
        // Guarded ON must validate inputs sharing the relay expander. Poll also
        // verifies a PCF8575 LOW after releasing its quasi-bidirectional input.
        esp_err_t error = read_expander(
            expander, expander.latch, guards ? ExpanderRead::Poll : ExpanderRead::BeforeWrite);
        if (error != ESP_OK) {
            invalidate(expander, error);
            expander.repairNow |= error == ESP_ERR_INVALID_RESPONSE;
            return error;
        }
        auto* bus = find_bus(expander.profile->i2cBusId);
        if (bus == nullptr) {
            invalidate(expander, ESP_ERR_INVALID_STATE);
            return ESP_ERR_INVALID_STATE;
        }
        if (guards) {
            error = refresh_guard_banks_locked(relay.expanderIndex, guards, count, deadlineUs);
            const bool matched = inputs_match_locked(guards, count);
            if (error != ESP_OK)
                return error;
            if (!matched)
                return ESP_ERR_INVALID_STATE;
        } else if (requiredOn) {
            error = refresh_guard_banks_locked(relay.expanderIndex, requiredOn, count, deadlineUs);
            if (error != ESP_OK)
                return error;
            if (!relays_match_locked(requiredOn, count))
                return ESP_ERR_INVALID_STATE;
        }
        // Waiting for the mutex or the prerequisite I2C read may have consumed
        // the entire delivery window. Do not emit a late latch write.
        const auto now = esp_timer_get_time();
        if (!operation_permitted() || (deadlineUs != 0 && now >= deadlineUs)) {
            // The healthy pre-read consumed the delivery window; no command
            // was accepted. In particular, do not defer an expired OFF into a
            // later repair. I/O failures above still retain the OFF revocation.
            if (!on)
                expander.desired = previous_desired;
            return ESP_ERR_TIMEOUT;
        }
        const bool expired_pulse = expire_relay_pulses(expander, now);
        const auto next = static_cast<std::uint16_t>(
            on == relay.activeHigh ? expander.desired | bit : expander.desired & ~bit);
        pulse_end = pulseUs == 0 ? 0 : now + pulseUs;
        error = write_expander_latch(*bus, *expander.profile, next);
        if (error == ESP_OK)
            error = read_expander(expander, next, ExpanderRead::AfterWrite);
        if (error != ESP_OK) {
            invalidate(expander, error);
            expander.repairNow |= expired_pulse;
        } else {
            expander.desired = next;
            if (guards)
                inputs_match_locked(guards, count);
        }
        return error;
    }
    return ESP_ERR_NOT_FOUND;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Request a logical relay state and verify physical write/readback.
 * @param id Profile relay name.
 * @param on Desired logical ON/OFF; electrical polarity comes from the profile.
 * @return ESP_OK only after confirmation; driver/verification error otherwise.
 * @details OFF revokes buffered ON even when I2C fails. Failed ON never queues a
 * later recovery command. Static intent survives expander repair, not an ESP reboot.
 * @endcond
 */
esp_err_t hardware_io_set_relay(std::string_view id, bool on)
{
    return set_relay_impl(id, on, 0);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set a relay only within an absolute monotonic delivery window.
 * @param id Profile relay name.
 * @param on Desired logical state.
 * @param expiresAtUs Deadline in microseconds, checked under the hardware mutex
 * after the prerequisite read and immediately before the relay image is written.
 * @return ESP_OK on confirmation, ESP_ERR_TIMEOUT on expiry, or an I/O error.
 * @details This is command acceptance, not a lease. A rejected expired command
 * does not become recovery intent. I/O-failed OFF still cancels buffered ON.
 * @endcond
 */
esp_err_t hardware_io_set_relay_until(std::string_view id, bool on, std::int64_t expiresAtUs)
{
    if (expiresAtUs <= 0)
        return ESP_ERR_TIMEOUT;
    return set_relay_impl(id, on, expiresAtUs);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Authorize ON only while every specified contact still matches.
 * @param id Profile relay name.
 * @param expiresAtUs Earliest observation or command deadline.
 * @param relayGeneration Expected relay epoch.
 * @param[in,out] guards Input epochs, levels and observed mismatch flags.
 * @param count Number of required contacts.
 * @return ESP_OK for confirmed ON or a guard, expiry or hardware error.
 * @endcond
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration,
                                        HardwareInputGuard* guards,
                                        std::size_t count)
{
    if (!guards || !count || expiresAtUs <= 0)
        return ESP_ERR_INVALID_ARG;
    for (std::size_t i = 0; i < count; ++i)
        guards[i].mismatch = false;
    return set_relay_impl(id, true, expiresAtUs, 0, relayGeneration, guards, count);
}

/** @brief Check the relay epoch under the I/O lock for an ON without local input guards.
 * @param id Logical relay identifier.
 * @param expiresAtUs Absolute monotonic write deadline in microseconds.
 * @param relayGeneration Output epoch observed before deciding to start.
 * @return ESP_OK on confirmed ON, otherwise a deadline, epoch or I/O error.
 */
esp_err_t hardware_io_set_relay_guarded(std::string_view id,
                                        std::int64_t expiresAtUs,
                                        std::uint32_t relayGeneration)
{
    if (expiresAtUs <= 0)
        return ESP_ERR_INVALID_ARG;
    return set_relay_impl(id, true, expiresAtUs, 0, relayGeneration);
}

/**
 * @brief Revalidate prerequisite ON feedback immediately before a dependent ON write.
 * @param id Logical relay identifier.
 * @param expiresAtUs Earliest monotonic expiry of the observations in microseconds.
 * @param relayGeneration Required target epoch.
 * @param requiredOn Relays that must still be ON in their observed epochs.
 * @param count Number of prerequisites.
 * @return ESP_OK for confirmed ON, otherwise an interlock, deadline or hardware error.
 */
esp_err_t hardware_io_set_relay_interlocked(std::string_view id,
                                            std::int64_t expiresAtUs,
                                            std::uint32_t relayGeneration,
                                            const HardwareRelayGuard* requiredOn,
                                            std::size_t count)
{
    if (!requiredOn || !count || expiresAtUs <= 0)
        return ESP_ERR_INVALID_ARG;
    return set_relay_impl(id, true, expiresAtUs, 0, relayGeneration, nullptr, count, requiredOn);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Confirm a bounded relay pulse with independent OFF in the I/O worker.
 * @param id Controller-owned relay assigned to the pulse.
 * @param expiresAtUs Latest monotonic time in microseconds at which ON may start.
 * @param cutUs Requested ON duration in microseconds, at most 60 seconds.
 * @return ESP_OK after verified ON, or an error without deferred ON intent.
 * @details A second ON cannot extend a pulse. OFF always takes precedence.
 * @endcond
 */
esp_err_t hardware_io_pulse_relay(std::string_view id, std::int64_t expiresAtUs, std::int64_t cutUs)
{
    if (cutUs <= 0 || cutUs > kMaximumRelayPulseUs)
        return ESP_ERR_INVALID_ARG;
    if (expiresAtUs <= 0)
        return ESP_ERR_TIMEOUT;
    return set_relay_impl(id, true, expiresAtUs, cutUs);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Register recovery ownership without actuating the output.
 * @param id Profile relay name.
 * @param policy Buffered intent or fresh-controller-decision recovery.
 * @return ESP_OK, an unknown-name/argument error, or ESP_ERR_INVALID_STATE before initialization.
 * @details Register autonomous owners before they can energize outputs. An OFF
 * must precede release/reassignment. No owner callback is made under the I/O lock.
 * @endcond
 */
esp_err_t hardware_io_set_relay_recovery(std::string_view id, HardwareRelayRecovery policy)
{
    if (policy != HardwareRelayRecovery::Buffered && policy != HardwareRelayRecovery::Controller)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(state_mutex);
    if (!initialized || worker_error != ESP_OK)
        return ESP_ERR_INVALID_STATE;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto& relay = board.relays[i];
        if (id != relay.name)
            continue;
        if (relay.expanderIndex >= expanders.size() || relay.pin >= 16)
            return ESP_ERR_INVALID_ARG;
        auto& expander = expanders[relay.expanderIndex];
        const auto bit = static_cast<std::uint16_t>(1U << relay.pin);
        if (policy == HardwareRelayRecovery::Controller) {
            expander.controllerMask |= bit;
            if (!expander.valid)
                expander.desired = static_cast<std::uint16_t>((expander.desired & ~bit)
                                                              | (expander.safeOff & bit));
        } else {
            if (expander.pulseEndsUs[relay.pin] != 0)
                return ESP_ERR_INVALID_STATE;
            expander.controllerMask &= static_cast<std::uint16_t>(~bit);
        }
        return ESP_OK;
    }
    return ESP_ERR_NOT_FOUND;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Hand one confirmation pattern to the I/O worker without waiting for playback.
 * @param pattern Tone sequence to play once the current pattern finishes.
 * @endcond
 */
void hardware_io_beep(HardwareBuzzerPattern pattern)
{
    if (board_profile_active().buzzerGpio >= 0 && pattern != HardwareBuzzerPattern::None
        && !buzzer_alarm.load())
        requested_pattern.store(pattern);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Override confirmations while the local security alarm is sounding.
 * @param active Sustained demand from the security controller, independent of the siren relay.
 * @endcond
 */
void hardware_io_set_buzzer_alarm(bool active)
{
    if (board_profile_active().buzzerGpio < 0 || buzzer_alarm.load() == active)
        return;
    if (active)
        requested_pattern.store(HardwareBuzzerPattern::None);
    buzzer_alarm.store(active);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Set and read back a profile status LED.
 * @param id Profile LED name.
 * @param on Logical state, independent of active-low wiring.
 * @return ESP_OK on confirmation, or an unknown-name/GPIO error.
 * @endcond
 */
esp_err_t hardware_io_set_led(std::string_view id, bool on)
{
    std::lock_guard<std::mutex> lock(state_mutex);
    if (!initialized)
        return ESP_ERR_INVALID_STATE;
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.ledCount; ++i) {
        const auto& led = board.leds[i];
        if (id != led.name)
            continue;
        auto& state = leds[i];
        if (!state.ready)
            return ESP_ERR_INVALID_STATE;
        const bool level = on != led.activeLow;
        state.error = gpio_set_level(static_cast<gpio_num_t>(led.gpio), level);
        if (state.error == ESP_OK
            && (gpio_get_level(static_cast<gpio_num_t>(led.gpio)) != 0) != level) {
            state.error = ESP_ERR_INVALID_RESPONSE;
        }
        if (state.error == ESP_OK)
            state.on = on;
        else
            state.ready = false;
        return state.error;
    }
    return ESP_ERR_NOT_FOUND;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Queue a bounded asynchronous scan of addresses 0x08..0x77 on all profile buses.
 * @details A running scan is not restarted. Work is interleaved with ordinary I/O,
 * and HTTP callers never wait for the full scan. Read results in the status JSON.
 * @endcond
 */
void hardware_io_request_scan()
{
    std::lock_guard<std::mutex> lock(state_mutex);
    if (!initialized || worker_error != ESP_OK)
        return;
    const auto now = esp_timer_get_time();
    for (auto& bus : buses) {
        if (bus.scanning)
            continue;
        bus.addresses.clear();
        bus.nextAddress = kFirstScanAddress;
        bus.deadlineUs = now + kScanLimitUs;
        if (bus.ready)
            bus.error = ESP_OK;
        bus.scanning = bus.ready;
        if (!bus.ready)
            bus.updatedUs = now;
    }
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy hardware diagnostics and serialize them outside the I2C mutex.
 * @return Owned cJSON object, or nullptr on allocation failure. Delete with cJSON_Delete.
 * @details Stale/invalid channel values are JSON null. Timestamps retain the last
 * successful observation; generation prevents repair from creating button edges.
 * @endcond
 */
cJSON* hardware_io_status_json()
{
    // JSON allocations/serialization do not hold the bus lock.
    std::vector<BusState> bus_snapshot;
    std::vector<ExpanderState> expander_snapshot;
    std::vector<GpioState> led_snapshot;
    std::vector<GpioState> sensor_snapshot;
    esp_err_t error;
    bool started;
    {
        std::lock_guard<std::mutex> lock(state_mutex);
        const auto now = esp_timer_get_time();
        for (auto& expander : expanders)
            expire_cached(expander, now);
        bus_snapshot = buses;
        expander_snapshot = expanders;
        led_snapshot = leds;
        sensor_snapshot = sensors;
        error = worker_error;
        started = initialized;
    }
    const auto& board = board_profile_active();
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddBoolToObject(root.get(), "initialized", started)
        || !add_error(root.get(), error) || !microsd_monitor_add_status(root.get()))
        return nullptr;
    if (board.onboardI2c || board.sdSpi || board.ssd1306 || board.rgbLcd) {
        Json peripherals(board_profile_peripherals_json(board), cJSON_Delete);
        if (!peripherals || !cJSON_AddItemToObject(root.get(), "peripherals", peripherals.get()))
            return nullptr;
        peripherals.release();
    }
    // Each peripheral owns its synchronization. No I/O bus lock is held here.
    if (board.ch32v003) {
        fcplcn::ch32v003::BatteryReading reading;
        const auto result = fcplcn::ch32v003::read_battery(reading);
        const auto health = fcplcn::ch32v003::health();
        auto* helper = cJSON_AddObjectToObject(root.get(), "ioHelper");
        if (!helper || !add_error(helper, result)
            || !cJSON_AddBoolToObject(helper, "ready", health.error == ESP_OK)
            || !cJSON_AddNumberToObject(helper, "refreshError", health.error)
            || !cJSON_AddNumberToObject(helper, "recoveries", health.recoveries)
            || !cJSON_AddBoolToObject(helper, "lcdResetObserved", health.lcdResetObserved)
            || !(result == ESP_OK ? cJSON_AddNumberToObject(helper, "batteryVolts", reading.volts)
                                  : cJSON_AddNullToObject(helper, "batteryVolts")))
            return nullptr;
    }
#ifdef ESP_PLATFORM
    if (board.rgbLcd && !cJSON_AddBoolToObject(root.get(), "lcdReady", fcplcn::st7701::ready()))
        return nullptr;
    if (board.touch && !cJSON_AddBoolToObject(root.get(), "touchReady", fcplcn::gt911::ready()))
        return nullptr;
    if (board.imu) {
        Json imu(imu_status_json(), cJSON_Delete);
        if (!imu || !cJSON_AddItemToObject(root.get(), "imu", imu.get()))
            return nullptr;
        imu.release();
    }
    if (board.can) {
        Json can(fcplcn::can::status_json(), cJSON_Delete);
        if (!can || !cJSON_AddItemToObject(root.get(), "can", can.get()))
            return nullptr;
        can.release();
    }
#endif
    if (board.onboardI2c) {
        Json analog(analog_inputs_status_json(), cJSON_Delete);
        if (!analog || !cJSON_AddItemToObject(root.get(), "analogInputs", analog.get()))
            return nullptr;
        analog.release();
    }
    if (!add_channels(root.get(),
                      "relays",
                      board.relays,
                      started ? board.relayCount : 0,
                      true,
                      expander_snapshot)
        || !add_channels(root.get(),
                         "inputs",
                         board.inputs,
                         started ? board.inputCount : 0,
                         false,
                         expander_snapshot))
        return nullptr;
    auto* bus_array = cJSON_AddArrayToObject(root.get(), "i2c");
    auto* led_array = cJSON_AddArrayToObject(root.get(), "leds");
    auto* sensor_array = cJSON_AddArrayToObject(root.get(), "sensors");
    if (!bus_array || !led_array || !sensor_array)
        return nullptr;
    for (const auto& bus : bus_snapshot) {
        Json item(cJSON_CreateObject(), cJSON_Delete);
        if (!item || !cJSON_AddStringToObject(item.get(), "id", bus.profile->id)
            || !cJSON_AddNumberToObject(item.get(), "sdaGpio", bus.profile->sdaGpio)
            || !cJSON_AddNumberToObject(item.get(), "sclGpio", bus.profile->sclGpio)
            || !cJSON_AddBoolToObject(item.get(), "ready", bus.ready)
            || !cJSON_AddBoolToObject(item.get(), "scanning", bus.scanning)
            || !add_error(item.get(), bus.error) || !add_time(item.get(), bus.updatedUs))
            return nullptr;
        auto* addresses = cJSON_AddArrayToObject(item.get(), "addresses");
        if (addresses == nullptr)
            return nullptr;
        for (auto address : bus.addresses) {
            Json number(cJSON_CreateNumber(address), cJSON_Delete);
            if (!number || !cJSON_AddItemToArray(addresses, number.get()))
                return nullptr;
            number.release();
        }
        if (!cJSON_AddItemToArray(bus_array, item.get()))
            return nullptr;
        item.release();
    }
    for (std::size_t i = 0; i < led_snapshot.size(); ++i) {
        Json item(cJSON_CreateObject(), cJSON_Delete);
        const auto& state = led_snapshot[i];
        if (!item || !cJSON_AddStringToObject(item.get(), "id", board.leds[i].name)
            || !cJSON_AddNumberToObject(item.get(), "gpio", board.leds[i].gpio)
            || !cJSON_AddBoolToObject(item.get(), "valid", state.ready)
            || !add_value(item.get(), "value", state.ready, state.on)
            || !add_error(item.get(), state.error) || !cJSON_AddItemToArray(led_array, item.get()))
            return nullptr;
        item.release();
    }
    for (std::size_t i = 0; i < sensor_snapshot.size(); ++i) {
        Json item(cJSON_CreateObject(), cJSON_Delete);
        const auto& state = sensor_snapshot[i];
        if (!item || !cJSON_AddStringToObject(item.get(), "id", board.sensorPorts[i].name)
            || !cJSON_AddNumberToObject(item.get(), "gpio", board.sensorPorts[i].gpio)
            || !cJSON_AddBoolToObject(item.get(), "ready", state.ready)
            || !cJSON_AddStringToObject(
                item.get(),
                "mode",
                board.sensorPorts[i].openDrainRequired ? "open-drain-released" : "input")
            || !add_error(item.get(), state.error)
            || !cJSON_AddItemToArray(sensor_array, item.get()))
            return nullptr;
        item.release();
    }
    return root.release();
}

#ifdef FCPLCN_HARDWARE_IO_TESTING
/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Drive one worker iteration with host fake clock/bus adapters.
 * @endcond
 */
void hardware_io_test_step()
{
    worker_step();
}
#endif
