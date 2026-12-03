/**
 * @file gt911.cpp
 * @brief Poll and acknowledge GT911 coordinate frames without owning the I²C bus.
 */
#include "gt911.h"

#include <algorithm>
#include <atomic>
#include <mutex>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "board_profile.h"
#include "ch32v003.h"
#include "hardware_io.h"

namespace fcplcn::gt911 {
namespace {
constexpr std::uint16_t kProductId = 0x8140;
constexpr std::uint16_t kCoordinates = 0x814e;
constexpr std::uint8_t kPrimaryAddress = 0x5d;
constexpr std::uint8_t kAlternativeAddress = 0x14;
constexpr std::size_t kBytesPerPoint = 8;
const char* bus = nullptr;
std::atomic<std::uint8_t> address{0};
std::mutex mutex;

/**
 * @brief Read the GT911 product identifier at a candidate I2C address.
 * @param[in] busId Activated profile bus identifier.
 * @param[in] slave Candidate seven-bit touch address.
 * @return ESP_OK for a matching product ID, or an I2C or identification error.
 */
esp_err_t identify(const char* busId, std::uint8_t slave)
{
    std::array<std::uint8_t, 4> id{};
    const auto error = hardware_i2c_memory_read(busId, slave, kProductId, id.data(), id.size());
    if (error != ESP_OK)
        return error;
    return id[0] == '9' && id[1] == '1' && id[2] == '1' ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}

/**
 * @brief Decode one two-byte little-endian coordinate or touch size.
 * @param[in] bytes Borrowed pointer to at least two bytes in the completed frame.
 * @return Decoded unsigned value.
 */
std::uint16_t little_u16(const std::uint8_t* bytes)
{
    return static_cast<std::uint16_t>(bytes[0] | (bytes[1] << 8));
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Reset and identify the touch controller on the profile's shared bus.
 * @param[in] wiring Validated board connection and preferred address.
 * @return ESP_OK, an invalid argument, or a reset or identification error.
 * @pre Shared I2C and the CH32 helper are available.
 * @endcond
 */
esp_err_t init(const BoardTouch& wiring)
{
    if (wiring.i2cBusId == nullptr
        || (wiring.address != kPrimaryAddress && wiring.address != kAlternativeAddress))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(mutex);
    if (bus != nullptr)
        return ESP_OK;

    auto error = ch32v003::set_touch_reset(true);
    if (error != ESP_OK)
        return error;
    vTaskDelay(pdMS_TO_TICKS(20));
    error = ch32v003::set_touch_reset(false);
    if (error != ESP_OK)
        return error;
    vTaskDelay(pdMS_TO_TICKS(200));

    // V4.0 routes INT through the helper, not to an ESP GPIO. Probe both
    // addresses after reset without driving the panel's interrupt line.
    auto slave = wiring.address;
    error = identify(wiring.i2cBusId, slave);
    if (error != ESP_OK) {
        slave = slave == kPrimaryAddress ? kAlternativeAddress : kPrimaryAddress;
        error = identify(wiring.i2cBusId, slave);
    }
    if (error == ESP_OK) {
        bus = wiring.i2cBusId;
        address.store(slave);
    }
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Report whether startup confirmed a GT911 address.
 * @return True after successful identification. Thread-safe without I/O.
 * @endcond
 */
bool ready()
{
    return address.load() != 0;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Poll and acknowledge a complete GT911 frame.
 * @param[out] sample New sample or an empty result if no frame is ready or a transaction fails.
 * @return ESP_OK, an uninitialized error, a malformed frame error, or an I2C error.
 * @endcond
 */
esp_err_t read(Sample& sample)
{
    sample = {};
    std::lock_guard<std::mutex> lock(mutex);
    if (bus == nullptr)
        return ESP_ERR_INVALID_STATE;
    const auto slave = address.load();

    std::uint8_t flags = 0;
    auto error = hardware_i2c_memory_read(bus, slave, kCoordinates, &flags, 1);
    if (error != ESP_OK || (flags & 0x80U) == 0)
        return error;

    Sample pending{};
    pending.count = flags & 0x0fU;
    if (pending.count <= pending.points.size() && pending.count != 0) {
        std::array<std::uint8_t, 5 * kBytesPerPoint> bytes{};
        const auto first = std::min(pending.count, std::size_t{4}) * kBytesPerPoint;
        error = hardware_i2c_memory_read(bus, slave, kCoordinates + 1U, bytes.data(), first);
        if (error == ESP_OK && pending.count == pending.points.size()) {
            error = hardware_i2c_memory_read(
                bus, slave, kCoordinates + 1U + first, bytes.data() + first, kBytesPerPoint);
        }
        if (error != ESP_OK)
            return error;

        for (std::size_t i = 0; i < pending.count; ++i) {
            const auto* point = bytes.data() + i * kBytesPerPoint;
            pending.points[i] = {
                point[0], little_u16(point + 1), little_u16(point + 3), little_u16(point + 5)};
        }
    }

    const std::uint8_t clear = 0;
    error = hardware_i2c_memory_write(bus, slave, kCoordinates, &clear, 1);
    if (error != ESP_OK)
        return error;
    if (pending.count > pending.points.size())
        return ESP_ERR_INVALID_RESPONSE;
    pending.updated = true;
    sample = pending;
    return ESP_OK;
}
}  // namespace fcplcn::gt911
