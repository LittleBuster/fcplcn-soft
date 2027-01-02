/**
 * @file io_test.cpp
 * @brief Relay, input, analog and storage behavior with simulated board hardware.
 */
#include "hardware/hardware_io.h"
#include "hardware/analog_inputs.h"
#include "hardware/board_gpio.h"
#include "hardware/board_profile.h"
#include "hardware/ch32v003.h"
#include "hardware/fram.h"
#include "hardware/microsd_monitor.h"
#include "hardware/ntc10k_codec.h"
#include "cJSON.h"
#include "test_driver.h"
#include "esp_timer.h"
#include "driver/i2c_master.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
#define CHECK(condition)                                                                           \
    do {                                                                                           \
        if (!(condition)) {                                                                        \
            std::fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #condition);                   \
            std::exit(1);                                                                          \
        }                                                                                          \
    } while (false)
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Collect the current service status for assertions.
 * @return Status fields as an owned JSON object.
 */
Json status()
{
    Json j(hardware_io_status_json(), cJSON_Delete);
    CHECK(j);
    return j;
}

/**
 * @brief Require a named JSON field and borrow its value.
 * @param j JSON object containing the requested data.
 * @param key Name of the requested entry.
 * @return Borrowed pointer to the requested member.
 */
cJSON* field(cJSON* j, const char* key)
{
    auto* value = cJSON_GetObjectItemCaseSensitive(j, key);
    CHECK(value);
    return value;
}

/**
 * @brief Locate the hardware status for a required channel.
 * @param j JSON object containing the requested data.
 * @param group Hardware channel group in the status object.
 * @param id Identifier of the selected device or channel.
 * @return Matching I/O status node or null if absent.
 */
cJSON* channel(cJSON* j, const char* group, const char* id)
{
    cJSON* item = nullptr;
    cJSON_ArrayForEach(item, field(j, group))
    {
        if (std::string(cJSON_GetStringValue(field(item, "id"))) == id)
            return item;
    }
    CHECK(false);
    return nullptr;
}

/**
 * @brief Verify that the current hardware feedback confirms the requested state.
 * @param id Identifier of the relay under test.
 * @param expected Expected relay state reported by the hardware.
 */
void confirmed(const char* id, bool expected)
{
    auto j = status();
    auto* ch = channel(j.get(), "relays", id);
    CHECK(cJSON_IsTrue(field(ch, "valid")));
    CHECK(cJSON_IsBool(field(ch, "value")));
    CHECK(cJSON_IsTrue(field(ch, "value")) == expected);
}

/**
 * @brief Check that invalid feedback cannot be reported as a confirmed level.
 * @param id Identifier of the selected device or channel.
 */
void invalid(const char* id)
{
    auto j = status();
    auto* ch = channel(j.get(), "relays", id);
    CHECK(cJSON_IsFalse(field(ch, "valid")));
    CHECK(cJSON_IsNull(field(ch, "value")));
    CHECK(cJSON_IsNull(field(ch, "level")));
}

/**
 * @brief Advance the firmware worker through a test cycle.
 * @param ms Duration in milliseconds.
 */
void step(unsigned ms)
{
    io_test::advance(ms);
    hardware_io_test_step();
}

/** @brief Map the active board to its simulated I/O devices. */
void fake_map()
{
    i2c_master_bus_config_t config{};
    config.sda_io_num = 4;
    config.scl_io_num = 5;
    i2c_master_bus_handle_t bus = nullptr;
    CHECK(i2c_new_master_bus(&config, &bus) == ESP_OK);
    i2c_device_config_t deviceConfig{};
    deviceConfig.device_address = 0x20;
    i2c_master_dev_handle_t device = nullptr;
    CHECK(i2c_master_bus_add_device(bus, &deviceConfig, &device) == ESP_OK);
    const auto write = [&](std::uint8_t reg, std::initializer_list<std::uint8_t> values) {
        std::vector<std::uint8_t> bytes{reg};
        bytes.insert(bytes.end(), values);
        CHECK(i2c_master_transmit(device, bytes.data(), bytes.size(), 20) == ESP_OK);
    };
    const auto read = [&](std::uint8_t reg) {
        std::array<std::uint8_t, 4> bytes{};
        CHECK(i2c_master_transmit_receive(device, &reg, 1, bytes.data(), bytes.size(), 20)
              == ESP_OK);
        return bytes;
    };
    // Byte mode in BANK=0 alternates an A/B pair, not one frozen address.
    io_test::corrupt_pair(0, 0x20, 0, 0x3412);
    write(0x0a, {0x20});
    CHECK((read(0) == std::array<std::uint8_t, 4>{0x12, 0x34, 0x12, 0x34}));
    // BANK=1 byte mode repeats one byte and aliases IOCON A/B correctly.
    write(0x0b, {0xa0});
    CHECK((read(0) == std::array<std::uint8_t, 4>{0x12, 0x12, 0x12, 0x12}));
    CHECK((read(0x10) == std::array<std::uint8_t, 4>{0x34, 0x34, 0x34, 0x34}));
    write(0x15, {0x80});
    write(0x0a, {0x5a});
    write(0x1a, {0xa5});
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0xa55a);
    // In BANK=1 a sequential read traverses IODIRA then IPOLA, not IODIRB.
    io_test::corrupt_pair(0, 0x20, 2, 0x7856);
    const auto banked = read(0);
    CHECK(banked[0] == 0x12 && banked[1] == 0x56);
    write(0x05, {0});
    CHECK(io_test::register_pair(0, 0x20, 0x0a) == 0);
    write(0, {0, 0});
    write(0x12, {0x12, 0x34});
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x3412);
    io_test::reset_mcp(0, 0x20);
    CHECK(io_test::register_pair(0, 0x20, 0) == 0xffff);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
}

/** @brief Check pin levels and directions during hardware startup. */
void boot_gpio()
{
    const auto& board = board_profile_active();
    const bool has_reset = board.expanderResetGpio >= 0;
    if (has_reset)
        io_test::fail_next_gpio_write(board.expanderResetGpio);
    bool reset_asserted = true;
    const auto result = board_gpio_prepare_safe_outputs(board, reset_asserted);
    CHECK(result == (has_reset ? ESP_FAIL : ESP_OK));
    CHECK(!reset_asserted);
    const auto& calls = io_test::gpio_calls();
    CHECK(calls.size() == board.safeBootGpioCount * 2);
    using Operation = io_test::GpioOperation;
    std::size_t index = 0;
    const auto output = [&](int pin, bool high) {
        const auto& level = calls.at(index++);
        CHECK(level.operation == Operation::Level && level.pin == pin && level.value == high);
        const auto& direction = calls.at(index++);
        CHECK(direction.operation == Operation::Direction && direction.pin == pin
              && direction.value == GPIO_MODE_OUTPUT);
    };
    if (has_reset)
        output(board.expanderResetGpio, false);
    for (std::size_t i = 0; i < board.safeBootGpioCount; ++i) {
        const auto& pin = board.safeBootGpios[i];
        if (pin.gpio != board.expanderResetGpio)
            output(pin.gpio, pin.levelHigh);
    }
    CHECK(index == calls.size());
    CHECK(board_gpio_prepare_safe_outputs(board, reset_asserted) == ESP_OK);
    CHECK(reset_asserted == has_reset);
}

/** @brief Check sampling of the board recovery button. */
void recovery_button()
{
    const auto& button = board_profile_active().recoveryButton;
    const auto setup = board_gpio_setup_recovery_button(button);
    CHECK(setup.direction == ESP_OK && setup.pull == ESP_OK);
    const auto& calls = io_test::gpio_calls();
    CHECK(calls.size() == 2);
    CHECK(calls[0].operation == io_test::GpioOperation::Direction && calls[0].pin == button.gpio
          && calls[0].value == GPIO_MODE_INPUT);
    CHECK(calls[1].operation == io_test::GpioOperation::Pull && calls[1].pin == button.gpio
          && calls[1].value == GPIO_PULLUP_ONLY);
    CHECK(gpio_set_level(button.gpio, 1) == ESP_OK);
    CHECK(!board_gpio_recovery_button_pressed(button));
    CHECK(gpio_set_level(button.gpio, 0) == ESP_OK);
    CHECK(board_gpio_recovery_button_pressed(button));
}

/** @brief Check inactive outputs during peripheral initialization. */
void safe_init()
{
    hardware_io_init();
    hardware_io_init();
    CHECK(io_test::bus_creations() == 2);
    CHECK(io_test::worker_creations() == 1);
    auto j = status();
    CHECK(cJSON_GetArraySize(field(j.get(), "relays")) == 16);
    CHECK(cJSON_GetArraySize(field(j.get(), "inputs")) == 16);
    CHECK(!cJSON_HasObjectItem(j.get(), "analogInputs"));
    for (int address : {0x20, 0x21}) {
        CHECK(io_test::register_pair(0, address, 0) == 0x7f01);
        CHECK(io_test::register_pair(0, address, 0x14) == 0);
        CHECK(io_test::register_pair(0, address, 0x0c) == 0);
        bool offWritten = false;
        for (const auto& t : io_test::transfers()) {
            if (t.address != address || t.operation != "write")
                continue;
            if (t.reg == 0x14) {
                CHECK(t.data.size() == 2 && t.data[0] == 0 && t.data[1] == 0);
                offWritten = true;
            }
            if (t.reg == 0) {
                CHECK(offWritten);
            }
        }
    }
    for (const char* relay : {"rly-0/1", "rly-0/8", "rly-0/9", "rly-0/16"})
        confirmed(relay, false);
    CHECK(hardware_io_set_led("led-status", true) == ESP_OK);
    CHECK(hardware_io_set_led("unknown", true) == ESP_ERR_NOT_FOUND);
    // An expired command never changes OLAT, including a deadline that expires
    // while the driver reads the current MCP state before the output write.
    CHECK(hardware_io_set_relay_until("rly-0/1", true, esp_timer_get_time() - 1)
          == ESP_ERR_TIMEOUT);
    confirmed("rly-0/1", false);
    const auto expires = esp_timer_get_time() + 5'000;
    io_test::elapse_next_read_ms(10);
    CHECK(hardware_io_set_relay_until("rly-0/1", true, expires) == ESP_ERR_TIMEOUT);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
    confirmed("rly-0/1", false);
    CHECK(hardware_io_set_relay_until("rly-0/1", true, esp_timer_get_time() + 100'000) == ESP_OK);
    confirmed("rly-0/1", true);
}

/** @brief Check preservation of neighboring bits when switching a relay. */
void relay_rmw()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x0006);
    CHECK(hardware_io_set_relay("rly-0/1", false) == ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x0004);
    CHECK(hardware_io_set_relay("rly-0/7", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x8084);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    confirmed("rly-0/8", true);
    CHECK(hardware_io_set_relay("rly-missing", true) == ESP_ERR_NOT_FOUND);
}

/**
 * @brief Reject an opening if water appears after the last dry sample.
 * @param acrossMcp Guard a U5 output with contacts from both U5 and U6 on the 161608.
 */
void guarded_relay(bool acrossMcp)
{
    constexpr auto id = "rly-0/1";
    const auto& board = board_profile_active();
    const auto& valve = board.relays[0];
    const auto& output = board.expanders[valve.expanderIndex];
    const auto& sensor = board.inputs[acrossMcp ? 8 : 0];
    const auto& contact = board.expanders[sensor.expanderIndex];
    const bool pcf = output.kind == BoardIoExpanderKind::Pcf8575;
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery(id, HardwareRelayRecovery::Controller) == ESP_OK);
    HardwareIoChannelState relay;
    CHECK(hardware_io_read_relay(id, relay) == ESP_OK && relay.valid && relay.fresh
          && !relay.value);
    // Rules without local contacts still require the same relay since scheduling.
    const auto before = io_test::transfers().size();
    CHECK(hardware_io_set_relay_guarded(id, esp_timer_get_time() + 100'000, relay.generation + 1)
          == ESP_ERR_INVALID_STATE);
    CHECK(io_test::transfers().size() == before);
    CHECK(hardware_io_set_relay_guarded(id, esp_timer_get_time() + 100'000, relay.generation)
          == ESP_OK);
    CHECK(hardware_io_set_relay(id, false) == ESP_OK);
    const auto dry = [](const char* input) {
        HardwareIoChannelState state;
        CHECK(hardware_io_read_input(input, state) == ESP_OK && state.valid && state.fresh);
        CHECK(state.level);
        return HardwareInputGuard{input, state.generation, state.level, state.transitions};
    };
    const auto& bottom = board.inputs[1];
    const auto& top = board.inputs[acrossMcp ? 9 : 2];
    std::array guards{dry(bottom.name), dry(sensor.name), dry(top.name)};
    const auto open = [&](std::uint32_t generation, std::int64_t windowUs = 100'000) {
        return hardware_io_set_relay_guarded(
            id, esp_timer_get_time() + windowUs, generation, guards.data(), guards.size());
    };
    const bool separate = contact.address != output.address;
    if (acrossMcp)
        CHECK(hardware_io_set_relay("rly-0/9", true) == ESP_OK);
    const auto start = io_test::transfers().size();
    CHECK(open(relay.generation) == ESP_OK);
    // One relay pre-read, one poll per additional input bank, ON and readback.
    // Multiple dry guards on the same bank must not cause another transaction.
    const auto accepted = io_test::transfers();
    const auto read = pcf ? "raw-read" : "read";
    CHECK(accepted.size() == start + (separate ? 4 : 3));
    CHECK(accepted[start].address == output.address && accepted[start].operation == read);
    if (separate)
        CHECK(accepted[start + 1].address == contact.address
              && accepted[start + 1].operation == read);
    CHECK(accepted.back().address == output.address && accepted.back().operation == read);
    if (acrossMcp)
        confirmed("rly-0/9", true);
    confirmed(id, true);
    CHECK(hardware_io_set_relay(id, false) == ESP_OK);

    // Irrigation keeps the bottom contact fixed. The two higher contacts are active LOW.
    guards[1].orderedActiveLevel = false;
    guards[2].orderedActiveLevel = false;
    // Only the guarded transaction sees the middle contact close.
    io_test::input_levels(0, contact.address, static_cast<std::uint16_t>(~(1u << sensor.pin)));
    CHECK(open(relay.generation) == ESP_OK);
    CHECK(!guards[0].mismatch && !guards[1].mismatch && !guards[2].mismatch);
    HardwareIoChannelState middle;
    CHECK(hardware_io_read_input(sensor.name, middle) == ESP_OK && !middle.level);
    confirmed(id, true);
    CHECK(hardware_io_set_relay(id, false) == ESP_OK);

    const auto first = io_test::transfers().size();
    // A wet top above a dry middle must block ON before the latch write.
    io_test::input_levels(0, contact.address, static_cast<std::uint16_t>(~(1u << top.pin)));
    CHECK(open(relay.generation) == ESP_ERR_INVALID_STATE);
    CHECK(!guards[0].mismatch && !guards[1].mismatch && guards[2].mismatch);
    confirmed(id, false);
    io_test::input_levels(0, contact.address, 0xffff);
    step(20);
    // Even with both upper contacts dry, losing the bottom contact blocks ON.
    const auto bottomAddress = board.expanders[bottom.expanderIndex].address;
    io_test::input_levels(0, bottomAddress, static_cast<std::uint16_t>(~(1u << bottom.pin)));
    CHECK(open(relay.generation) == ESP_ERR_INVALID_STATE);
    CHECK(guards[0].mismatch && !guards[1].mismatch && !guards[2].mismatch);
    io_test::input_levels(0, bottomAddress, 0xffff);
    step(20);
    guards[0] = dry(bottom.name);
    guards[1] = dry(sensor.name);
    guards[2] = dry(top.name);

    CHECK(open(relay.generation + 1) != ESP_OK);
    ++guards[1].generation;
    CHECK(open(relay.generation) != ESP_OK);
    --guards[1].generation;
    io_test::elapse_next_read_ms(10);
    CHECK(open(relay.generation, 5'000) == ESP_ERR_TIMEOUT);
    CHECK(!guards[0].mismatch && !guards[1].mismatch);
    if (separate) {
        io_test::elapse_next_read_ms(10, contact.address);
        CHECK(open(relay.generation, 5'000) == ESP_ERR_TIMEOUT);
    }

    // Both samples arrive while a different task is waiting to open the valve.
    // A fresh dry level alone must not make its old authorization valid again.
    io_test::input_levels(0, contact.address, static_cast<std::uint16_t>(~(1u << sensor.pin)));
    step(20);
    io_test::input_levels(0, contact.address, 0xffff);
    step(20);
    const auto again = dry(sensor.name);
    CHECK(again.transitions == guards[1].transitions + 2);
    CHECK(open(relay.generation) == ESP_ERR_INVALID_STATE);
    CHECK(!guards[0].mismatch && guards[1].mismatch && !guards[2].mismatch);
    confirmed(id, false);
    guards[1] = again;

    if (pcf || acrossMcp) {
        // Change only the physical contact. No background poll runs before the requested ON.
        io_test::input_levels(0, contact.address, static_cast<std::uint16_t>(~(1u << sensor.pin)));
    } else {
        // Only the pre-write GPIOB byte is wet. A later read misses it.
        io_test::corrupt_next_read(0, contact.address, 0x13, 0x01);
    }
    CHECK(open(relay.generation) != ESP_OK);
    CHECK(!guards[0].mismatch && guards[1].mismatch && !guards[2].mismatch);
    confirmed(id, false);
    if (separate) {
        io_test::input_levels(0, contact.address, 0xffff);
        step(20);
        guards[1] = dry(sensor.name);
        // A failed sensor read invalidates its bank only. Keep any wet contact
        // sampled on the relay bank even if the other bank fails afterwards.
        if (acrossMcp)
            io_test::input_levels(0, output.address, 0xfdff);
        io_test::fail_next_read(0, contact.address);
        CHECK(open(relay.generation) == ESP_ERR_TIMEOUT);
        CHECK(guards[0].mismatch == acrossMcp && !guards[1].mismatch && !guards[2].mismatch);
        HardwareIoChannelState input;
        CHECK(hardware_io_read_input(sensor.name, input) == ESP_OK && !input.valid);
        confirmed(id, false);
    } else if (pcf) {
        // A LOW caused by a damaged PCF input latch vanishes when released.
        // This uncertain sample cannot authorize ON or confirm a wet contact.
        io_test::input_levels(0, contact.address, 0xffff);
        step(20);
        guards[1] = dry("in-0/1");
        io_test::corrupt_pair(0, contact.address, 0, 0xfffe);
        CHECK(open(relay.generation) != ESP_OK);
        CHECK(!guards[1].mismatch);
    }
    const auto& history = io_test::transfers();
    for (auto i = first; i < history.size(); ++i) {
        const auto& transfer = history[i];
        if (transfer.address != output.address)
            continue;
        // A PCF may release its inputs with a safe write. Never pulse the valve.
        if (transfer.operation == "raw-write"
            || (transfer.operation == "write" && transfer.reg == 0x14)) {
            CHECK(transfer.data.size() == 2);
            const auto latch = transfer.data[0] | (transfer.data[1] << 8);
            CHECK(((latch & (1 << valve.pin)) != 0) != valve.activeHigh);
        }
    }
}

/** @brief A boiler start requires fresh valve and pump feedback through the latch write. */
void relay_interlock()
{
    const auto& board = board_profile_active();
    const auto& boiler = board.relays[0];
    const auto& valve = board.relays[1];
    const auto& pump = board.relays[board.relayCount - 1];
    const auto& output = board.expanders[boiler.expanderIndex];
    const auto& source = board.expanders[pump.expanderIndex];
    hardware_io_init();
    const auto observe = [](const char* id) {
        HardwareIoChannelState state;
        CHECK(hardware_io_read_relay(id, state) == ESP_OK && state.fresh);
        return HardwareRelayGuard{id, state.generation};
    };
    auto target = observe(boiler.name);
    CHECK(hardware_io_set_relay(valve.name, true) == ESP_OK);
    std::array required{observe(valve.name), observe(pump.name)};
    const auto start = [&](std::int64_t windowUs = 100'000) {
        return hardware_io_set_relay_interlocked(boiler.name,
                                                 esp_timer_get_time() + windowUs,
                                                 target.generation,
                                                 required.data(),
                                                 required.size());
    };
    CHECK(start() == ESP_ERR_INVALID_STATE);
    CHECK(hardware_io_set_relay(pump.name, true) == ESP_OK);
    CHECK(start() == ESP_OK);
    confirmed(boiler.name, true);
    CHECK(hardware_io_set_relay(boiler.name, false) == ESP_OK);

    const auto before = io_test::transfers().size();
    ++target.generation;
    CHECK(start() == ESP_ERR_INVALID_STATE);
    --target.generation;
    ++required[1].generation;
    CHECK(start() == ESP_ERR_INVALID_STATE);
    --required[1].generation;
    CHECK(io_test::transfers().size() == before);
    io_test::elapse_next_read_ms(10, source.address);
    CHECK(start(5'000) == ESP_ERR_TIMEOUT);
    // Drop pump feedback without a worker sample. A cache-only check would accept this.
    const auto mask = static_cast<std::uint16_t>(1u << pump.pin);
    io_test::force_gpio(0, source.address, mask, pump.activeHigh ? 0 : mask);
    CHECK(start() == ESP_ERR_INVALID_RESPONSE);
    const auto history = io_test::transfers();
    for (auto i = before; i < history.size(); ++i)
        if (history[i].address == output.address)
            CHECK(history[i].operation != "write" && history[i].operation != "raw-write");
}

/** @brief Check decoding of unprocessed input levels. */
void raw_inputs()
{
    hardware_io_init();
    io_test::input_levels(0, 0x20, 0x0101);
    step(100);
    auto j = status();
    auto* high = channel(j.get(), "inputs", "in-0/1");
    CHECK(cJSON_IsTrue(field(high, "value")));
    CHECK(cJSON_IsFalse(field(high, "active")));
    CHECK(cJSON_IsFalse(field(channel(j.get(), "inputs", "in-0/2"), "value")));
    CHECK(cJSON_IsTrue(field(channel(j.get(), "inputs", "in-0/8"), "value")));
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    j = status();
    CHECK(cJSON_IsTrue(field(channel(j.get(), "inputs", "in-0/8"), "value")));
}

/** @brief Check bus error propagation and invalidation of stale readings. */
void failures()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    io_test::fail_next_write(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    invalid("rly-0/1");
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 4);
    step(1000);
    confirmed("rly-0/2", true);
    io_test::fail_next_read(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    invalid("rly-0/1");
    step(1000);
    confirmed("rly-0/1", false);
    // A write may reach the chip even when its acknowledgement/readback fails.
    // Such an output is unknown, not confirmed ON or falsely reported OFF.
    io_test::fail_readback_after_next_latch_write(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 6);
    invalid("rly-0/1");
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    // Simulate brownout resetting direction while every relay was already OFF.
    io_test::corrupt_register(0, 0x20, 0, 0xff);
    step(100);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    std::uint8_t data = 0;
    CHECK(hardware_i2c_read("io-expanders", 0x01, 0, &data, 1) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_read("io-expanders", 0x68, 255, &data, 2) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_read("unknown", 0x68, 0, &data, 1) == ESP_ERR_INVALID_STATE);
}

/** @brief Check recovery after a missing peripheral returns. */
void missing_recovery()
{
    io_test::set_present(0, 0x20, false);
    hardware_io_init();
    invalid("rly-0/1");
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/9", true) == ESP_OK);
    confirmed("rly-0/9", true);
    io_test::set_present(0, 0x20, true);
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/9", true);
}

/** @brief Check discovery of devices without altering assigned outputs. */
void scans()
{
    hardware_io_init();
    hardware_io_request_scan();
    for (int i = 0; i < 224; ++i) {
        if (i == 5)
            hardware_io_request_scan();
        step(10);
    }
    auto j = status();
    auto* buses = field(j.get(), "i2c");
    CHECK(cJSON_GetArraySize(buses) == 2);
    for (int i = 0; i < 2; ++i) {
        auto* bus = cJSON_GetArrayItem(buses, i);
        CHECK(cJSON_IsFalse(field(bus, "scanning")));
        auto* addresses = field(bus, "addresses");
        CHECK(cJSON_GetArraySize(addresses) == (i == 0 ? 3 : 1));
        CHECK(cJSON_GetArrayItem(addresses, 0)->valueint == (i == 0 ? 0x20 : 0x44));
    }
    int probes = 0;
    for (const auto& t : io_test::transfers()) {
        CHECK(t.timeout > 0 && t.timeout <= 50);
        if (t.operation == "probe") {
            ++probes;
            CHECK(t.address >= 8 && t.address <= 0x77);
        }
    }
    CHECK(probes == 224);
    hardware_io_request_scan();
    step(15000);
    hardware_io_test_step();
    j = status();
    for (int i = 0; i < 2; ++i)
        CHECK(cJSON_IsFalse(field(cJSON_GetArrayItem(field(j.get(), "i2c"), i), "scanning")));
}

/** @brief Check serialization of simultaneous requests to the same hardware. */
void concurrent()
{
    hardware_io_init();
    io_test::transfer_delay(1);
    std::atomic<bool> okay{true};
    std::vector<std::thread> threads;
    for (int index = 1; index <= 8; ++index)
        threads.emplace_back([index, &okay] {
            for (int i = 0; i < 5; ++i)
                if (hardware_io_set_relay("rly-0/" + std::to_string(index), true) != ESP_OK)
                    okay = false;
        });
    threads.emplace_back([&okay] {
        for (int i = 0; i < 20; ++i) {
            std::array<std::uint8_t, 7> bytes{};
            if (hardware_i2c_read("io-expanders", 0x68, 0, bytes.data(), bytes.size()) != ESP_OK)
                okay = false;
            auto j = status();
        }
    });
    for (auto& thread : threads)
        thread.join();
    CHECK(okay);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x80fe);
    CHECK(io_test::max_parallel(0) == 1);
}

using Image = std::array<std::uint16_t, 2>;

/**
 * @brief Construct a relay image with only selected outputs energized.
 * @return Board image containing the test channel assignments.
 */
Image sparse_image()
{
    Image image{};
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto& relay = board.relays[i];
        const bool on = i % 3 == 0 || i + 1 == board.relayCount;
        CHECK(hardware_io_set_relay(relay.name, on) == ESP_OK);
        if (on == relay.activeHigh)
            image.at(relay.expanderIndex) |= static_cast<std::uint16_t>(1U << relay.pin);
    }
    return image;
}

/**
 * @brief Compare the confirmed hardware channels with a saved image.
 * @param image Expected persisted or hardware state.
 */
void image_confirmed(const Image& image)
{
    const auto& board = board_profile_active();
    for (std::size_t i = 0; i < board.expanderCount; ++i) {
        const auto& expander = board.expanders[i];
        CHECK(io_test::register_pair(0, expander.address, 0)
              == static_cast<std::uint16_t>(~expander.relayMask));
        CHECK(io_test::register_pair(0, expander.address, 0x0c) == 0);
        CHECK(io_test::register_pair(0, expander.address, 0x14) == image.at(i));
        for (auto reg : {2, 4, 6, 8, 10})
            CHECK(io_test::register_pair(0, expander.address, reg) == 0);
    }
    for (std::size_t i = 0; i < board.relayCount; ++i) {
        const auto& relay = board.relays[i];
        confirmed(relay.name,
                  ((image.at(relay.expanderIndex) & (1U << relay.pin)) != 0) == relay.activeHigh);
    }
}

/**
 * @brief Read the generation of the requested input sample.
 * @param input Identifier of the monitored input.
 * @return Generation attached to the sampled input.
 */
std::uint32_t generation(const char* input = "in-0/1")
{
    HardwareIoChannelState state;
    CHECK(hardware_io_read_input(input, state) == ESP_OK);
    CHECK(state.valid && state.fresh);
    return state.generation;
}

/**
 * @brief Verify that a missing input reading remains unknown.
 * @param id Identifier of the selected device or channel.
 */
void input_unknown(const char* id)
{
    HardwareIoChannelState state;
    CHECK(hardware_io_read_input(id, state) == ESP_OK);
    CHECK(!state.valid && !state.fresh);
    auto j = status();
    auto* input = channel(j.get(), "inputs", id);
    CHECK(cJSON_IsFalse(field(input, "valid")));
    CHECK(cJSON_IsNull(field(input, "value")));
}

/**
 * @brief Count transactions sent to one peripheral.
 * @param address Address of the simulated peripheral.
 * @return Number of transfers logged by the bus.
 */
std::size_t transfer_count(std::uint8_t address)
{
    std::size_t count = 0;
    for (const auto& transfer : io_test::transfers())
        if (transfer.bus == 0 && transfer.address == address)
            ++count;
    return count;
}

/** @brief Check detection and repair of unexpected expander resets. */
void emi_reset()
{
    hardware_io_init();
    const auto image = sparse_image();
    const auto firstGeneration = generation(), secondGeneration = generation("in-0/9");
    io_test::reset_mcp(0, 0x20);
    io_test::reset_mcp(0, 0x21);
    step(20);
    image_confirmed(image);
    CHECK(generation() != firstGeneration);
    CHECK(generation("in-0/9") != secondGeneration);
    // All 16 outputs, including channels with no controller owner, retain RAM intent.
    for (const auto& transfer : io_test::transfers())
        if (transfer.operation == "write" && transfer.reg == 0 && transfer.data.size() == 2) {
            CHECK((transfer.data[0] & 0x80) == 0);
            CHECK((transfer.data[1] & 0x80) == 0);
        }
}

/** @brief Check recovery from a corrupted expander register layout. */
void emi_layout()
{
    hardware_io_init();
    const auto image = sparse_image();
    for (auto iocon : {0x20, 0x80, 0xa0, 0xfe, 0x40, 0x16}) {
        const auto before = generation();
        io_test::corrupt_register(0, 0x20, 0x0a, static_cast<std::uint8_t>(iocon));
        step(20);
        image_confirmed(image);
        CHECK(generation() != before);
    }
}

/** @brief Check correction of individual peripheral configuration fields. */
void emi_fields()
{
    hardware_io_init();
    const auto image = sparse_image();
    for (auto reg : {0, 2, 4, 6, 8, 12}) {
        const auto before = generation();
        io_test::corrupt_pair(0, 0x20, reg, reg == 0 ? 0xffff : 0x0101);
        step(20);
        image_confirmed(image);
        CHECK(generation() != before);
    }
    // EMI can force a requested-OFF bit ON or erase a requested-ON bit. Neither
    // observation is allowed to become the new desired image.
    for (auto latch :
         {static_cast<std::uint16_t>(image[0] | 4), static_cast<std::uint16_t>(image[0] & ~2)}) {
        io_test::corrupt_pair(0, 0x20, 0x14, latch);
        step(20);
        image_confirmed(image);
    }
}

/** @brief Check detection of mismatched latch readback. */
void emi_readback()
{
    hardware_io_init();
    const auto image = sparse_image();
    const auto before = generation();
    io_test::corrupt_next_read(0, 0x20, 0x14, 2);
    step(20);
    image_confirmed(image);
    CHECK(generation() != before);
    io_test::force_gpio(0, 0x20, 2, 0);
    step(20);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    // The independent chip remains operational during a persistent bad GPIO.
    confirmed("rly-0/16", true);
    io_test::force_gpio(0, 0x20, 0, 0);
    step(1000);
    image_confirmed(image);
}

/** @brief Check fault reporting when an expander repair cannot be verified. */
void emi_repair_faults()
{
    hardware_io_init();
    const auto image = sparse_image();
    io_test::reset_mcp(0, 0x20);
    io_test::nack_after_next_write_to(0, 0x20, 0x0c);
    step(20);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    const auto failedCount = transfer_count(0x20);
    step(100);
    CHECK(transfer_count(0x20) == failedCount);
    step(900);
    image_confirmed(image);
    io_test::reset_mcp(0, 0x20);
    io_test::ignore_next_nonzero_latch_write(0, 0x20);
    step(20);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    step(1000);
    image_confirmed(image);
    // A silently ignored layout-normalization write must fail the single-byte
    // IOCON guard before ordinary OLAT/direction writes use the wrong map.
    for (auto iocon : {0x80, 0x20}) {
        io_test::corrupt_register(0, 0x20, 0x0a, static_cast<std::uint8_t>(iocon));
        io_test::ignore_next_write_to(0, 0x20, iocon == 0x80 ? 0x05 : 0x0a);
        const auto begin = io_test::transfers().size();
        step(20);
        invalid("rly-0/1");
        input_unknown("in-0/1");
        const auto history = io_test::transfers();
        for (std::size_t i = begin; i < history.size(); ++i)
            if (history[i].address == 0x20 && history[i].operation == "write")
                CHECK(history[i].reg != 0 && history[i].reg != 0x14);
        step(1000);
        image_confirmed(image);
    }
}

/** @brief Check revocation of a previously requested output after turning it off. */
void off_revocation()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/9", true) == ESP_OK);
    io_test::set_present(0, 0x20, false);
    CHECK(hardware_io_set_relay("rly-0/1", false) != ESP_OK);
    invalid("rly-0/1");
    CHECK(hardware_io_set_relay("rly-0/3", true) != ESP_OK);  // Failed ON must not queue.
    io_test::set_present(0, 0x20, true);
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    confirmed("rly-0/3", false);
    confirmed("rly-0/9", true);
    io_test::nack_after_next_write(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/2", false) != ESP_OK);
    step(1000);
    confirmed("rly-0/2", false);
    confirmed("rly-0/9", true);
}

/** @brief Check handling of an unconfirmed relay activation. */
void failed_on()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    io_test::nack_after_next_write(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 6);
    invalid("rly-0/1");
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    io_test::fail_readback_after_next_latch_write(0, 0x20);
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    invalid("rly-0/1");
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    CHECK(hardware_io_set_relay_until("rly-0/1", true, esp_timer_get_time() - 1)
          == ESP_ERR_TIMEOUT);
    // A healthy preread can consume the delivery window. This rejected OFF
    // must preserve the confirmed ON intent, unlike an OFF that hits I/O failure.
    const auto offDeadline = esp_timer_get_time() + 5'000;
    io_test::elapse_next_read_ms(10);
    CHECK(hardware_io_set_relay_until("rly-0/2", false, offDeadline) == ESP_ERR_TIMEOUT);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 4);
    confirmed("rly-0/2", true);
    io_test::reset_mcp(0, 0x20);
    step(20);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
}

/** @brief Check publication of hardware recovery status. */
void recovery_visibility()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    io_test::reset_mcp(0, 0x20);
    io_test::transfer_delay(1);
    io_test::advance(20);
    std::atomic<bool> done{false}, okay{true};
    std::thread recovery([&] {
        hardware_io_test_step();
        done = true;
    });
    do {
        HardwareIoChannelState state;
        if (hardware_io_read_relay("rly-0/1", state) != ESP_OK || (state.valid && !state.value))
            okay = false;
    } while (!done);
    recovery.join();
    CHECK(okay);
    confirmed("rly-0/1", true);
    CHECK(io_test::max_parallel(0) == 1);
}

/** @brief Check application of the controller's relay restoration policy. */
void controller_policy()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay_recovery("unknown", HardwareRelayRecovery::Controller)
          == ESP_ERR_NOT_FOUND);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    io_test::corrupt_pair(0, 0x20, 0x14, 0);
    step(20);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);  // One chip, different recovery policies.
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    io_test::fail_next_read(0, 0x20);
    step(20);
    invalid("rly-0/1");
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    step(301);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);  // A fresh-looking read cannot replay stale controller ON.

    constexpr auto pulse = 50'000;
    const auto start_deadline = esp_timer_get_time() + 100'000;
    CHECK(hardware_io_pulse_relay("rly-0/2", start_deadline, pulse) == ESP_ERR_INVALID_STATE);
    CHECK(hardware_io_pulse_relay("rly-0/1", start_deadline, pulse) == ESP_OK);
    confirmed("rly-0/1", true);
    CHECK(hardware_io_pulse_relay("rly-0/1", start_deadline, pulse) == ESP_ERR_INVALID_STATE);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_ERR_INVALID_STATE);
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Buffered)
          == ESP_ERR_INVALID_STATE);
    step(30);
    confirmed("rly-0/1", true);
    step(20);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);

    CHECK(hardware_io_pulse_relay("rly-0/1", esp_timer_get_time() + 100'000, pulse) == ESP_OK);
    io_test::fail_next_read(0, 0x20);
    step(50);
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    io_test::advance(301);
    HardwareIoChannelState expired;
    CHECK(hardware_io_read_relay("rly-0/1", expired) == ESP_OK);
    CHECK(!expired.valid && !expired.fresh);
    hardware_io_test_step();
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    // A later explicit controller decision can authorize ON again; marking the
    // ownership policy itself is metadata and never queues an ON command.
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    confirmed("rly-0/1", true);
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Buffered) == ESP_OK);
    io_test::reset_mcp(0, 0x20);
    step(20);
    confirmed("rly-0/1", true);
    confirmed("rly-0/2", true);
}

/** @brief Check representation of stale I/O feedback in JSON. */
void json_stale()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    io_test::advance(301);  // No worker or typed read is allowed to expire the cache first.
    auto snapshot = status();
    for (const char* id : {"rly-0/1", "rly-0/2"}) {
        auto* row = channel(snapshot.get(), "relays", id);
        CHECK(cJSON_IsFalse(field(row, "valid")));
        CHECK(cJSON_IsNull(field(row, "value")));
        CHECK(cJSON_IsNull(field(row, "level")));
    }
    auto* input = channel(snapshot.get(), "inputs", "in-0/1");
    CHECK(cJSON_IsFalse(field(input, "valid")));
    CHECK(cJSON_IsNull(field(input, "value")));
    hardware_io_test_step();
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
}

/** @brief Check FRAM read and write transfer framing. */
void fram_transfer()
{
    const auto& profile = board_profile_active();
    CHECK(profile.stateMemory && profile.stateMemory->kind == BoardMemoryKind::Fram
          && profile.stateMemory->address == 0x50 && profile.stateMemory->capacityBytes == 8192);
    CHECK(std::string(profile.stateMemory->i2cBusId) == "io-expanders");
    Json metadata(board_profile_json(profile), cJSON_Delete);
    CHECK(metadata && cJSON_IsTrue(field(field(metadata.get(), "capabilities"), "fram")));
    CHECK(field(field(metadata.get(), "fram"), "address")->valueint == 0x50);
    hardware_io_init();
    io_test::set_present(0, 0x50, true);
    std::array<std::uint8_t, 89> source{}, destination{};
    for (std::size_t i = 0; i < source.size(); ++i)
        source[i] = static_cast<std::uint8_t>(i ^ 0xa5);
    CHECK(fram_write(0x00fa, source.data(), source.size()) == ESP_OK);
    CHECK(fram_read(0x00fa, destination.data(), destination.size()) == ESP_OK);
    CHECK(source == destination);
    const std::uint8_t last = 0x35;
    std::uint8_t result = 0;
    CHECK(fram_write(8191, &last, 1) == ESP_OK);
    CHECK(fram_read(8191, &result, 1) == ESP_OK && result == last);
    bool crossed = false;
    for (const auto& transfer : io_test::transfers()) {
        if (transfer.address != 0x50)
            continue;
        CHECK(transfer.bus == 0 && transfer.timeout == 20);
        CHECK(transfer.data.size() <= 32);
        crossed = crossed || transfer.reg == 0x011a;
    }
    CHECK(crossed);
}

/** @brief Check limits on FRAM addresses and transfer lengths. */
void fram_bounds()
{
    hardware_io_init();
    io_test::set_present(0, 0x50, true);
    const auto history = io_test::transfers().size();
    std::array<std::uint8_t, 64> data{};
    for (const auto offset : {8191, 8192, 65535}) {
        CHECK(fram_write(static_cast<std::uint16_t>(offset), data.data(), 2)
              == ESP_ERR_INVALID_ARG);
        CHECK(fram_read(static_cast<std::uint16_t>(offset), data.data(), 2) == ESP_ERR_INVALID_ARG);
    }
    CHECK(fram_write(0, data.data(), 0) == ESP_ERR_INVALID_ARG);
    CHECK(fram_read(0, nullptr, 1) == ESP_ERR_INVALID_ARG);
    CHECK(fram_write(0, data.data(), 8193) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_memory_read("io-expanders", 0x50, 65535, data.data(), 2)
          == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_memory_write("io-expanders", 0x50, 0, data.data(), 33)
          == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_memory_read("io-expanders", 0x07, 0, data.data(), 1) == ESP_ERR_INVALID_ARG);
    CHECK(io_test::transfers().size() == history);
}

/** @brief Check handling of failed FRAM transfers. */
void fram_failures()
{
    std::array<std::uint8_t, 65> data{};
    CHECK(fram_read(0, data.data(), data.size()) == ESP_ERR_INVALID_STATE);
    hardware_io_init();
    CHECK(fram_write(0, data.data(), data.size()) == ESP_ERR_TIMEOUT);
    io_test::set_present(0, 0x50, true);
    io_test::fail_write_after(0, 0x50, 1);
    const auto before = io_test::transfers().size();
    CHECK(fram_write(0x0f00, data.data(), data.size()) == ESP_ERR_TIMEOUT);
    auto transfers = io_test::transfers();
    CHECK(transfers.size() == before + 2 && transfers.back().reg == 0x0f20);
    io_test::fail_read_after(0, 0x50, 1);
    CHECK(fram_read(0x0f00, data.data(), data.size()) == ESP_ERR_TIMEOUT);
    transfers = io_test::transfers();
    CHECK(transfers.size() == before + 4 && transfers.back().reg == 0x0f20);
    CHECK(fram_write(0, data.data(), data.size()) == ESP_OK);
    CHECK(fram_read(0, data.data(), data.size()) == ESP_OK);
    step(20);
    confirmed("rly-0/1", false);
}

/** @brief Check synchronization of FRAM traffic and I/O requests. */
void fram_concurrent()
{
    hardware_io_init();
    io_test::set_present(0, 0x50, true);
    io_test::transfer_delay(1);
    std::thread memory([] {
        std::array<std::uint8_t, 80> data{};
        for (int i = 0; i < 8; ++i) {
            CHECK(fram_write(0x1f00, data.data(), data.size()) == ESP_OK);
            CHECK(fram_read(0x1f00, data.data(), data.size()) == ESP_OK);
        }
    });
    std::thread relay([] {
        for (int i = 0; i < 8; ++i)
            CHECK(hardware_io_set_relay("rly-0/1", (i & 1) != 0) == ESP_OK);
    });
    memory.join();
    relay.join();
    CHECK(io_test::max_parallel(0) == 1);
    confirmed("rly-0/1", true);
}

/** @brief Check device probing through the shared I2C interface. */
void probe_adapter()
{
    CHECK(hardware_i2c_probe("io-expanders", 0x20) == ESP_ERR_INVALID_STATE);
    hardware_io_init();
    const auto baseline = io_test::transfers().size();
    CHECK(hardware_i2c_probe("io-expanders", 0x07) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_probe("io-expanders", 0x78) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_probe("io-expanders", 0x20, 0) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_probe("io-expanders", 0x20, 21) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_probe("missing-bus", 0x20) == ESP_ERR_INVALID_STATE);
    CHECK(io_test::transfers().size() == baseline);
    CHECK(hardware_i2c_probe("io-expanders", 0x20) == ESP_OK);
    CHECK(hardware_i2c_probe("io-expanders", 0x50) == ESP_ERR_NOT_FOUND);
    const auto history = io_test::transfers();
    CHECK(history[baseline].operation == "probe"
          && history[baseline].timeout == static_cast<int>(portTICK_PERIOD_MS));
    CHECK(history[baseline + 1].operation == "probe"
          && history[baseline + 1].timeout == static_cast<int>(portTICK_PERIOD_MS));
    CHECK(io_test::max_parallel(0) == 1);
}

/** @brief Check register-free transactions through the I2C interface. */
void raw_adapter()
{
    const std::array<std::uint8_t, 2> tx{0x78, 0x12};
    std::array<std::uint8_t, 2> rx{};
    CHECK(hardware_i2c_receive("isolated-sensors", 0x20, rx.data(), rx.size())
          == ESP_ERR_INVALID_STATE);
    hardware_io_init();
    io_test::set_raw_device(1, 0x20);
    const auto baseline = io_test::transfers().size();
    CHECK(hardware_i2c_receive("isolated-sensors", 0x07, rx.data(), rx.size())
          == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_receive("isolated-sensors", 0x20, rx.data(), 129) == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_transmit("isolated-sensors", 0x20, nullptr, tx.size())
          == ESP_ERR_INVALID_ARG);
    CHECK(hardware_i2c_transmit("missing", 0x20, tx.data(), tx.size()) == ESP_ERR_INVALID_STATE);
    CHECK(io_test::transfers().size() == baseline);
    CHECK(hardware_i2c_transmit("isolated-sensors", 0x20, tx.data(), tx.size()) == ESP_OK);
    CHECK(hardware_i2c_receive("isolated-sensors", 0x20, rx.data(), rx.size()) == ESP_OK);
    CHECK(rx == tx);
    const auto history = io_test::transfers();
    CHECK(history[baseline].operation == "raw-write" && history[baseline].bus == 1);
    CHECK(history[baseline].data == std::vector<std::uint8_t>(tx.begin(), tx.end()));
    CHECK(history[baseline + 1].operation == "raw-read" && history[baseline + 1].bus == 1);
    io_test::fail_next_read(1, 0x20);
    CHECK(hardware_i2c_receive("isolated-sensors", 0x20, rx.data(), rx.size()) == ESP_ERR_TIMEOUT);
}

/** @brief Check relay and input mapping for the B8 profile. */
void b8_relay_inputs()
{
    constexpr std::uint8_t address = 0x22;
    // An input already pulled LOW at boot must not affect the safe port write.
    io_test::input_levels(0, address, 0xfffe);
    hardware_io_init();
    CHECK(io_test::bus_creations() == 1);
    auto j = status();
    CHECK(cJSON_GetArraySize(field(j.get(), "relays")) == 8);
    CHECK(cJSON_GetArraySize(field(j.get(), "inputs")) == 8);
    confirmed("rly-0/1", false);
    confirmed("rly-0/8", false);
    CHECK(io_test::register_pair(0, address, 0) == 0xffff);

    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && !input.level);
    CHECK(hardware_io_read_input("in-0/8", input) == ESP_OK && input.valid && input.level);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(io_test::register_pair(0, address, 0) == 0xfeff);
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    CHECK(io_test::register_pair(0, address, 0) == 0x7eff);
    confirmed("rly-0/1", true);
    confirmed("rly-0/8", true);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && !input.level);
    io_test::input_levels(0, address, 0xffff);
    step(20);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && input.level);
    CHECK(hardware_io_set_relay("rly-0/1", false) == ESP_OK);
    CHECK(io_test::register_pair(0, address, 0) == 0x7fff);

    std::array<std::uint8_t, 2> data{};
    CHECK(hardware_i2c_receive(kPeripheralI2cBusId, address, data.data(), data.size()) == ESP_OK);
    CHECK((data == std::array<std::uint8_t, 2>{0xff, 0x7f}));
    CHECK(hardware_i2c_transmit(kPeripheralI2cBusId, address, data.data(), data.size())
          == ESP_ERR_INVALID_STATE);
    CHECK(hardware_i2c_write("board-i2c", address, 0, data.data(), data.size())
          == ESP_ERR_INVALID_STATE);
    CHECK(hardware_i2c_probe(kPeripheralI2cBusId, address, 20) == ESP_OK);
    CHECK(io_test::register_pair(0, address, 0) == 0x7fff);
    for (const auto& transfer : io_test::transfers()) {
        CHECK(transfer.bus == 0 && transfer.address == address);
        if (transfer.operation == "raw-write")
            CHECK(transfer.data.size() == 2 && transfer.data[0] == 0xff);
        else
            CHECK(transfer.operation == "raw-read" || transfer.operation == "probe");
    }
}

/** @brief Check relay and input mapping for the B16 profile. */
void b16_relay_inputs()
{
    constexpr std::uint8_t relays = 0x22, inputs = 0x24;
    io_test::input_levels(0, inputs, 0x7ffe);
    hardware_io_init();
    CHECK(io_test::bus_creations() == 1);
    auto j = status();
    CHECK(cJSON_GetArraySize(field(j.get(), "relays")) == 16);
    CHECK(cJSON_GetArraySize(field(j.get(), "inputs")) == 16);
    CHECK(io_test::register_pair(0, relays, 0) == 0xffff);
    CHECK(io_test::register_pair(0, inputs, 0) == 0xffff);
    confirmed("rly-0/1", false);
    confirmed("rly-0/16", false);

    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && !input.level);
    CHECK(hardware_io_read_input("in-0/16", input) == ESP_OK && input.valid && !input.level);
    CHECK(hardware_io_read_input("in-0/2", input) == ESP_OK && input.valid && input.level);
    const auto inputGeneration = input.generation;
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/16", true) == ESP_OK);
    CHECK(io_test::register_pair(0, relays, 0) == 0x7ffe);
    CHECK(io_test::register_pair(0, inputs, 0) == 0xffff);

    std::array<std::uint8_t, 2> data{};
    CHECK(hardware_i2c_transmit("board-i2c", relays, data.data(), data.size())
          == ESP_ERR_INVALID_STATE);
    CHECK(hardware_i2c_transmit("board-i2c", inputs, data.data(), data.size())
          == ESP_ERR_INVALID_STATE);

    // Resetting one expander must preserve the other's input generation.
    io_test::corrupt_pair(0, relays, 0, 0xffff);
    step(20);
    confirmed("rly-0/1", true);
    confirmed("rly-0/16", true);
    CHECK(hardware_io_read_input("in-0/16", input) == ESP_OK && input.valid && !input.level
          && input.generation == inputGeneration);

    // A read failure on the input chip must not invalidate confirmed output states.
    io_test::fail_next_read(0, inputs);
    step(20);
    input_unknown("in-0/16");
    confirmed("rly-0/1", true);
    CHECK(hardware_io_set_relay("rly-0/16", false) == ESP_OK);
    CHECK(io_test::register_pair(0, relays, 0) == 0xfffe);
    step(1000);
    CHECK(hardware_io_read_input("in-0/16", input) == ESP_OK && input.valid && !input.level
          && input.generation != inputGeneration);
    confirmed("rly-0/16", false);
}

/** @brief Check restoration of B8 hardware after a peripheral fault. */
void b8_recovery()
{
    constexpr std::uint8_t address = 0x22;
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid);
    const auto generation = input.generation;
    const auto reset = io_test::transfers().size();
    // A PCF8575 reset releases every pin HIGH.
    io_test::corrupt_pair(0, address, 0, 0xffff);
    step(20);
    const auto history = io_test::transfers();
    CHECK(history.size() == reset + 5);
    CHECK(history[reset + 1].operation == "raw-write");
    CHECK((history[reset + 1].data == std::vector<std::uint8_t>{0xff, 0xff}));
    CHECK(history[reset + 2].operation == "raw-read");
    CHECK(history[reset + 3].operation == "raw-write");
    CHECK((history[reset + 3].data == std::vector<std::uint8_t>{0xff, 0xfd}));
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid
          && input.generation != generation);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);

    io_test::fail_read_after(0, address, 1);
    CHECK(hardware_io_set_relay("rly-0/3", true) == ESP_ERR_TIMEOUT);
    CHECK(io_test::register_pair(0, address, 0) == 0xf9ff);
    invalid("rly-0/3");
    step(1000);
    confirmed("rly-0/3", false);
    confirmed("rly-0/2", true);

    // Failed OFF must revoke the earlier buffered ON even if it did not reach the output.
    io_test::fail_next_write(0, address);
    CHECK(hardware_io_set_relay("rly-0/2", false) == ESP_ERR_TIMEOUT);
    invalid("rly-0/2");
    step(1000);
    confirmed("rly-0/2", false);
    CHECK(io_test::register_pair(0, address, 0) == 0xffff);

    // Refuse to publish a healthy state when an OFF output is actually LOW.
    io_test::force_gpio(0, address, 0x8000, 0);
    step(20);
    invalid("rly-0/8");
    io_test::force_gpio(0, address, 0, 0);
    step(1000);
    confirmed("rly-0/8", false);
}

/** @brief Check when B8 input levels become trustworthy after a fault. */
void b8_input_recovery()
{
    constexpr std::uint8_t address = 0x22;
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    const auto initialGeneration = generation();
    const auto beforeCorruption = io_test::transfers().size();

    // A corrupted input latch can drive LOW without changing any relay pin.
    io_test::corrupt_pair(0, address, 0, 0xfcfe);
    step(20);
    const auto repair = io_test::transfers();
    CHECK(repair.size() == beforeCorruption + 7);
    CHECK(repair[beforeCorruption].operation == "raw-read");
    CHECK(repair[beforeCorruption + 1].operation == "raw-write");
    CHECK((repair[beforeCorruption + 1].data == std::vector<std::uint8_t>{0xff, 0xfc}));
    CHECK(repair[beforeCorruption + 2].operation == "raw-read");
    CHECK(repair[beforeCorruption + 3].operation == "raw-write");
    CHECK((repair[beforeCorruption + 3].data == std::vector<std::uint8_t>{0xff, 0xff}));
    CHECK(repair[beforeCorruption + 4].operation == "raw-read");
    CHECK(repair[beforeCorruption + 5].operation == "raw-write");
    CHECK((repair[beforeCorruption + 5].data == std::vector<std::uint8_t>{0xff, 0xfd}));
    CHECK(repair[beforeCorruption + 6].operation == "raw-read");
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK);
    CHECK(input.valid && input.fresh && input.level && input.generation != initialGeneration);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
    const auto recoveredGeneration = input.generation;

    // A physically held LOW remains a valid observation, including when a
    // corrupt latch on that same pin also needs to be released.
    io_test::input_levels(0, address, 0xfffe);
    io_test::corrupt_pair(0, address, 0, 0xfdfe);
    const auto beforeHeld = io_test::transfers().size();
    step(20);
    const auto held = io_test::transfers();
    CHECK(held.size() == beforeHeld + 3);
    CHECK(held[beforeHeld].operation == "raw-read");
    CHECK(held[beforeHeld + 1].operation == "raw-write");
    CHECK((held[beforeHeld + 1].data == std::vector<std::uint8_t>{0xff, 0xfd}));
    CHECK(held[beforeHeld + 2].operation == "raw-read");
    CHECK(io_test::register_pair(0, address, 0) == 0xfdff);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK);
    CHECK(input.valid && input.fresh && !input.level && input.generation == recoveredGeneration);
    confirmed("rly-0/2", true);

    // A relay command verifies the old output, writes once, then samples the
    // newly released inputs. A held input must not cause another latch write.
    const auto beforeCommand = io_test::transfers().size();
    CHECK(hardware_io_set_relay("rly-0/3", true) == ESP_OK);
    const auto command = io_test::transfers();
    CHECK(command.size() == beforeCommand + 3);
    CHECK(command[beforeCommand].operation == "raw-read");
    CHECK(command[beforeCommand + 1].operation == "raw-write");
    CHECK((command[beforeCommand + 1].data == std::vector<std::uint8_t>{0xff, 0xf9}));
    CHECK(command[beforeCommand + 2].operation == "raw-read");
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK);
    CHECK(input.valid && input.fresh && !input.level && input.generation == recoveredGeneration);

    io_test::input_levels(0, address, 0xffff);
    const auto beforeReleased = transfer_count(address);
    step(20);
    CHECK(transfer_count(address) == beforeReleased + 1);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK);
    CHECK(input.valid && input.fresh && input.level && input.generation == recoveredGeneration);
    confirmed("rly-0/2", true);
    confirmed("rly-0/3", true);
}

/** @brief Check failure during recovery of the B8 input interface. */
void b8_input_recovery_faults()
{
    constexpr std::uint8_t address = 0x22;
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/1", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    for (const bool failWrite : {true, false}) {
        CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
        const auto before = generation();
        io_test::corrupt_pair(0, address, 0, 0xfcfe);
        if (failWrite)
            io_test::fail_next_write(0, address);
        else
            io_test::fail_read_after(0, address, 1);
        const auto start = transfer_count(address);
        step(20);
        const auto retryAt = transfer_count(address);
        CHECK(retryAt == start + (failWrite ? 2 : 3));
        invalid("rly-0/1");
        invalid("rly-0/2");
        input_unknown("in-0/1");

        step(999);
        CHECK(transfer_count(address) == retryAt);
        step(1);
        CHECK(generation() != before);
        CHECK(io_test::register_pair(0, address, 0) == 0xfdff);
        confirmed("rly-0/1", false);
        confirmed("rly-0/2", true);
    }

    // A gap in observations alone is enough to revoke an autonomous ON.
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(io_test::register_pair(0, address, 0) == 0xfcff);
    const auto beforeGap = generation();
    io_test::advance(301);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    hardware_io_test_step();
    CHECK(generation() != beforeGap);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", true);
}

/** @brief Check B8 startup with temporary bus initialization failures. */
void b8_initial_bus_recovery()
{
    constexpr std::uint8_t address = 0x22;
    io_test::corrupt_pair(0, address, 0, 0xf9fc);
    io_test::set_bus_reset_failures(0, 2);
    hardware_io_init();
    CHECK(io_test::bus_reset_attempts(0) == 1);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_ERR_INVALID_STATE);
    CHECK(transfer_count(address) == 0);

    step(999);
    CHECK(io_test::bus_reset_attempts(0) == 1);
    step(1);
    CHECK(io_test::bus_reset_attempts(0) == 2);
    invalid("rly-0/1");
    CHECK(transfer_count(address) == 0);
    step(999);
    CHECK(io_test::bus_reset_attempts(0) == 2);
    step(1);
    CHECK(io_test::bus_reset_attempts(0) == 3);
    CHECK(io_test::bus_creations() == 1);
    CHECK(io_test::register_pair(0, address, 0) == 0xffff);
    confirmed("rly-0/1", false);
    confirmed("rly-0/2", false);
    confirmed("rly-0/3", false);
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && input.level);

    step(20);
    CHECK(io_test::bus_reset_attempts(0) == 3);
}

/** @brief Check MCP startup after an initial bus failure. */
void mcp_initial_bus_recovery()
{
    io_test::set_bus_create_failures(0, 1);
    io_test::set_bus_reset_failures(0, 1);
    hardware_io_init();
    CHECK(io_test::bus_creations() == 1);  // External bus is unaffected.
    CHECK(io_test::bus_reset_attempts(0) == 0);
    invalid("rly-0/1");
    input_unknown("in-0/1");
    step(999);
    CHECK(io_test::bus_creations() == 1);
    step(1);
    CHECK(io_test::bus_creations() == 2 && io_test::bus_reset_attempts(0) == 1);
    invalid("rly-0/1");
    CHECK(transfer_count(0x20) == 0);
    step(1000);
    CHECK(io_test::bus_creations() == 2 && io_test::bus_reset_attempts(0) == 2);
    confirmed("rly-0/1", false);
}

/** @brief Check ADC input mapping on KinCony hardware. */
void kincony_analog_inputs()
{
    constexpr std::array<std::uint16_t, 4> counts{0, 10000, 8000, 20000};
    io_test::set_adc_inputs(0, 0x48, counts);
    hardware_io_init();
    hardware_io_init();
    CHECK(io_test::worker_creations() == 2);

    const auto& devices = *board_profile_active().onboardI2c;
    const auto check_invalid = [&](esp_err_t error) {
        const auto j = status();
        for (const auto& input : devices.analogInputs) {
            auto* reading = channel(j.get(), "analogInputs", input.id);
            CHECK(cJSON_IsFalse(field(reading, "valid")));
            CHECK(cJSON_IsFalse(field(reading, "fresh")));
            CHECK(cJSON_IsNull(field(reading, "value")));
            CHECK(cJSON_GetNumberValue(field(reading, "error")) == error);
        }
    };
    check_invalid(ESP_ERR_INVALID_STATE);
    CHECK(!analog_input_cached_read("sensA-0/1"));

    analog_inputs_test_poll();
    const auto transfer_count = io_test::transfers().size();
    const auto j = status();
    CHECK(!analog_input_cached_read("sensA-0/9"));
    CHECK(io_test::transfers().size() == transfer_count);
    CHECK(cJSON_GetArraySize(field(j.get(), "analogInputs")) == static_cast<int>(counts.size()));
    for (std::size_t i = 0; i < counts.size(); ++i) {
        const auto& input = devices.analogInputs[i];
        auto* reading = channel(j.get(), "analogInputs", input.id);
        const auto expected = board_analog_terminal_value(input, counts[i] * 0.000125F);
        CHECK(expected && cJSON_IsTrue(field(reading, "valid"))
              && cJSON_IsTrue(field(reading, "fresh")));
        CHECK(std::abs(cJSON_GetNumberValue(field(reading, "value")) - *expected) < 0.001);
        CHECK(cJSON_GetNumberValue(field(reading, "error")) == ESP_OK);
        const auto cached = analog_input_cached_read(input.id);
        CHECK(cached && cached->fresh(esp_timer_get_time()));
        CHECK(std::abs(cached->value - *expected) < 0.001);
    }
    CHECK(io_test::transfers().size() == transfer_count);

    io_test::advance(2501);
    check_invalid(ESP_ERR_TIMEOUT);
    CHECK(!analog_input_cached_read("sensA-0/1"));
    analog_inputs_test_poll();
    const auto recovered = status();
    CHECK(cJSON_IsTrue(field(channel(recovered.get(), "analogInputs", "sensA-0/1"), "valid")));

    io_test::set_present(0, 0x48, false);
    analog_inputs_test_poll();
    check_invalid(ESP_ERR_TIMEOUT);
    CHECK(!analog_input_cached_read("sensA-0/1"));

    io_test::set_adc_inputs(0, 0x48, {16000, 10000, 8000, 20000});
    analog_inputs_test_poll();
    const auto reconnected = status();
    auto* reading = channel(reconnected.get(), "analogInputs", "sensA-0/1");
    const auto expected = board_analog_terminal_value(devices.analogInputs[0], 2.0F);
    CHECK(expected && cJSON_IsTrue(field(reading, "valid")));
    CHECK(std::abs(cJSON_GetNumberValue(field(reading, "value")) - *expected) < 0.001);
}

/** @brief Check conversion of ADC samples from a 10 kΩ thermistor. */
void ntc10k_conversion()
{
    constexpr int beta = kNtc10kDefaultBeta;
    constexpr int referenceMv = kNtc10kDefaultReferenceMv;
    const auto at25 = ntc10k_temperature_c(1.240, beta, referenceMv);
    CHECK(at25 && std::abs(*at25 - 25.0) < 0.01);
    CHECK(ntc10k_temperature_c(1.650, beta, 1650) == at25);

    // Generate measurements from a typical loaded circuit rather than the inverse function.
    for (double celsius : {-10.0, 40.0, 80.0}) {
        const double resistance =
            10000.0 * std::exp(beta * (1.0 / (273.15 + celsius) - 1.0 / 298.15));
        const double voltage = 3.3 * (resistance * 15100.0)
                               / (10000.0 * (resistance + 15100.0) + resistance * 15100.0);
        const auto temperature = ntc10k_temperature_c(voltage, beta, referenceMv);
        CHECK(temperature && std::abs(*temperature - celsius) < 0.2);
    }

    const double open = (3.3 * 15100.0) / (10000.0 + 15100.0);
    CHECK(!ntc10k_temperature_c(open, beta, referenceMv));
    CHECK(!ntc10k_temperature_c(0.0, beta, referenceMv));
    CHECK(!ntc10k_temperature_c(0.001, beta, referenceMv));
    CHECK(!ntc10k_temperature_c(3.3, beta, referenceMv));
    CHECK(!ntc10k_temperature_c(std::numeric_limits<double>::quiet_NaN(), beta, referenceMv));
    CHECK(!ntc10k_temperature_c(1.24, 1999, referenceMv));
    CHECK(!ntc10k_temperature_c(1.24, beta, 1651));
}

/** @brief Check safe initial output levels on legacy boards. */
void legacy_safe_init()
{
    CHECK(board_profile_active().expanderResetGpio == -1);
    hardware_io_init();
    auto j = status();
    CHECK(cJSON_GetArraySize(field(j.get(), "relays")) == 8);
    CHECK(cJSON_GetArraySize(field(j.get(), "inputs")) == 8);
    CHECK(io_test::register_pair(0, 0x20, 0) == 0x7f01);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
    bool off_written = false, pullups_written = false;
    for (const auto& t : io_test::transfers()) {
        if (t.operation != "write")
            continue;
        CHECK(t.address == 0x20);
        if (t.reg == 0x14) {
            CHECK((t.data == std::vector<std::uint8_t>{0, 0}));
            off_written = true;
        }
        if (t.reg == 0x0c) {
            CHECK((t.data == std::vector<std::uint8_t>{0x01, 0x7f}));
            pullups_written = true;
        }
        if (t.reg == 0)
            CHECK(off_written && pullups_written);
    }
    CHECK(off_written && pullups_written);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x0080);
    CHECK(hardware_io_set_relay("rly-0/7", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x8082);
    CHECK(hardware_io_set_relay("rly-0/9", true) == ESP_ERR_NOT_FOUND);
    CHECK(hardware_io_set_led("led-status", true) == ESP_OK);
    CHECK(gpio_get_level(static_cast<gpio_num_t>(39)) == 1);
    CHECK(hardware_io_set_led("led-status", false) == ESP_OK);
    CHECK(gpio_get_level(static_cast<gpio_num_t>(39)) == 0);
}

/** @brief Check both 3v1 tones, concurrent relay and input work, and a failed OFF write. */
void legacy_buzzer()
{
    const auto& board = board_profile_active();
    CHECK(board.buzzerGpio == 38);
    const auto pin = static_cast<gpio_num_t>(board.buzzerGpio);
    bool reset = false;
    CHECK(board_gpio_prepare_safe_outputs(board, reset) == ESP_OK);
    hardware_io_init();
    CHECK(gpio_get_level(pin) == 0);
    const auto started = esp_timer_get_time();
    hardware_io_beep(HardwareBuzzerPattern::OneLong);
    CHECK(esp_timer_get_time() == started && gpio_get_level(pin) == 0);
    step(0);
    CHECK(esp_timer_get_time() == started && gpio_get_level(pin) == 1);

    // Both a relay deadline and a new input level must be handled during the long tone.
    CHECK(hardware_io_set_relay_recovery("rly-0/2", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_pulse_relay("rly-0/2", started + 100'000, 50'000) == ESP_OK);
    confirmed("rly-0/2", true);
    io_test::input_levels(0, 0x20, 1u << board.inputs[0].pin);
    step(50);
    confirmed("rly-0/2", false);
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && input.level);
    CHECK(esp_timer_get_time() == started + 50'000 && gpio_get_level(pin) == 1);
    io_test::input_levels(0, 0x20, 0);
    step(50);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && !input.level);
    CHECK(gpio_get_level(pin) == 1);

    // A queued arm confirmation must not shorten the disarm tone.
    hardware_io_beep(HardwareBuzzerPattern::TwoShort);
    step(200);
    CHECK(gpio_get_level(pin) == 1);
    step(199);
    CHECK(gpio_get_level(pin) == 1);
    step(1);
    CHECK(gpio_get_level(pin) == 0);
    step(249);
    CHECK(gpio_get_level(pin) == 0);
    step(1);
    CHECK(gpio_get_level(pin) == 1);
    step(99);
    CHECK(gpio_get_level(pin) == 1);
    step(1);
    CHECK(gpio_get_level(pin) == 0);
    step(99);
    CHECK(gpio_get_level(pin) == 0);
    step(1);
    CHECK(gpio_get_level(pin) == 1);
    step(99);
    CHECK(gpio_get_level(pin) == 1);
    io_test::fail_next_gpio_write(pin);
    step(1);
    CHECK(gpio_get_level(pin) == 1);
    step(10);
    CHECK(gpio_get_level(pin) == 0);
    step(300);
    CHECK(gpio_get_level(pin) == 0);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);  // No siren/relay side effects.
}

/** @brief Check alarm priority, repeating GPIO cadence, and release during a tone or pause. */
void legacy_buzzer_alarm()
{
    const auto& board = board_profile_active();
    const auto pin = static_cast<gpio_num_t>(board.buzzerGpio);
    bool reset = false;
    CHECK(board_gpio_prepare_safe_outputs(board, reset) == ESP_OK);
    hardware_io_init();
    hardware_io_beep(HardwareBuzzerPattern::TwoShort);
    step(0);
    step(50);
    CHECK(gpio_get_level(pin) == 1);
    hardware_io_beep(HardwareBuzzerPattern::TwoShort);
    const auto started = esp_timer_get_time();
    hardware_io_set_buzzer_alarm(true);
    step(0);
    CHECK(esp_timer_get_time() == started && gpio_get_level(pin) == 1);
    for (int cycle = 0; cycle < 3; ++cycle) {
        step(499);
        CHECK(gpio_get_level(pin) == 1);
        hardware_io_set_buzzer_alarm(true);
        step(1);
        CHECK(gpio_get_level(pin) == 0);
        step(499);
        CHECK(gpio_get_level(pin) == 0);
        hardware_io_set_buzzer_alarm(true);
        step(1);
        CHECK(gpio_get_level(pin) == 1);
    }

    // Disarm cuts the current tone short, then plays just the confirmed disarm tone.
    step(30);
    hardware_io_set_buzzer_alarm(false);
    hardware_io_beep(HardwareBuzzerPattern::OneLong);
    step(0);
    CHECK(gpio_get_level(pin) == 0);
    step(250);
    CHECK(gpio_get_level(pin) == 1);
    step(499);
    CHECK(gpio_get_level(pin) == 1);
    step(1);
    CHECK(gpio_get_level(pin) == 0);
    step(500);
    CHECK(gpio_get_level(pin) == 0);

    // An uncertain edge must recover via OFF before the next alarm tone.
    hardware_io_set_buzzer_alarm(true);
    step(0);
    CHECK(gpio_get_level(pin) == 1);
    io_test::fail_next_gpio_write(pin);
    step(500);
    CHECK(gpio_get_level(pin) == 1);
    step(10);
    CHECK(gpio_get_level(pin) == 0);
    step(500);
    CHECK(gpio_get_level(pin) == 1);
    step(500);
    CHECK(gpio_get_level(pin) == 0);
    hardware_io_beep(HardwareBuzzerPattern::TwoShort);
    hardware_io_set_buzzer_alarm(false);
    step(500);
    CHECK(gpio_get_level(pin) == 0);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
}

/** @brief Other profiles can use GPIO38 for inputs and must never drive it for sound. */
void buzzer_absent()
{
    CHECK(board_profile_active().buzzerGpio < 0);
    hardware_io_init();
    const auto writes = io_test::gpio_calls().size();
    hardware_io_beep(HardwareBuzzerPattern::TwoShort);
    step(10);
    hardware_io_beep(HardwareBuzzerPattern::OneLong);
    step(100);
    hardware_io_set_buzzer_alarm(true);
    step(500);
    hardware_io_set_buzzer_alarm(false);
    step(10);
    CHECK(io_test::gpio_calls().size() == writes);
}

/** @brief Check direct input readings on legacy boards. */
void legacy_raw_inputs()
{
    hardware_io_init();
    io_test::input_levels(0, 0x20, 0x0101);
    step(100);
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid && input.fresh);
    CHECK(input.level && input.value);  // Raw HIGH is retained; the profile defines closure.
    CHECK(hardware_io_read_input("in-0/2", input) == ESP_OK && input.valid);
    CHECK(!input.level && !input.value);
    auto j = status();
    auto* high = channel(j.get(), "inputs", "in-0/1");
    CHECK(cJSON_IsTrue(field(high, "level")) && cJSON_IsTrue(field(high, "active")));
    auto* low = channel(j.get(), "inputs", "in-0/2");
    CHECK(cJSON_IsFalse(field(low, "level")) && cJSON_IsFalse(field(low, "active")));
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/8", true) == ESP_OK);
    CHECK(hardware_io_read_input("in-0/8", input) == ESP_OK && input.valid && input.level);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
}

/** @brief Check repair of a legacy expander configuration. */
void legacy_repair()
{
    hardware_io_init();
    CHECK(hardware_io_set_relay_recovery("rly-0/2", HardwareRelayRecovery::Controller) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/1", true) == ESP_OK);
    CHECK(hardware_io_set_relay("rly-0/2", true) == ESP_OK);
    HardwareIoChannelState input;
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid);
    const auto generation = input.generation;
    io_test::reset_mcp(0, 0x20);
    step(100);
    confirmed("rly-0/1", true);
    confirmed("rly-0/2", false);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
    CHECK(hardware_io_read_input("in-0/1", input) == ESP_OK && input.valid);
    CHECK(input.generation > generation);
    // A missing pull-up write must fail profile readback before any buffered ON is restored.
    io_test::reset_mcp(0, 0x20);
    io_test::ignore_next_write_to(0, 0x20, 0x0c);
    step(100);
    invalid("rly-0/1");
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0);
    step(1000);
    confirmed("rly-0/1", true);
    confirmed("rly-0/2", false);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
    // An unexpected pull-up on a relay pin is drift too, even when inputs look plausible.
    io_test::corrupt_pair(0, 0x20, 0x0c, 0x7f03);
    step(100);
    confirmed("rly-0/1", true);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0x0080);
}

/** @brief Check reappearance of a legacy peripheral after startup. */
void legacy_missing_recovery()
{
    io_test::set_present(0, 0x20, false);
    hardware_io_init();
    invalid("rly-0/1");
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    io_test::set_present(0, 0x20, true);
    step(1000);
    confirmed("rly-0/1", false);
    confirmed("rly-0/8", false);
    CHECK(io_test::register_pair(0, 0x20, 0x0c) == 0x7f01);
    CHECK(io_test::register_pair(0, 0x20, 0x14) == 0);
}

/** @brief Check behavior when the I2C bus cannot be reset. */
void reset_failure()
{
    CHECK(board_profile_active().expanderResetGpio == 6);
    io_test::fail_next_gpio_write(6);
    hardware_io_init();
    invalid("rly-0/1");
    CHECK(hardware_io_set_relay("rly-0/1", true) != ESP_OK);
    step(1000);
    invalid("rly-0/1");
    for (const auto& t : io_test::transfers())
        CHECK(t.address != 0x20 && t.address != 0x21);
}

/** @brief Check Waveshare startup through a transient bus failure. */
void waveshare_initial_bus_recovery()
{
    namespace helper = fcplcn::ch32v003;
    io_test::set_ch32_device(0, 0x24);
    io_test::set_bus_reset_failures(0, 3);
    hardware_io_prepare_i2c();
    CHECK(io_test::bus_reset_attempts(0) == 3 && io_test::bus_creations() == 1);
    CHECK(helper::init() == ESP_ERR_INVALID_STATE);
    hardware_io_init();
    step(999);
    CHECK(io_test::bus_reset_attempts(0) == 3);
    step(1);
    CHECK(io_test::bus_reset_attempts(0) == 4 && io_test::bus_creations() == 1);
    CHECK(helper::init() == ESP_OK && helper::set_lcd_reset(false) == ESP_OK);
}

/** @brief Check communication with the Waveshare CH32V003 peripheral. */
void waveshare_ch32v003()
{
    namespace helper = fcplcn::ch32v003;
    constexpr std::uint8_t device = 0x24;
    io_test::set_ch32_device(0, device);
    hardware_io_init();
    const auto reg = [=](std::uint8_t address) {
        return io_test::register_pair(0, device, address) & 0xff;
    };

    io_test::fail_next_write(0, device);
    CHECK(helper::init() == ESP_ERR_TIMEOUT);
    CHECK(helper::set_lcd_reset(false) == ESP_ERR_INVALID_STATE);
    const auto before = io_test::transfers().size();
    CHECK(helper::init() == ESP_OK);
    const auto transactions = io_test::transfers();
    CHECK(transactions.size() == before + 4);
    CHECK(transactions[before].reg == 0x03);  // Preload safe levels before switching direction.
    CHECK(transactions[before + 1].reg == 0x02);
    CHECK(reg(0x03) == 0x30 && reg(0x02) == 0x6a && reg(0x05) == 255);
    CHECK(helper::set_lcd_reset(false) == ESP_OK && reg(0x03) == 0x38);
    CHECK(helper::set_touch_reset(false) == ESP_OK && reg(0x03) == 0x3a);
    CHECK(helper::init() == ESP_OK && reg(0x03) == 0x3a);

    io_test::fail_next_write(0, device);
    CHECK(helper::set_buzzer(true) == ESP_ERR_TIMEOUT);
    CHECK(helper::set_lcd_reset(true) == ESP_OK && reg(0x03) == 0x32);
    CHECK(helper::set_buzzer(true) == ESP_OK && reg(0x03) == 0x72);
    CHECK(helper::set_buzzer(false) == ESP_OK && reg(0x03) == 0x32);
    CHECK(helper::set_power_hold(false) == ESP_OK && reg(0x03) == 0x12);
    CHECK(helper::set_power_hold(true) == ESP_OK && reg(0x03) == 0x32);
    CHECK(helper::set_backlight(101) == ESP_ERR_INVALID_ARG);
    CHECK(helper::set_backlight(50) == ESP_OK && reg(0x05) == 128);
    CHECK(helper::set_backlight(100) == ESP_OK && reg(0x05) == 0);

    // The test transport uses a flat register map. At ADC 0x0150 its
    // second byte doubles as the fake's RTC interrupt register (value 1).
    constexpr std::array<std::uint8_t, 4> inputs{0x85, 0, 0x50, 0x01};
    CHECK(hardware_i2c_write("board-i2c", device, 0x04, inputs.data(), inputs.size()) == ESP_OK);
    helper::Status status;
    CHECK(helper::read_status(status) == ESP_OK);
    CHECK(status.pinLevels == 0xa7 && status.rtcInterrupt == 1 && status.battery.raw == 336);
    CHECK(std::abs(status.battery.volts - 336.0F * 9.9F / 1023.0F) < 0.0001F);

    helper::BatteryReading battery;
    CHECK(helper::read_battery(battery) == ESP_OK && battery.raw == 336);
    constexpr std::uint8_t invalidHigh = 4;
    CHECK(hardware_i2c_write("board-i2c", device, 0x07, &invalidHigh, 1) == ESP_OK);
    CHECK(helper::read_battery(battery) == ESP_ERR_INVALID_RESPONSE && battery.raw == 336);
}

/** @brief Check resumption of CH32V003 I/O after a bus error. */
void waveshare_ch32v003_recovery()
{
    namespace helper = fcplcn::ch32v003;
    constexpr std::uint8_t device = 0x24;
    io_test::set_ch32_device(0, device);
    hardware_io_init();
    CHECK(helper::init() == ESP_OK);
    CHECK(helper::set_lcd_reset(false) == ESP_OK);
    CHECK(helper::set_touch_reset(false) == ESP_OK);
    CHECK(helper::set_backlight(50) == ESP_OK);
    CHECK(helper::set_buzzer(true) == ESP_OK);
    const auto reg = [=](std::uint8_t address) {
        return io_test::register_pair(0, device, address) & 0xff;
    };
    CHECK(reg(0x03) == 0x7a);

    // A silent helper reset drops the pin configuration, latch and PWM.
    const auto gpio_calls = io_test::gpio_calls().size();
    io_test::corrupt_pair(0, device, 0x02, 0);
    io_test::corrupt_register(0, device, 0x05, 0);
    const auto before = io_test::transfers().size();
    step(999);
    CHECK(io_test::transfers().size() == before);
    step(1);
    auto transactions = io_test::transfers();
    CHECK(transactions.size() == before + 5);
    CHECK(transactions[before].operation == "read" && transactions[before].reg == 0x04);
    CHECK(transactions[before + 1].reg == 0x03 && transactions[before + 1].data.front() == 0x3a);
    CHECK(transactions[before + 2].reg == 0x02 && transactions[before + 2].data.front() == 0x6a);
    CHECK(transactions[before + 3].reg == 0x05 && transactions[before + 3].data.front() == 128);
    CHECK(transactions[before + 4].operation == "read" && transactions[before + 4].reg == 0x04);
    CHECK(helper::health().error == ESP_OK && helper::health().recoveries == 1);
    CHECK(helper::health().lcdResetObserved);
    CHECK(io_test::gpio_calls().size() == gpio_calls);
    CHECK(reg(0x03) == 0x3a && reg(0x02) == 0x6a && reg(0x05) == 128);

    // A lost write ACK is an uncertain command. The requested power state is
    // not adopted. Repair a PWM-only drift even if the pin levels still match.
    io_test::nack_after_next_write_to(0, device, 0x03);
    CHECK(helper::set_power_hold(false) == ESP_ERR_TIMEOUT);
    io_test::corrupt_register(0, device, 0x05, 0);
    CHECK(reg(0x03) == 0x1a);
    step(1000);
    CHECK(reg(0x03) == 0x3a && reg(0x05) == 128);
    CHECK(helper::health().error == ESP_OK && helper::health().recoveries == 2);
    io_test::corrupt_register(0, device, 0x05, 0);
    step(1000);
    CHECK(reg(0x05) == 128 && helper::health().recoveries == 2);

    // Confirm neither an unavailable helper nor electrical drift looks ready.
    io_test::set_present(0, device, false);
    step(1000);
    CHECK(helper::health().error == ESP_ERR_TIMEOUT);
    auto snapshot = status();
    auto* io_helper = field(snapshot.get(), "ioHelper");
    CHECK(cJSON_IsFalse(field(io_helper, "ready")));
    CHECK(cJSON_IsTrue(field(io_helper, "lcdResetObserved")));
    CHECK(cJSON_GetNumberValue(field(io_helper, "refreshError")) == ESP_ERR_TIMEOUT);
    io_test::set_present(0, device, true);
    io_test::force_gpio(0, device, 0x08, 0);
    step(1000);
    CHECK(helper::health().error == ESP_ERR_INVALID_RESPONSE && helper::health().recoveries == 2);
    io_test::force_gpio(0, device, 0, 0);
    step(1000);
    CHECK(helper::health().error == ESP_OK && helper::health().recoveries == 3);
}

/**
 * @brief Exercise card insertion, removal and mount recovery.
 * @param has_detect Whether the board provides a card-detect input.
 */
void microsd_lifecycle(bool has_detect)
{
    const auto poll = [](unsigned elapsed_ms) {
        io_test::advance(elapsed_ms);
        microsd_monitor_test_poll();
    };
    const auto expect = [](std::string_view expected, std::optional<bool> present) {
        const auto snapshot = status();
        auto* card = field(snapshot.get(), "sdCard");
        CHECK(expected == cJSON_GetStringValue(field(card, "state")));
        const auto* inserted = field(card, "present");
        CHECK(present ? cJSON_IsBool(inserted) && cJSON_IsTrue(inserted) == *present
                      : cJSON_IsNull(inserted));
        if (expected == "mounted") {
            CHECK(cJSON_GetNumberValue(field(card, "totalBytes")) == 32'000'000'000);
            CHECK(cJSON_GetNumberValue(field(card, "freeBytes")) == 30'000'000'000);
        } else {
            CHECK(cJSON_IsNull(field(card, "totalBytes")));
            CHECK(cJSON_IsNull(field(card, "freeBytes")));
        }
    };

    CHECK(microsd_monitor_start() == ESP_OK);
    expect("checking", std::nullopt);
    poll(200);
    poll(200);
    expect("absent", false);

    io_test::set_sd_card(true);
    if (has_detect) {
        poll(200);
        expect("absent", false);
        CHECK(io_test::sd_mount_attempts() == 0);
        poll(200);
    } else {
        poll(5000);
    }
    expect("mounted", true);
    io_test::set_sd_busy(true);
    poll(2000);
    expect("mounted", true);
    io_test::set_sd_card(false);
    poll(200);
    expect("mounted", true);
    poll(200);
    expect("mounted", true);
    io_test::set_sd_busy(false);
    poll(200);
    expect("absent", false);

    io_test::set_sd_card(true, ESP_ERR_NOT_SUPPORTED);
    poll(5000);
    poll(200);
    expect("error", true);
    const auto attempts = io_test::sd_mount_attempts();
    io_test::set_sd_card(true);
    poll(200);
    CHECK(io_test::sd_mount_attempts() == attempts);
    poll(5000);
    expect("mounted", true);
}

/**
 * @brief Run the requested board I/O case against modeled peripherals.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    CHECK(argc == 2);
    const std::string name = argv[1];
    if (name.rfind("legacy_", 0) == 0)
        CHECK(board_profile_activate("fcplc-080806-3v1"));
    if (name.rfind("b8_", 0) == 0) {
        CHECK(board_profile_activate("kincony-b8"));
        io_test::set_raw_device(0, 0x22);
    }
    if (name.rfind("b16_", 0) == 0) {
        CHECK(board_profile_activate("kincony-b16"));
        io_test::set_raw_device(0, 0x22);
        io_test::set_raw_device(0, 0x24);
    }
    if (name.rfind("waveshare_", 0) == 0)
        CHECK(board_profile_activate(kWaveshareLcd4BoardProfileId));
    if (name == "b8_microsd_lifecycle" || name == "b16_microsd_lifecycle"
        || name == "legacy_microsd_lifecycle" || name == "waveshare_microsd_lifecycle")
        microsd_lifecycle(name == "b8_microsd_lifecycle");
    else if (name == "waveshare_initial_bus_recovery")
        waveshare_initial_bus_recovery();
    else if (name == "waveshare_ch32v003")
        waveshare_ch32v003();
    else if (name == "waveshare_ch32v003_recovery")
        waveshare_ch32v003_recovery();
    else if (name == "fake_map")
        fake_map();
    else if (name == "boot_gpio" || name == "legacy_boot_gpio")
        boot_gpio();
    else if (name == "recovery_button")
        recovery_button();
    else if (name == "safe_init")
        safe_init();
    else if (name == "relay_rmw")
        relay_rmw();
    else if (name == "relay_interlock" || name == "b8_relay_interlock"
             || name == "b16_relay_interlock")
        relay_interlock();
    else if (name == "guarded_relay" || name == "guarded_relay_banks" || name == "b8_guarded_relay"
             || name == "b16_guarded_relay")
        guarded_relay(name == "guarded_relay_banks");
    else if (name == "raw_inputs")
        raw_inputs();
    else if (name == "failures")
        failures();
    else if (name == "missing_recovery")
        missing_recovery();
    else if (name == "scans")
        scans();
    else if (name == "concurrent")
        concurrent();
    else if (name == "emi_reset")
        emi_reset();
    else if (name == "emi_layout")
        emi_layout();
    else if (name == "emi_fields")
        emi_fields();
    else if (name == "emi_readback")
        emi_readback();
    else if (name == "emi_repair_faults")
        emi_repair_faults();
    else if (name == "off_revocation")
        off_revocation();
    else if (name == "failed_on")
        failed_on();
    else if (name == "recovery_visibility")
        recovery_visibility();
    else if (name == "controller_policy")
        controller_policy();
    else if (name == "json_stale")
        json_stale();
    else if (name == "fram_transfer")
        fram_transfer();
    else if (name == "fram_bounds")
        fram_bounds();
    else if (name == "fram_failures")
        fram_failures();
    else if (name == "fram_concurrent")
        fram_concurrent();
    else if (name == "probe_adapter")
        probe_adapter();
    else if (name == "raw_adapter")
        raw_adapter();
    else if (name == "b8_relay_inputs")
        b8_relay_inputs();
    else if (name == "b16_relay_inputs")
        b16_relay_inputs();
    else if (name == "b8_recovery")
        b8_recovery();
    else if (name == "b8_input_recovery")
        b8_input_recovery();
    else if (name == "b8_input_recovery_faults")
        b8_input_recovery_faults();
    else if (name == "mcp_initial_bus_recovery")
        mcp_initial_bus_recovery();
    else if (name == "b8_initial_bus_recovery")
        b8_initial_bus_recovery();
    else if (name == "b8_analog_inputs" || name == "b16_analog_inputs")
        kincony_analog_inputs();
    else if (name == "ntc10k_conversion")
        ntc10k_conversion();
    else if (name == "legacy_safe_init")
        legacy_safe_init();
    else if (name == "legacy_buzzer")
        legacy_buzzer();
    else if (name == "legacy_buzzer_alarm")
        legacy_buzzer_alarm();
    else if (name == "buzzer_absent")
        buzzer_absent();
    else if (name == "legacy_raw_inputs")
        legacy_raw_inputs();
    else if (name == "legacy_repair")
        legacy_repair();
    else if (name == "legacy_missing_recovery")
        legacy_missing_recovery();
    else if (name == "reset_failure")
        reset_failure();
    else
        CHECK(false);
    std::printf("FCPLCn hardware I/O: %s passed\n", argv[1]);
}
