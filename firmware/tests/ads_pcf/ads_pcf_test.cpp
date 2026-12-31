/**
 * @file ads_pcf_test.cpp
 * @brief ADS conversion and PCF expander behavior with scripted I2C exchanges.
 */
#include "hardware/ads1115.h"
#include "hardware/board_profile.h"
#include "hardware/hardware_io.h"
#include "hardware/pcf8575.h"

#include <array>
#include <cmath>
#include <cstdlib>
#include <deque>
#include <iostream>

#include "freertos/task.h"

namespace {
using fcplcn::Ads1115;
using fcplcn::Pcf8575;

#define CHECK(expression)                                                                          \
    do {                                                                                           \
        if (!(expression)) {                                                                       \
            std::cerr << __FILE__ << ':' << __LINE__ << ": " #expression << '\n';                  \
            std::abort();                                                                          \
        }                                                                                          \
    } while (false)

enum class Transfer { ReadRegister, WriteRegister, Receive, Transmit };

struct Step {
    Transfer transfer;
    std::uint8_t address;
    int reg;
    std::array<std::uint8_t, 2> bytes;
    esp_err_t result = ESP_OK;
    std::int64_t elapsedUs = 0;
};

std::deque<Step> steps;
std::int64_t clockUs = 0;
BoardProfile profile{};

/**
 * @brief Match the next scripted I2C operation and advance the test sequence.
 * @param transfer Expected I2C transaction type.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param length Number of bytes in the transfer.
 * @return Scripted response for the matching bus transaction.
 */
Step consume(
    Transfer transfer, std::string_view bus, std::uint8_t address, int reg, std::size_t length)
{
    CHECK(!steps.empty());
    const auto next = steps.front();
    steps.pop_front();
    CHECK(bus == "peripherals");
    CHECK(length == next.bytes.size());
    CHECK(transfer == next.transfer && address == next.address && reg == next.reg);
    clockUs += next.elapsedUs;
    return next;
}

/** @brief Check signed ADC conversion results. */
void ads_signed()
{
    constexpr auto addr = std::uint8_t{0x4a};
    steps = {
        {Transfer::ReadRegister, addr, 1, {0x85, 0x83}},
        {Transfer::WriteRegister, addr, 1, {0xeb, 0xe3}},
        {Transfer::ReadRegister, addr, 1, {0x6b, 0xe3}},
        {Transfer::ReadRegister, addr, 1, {0xeb, 0xe3}},
        {Transfer::ReadRegister, addr, 0, {0x80, 0x00}},
    };
    const Ads1115 adc(addr);
    Ads1115::Sample result;
    const Ads1115::Options options{
        Ads1115::Input::Single2, Ads1115::Range::Millivolts256, Ads1115::Rate::Sps860};
    CHECK(adc.sample(options, result) == ESP_OK);
    CHECK(result.counts == -32768 && std::abs(result.volts + 0.256F) < 0.000001F);
    CHECK(clockUs >= 1000);
}

/** @brief Check ADC conversion readiness before reading a sample. */
void ads_busy()
{
    constexpr auto addr = std::uint8_t{0x48};
    steps = {
        {Transfer::ReadRegister, addr, 1, {0x00, 0x83}},
        {Transfer::WriteRegister, addr, 1, {0x19, 0x03}},
        {Transfer::ReadRegister, addr, 1, {0x19, 0x03}},
        {Transfer::ReadRegister, addr, 1, {0x99, 0x03}},
        {Transfer::WriteRegister, addr, 1, {0x99, 0x03}},
        {Transfer::ReadRegister, addr, 1, {0x99, 0x03}},
        {Transfer::ReadRegister, addr, 0, {0x40, 0x00}},
    };
    const Ads1115 adc;
    Ads1115::Sample result;
    const Ads1115::Options options{
        Ads1115::Input::Diff03, Ads1115::Range::Millivolts512, Ads1115::Rate::Sps8};
    CHECK(adc.sample(options, result) == ESP_OK);
    CHECK(result.counts == 16384 && std::abs(result.volts - 0.256F) < 0.000001F);
}

/** @brief Check error handling for failed ADS transactions. */
void ads_faults()
{
    const Ads1115 adc;
    Ads1115::Sample result{123, 1.0F};
    CHECK(Ads1115(0x20).sample({}, result) == ESP_ERR_INVALID_ARG);
    CHECK(adc.sample({}, result, 0) == ESP_ERR_INVALID_ARG);
    CHECK(adc.sample({static_cast<Ads1115::Input>(8)}, result) == ESP_ERR_INVALID_ARG);
    constexpr auto addr = std::uint8_t{0x48};
    steps = {{Transfer::ReadRegister, addr, 1, {}, ESP_ERR_NOT_FOUND}};
    CHECK(adc.sample({}, result) == ESP_ERR_NOT_FOUND);
    steps = {
        {Transfer::ReadRegister, addr, 1, {0x85, 0x83}},
        {Transfer::WriteRegister, addr, 1, {0xc3, 0x83}},
        {Transfer::ReadRegister, addr, 1, {0xc5, 0x83}},
    };
    CHECK(adc.sample({}, result) == ESP_ERR_INVALID_RESPONSE);
    steps = {
        {Transfer::ReadRegister, addr, 1, {0x85, 0x83}},
        {Transfer::WriteRegister, addr, 1, {0xc3, 0x83}},
        {Transfer::ReadRegister, addr, 1, {0x43, 0x83}},
    };
    CHECK(adc.sample({}, result, 1) == ESP_ERR_TIMEOUT);
    steps = {
        {Transfer::ReadRegister, addr, 1, {0x85, 0x83}},
        {Transfer::WriteRegister, addr, 1, {0xc3, 0x83}},
        {Transfer::ReadRegister, addr, 1, {0xc3, 0x83}},
        {Transfer::ReadRegister, addr, 0, {0x7f, 0xff}, ESP_OK, 1000},
    };
    CHECK(adc.sample({}, result, 1) == ESP_ERR_TIMEOUT);
    CHECK(result.counts == 123 && result.volts == 1.0F);
}

/** @brief Check mapping of named ADC inputs. */
void ads_named()
{
    Ads1115::Sample result{123, 1.0F};
    CHECK(fcplcn::analog_input_read("sensA-0/1", result) == ESP_ERR_NOT_FOUND);

    constexpr auto addr = std::uint8_t{0x4a};
    constexpr std::array ids{"sensA-0/1", "sensA-0/2", "sensA-0/3", "sensA-0/4"};
    constexpr std::array<std::uint8_t, 4> mux{0xc3, 0xd3, 0xe3, 0xf3};
    auto& devices = profile.onboardI2c.emplace();
    devices.ads1115Address = addr;
    for (std::size_t channel = 0; channel < ids.size(); ++channel)
        devices.analogInputs[channel].id = ids[channel];

    CHECK(fcplcn::analog_input_read("sens-0/1", result) == ESP_ERR_NOT_FOUND);
    CHECK(fcplcn::analog_input_read("sensa-0/1", result) == ESP_ERR_NOT_FOUND);
    CHECK(fcplcn::analog_input_read("sensA-0/5", result) == ESP_ERR_NOT_FOUND);
    CHECK(result.counts == 123 && result.volts == 1.0F);

    for (std::size_t channel = 0; channel < ids.size(); ++channel) {
        steps = {
            {Transfer::ReadRegister, addr, 1, {0x85, 0x83}},
            {Transfer::WriteRegister, addr, 1, {mux[channel], 0x83}},
            {Transfer::ReadRegister, addr, 1, {mux[channel], 0x83}},
            {Transfer::ReadRegister, addr, 0, {0x40, 0x00}},
        };
        CHECK(fcplcn::analog_input_read(ids[channel], result) == ESP_OK);
        CHECK(result.counts == 16384 && std::abs(result.volts - 2.048F) < 0.000001F);
        CHECK(steps.empty());
    }

    steps = {{Transfer::ReadRegister, addr, 1, {}, ESP_ERR_TIMEOUT}};
    CHECK(fcplcn::analog_input_read(ids[0], result) == ESP_ERR_TIMEOUT);
    CHECK(result.counts == 16384 && std::abs(result.volts - 2.048F) < 0.000001F);
}

/** @brief Check preservation of the PCF output latch. */
void pcf_latch()
{
    constexpr auto addr = std::uint8_t{0x20};
    const Pcf8575 port;
    CHECK(port.update(1, 0) == ESP_ERR_INVALID_STATE);
    steps = {
        {Transfer::Transmit, addr, -1, {0xff, 0xff}},
        {Transfer::Receive, addr, -1, {0x7f, 0x7e}},
        {Transfer::Transmit, addr, -1, {0xfe, 0x7f}},
        {Transfer::Transmit, addr, -1, {0xff, 0x7f}},
    };
    CHECK(port.initialize() == ESP_OK);
    std::uint16_t levels = 0;
    CHECK(port.read(levels) == ESP_OK && levels == 0x7e7f);
    // Both instances own the same latch. Reading an externally low input did not change it.
    CHECK(Pcf8575(addr).update(0x8001, 0x0000) == ESP_OK);
    CHECK(port.update(0x0001, 0xffff) == ESP_OK);
}

/** @brief Check recovery from failed PCF transactions. */
void pcf_faults()
{
    constexpr auto addr = std::uint8_t{0x27};
    steps = {
        {Transfer::Transmit, addr, -1, {0xcd, 0xab}},
        {Transfer::Transmit, addr, -1, {0x00, 0x00}, ESP_ERR_TIMEOUT},
        {Transfer::Receive, addr, -1, {0x55, 0xaa}},
        {Transfer::Transmit, addr, -1, {0xcd, 0xab}},
        {Transfer::Receive, addr, -1, {}, ESP_ERR_NOT_FOUND},
        {Transfer::Transmit, addr, -1, {0xff, 0xff}},
    };
    const Pcf8575 port(addr);
    CHECK(Pcf8575(0x28).initialize() == ESP_ERR_INVALID_ARG);
    CHECK(port.write(0xabcd) == ESP_OK);
    CHECK(port.write(0) == ESP_ERR_TIMEOUT);
    CHECK(port.update(0x0010, 0) == ESP_ERR_INVALID_STATE);
    std::uint16_t levels = 0;
    CHECK(port.read(levels) == ESP_OK && levels == 0xaa55);
    CHECK(port.update(0x0010, 0) == ESP_ERR_INVALID_STATE);
    CHECK(port.write(0xabcd) == ESP_OK);
    CHECK(port.read(levels) == ESP_ERR_NOT_FOUND && levels == 0xaa55);
    CHECK(port.update(0x0010, 0) == ESP_ERR_INVALID_STATE);
    CHECK(port.initialize() == ESP_OK);
}
}  // namespace

/**
 * @brief Supply the board capabilities used by the test driver.
 * @return Board profile selected for the test.
 */
const BoardProfile& board_profile_active()
{
    return profile;
}

/**
 * @brief Read registers from an addressed peripheral in the bus model.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_read(std::string_view bus,
                            std::uint8_t address,
                            std::uint8_t reg,
                            std::uint8_t* data,
                            std::size_t length)
{
    const auto step = consume(Transfer::ReadRegister, bus, address, reg, length);
    if (step.result == ESP_OK) {
        data[0] = step.bytes[0];
        data[1] = step.bytes[1];
    }
    return step.result;
}

/**
 * @brief Apply a register write to the addressed peripheral model.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param reg Peripheral register address.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_write(std::string_view bus,
                             std::uint8_t address,
                             std::uint8_t reg,
                             const std::uint8_t* data,
                             std::size_t length)
{
    const auto step = consume(Transfer::WriteRegister, bus, address, reg, length);
    CHECK(data[0] == step.bytes[0] && data[1] == step.bytes[1]);
    return step.result;
}

/**
 * @brief Consume a scripted raw I2C read.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_receive(std::string_view bus,
                               std::uint8_t address,
                               std::uint8_t* data,
                               std::size_t length)
{
    const auto step = consume(Transfer::Receive, bus, address, -1, length);
    if (step.result == ESP_OK) {
        data[0] = step.bytes[0];
        data[1] = step.bytes[1];
    }
    return step.result;
}

/**
 * @brief Consume a scripted raw I2C write.
 * @param bus Identifier or handle of the simulated bus.
 * @param address Address of the simulated peripheral.
 * @param data Buffer used for the test transfer.
 * @param length Number of bytes in the transfer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t hardware_i2c_transmit(std::string_view bus,
                                std::uint8_t address,
                                const std::uint8_t* data,
                                std::size_t length)
{
    const auto step = consume(Transfer::Transmit, bus, address, -1, length);
    CHECK(data[0] == step.bytes[0] && data[1] == step.bytes[1]);
    return step.result;
}

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    return clockUs;
}

/**
 * @brief Simulate a FreeRTOS worker delay.
 * @param ticks FreeRTOS ticks to wait.
 */
void vTaskDelay(TickType_t ticks)
{
    clockUs += 1000LL * ticks;
}

/**
 * @brief Replay the requested ADS or PCF transaction sequence.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    CHECK(argc == 2);
    const std::string_view name = argv[1];
    if (name == "ads_signed")
        ads_signed();
    else if (name == "ads_busy")
        ads_busy();
    else if (name == "ads_faults")
        ads_faults();
    else if (name == "ads_named")
        ads_named();
    else if (name == "pcf_latch")
        pcf_latch();
    else if (name == "pcf_faults")
        pcf_faults();
    else
        CHECK(false);
    CHECK(steps.empty());
}
