/**
 * @file eeprom_24c02.cpp
 * @brief One-byte addresses and page-safe updates for 24C02 EEPROMs.
 * @details Wire protocol and write behavior follow Microchip DS20006111A and DS20001709L.
 */
#include "eeprom_24c02.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <mutex>

#include "eeprom_ready.h"
#include "hardware_io.h"

namespace fcplcn {
namespace {
constexpr std::size_t kPageBytes = 8;
constexpr std::size_t kReadChunkBytes = 32;
constexpr std::uint32_t kWriteTimeoutMs = 10;
std::mutex memory_mutex;

/** @brief Check the entire address range before issuing an I2C transaction.
 * @param address Borrowed device address.
 * @param offset First byte address.
 * @param data Buffer, checked only for nullness.
 * @param length Requested number of bytes.
 * @return True when the transaction fits in the chip.
 */
bool valid_request(std::uint8_t address, std::size_t offset, const void* data, std::size_t length)
{
    return address >= 0x50 && address <= 0x57 && data != nullptr && offset < kEeprom24c02Capacity
           && length != 0 && length <= kEeprom24c02Capacity - offset;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read bytes using the external EEPROM's one-byte word address.
 * @param address Seven-bit slave address.
 * @param offset Byte address in the selected EEPROM.
 * @param[out] data Destination of at least length bytes.
 * @param length Byte count whose complete range fits the chip.
 * @return ESP_OK or the first argument, readiness or transport error.
 * @endcond
 */
esp_err_t
eeprom_24c02_read(std::uint8_t address, std::size_t offset, std::uint8_t* data, std::size_t length)
{
    if (!valid_request(address, offset, data, length))
        return ESP_ERR_INVALID_ARG;
    const std::lock_guard<std::mutex> lock(memory_mutex);
    auto result = eeprom_detail::wait_ready(kPeripheralI2cBusId, address, kWriteTimeoutMs);
    if (result != ESP_OK)
        return result;
    for (std::size_t done = 0; done < length;) {
        const auto count = std::min(kReadChunkBytes, length - done);
        result = hardware_i2c_read(kPeripheralI2cBusId,
                                   address,
                                   static_cast<std::uint8_t>(offset + done),
                                   data + done,
                                   count);
        if (result != ESP_OK)
            return result;
        done += count;
    }
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Program changed bytes and validate them by readback after the device acknowledges.
 * @param address Seven-bit slave address.
 * @param offset Byte address in the selected EEPROM.
 * @param data Borrowed bytes to program.
 * @param length Byte count whose complete range fits the chip.
 * @return ESP_OK, a verification refusal or the first readiness/transport error.
 * @endcond
 */
esp_err_t eeprom_24c02_write(std::uint8_t address,
                             std::size_t offset,
                             const std::uint8_t* data,
                             std::size_t length)
{
    if (!valid_request(address, offset, data, length))
        return ESP_ERR_INVALID_ARG;
    const std::lock_guard<std::mutex> lock(memory_mutex);
    auto result = eeprom_detail::wait_ready(kPeripheralI2cBusId, address, kWriteTimeoutMs);
    if (result != ESP_OK)
        return result;
    std::array<std::uint8_t, kPageBytes> existing{};
    for (std::size_t done = 0; done < length;) {
        const auto reg = static_cast<std::uint8_t>(offset + done);
        const auto count = std::min(length - done, kPageBytes - reg % kPageBytes);
        result = hardware_i2c_read(kPeripheralI2cBusId, address, reg, existing.data(), count);
        if (result != ESP_OK)
            return result;
        if (std::memcmp(existing.data(), data + done, count) != 0) {
            result = hardware_i2c_write(kPeripheralI2cBusId, address, reg, data + done, count);
            if (result != ESP_OK)
                return result;
            result = eeprom_detail::wait_ready(kPeripheralI2cBusId, address, kWriteTimeoutMs);
            if (result != ESP_OK)
                return result;
            result = hardware_i2c_read(kPeripheralI2cBusId, address, reg, existing.data(), count);
            if (result != ESP_OK)
                return result;
            if (std::memcmp(existing.data(), data + done, count) != 0)
                return ESP_ERR_INVALID_RESPONSE;
        }
        done += count;
    }
    return ESP_OK;
}

}  // namespace fcplcn
