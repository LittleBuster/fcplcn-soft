/**
 * @file pcf8575.cpp
 * @brief Two-byte PCF8575 transfers with an address-scoped software latch.
 * @details Texas Instruments SCPS121I specifies low-port byte first with no register address.
 */
#include "pcf8575.h"

#include <array>
#include <mutex>

#include "hardware_io.h"

namespace fcplcn {
namespace {
constexpr char kBusId[] = "isolated-sensors";
constexpr std::uint8_t kFirstAddress = 0x20;
constexpr std::uint8_t kLastAddress = 0x27;

/** @brief Keep the last acknowledged command separate from electrical readback. */
struct PortState {
    std::mutex mutex;
    std::uint16_t latch = 0xffff;
    bool known = false;
};

std::array<PortState, kLastAddress - kFirstAddress + 1> ports;

/**
 * @brief Find the shared state for one strapped address.
 * @param address PCF8575 address.
 * @return Port state for 0x20..0x27, or nullptr for a bad address.
 */
PortState* state_for(std::uint8_t address)
{
    if (address < kFirstAddress || address > kLastAddress)
        return nullptr;
    return &ports[address - kFirstAddress];
}

/**
 * @brief Send both port bytes and change the shadow only on acknowledgment.
 * @param address PCF8575 address.
 * @param port Shared state for the address, with its mutex held.
 * @param latch Latch bits in logical port order.
 * @return Shared I2C write result.
 */
esp_err_t write_latch(std::uint8_t address, PortState& port, std::uint16_t latch)
{
    const std::uint8_t bytes[]{static_cast<std::uint8_t>(latch),
                               static_cast<std::uint8_t>(latch >> 8)};
    const auto error = hardware_i2c_transmit(kBusId, address, bytes, sizeof(bytes));
    port.known = error == ESP_OK;
    if (port.known)
        port.latch = latch;
    return error;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Release the sixteen port pins.
 * @return ESP_OK after acknowledgment, or a validation/state/bus error.
 * @endcond
 */
esp_err_t Pcf8575::initialize() const
{
    return write(0xffff);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read the electrical pin levels without consulting output intent.
 * @param[out] levels Electrical HIGH bitmask, unchanged on I2C error.
 * @return ESP_OK or a validation/state/bus error.
 * @endcond
 */
esp_err_t Pcf8575::read(std::uint16_t& levels) const
{
    auto* port = state_for(address_);
    if (port == nullptr)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(port->mutex);
    std::uint8_t bytes[2]{};
    const auto error = hardware_i2c_receive(kBusId, address_, bytes, sizeof(bytes));
    if (error == ESP_OK)
        levels = static_cast<std::uint16_t>(bytes[0] | (std::uint16_t{bytes[1]} << 8));
    else
        port->known = false;
    return error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply an explicit complete latch and establish its software shadow.
 * @param latch Latch bits in logical port order.
 * @return ESP_OK after acknowledgment, or a validation/state/bus error.
 * @endcond
 */
esp_err_t Pcf8575::write(std::uint16_t latch) const
{
    auto* port = state_for(address_);
    if (port == nullptr)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(port->mutex);
    return write_latch(address_, *port, latch);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Change selected latch bits using the same address lock as full writes.
 * @param mask Bits to update.
 * @param values Latch values for selected bits.
 * @return ESP_OK, validation/bus error, or ESP_ERR_INVALID_STATE if the shadow is unknown.
 * @endcond
 */
esp_err_t Pcf8575::update(std::uint16_t mask, std::uint16_t values) const
{
    auto* port = state_for(address_);
    if (port == nullptr)
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(port->mutex);
    if (!port->known)
        return ESP_ERR_INVALID_STATE;
    return write_latch(
        address_, *port, static_cast<std::uint16_t>((port->latch & ~mask) | (values & mask)));
}

}  // namespace fcplcn
