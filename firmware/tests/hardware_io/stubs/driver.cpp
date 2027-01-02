/**
 * @file driver.cpp
 * @brief GPIO and I2C bus model with register-level fault injection.
 */
#include "test_driver.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "freertos/task.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <thread>

struct FakeI2cBus {
    int index;
};

struct FakeI2cDevice {
    FakeI2cBus* bus;
    std::uint8_t address;
};

namespace {
struct Device {
    bool present = false, failRead = false, failWrite = false, nackAfterWrite = false,
         ignoreWrite = false, failLatchReadback = false, ignoreOnLatch = false;
    int readCountdown = -1, writeCountdown = -1, ignoreRegister = -1, nackRegister = -1;
    std::array<std::uint8_t, 256> regs{};
    std::uint16_t inputs = 0xffff, forcedGpioMask = 0, forcedGpioLevels = 0;
    std::size_t corruptOffset = 0;
    std::uint8_t corruptXor = 0;
    bool raw = false;
    bool adc = false;
    bool ch32 = false;
    std::uint16_t adcConfig = 0x8583;
    std::array<std::uint16_t, 4> adcCounts{};
};

std::array<std::array<Device, 128>, 2> devices;
std::array<std::uint8_t, 8192> framBytes{};
std::array<FakeI2cBus, 2> buses{{{0}, {1}}};
std::vector<std::unique_ptr<FakeI2cDevice>> handles;
std::vector<io_test::Transfer> history;
std::vector<io_test::GpioCall> gpioHistory;
std::mutex mutex;
std::atomic<std::int64_t> timeUs{1000000};
std::atomic<std::int64_t> nextReadElapsedUs{0};
int delayedReadAddress = -1;
std::atomic<unsigned> workers{0}, busCount{0}, delayMs{0};
std::array<std::atomic<unsigned>, 2> active{}, peak{};
std::array<unsigned, 2> busCreateFailures{}, busResetFailures{}, busResetAttempts{};
std::array<int, 64> gpioLevels{};
int failedGpio = -1;

struct Defaults {
    /** @brief Seed the test bus with its default peripheral register values. */
    Defaults()
    {
        for (auto address : {0x20, 0x21, 0x68})
            devices[0][address].present = true;
        devices[1][0x44].present = true;
        for (auto& bus : devices)
            for (auto& d : bus) {
                d.regs[0] = 0xff;
                d.regs[1] = 0xff;
            }
    }
} defaults;

struct Transaction {
    int bus;

    /**
     * @brief Track a simulated bus transaction until its scope ends.
     * @param b Bus whose active transactions are counted.
     */
    explicit Transaction(int b) : bus(b)
    {
        const auto n = ++active[b];
        auto old = peak[b].load();
        while (old < n && !peak[b].compare_exchange_weak(old, n)) {
        }
        if (delayMs)
            std::this_thread::sleep_for(std::chrono::milliseconds(delayMs.load()));
    }

    /** @brief Release the fixture's active transaction counter. */
    ~Transaction()
    {
        --active[bus];
    }
};

/**
 * @brief Combine two adjacent byte registers into a word.
 * @param d Register state of the simulated peripheral.
 * @param reg Peripheral register address.
 * @return Little-endian value formed from two adjacent registers.
 */
std::uint16_t pair(const Device& d, std::uint8_t reg)
{
    return d.regs[reg] | (static_cast<std::uint16_t>(d.regs[reg + 1]) << 8);
}

/**
 * @brief Identify the MCP expander addressed by this transaction.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @return True for devices modeled as MCP expanders.
 */
bool is_mcp(int bus, std::uint8_t address)
{
    return bus == 0 && (address == 0x20 || address == 0x21);
}

// Microchip DS20001952C table 3-1 and section 3.2.1. In byte mode,
// BANK=0 toggles A/B addresses; BANK=1 repeats the same register.
/**
 * @brief Translate a wire register into the modeled MCP register layout.
 * @param d Register state of the simulated peripheral.
 * @param wire Register number observed on the bus.
 * @return Internal register index for the selected addressing mode.
 */
int canonical_register(const Device& d, std::uint8_t wire)
{
    if (!(d.regs[0x0a] & 0x80))
        return wire <= 0x15 ? wire : -1;
    if (wire <= 0x0a)
        return wire * 2;
    if (wire >= 0x10 && wire <= 0x1a)
        return (wire - 0x10) * 2 + 1;
    return -1;
}

/**
 * @brief Apply register auto-increment and banking rules.
 * @param d Register state of the simulated peripheral.
 * @param wire Register number observed on the bus.
 * @return Register selected for the following byte.
 */
std::uint8_t next_register(const Device& d, std::uint8_t wire)
{
    const auto iocon = d.regs[0x0a];
    if (iocon & 0x20)
        return (iocon & 0x80) ? wire : static_cast<std::uint8_t>(wire ^ 1);
    return wire >= ((iocon & 0x80) ? 0x1a : 0x15) ? 0 : static_cast<std::uint8_t>(wire + 1);
}

/**
 * @brief Update a register and its modeled side effects.
 * @param d Register state of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param value Byte written to the modeled register.
 */
void write_canonical(Device& d, std::uint8_t reg, std::uint8_t value)
{
    if (reg == 0x0a || reg == 0x0b) {
        d.regs[0x0a] = d.regs[0x0b] = value & 0xfe;
        return;
    }
    if (reg == 0x12 || reg == 0x13) {
        d.regs[reg + 2] = value;
        return;
    }
    if (reg == 0x0e || reg == 0x0f || reg == 0x10 || reg == 0x11)
        return;
    d.regs[reg] = value;
}

/**
 * @brief Restore peripheral registers to their power-on state.
 * @param d Register state of the simulated peripheral.
 */
void reset_registers(Device& d)
{
    d.regs.fill(0);
    d.regs[0] = d.regs[1] = 0xff;
}

/**
 * @brief Read a modeled register including any forced input levels.
 * @param d Register state of the simulated peripheral.
 * @param reg Peripheral register address.
 * @return Register byte including injected signal levels.
 */
std::uint8_t read_canonical(const Device& d, std::uint8_t reg)
{
    if (reg != 0x12 && reg != 0x13)
        return d.regs[reg];
    const auto direction = pair(d, 0), latch = pair(d, 0x14), polarity = pair(d, 2);
    const auto physical = static_cast<std::uint16_t>((d.inputs & direction) | (latch & ~direction));
    const auto levels = static_cast<std::uint16_t>((physical & ~d.forcedGpioMask)
                                                   | (d.forcedGpioLevels & d.forcedGpioMask));
    const auto gpio = static_cast<std::uint16_t>(levels ^ (polarity & direction));
    return reg == 0x12 ? static_cast<std::uint8_t>(gpio) : static_cast<std::uint8_t>(gpio >> 8);
}
}  // namespace

namespace io_test {
/**
 * @brief Emulate a peripheral that transfers raw bytes without a register selector.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void set_raw_device(int bus, std::uint8_t address)
{
    const std::lock_guard<std::mutex> lock(mutex);
    auto& device = devices[bus][address];
    device.present = true;
    device.raw = true;
}

/**
 * @brief Attach the simulated CH32 input and relay interface.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void set_ch32_device(int bus, std::uint8_t address)
{
    const std::lock_guard lock(mutex);
    auto& device = devices[bus][address];
    device.present = true;
    device.ch32 = true;
}

/**
 * @brief Inspect calls made to the simulated GPIO driver.
 * @return Captured GPIO operations in order.
 */
const std::vector<GpioCall>& gpio_calls()
{
    return gpioHistory;
}

/**
 * @brief Change whether the peripheral acknowledges transactions.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param value Sample or setting supplied to the fixture.
 */
void set_present(int bus, std::uint8_t address, bool value)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].present = value;
}

/**
 * @brief Inject sample counts for the board ADC channels.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param counts ADC sample counts for each input.
 */
void set_adc_inputs(int bus, std::uint8_t address, const std::array<std::uint16_t, 4>& counts)
{
    const std::lock_guard<std::mutex> lock(mutex);
    auto& device = devices[bus][address];
    device.present = true;
    device.adc = true;
    device.adcCounts = counts;
}

/**
 * @brief Set the digital levels sampled by the bus peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param value Bit mask of the simulated input levels.
 */
void input_levels(int bus, std::uint8_t address, std::uint16_t value)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].inputs = value;
}

/**
 * @brief Inject an error on the next read from this peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_next_read(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].failRead = true;
}

/**
 * @brief Schedule a read failure after a known number of successes.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param successfulReads Reads that should succeed before the injected error.
 */
void fail_read_after(int bus, std::uint8_t address, int successfulReads)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].readCountdown = successfulReads;
}

/**
 * @brief Fail the next write to this peripheral.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_next_write(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].failWrite = true;
}

/**
 * @brief Fail the next output change for a selected pin.
 * @param gpio GPIO number in the board profile.
 */
void fail_next_gpio_write(int gpio)
{
    std::lock_guard<std::mutex> l(mutex);
    failedGpio = gpio;
}

/**
 * @brief Schedule a write failure after a known number of successes.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param successfulWrites Writes that should succeed before the injected error.
 */
void fail_write_after(int bus, std::uint8_t address, int successfulWrites)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].writeCountdown = successfulWrites;
}

/**
 * @brief Simulate a reset of one expander while the PLC remains running.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void reset_mcp(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    reset_registers(devices[bus][address]);
}

/**
 * @brief Change a register without informing the firmware cache.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_register(int bus, std::uint8_t address, std::uint8_t reg, std::uint8_t value)
{
    std::lock_guard<std::mutex> l(mutex);
    auto& d = devices[bus][address];
    if (reg == 0x0a || reg == 0x0b)
        d.regs[0x0a] = d.regs[0x0b] = value & 0xfe;
    else
        d.regs[reg] = value;
}

/**
 * @brief Change both bytes of a modeled register pair.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param value Sample or setting supplied to the fixture.
 */
void corrupt_pair(int bus, std::uint8_t address, std::uint8_t reg, std::uint16_t value)
{
    corrupt_register(bus, address, reg, static_cast<std::uint8_t>(value));
    corrupt_register(bus, address, reg + 1, static_cast<std::uint8_t>(value >> 8));
}

/**
 * @brief Override selected GPIO levels independently of the latch.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param mask Bits affected by the simulated change.
 * @param levels Pin levels to force under the mask.
 */
void force_gpio(int bus, std::uint8_t address, std::uint16_t mask, std::uint16_t levels)
{
    std::lock_guard<std::mutex> l(mutex);
    auto& d = devices[bus][address];
    d.forcedGpioMask = mask;
    d.forcedGpioLevels = levels;
}

/**
 * @brief Apply a byte mask to the next returned register image.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param byteOffset Byte to alter in the next reply.
 * @param xorMask Bits to toggle in the selected byte.
 */
void corrupt_next_read(int bus, std::uint8_t address, std::size_t byteOffset, std::uint8_t xorMask)
{
    std::lock_guard<std::mutex> l(mutex);
    auto& d = devices[bus][address];
    d.corruptOffset = byteOffset;
    d.corruptXor = xorMask;
}

/**
 * @brief Acknowledge the next change internally but return a bus error.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void nack_after_next_write(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].nackAfterWrite = true;
}

/**
 * @brief Simulate a successful write that leaves the device unchanged.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void ignore_next_write(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].ignoreWrite = true;
}

/**
 * @brief Drop the next write to a particular register.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 */
void ignore_next_write_to(int bus, std::uint8_t address, std::uint8_t reg)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].ignoreRegister = reg;
}

/**
 * @brief Report an error after applying a specific register write.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 */
void nack_after_next_write_to(int bus, std::uint8_t address, std::uint8_t reg)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].nackRegister = reg;
}

/**
 * @brief Reject verification of the next output latch update.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void fail_readback_after_next_latch_write(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].failLatchReadback = true;
}

/**
 * @brief Suppress a request to energize a latched output.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 */
void ignore_next_nonzero_latch_write(int bus, std::uint8_t address)
{
    std::lock_guard<std::mutex> l(mutex);
    devices[bus][address].ignoreOnLatch = true;
}

/**
 * @brief Inspect a register pair on an addressed device.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @return Combined value of the selected register pair.
 */
std::uint16_t register_pair(int bus, std::uint8_t address, std::uint8_t reg)
{
    std::lock_guard<std::mutex> l(mutex);
    return pair(devices[bus][address], reg);
}

/**
 * @brief Inspect the recorded I2C transaction sequence.
 * @return Captured bus transactions in order.
 */
std::vector<Transfer> transfers()
{
    std::lock_guard<std::mutex> l(mutex);
    return history;
}

/**
 * @brief Move the fixture clock forward to exercise timed transitions.
 * @param ms Duration in milliseconds.
 */
void advance(std::uint32_t ms)
{
    timeUs += static_cast<std::int64_t>(ms) * 1000;
}

/**
 * @brief Advance the clock during the next matching simulated read.
 * @param ms Duration in milliseconds.
 * @param address Peripheral to delay, or -1 for any address.
 */
void elapse_next_read_ms(std::uint32_t ms, int address)
{
    std::lock_guard<std::mutex> lock(mutex);
    delayedReadAddress = address;
    nextReadElapsedUs = static_cast<std::int64_t>(ms) * 1000;
}

/**
 * @brief Count background worker registrations.
 * @return Number of background workers requested.
 */
unsigned worker_creations()
{
    return workers;
}

/**
 * @brief Count requests for new master bus handles.
 * @return Number of bus instances created.
 */
unsigned bus_creations()
{
    return busCount;
}

/**
 * @brief Reject a bounded number of bus initialization attempts.
 * @param bus Identifier or handle of the simulated bus.
 * @param attempts Number of failures to inject before success.
 */
void set_bus_create_failures(int bus, unsigned attempts)
{
    const std::lock_guard<std::mutex> lock(mutex);
    busCreateFailures[bus] = attempts;
}

/**
 * @brief Reject a bounded number of bus reset attempts.
 * @param bus Identifier or handle of the simulated bus.
 * @param attempts Number of failures to inject before success.
 */
void set_bus_reset_failures(int bus, unsigned attempts)
{
    const std::lock_guard<std::mutex> lock(mutex);
    busResetFailures[bus] = attempts;
}

/**
 * @brief Count attempts to recover one bus.
 * @param bus Identifier or handle of the simulated bus.
 * @return Number of bus recovery attempts.
 */
unsigned bus_reset_attempts(int bus)
{
    const std::lock_guard<std::mutex> lock(mutex);
    return busResetAttempts[bus];
}

/**
 * @brief Add a delay to expose overlapping transactions.
 * @param value Sample or setting supplied to the fixture.
 */
void transfer_delay(unsigned value)
{
    delayMs = value;
}

/**
 * @brief Read peak transaction concurrency for one bus.
 * @param bus Identifier or handle of the simulated bus.
 * @return Peak number of operations in progress together.
 */
unsigned max_parallel(int bus)
{
    return peak[bus];
}
}  // namespace io_test

/**
 * @brief Format an ESP error code for host diagnostics.
 * @param e ESP-IDF status to describe.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t e)
{
    switch (e) {
        case ESP_OK:
            return "ESP_OK";
        case ESP_ERR_TIMEOUT:
            return "ESP_ERR_TIMEOUT";
        case ESP_ERR_NOT_FOUND:
            return "ESP_ERR_NOT_FOUND";
        case ESP_ERR_INVALID_RESPONSE:
            return "ESP_ERR_INVALID_RESPONSE";
        case ESP_ERR_INVALID_ARG:
            return "ESP_ERR_INVALID_ARG";
        default:
            return "ESP_ERR_INVALID_STATE";
    }
}

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    return timeUs;
}

/**
 * @brief Model a ROM delay using the host fixture clock.
 * @param us Duration in microseconds.
 */
void esp_rom_delay_us(std::uint32_t us)
{
    timeUs += us;
}

/**
 * @brief Model a digital output level change.
 * @param gpio GPIO number in the board profile.
 * @param level Requested pin level.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_level(gpio_num_t gpio, std::uint32_t level)
{
    gpioHistory.push_back({io_test::GpioOperation::Level, gpio, level != 0});
    if (failedGpio == gpio) {
        failedGpio = -1;
        return ESP_FAIL;
    }
    gpioLevels.at(gpio) = level != 0;
    return ESP_OK;
}

/**
 * @brief Sample a simulated GPIO level.
 * @param gpio GPIO number in the board profile.
 * @return Zero for low or one for high.
 */
int gpio_get_level(gpio_num_t gpio)
{
    return gpioLevels.at(gpio);
}

/**
 * @brief Accept a pin configuration in the host GPIO model.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_config(const gpio_config_t*)
{
    return ESP_OK;
}

/**
 * @brief Record the direction selected for a modeled GPIO pin.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_direction(gpio_num_t gpio, gpio_mode_t mode)
{
    gpioHistory.push_back({io_test::GpioOperation::Direction, gpio, mode});
    return ESP_OK;
}

/**
 * @brief Model a GPIO pull resistor selection.
 * @param gpio GPIO number in the board profile.
 * @param mode Requested operating mode.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t gpio_set_pull_mode(gpio_num_t gpio, gpio_pull_mode_t mode)
{
    gpioHistory.push_back({io_test::GpioOperation::Pull, gpio, mode});
    return ESP_OK;
}

/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t*)
{
    ++workers;
    return pdPASS;
}

/**
 * @brief Simulate a FreeRTOS worker delay.
 * @param ticks FreeRTOS ticks to wait.
 */
void vTaskDelay(TickType_t ticks)
{
    io_test::advance(ticks);
}

/**
 * @brief Allocate a simulated I2C master with optional startup failure.
 * @param config Configuration supplied by the code under test.
 * @param output Destination for the requested result.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_new_master_bus(const i2c_master_bus_config_t* config, i2c_master_bus_handle_t* output)
{
    const bool internal = (config->sda_io_num == 4 && config->scl_io_num == 5)
                          || (config->sda_io_num == 2 && config->scl_io_num == 1)
                          || (config->sda_io_num == 8 && config->scl_io_num == 18)
                          || (config->sda_io_num == 15 && config->scl_io_num == 7);
    const bool external = (config->sda_io_num == 41 && config->scl_io_num == 42)
                          || (config->sda_io_num == 6 && config->scl_io_num == 7);
    const int index = internal ? 0 : external ? 1 : -1;
    if (index < 0)
        return ESP_ERR_INVALID_ARG;
    const std::lock_guard<std::mutex> lock(mutex);
    auto& remaining = busCreateFailures[index];
    if (remaining > 0) {
        --remaining;
        return ESP_FAIL;
    }
    *output = &buses[index];
    ++busCount;
    return ESP_OK;
}

/**
 * @brief Apply the configured recovery policy to a bus reset.
 * @param bus Identifier or handle of the simulated bus.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_bus_reset(i2c_master_bus_handle_t bus)
{
    const std::lock_guard<std::mutex> lock(mutex);
    ++busResetAttempts[bus->index];
    auto& remaining = busResetFailures[bus->index];
    if (remaining > 0) {
        --remaining;
        return ESP_ERR_TIMEOUT;
    }
    return ESP_OK;
}

/**
 * @brief Bind an addressed peripheral to the simulated bus.
 * @param bus Identifier or handle of the simulated bus.
 * @param config Configuration supplied by the code under test.
 * @param output Destination for the requested result.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_bus_add_device(i2c_master_bus_handle_t bus,
                                    const i2c_device_config_t* config,
                                    i2c_master_dev_handle_t* output)
{
    std::lock_guard<std::mutex> l(mutex);
    handles.push_back(std::make_unique<FakeI2cDevice>(
        FakeI2cDevice{bus, static_cast<std::uint8_t>(config->device_address)}));
    *output = handles.back().get();
    return ESP_OK;
}

/**
 * @brief Release the simulated I2C device handle.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_bus_rm_device(i2c_master_dev_handle_t)
{
    return ESP_OK;
}

/**
 * @brief Release the host bus model.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_del_master_bus(i2c_master_bus_handle_t)
{
    return ESP_OK;
}

/**
 * @brief Deliver a write transaction to the test device.
 * @param handle Handle of the simulated resource.
 * @param bytes Binary payload for this operation.
 * @param len Byte count for the transfer.
 * @param timeout Maximum wait permitted by the caller.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_transmit(i2c_master_dev_handle_t handle,
                              const std::uint8_t* bytes,
                              std::size_t len,
                              int timeout)
{
    Transaction transaction(handle->bus->index);
    std::lock_guard<std::mutex> l(mutex);
    auto& d = devices[handle->bus->index][handle->address];
    if (d.raw) {
        history.push_back(
            {"raw-write", handle->bus->index, handle->address, 0, {bytes, bytes + len}, timeout});
        if (!d.present || d.failWrite) {
            d.failWrite = false;
            return ESP_ERR_TIMEOUT;
        }
        std::copy_n(bytes, len, d.regs.begin());
        return ESP_OK;
    }
    if (len < 2)
        return ESP_ERR_INVALID_ARG;
    const bool fram = handle->bus->index == 0 && handle->address == 0x50;
    if (fram && len < 3)
        return ESP_ERR_INVALID_ARG;
    const auto first = fram ? 2U : 1U;
    const std::uint16_t offset =
        fram ? (static_cast<std::uint16_t>(bytes[0]) << 8) | bytes[1] : bytes[0];
    history.push_back({"write",
                       handle->bus->index,
                       handle->address,
                       offset,
                       {bytes + first, bytes + len},
                       timeout});
    if (!d.present || d.failWrite) {
        d.failWrite = false;
        return ESP_ERR_TIMEOUT;
    }
    if (d.writeCountdown == 0) {
        d.writeCountdown = -1;
        return ESP_ERR_TIMEOUT;
    }
    if (d.writeCountdown > 0)
        --d.writeCountdown;
    const bool ignoreRegister = d.ignoreRegister == bytes[0];
    if (ignoreRegister)
        d.ignoreRegister = -1;
    const bool ignoreOn = d.ignoreOnLatch && bytes[0] == 0x14 && len == 3 && (bytes[1] || bytes[2]);
    if (ignoreOn)
        d.ignoreOnLatch = false;
    const bool apply = !d.ignoreWrite && !ignoreRegister && !ignoreOn;
    d.ignoreWrite = false;
    if (fram) {
        for (std::size_t i = first; i < len; ++i)
            if (apply)
                framBytes[(offset + i - first) % framBytes.size()] = bytes[i];
        if (d.nackAfterWrite) {
            d.nackAfterWrite = false;
            return ESP_ERR_TIMEOUT;
        }
        return ESP_OK;
    }
    if (d.adc) {
        if (len != 3 || offset != 1)
            return ESP_ERR_INVALID_ARG;
        if (apply)
            d.adcConfig = (static_cast<std::uint16_t>(bytes[1]) << 8) | bytes[2] | 0x8000;
        return ESP_OK;
    }
    std::uint8_t pointer = bytes[0];
    for (std::size_t i = 1; i < len; ++i) {
        if (is_mcp(handle->bus->index, handle->address)) {
            const auto reg = canonical_register(d, pointer);
            if (apply && reg >= 0)
                write_canonical(d, static_cast<std::uint8_t>(reg), bytes[i]);
            pointer = next_register(d, pointer);
        } else {
            if (apply)
                d.regs[pointer] = bytes[i];
            ++pointer;
        }
    }
    if (d.failLatchReadback && bytes[0] == 0x14) {
        d.failLatchReadback = false;
        d.failRead = true;
    }
    if (d.nackAfterWrite || d.nackRegister == bytes[0]) {
        d.nackAfterWrite = false;
        d.nackRegister = -1;
        return ESP_ERR_TIMEOUT;
    }
    return ESP_OK;
}

/**
 * @brief Read raw peripheral bytes without an address phase.
 * @param handle Handle of the simulated resource.
 * @param out Buffer receiving the result.
 * @param len Byte count for the transfer.
 * @param timeout Maximum wait permitted by the caller.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t
i2c_master_receive(i2c_master_dev_handle_t handle, std::uint8_t* out, std::size_t len, int timeout)
{
    Transaction transaction(handle->bus->index);
    const std::lock_guard<std::mutex> lock(mutex);
    auto& device = devices[handle->bus->index][handle->address];
    history.push_back({"raw-read", handle->bus->index, handle->address, 0, {}, timeout});
    if (!device.raw || !device.present || device.failRead || device.readCountdown == 0) {
        device.failRead = false;
        if (device.readCountdown == 0)
            device.readCountdown = -1;
        return ESP_ERR_TIMEOUT;
    }
    if (device.readCountdown > 0)
        --device.readCountdown;
    if (delayedReadAddress < 0 || delayedReadAddress == handle->address)
        timeUs += nextReadElapsedUs.exchange(0);
    std::copy_n(device.regs.begin(), len, out);
    const auto port = static_cast<std::uint16_t>(pair(device, 0) & device.inputs);
    const auto levels = static_cast<std::uint16_t>(
        (port & ~device.forcedGpioMask) | (device.forcedGpioLevels & device.forcedGpioMask));
    if (len >= 1)
        out[0] = static_cast<std::uint8_t>(levels);
    if (len >= 2)
        out[1] = static_cast<std::uint8_t>(levels >> 8);
    return ESP_OK;
}

/**
 * @brief Read a simulated device after a register-selection write.
 * @param handle Handle of the simulated resource.
 * @param bytes Binary payload for this operation.
 * @param len Byte count for the transfer.
 * @param out Buffer receiving the result.
 * @param outlen Number of bytes requested from the device.
 * @param timeout Maximum wait permitted by the caller.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_transmit_receive(i2c_master_dev_handle_t handle,
                                      const std::uint8_t* bytes,
                                      std::size_t len,
                                      std::uint8_t* out,
                                      std::size_t outlen,
                                      int timeout)
{
    Transaction transaction(handle->bus->index);
    std::lock_guard<std::mutex> l(mutex);
    const bool fram = handle->bus->index == 0 && handle->address == 0x50;
    if (len != (fram ? 2U : 1U))
        return ESP_ERR_INVALID_ARG;
    const std::uint16_t offset =
        fram ? (static_cast<std::uint16_t>(bytes[0]) << 8) | bytes[1] : bytes[0];
    auto& d = devices[handle->bus->index][handle->address];
    history.push_back({"read", handle->bus->index, handle->address, offset, {}, timeout});
    if (!d.present || d.failRead) {
        d.failRead = false;
        return ESP_ERR_TIMEOUT;
    }
    if (d.readCountdown == 0) {
        d.readCountdown = -1;
        return ESP_ERR_TIMEOUT;
    }
    if (d.readCountdown > 0)
        --d.readCountdown;
    if (delayedReadAddress < 0 || delayedReadAddress == handle->address)
        timeUs += nextReadElapsedUs.exchange(0);
    if (d.adc) {
        const auto mux = (d.adcConfig >> 12) & 7;
        if (outlen != 2 || offset > 1 || (offset == 0 && mux < 4))
            return ESP_ERR_INVALID_ARG;
        const auto value = offset == 1 ? d.adcConfig : d.adcCounts[mux - 4];
        out[0] = static_cast<std::uint8_t>(value >> 8);
        out[1] = static_cast<std::uint8_t>(value);
        return ESP_OK;
    }
    std::uint8_t pointer = bytes[0];
    for (std::size_t i = 0; i < outlen; ++i) {
        if (fram)
            out[i] = framBytes[(offset + i) % framBytes.size()];
        else if (is_mcp(handle->bus->index, handle->address)) {
            const auto reg = canonical_register(d, pointer);
            out[i] = reg < 0 ? 0 : read_canonical(d, static_cast<std::uint8_t>(reg));
            pointer = next_register(d, pointer);
        } else if (d.ch32 && pointer == 0x04) {
            const auto directions = d.regs[0x02];
            const auto physical = (d.regs[0x03] & directions) | (d.regs[0x04] & ~directions);
            out[i] = (physical & ~d.forcedGpioMask) | (d.forcedGpioLevels & d.forcedGpioMask);
            ++pointer;
        } else
            out[i] = d.regs[pointer++];
    }
    if (d.corruptXor && d.corruptOffset < outlen) {
        out[d.corruptOffset] ^= d.corruptXor;
        d.corruptXor = 0;
    }
    return ESP_OK;
}

/**
 * @brief Check whether the emulated peripheral responds.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param timeout Maximum wait permitted by the caller.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t i2c_master_probe(i2c_master_bus_handle_t bus, std::uint16_t address, int timeout)
{
    // Like ESP-IDF, a zero-tick ISR wait cannot wait for an ordinary wire ACK.
    if (pdMS_TO_TICKS(timeout) == 0)
        return ESP_ERR_TIMEOUT;
    Transaction transaction(bus->index);
    std::lock_guard<std::mutex> l(mutex);
    history.push_back({"probe", bus->index, static_cast<std::uint8_t>(address), 0, {}, timeout});
    return devices[bus->index][address].present ? ESP_OK : ESP_ERR_NOT_FOUND;
}
