/**
 * @file test_driver.h
 * @brief Host test controls for GPIO and I2C bus model with register-level fault injection.
 */
#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>
#include "esp_err.h"

namespace io_test {
struct Transfer {
    std::string operation;
    int bus;
    std::uint8_t address;
    std::uint16_t reg;
    std::vector<std::uint8_t> data;
    int timeout;
};

enum class GpioOperation { Level, Direction, Pull };

struct GpioCall {
    GpioOperation operation;
    int pin;
    int value;
};

/**
 * @brief Change whether the peripheral acknowledges transactions.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param present Whether the device should respond.
 */
void set_present(int bus, std::uint8_t address, bool present);
/**
 * @brief Attach the simulated CH32 input and relay interface.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void set_ch32_device(int bus, std::uint8_t address);
/**
 * @brief Emulate a peripheral that transfers raw bytes without a register selector.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void set_raw_device(int bus, std::uint8_t address);
/**
 * @brief Inject sample counts for the board ADC channels.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param counts ADC sample counts for each input.
 */
void set_adc_inputs(int bus, std::uint8_t address, const std::array<std::uint16_t, 4>& counts);
/**
 * @brief Set physical card presence and the next mount outcome.
 * @param present Whether the device should respond.
 * @param mountError Result to inject when mounting the card.
 */
void set_sd_card(bool present, esp_err_t mountError = ESP_OK);
/**
 * @brief Model an in-use card that cannot be remounted.
 * @param busy Whether the simulated device is in use.
 */
void set_sd_busy(bool busy);
/**
 * @brief Count attempts to mount the removable medium.
 * @return Number of card mount attempts.
 */
unsigned sd_mount_attempts();
/**
 * @brief Set the digital levels sampled by the bus peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param levels Pin levels to force under the mask.
 */
void input_levels(int bus, std::uint8_t address, std::uint16_t levels);
/**
 * @brief Inject an error on the next read from this peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_next_read(int bus, std::uint8_t address);
/**
 * @brief Schedule a read failure after a known number of successes.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param successfulReads Reads that should succeed before the injected error.
 */
void fail_read_after(int bus, std::uint8_t address, int successfulReads);
/**
 * @brief Fail the next write to this peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_next_write(int bus, std::uint8_t address);
/**
 * @brief Fail the next output change for a selected pin.
 * @param gpio GPIO number in the board profile.
 */
void fail_next_gpio_write(int gpio);
/**
 * @brief Schedule a write failure after a known number of successes.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param successfulWrites Writes that should succeed before the injected error.
 */
void fail_write_after(int bus, std::uint8_t address, int successfulWrites);
// Wire-independent EMI injection; registers use the BANK=0 canonical map.
/**
 * @brief Simulate a reset of one expander while the PLC remains running.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void reset_mcp(int bus, std::uint8_t address);
/**
 * @brief Change a register without informing the firmware cache.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_register(int bus, std::uint8_t address, std::uint8_t reg, std::uint8_t value);
/**
 * @brief Change both bytes of a modeled register pair.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_pair(int bus, std::uint8_t address, std::uint8_t reg, std::uint16_t value);
/**
 * @brief Override selected GPIO levels independently of the latch.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param mask Bits affected by the simulated change.
 * @param levels Pin levels to force under the mask.
 */
void force_gpio(int bus, std::uint8_t address, std::uint16_t mask, std::uint16_t levels);
/**
 * @brief Apply a byte mask to the next returned register image.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param byteOffset Byte to alter in the next reply.
 * @param xorMask Bits to toggle in the selected byte.
 */
void corrupt_next_read(int bus, std::uint8_t address, std::size_t byteOffset, std::uint8_t xorMask);
/**
 * @brief Acknowledge the next change internally but return a bus error.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void nack_after_next_write(int bus, std::uint8_t address);
/**
 * @brief Simulate a successful write that leaves the device unchanged.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void ignore_next_write(int bus, std::uint8_t address);
/**
 * @brief Drop the next write to a particular register.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 */
void ignore_next_write_to(int bus, std::uint8_t address, std::uint8_t reg);
/**
 * @brief Report an error after applying a specific register write.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 */
void nack_after_next_write_to(int bus, std::uint8_t address, std::uint8_t reg);
/**
 * @brief Reject verification of the next output latch update.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_readback_after_next_latch_write(int bus, std::uint8_t address);
/**
 * @brief Suppress a request to energize a latched output.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void ignore_next_nonzero_latch_write(int bus, std::uint8_t address);
// Physical register values, independent of IOCON.BANK/SEQOP wire mapping.
/**
 * @brief Inspect a register pair on an addressed device.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @return Combined value of the selected register pair.
 */
std::uint16_t register_pair(int bus, std::uint8_t address, std::uint8_t reg);
/**
 * @brief Inspect the recorded I2C transaction sequence.
 * @return Captured bus transactions in order.
 */
std::vector<Transfer> transfers();
/**
 * @brief Inspect calls made to the simulated GPIO driver.
 * @return Captured GPIO operations in order.
 */
const std::vector<GpioCall>& gpio_calls();
/**
 * @brief Move the fixture clock forward to exercise timed transitions.
 * @param ms Duration in milliseconds.
 */
void advance(std::uint32_t ms);
/**
 * @brief Advance the clock during the next matching simulated read.
 * @param ms Duration in milliseconds.
 * @param address Peripheral to delay, or -1 for any address.
 */
void elapse_next_read_ms(std::uint32_t ms, int address = -1);
/**
 * @brief Count background worker registrations.
 * @return Number of background workers requested.
 */
unsigned worker_creations();
/**
 * @brief Count requests for new master bus handles.
 * @return Number of bus instances created.
 */
unsigned bus_creations();
/**
 * @brief Reject a bounded number of bus initialization attempts.
 * @param bus Identifier or handle of the simulated bus.
 * @param attempts Number of failures to inject before success.
 */
void set_bus_create_failures(int bus, unsigned attempts);
/**
 * @brief Reject a bounded number of bus reset attempts.
 * @param bus Identifier or handle of the simulated bus.
 * @param attempts Number of failures to inject before success.
 */
void set_bus_reset_failures(int bus, unsigned attempts);
/**
 * @brief Count attempts to recover one bus.
 * @param bus Identifier or handle of the simulated bus.
 * @return Number of bus recovery attempts.
 */
unsigned bus_reset_attempts(int bus);
/**
 * @brief Add a delay to expose overlapping transactions.
 * @param milliseconds Elapsed time in milliseconds.
 */
void transfer_delay(unsigned milliseconds);
/**
 * @brief Read peak transaction concurrency for one bus.
 * @param bus Identifier or handle of the simulated bus.
 * @return Peak number of operations in progress together.
 */
unsigned max_parallel(int bus);
}  // namespace io_test
