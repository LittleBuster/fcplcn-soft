/**
 * @file socket_test.cpp
 * @brief Controller behavior across hardware faults, MQTT commands and restarts.
 */
#include "controllers/socket_controller.h"
#include "controllers/controller_internal.h"
#include "controllers/meteo_readings.h"
#include "controllers/irrigation_water.h"
#include "controllers/boiler_power.h"
#include "controllers/thermostat_temperature.h"
#include "network/socket_mqtt.h"
#include "controllers/security_sync.h"
#include "hardware/hardware_io.h"
#include "hardware/board_profile.h"
#include "test_platform.h"
#include "cJSON.h"
#include "meteo_fake.h"
#include "analog_inputs_fake.h"
#include "modbus_meteo_fake.h"
#include "chip_temperature_fake.h"
#include "ibutton_fake.h"
#include "platform/checksum.h"
#include "platform/operation_context.h"
#include "platform/plc_log.h"
#include "esp_timer.h"
#include <array>
#include <algorithm>
#include <cstdio>
#include <functional>
#include <atomic>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
#define REQUIRE(c)                                                                                 \
    do {                                                                                           \
        if (!(c))                                                                                  \
            throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__)        \
                                     + ": " #c);                                                   \
    } while (false)

/**
 * @brief Read a test JSON document and require successful parsing.
 * @param text Text to parse or send.
 * @return Owned JSON tree for the supplied document.
 */
Json parse(const std::string& text)
{
    Json j(cJSON_Parse(text.c_str()), cJSON_Delete);
    REQUIRE(j);
    return j;
}

/**
 * @brief Collect the current service status for assertions.
 * @return Status fields as an owned JSON object.
 */
Json status()
{
    Json j(socket_controller_status_json(), cJSON_Delete);
    REQUIRE(j);
    return j;
}

/**
 * @brief Require a named JSON field and borrow its value.
 * @param j JSON object containing the requested data.
 * @param key Name of the requested entry.
 * @return Borrowed pointer to the requested member.
 */
const cJSON* field(const cJSON* j, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(j, key);
}

/**
 * @brief Look up an item in the response under test.
 * @param j JSON object containing the requested data.
 * @param i Zero-based channel index.
 * @return Borrowed pointer to the requested array element.
 */
const cJSON* item(const cJSON* j, unsigned i = 0)
{
    return cJSON_GetArrayItem(field(j, "items"), i);
}

/**
 * @brief Read a required JSON Boolean property.
 * @param j JSON object containing the requested data.
 * @param key Name of the requested entry.
 * @return True if the requested JSON member is true.
 */
bool boolean(const cJSON* j, const char* key)
{
    REQUIRE(cJSON_IsBool(field(j, key)));
    return cJSON_IsTrue(field(j, key));
}

/**
 * @brief Read the current saved configuration revision.
 * @return Revision used by the next configuration update.
 */
unsigned revision()
{
    auto s = status();
    return static_cast<unsigned>(field(s.get(), "revision")->valuedouble);
}

/**
 * @brief Read the controller state of one socket.
 * @param i Zero-based channel index.
 * @return True if the socket is switched on.
 */
bool state(unsigned i = 0)
{
    auto s = status();
    return boolean(item(s.get(), i), "state");
}

/**
 * @brief Advance the firmware worker through a test cycle.
 * @param us Duration in microseconds.
 * @param sample Sample supplied to the simulated device.
 */
void step(std::int64_t us = 100'000, bool sample = true)
{
    socket_test::advance(us, sample);
    socket_controller_test_step();
}

/**
 * @brief Initialize the socket controller on a selected board profile.
 * @param boardId Hardware profile identifier.
 */
void start(const char* boardId = kDefaultBoardProfileId)
{
    REQUIRE(board_profile_activate(boardId));
    meteo_fake::reset();
    modbus_meteo_fake::reset();
    socket_test::reset();
    ibutton_fake::reset();
    REQUIRE(socket_controller_init() == ESP_OK);
}

/**
 * @brief Submit a configuration change and inspect its outcome.
 * @param items Channel entries submitted to the controller.
 * @param enabled Whether to enable the requested feature.
 * @param base Configuration revision on which the request is based.
 * @return Result produced by the configuration handler.
 */
SocketResult update(const std::string& items, bool enabled = true, unsigned base = 0)
{
    auto j = parse("{\"baseRevision\":" + std::to_string(base ? base : revision())
                   + ",\"enabled\":" + (enabled ? "true" : "false") + ",\"items\":" + items + "}");
    std::string error;
    return socket_controller_update(j.get(), error);
}

const std::string one = R"([{"id":"socket-1","name":"Кухня","relayId":"rly-0/1","inputId":""}])";
const std::string with_input =
    R"([{"id":"socket-1","name":"Кухня","relayId":"rly-0/1","inputId":"in-0/1"}])";

/**
 * @brief Apply the fixture configuration for the upcoming cases.
 * @param list Channel list used for the test.
 */
void configure(const std::string& list = one)
{
    REQUIRE(update(list) == SocketResult::Ok);
    step();
}

/**
 * @brief Request the desired state of a configured socket.
 * @param on Requested output state.
 * @param id Identifier of the selected device or channel.
 * @return Result of the socket command.
 */
SocketResult command(bool on, const std::string& id = "socket-1")
{
    std::string error;
    return socket_controller_set_state(id, on, error);
}

/**
 * @brief Simulate a controller restart with stored settings retained.
 * @param heldLow Whether the test input is already asserted during boot.
 */
void reboot(bool heldLow = false)
{
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    if (heldLow)
        socket_test::input(0, false);
    REQUIRE(socket_controller_init() == ESP_OK);
    step();
}

/**
 * @brief Retrieve the selected module status as an owned JSON object.
 * @param kind Controller or module identifier.
 * @return Status document for the requested controller module.
 */
Json module(ControllerKind kind)
{
    Json result(controller_status_json(kind), cJSON_Delete);
    REQUIRE(result);
    return result;
}

/**
 * @brief Inspect a module configuration revision.
 * @param kind Controller or module identifier.
 * @return Configuration revision of the requested module.
 */
unsigned module_revision(ControllerKind kind)
{
    auto result = module(kind);
    return static_cast<unsigned>(field(result.get(), "revision")->valuedouble);
}

/**
 * @brief Inspect a single channel of the selected module.
 * @param kind Controller or module identifier.
 * @param index Index of the selected channel.
 * @return State flag of the selected module item.
 */
bool module_state(ControllerKind kind, unsigned index = 0)
{
    auto result = module(kind);
    return boolean(item(result.get(), index), "state");
}

/**
 * @brief Submit a new module configuration with its enable flag.
 * @param kind Controller or module identifier.
 * @param items Channel entries submitted to the controller.
 * @param enabled Whether to enable the requested feature.
 * @return Controller result for the configuration change.
 */
SocketResult module_update(ControllerKind kind, const std::string& items, bool enabled = true)
{
    auto body = parse("{\"baseRevision\":" + std::to_string(module_revision(kind)) + ",\"enabled\":"
                      + (enabled ? "true" : "false") + ",\"items\":" + items + "}");
    std::string error;
    return controller_update(kind, body.get(), error);
}

/**
 * @brief Issue a state change to a selected module channel.
 * @param kind Controller or module identifier.
 * @param on Requested output state.
 * @param id Identifier of the selected device or channel.
 * @return Controller result for the requested operation.
 */
SocketResult module_command(ControllerKind kind, bool on, const std::string& id = "light-1")
{
    std::string error;
    return controller_set_state(kind, id, on, error);
}

/** @brief Check initialization from defaults without persisted settings. */
void defaults()
{
    start();
    auto s = status();
    REQUIRE(!boolean(s.get(), "enabled"));
    REQUIRE(cJSON_GetArraySize(field(s.get(), "items")) == 0);
    const auto* ports = field(s.get(), "ports");
    REQUIRE(cJSON_GetArraySize(field(ports, "relays")) == 16);
    REQUIRE(cJSON_GetArraySize(field(ports, "inputs")) == 16);
}

/** @brief Check timing of switch handling on an FCPLC board. */
void fcplc_switch_timeout()
{
    start(kFcplc080806BoardProfileId);
    configure();
    for (unsigned i = 0; i < 6; ++i)
        REQUIRE(command(i % 2 == 0) == SocketResult::Ok);

    socket_test::timeout_state_reads(1);
    REQUIRE(command(true) == SocketResult::StorageError);
    REQUIRE(!state() && !socket_test::relay(0));
    Json failed(controllers_state_storage_json(), cJSON_Delete);
    REQUIRE(failed && !boolean(failed.get(), "valid"));
    REQUIRE(field(failed.get(), "lastError")->valuedouble == ESP_ERR_TIMEOUT);
    reboot();
    REQUIRE(!state() && !socket_test::relay(0));
    REQUIRE(command(true) == SocketResult::Ok);
    reboot();
    REQUIRE(state() && socket_test::relay(0));
}

/** @brief Check restoration of channel states after an FCPLC cold start. */
void fcplc_cold_boot()
{
    // The first boot saves defaults and stages a journal record before starting the worker.
    start(kFcplc080806BoardProfileId);
    REQUIRE(socket_test::nvs_commits() > 0);
    REQUIRE(socket_test::fram_commits() > 0);
    REQUIRE(!boolean(status().get(), "enabled"));
    const auto writes = socket_test::nvs_commits();
    reboot();
    REQUIRE(socket_test::nvs_commits() == writes);
    REQUIRE(!socket_test::relay(0));

    configure();
    const auto saved = revision();
    REQUIRE(command(true) == SocketResult::Ok);
    const auto commits = socket_test::commits();
    socket_test::timeout_state_reads(1);
    reboot();
    REQUIRE(revision() == saved);
    REQUIRE(state() && socket_test::relay(0));
    REQUIRE(socket_test::commits() == commits);

    // Two timeouts must still start with outputs off and the last valid record intact.
    socket_test::timeout_state_reads(2);
    reboot();
    REQUIRE(!state() && !socket_test::relay(0));
    REQUIRE(socket_test::commits() == commits);
    reboot();
    REQUIRE(state() && socket_test::relay(0));
    REQUIRE(socket_test::commits() == commits);
}

/** @brief Check preservation of configured outputs across a reboot. */
void persistence()
{
    start();
    configure();
    const auto rev = revision();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(state());
    REQUIRE(socket_test::relay(0));
    REQUIRE(revision() == rev);
    const auto commits = socket_test::commits();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(socket_test::commits() == commits);
    reboot();
    REQUIRE(state());
    REQUIRE(socket_test::relay(0));
    auto s = status();
    REQUIRE(boolean(s.get(), "enabled"));
    REQUIRE(revision() == rev);
    std::string error;
    REQUIRE(socket_controller_set_relay("rly-0/1", false, error) == SocketResult::Ok);
    REQUIRE(!state());
    reboot();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(socket_controller_set_relay("rly-0/16", true, error) == SocketResult::Ok);
    REQUIRE(socket_test::relay(15));
}

/** @brief Check which input edges change the associated socket. */
void edges()
{
    start();
    socket_test::input(0, true);
    configure(with_input);
    step();
    REQUIRE(!state());
    socket_test::input(0, false);
    step(10'000);
    step(20'000);
    step(20'000);
    REQUIRE(state());  // First press edge.
    socket_test::input(0, true);
    step(10'000);
    socket_test::input(0, false);
    step(10'000);
    step(20'000);
    step(20'000);
    REQUIRE(state());  // Bounce.
    for (int i = 0; i < 100; ++i)
        step();
    REQUIRE(state());  // Holding never repeats.
    socket_test::input(0, true);
    step();
    step();
    REQUIRE(state());  // Release never toggles.
    step(300'000);
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!state());  // New press.
    socket_test::input(0, true);
    step(10'000);
    socket_test::input(0, false);
    step(10'000);
    step(20'000);
    step(20'000);
    REQUIRE(!state());
    socket_test::input(0, true);
    step(400'000);
    step();
    REQUIRE(!state());
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(state());
}

/** @brief Check rejection of competing claims on the same input. */
void exclusive_inputs()
{
    start();
    const auto before = revision();
    REQUIRE(
        update(
            R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":"in-0/1"},{"id":"b","name":"B","relayId":"rly-0/2","inputId":"in-0/1"}])")
        == SocketResult::Conflict);
    REQUIRE(revision() == before);
    auto current = status();
    REQUIRE(cJSON_GetArraySize(field(current.get(), "items")) == 0);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
}

/** @brief Check invalid socket settings and conflicting assignments. */
void validation()
{
    start();
    configure();
    const auto rev = revision();
    REQUIRE(update(one, true, rev + 1) == SocketResult::Conflict);
    const std::vector<std::string> invalid = {
        R"([{"id":"socket-1","name":"A","relayId":"rly-0/99","inputId":""}])",
        R"([{"id":"socket-1","name":"A","relayId":"rly-0/1","inputId":"in-0/99"}])",
        R"([{"id":"socket-1","name":"","relayId":"rly-0/1","inputId":""}])",
        R"([{"id":"bad/id","name":"A","relayId":"rly-0/1","inputId":""}])",
        R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":""},{"id":"a","name":"B","relayId":"rly-0/2","inputId":""}])",
        R"([{"id":"socket-1","name":"A","relayId":"rly-0/1","inputId":null}])"};
    for (const auto& bad : invalid) {
        REQUIRE(update(bad) == SocketResult::InvalidInput);
        REQUIRE(revision() == rev);
        REQUIRE(!state());
    }
    REQUIRE(
        update(
            R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":""},{"id":"b","name":"B","relayId":"rly-0/1","inputId":""}])")
        == SocketResult::Conflict);
    auto bad_type = parse("{\"baseRevision\":" + std::to_string(rev)
                          + ",\"enabled\":\"true\",\"items\":" + one + "}");
    std::string e;
    REQUIRE(socket_controller_update(bad_type.get(), e) == SocketResult::InvalidInput);
    REQUIRE(command(true, "missing") == SocketResult::NotFound);
}

/** @brief Check transition between active and replacement configurations. */
void reconfigure()
{
    start();
    configure(with_input);
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(
        update(R"([{"id":"socket-1","name":"Новое имя","relayId":"rly-0/1","inputId":"in-0/1"}])")
        == SocketResult::Ok);
    REQUIRE(state());
    REQUIRE(socket_test::relay(0));
    REQUIRE(update(R"([{"id":"socket-1","name":"Кухня","relayId":"rly-0/2","inputId":""}])")
            == SocketResult::Ok);
    REQUIRE(!state());
    REQUIRE(!socket_test::relay(0));
    REQUIRE(!socket_test::relay(1));
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(socket_test::relay(1));
    REQUIRE(update("[]") == SocketResult::Ok);
    REQUIRE(!socket_test::relay(1));
    reboot();
    auto s = status();
    REQUIRE(cJSON_GetArraySize(field(s.get(), "items")) == 0);
}

/** @brief Check controller behavior when a module is disabled. */
void disable()
{
    start();
    configure();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(update(one, false) == SocketResult::Ok);
    REQUIRE(!state() && !socket_test::relay(0));
    REQUIRE(command(true) == SocketResult::Disabled);
    reboot();
    REQUIRE(!state());
    REQUIRE(update(one, true) == SocketResult::Ok);
    step();
    REQUIRE(!state() && !socket_test::relay(0));
}

/** @brief Check propagation of state persistence failures. */
void storage_failure()
{
    start();
    configure();
    const auto rev = revision();
    socket_test::fail_fram_commit();
    REQUIRE(command(true) == SocketResult::StorageError);
    REQUIRE(!state());
    REQUIRE(!socket_test::relay(0));
    REQUIRE(revision() == rev);
    {
        const auto deadline = esp_timer_get_time() / 1000 + 100;
        const OperationContext request{deadline * 1000};
        ScopedOperationContext scope(request);
        std::string error;
        socket_test::fail_fram_commit();
        socket_test::advance_on_commit(150'000);
        REQUIRE(socket_controller_set_state_until("socket-1", true, deadline, error)
                == SocketResult::StorageError);
        REQUIRE(!operation_permitted());
        REQUIRE(!socket_test::relay(0));
        REQUIRE(hardware_io_set_relay("rly-0/1", true) == ESP_ERR_TIMEOUT);
    }
    REQUIRE(command(true) == SocketResult::Ok);
    socket_test::fail_commit();
    REQUIRE(update(one, false) == SocketResult::StorageError);
    REQUIRE(state());
    REQUIRE(socket_test::relay(0));
    REQUIRE(revision() == rev);
    {
        const OperationContext request{esp_timer_get_time() + 100'000};
        ScopedOperationContext scope(request);
        socket_test::fail_commit();
        socket_test::advance_on_commit(150'000);
        REQUIRE(update(one, false) == SocketResult::StorageError);
        REQUIRE(!operation_permitted());
        REQUIRE(socket_test::relay(0));
        REQUIRE(hardware_io_set_relay("rly-0/1", false) == ESP_ERR_TIMEOUT);
    }
    reboot();
    REQUIRE(state() && socket_test::relay(0));
}

/** @brief Check reporting of unconfirmed relay changes. */
void hardware_failure()
{
    start();
    configure();
    socket_test::fail_write();
    REQUIRE(command(true) == SocketResult::Unavailable);
    REQUIRE(!state());
    step();
    REQUIRE(!socket_test::relay(0));
    reboot();
    REQUIRE(!state());
    REQUIRE(command(true) == SocketResult::Ok);
    socket_test::fail_write();
    REQUIRE(command(false) == SocketResult::Unavailable);
    REQUIRE(state());
    reboot();
    REQUIRE(state() && socket_test::relay(0));
}

/** @brief Check behavior after restoring communication with a relay. */
void recovery()
{
    start();
    configure(with_input);
    step();
    REQUIRE(command(true) == SocketResult::Ok);
    socket_test::input(0, false, false);
    step();
    socket_test::input(0, true, true);
    step();
    step();
    REQUIRE(state());
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    step();
    REQUIRE(!state());
    REQUIRE(command(true) == SocketResult::Ok);
    socket_test::reboot_hardware();
    socket_test::fail_write();
    step();
    REQUIRE(state() && !socket_test::relay(0));
    REQUIRE(!std::string(field(item(status().get()), "error")->valuestring).empty());
    step(1'100'000);
    REQUIRE(state() && socket_test::relay(0));
    REQUIRE(std::string(field(item(status().get()), "error")->valuestring).empty());
    step(500'000, false);
    socket_test::input(0, true);
    socket_controller_test_step();
    step();
    step();
    REQUIRE(state());
    socket_test::input(0, false, false);
    step();
    socket_test::input(0, false, true);
    step();
    step();
    REQUIRE(state());
    socket_test::input(0, true);
    step();
    step();
    step(300'000);
    REQUIRE(state());
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!state());
}

/** @brief Check serialization of simultaneous requests to the same hardware. */
void concurrent()
{
    start();
    configure();
    const auto rev = revision();
    std::vector<std::thread> threads;
    for (int i = 0; i < 4; ++i)
        threads.emplace_back([i] {
            for (int j = 0; j < 30; ++j) {
                std::string e;
                auto result = socket_controller_set_state("socket-1", (i + j) % 2, e);
                if (result != SocketResult::Ok)
                    std::terminate();
                auto s = status();
                if (!s)
                    std::terminate();
            }
        });
    for (auto& t : threads)
        t.join();
    const auto final = state();
    REQUIRE(socket_test::relay(0) == final);
    REQUIRE(revision() == rev);
    reboot();
    REQUIRE(state() == final && socket_test::relay(0) == final);
}

/** @brief Damage persisted state to exercise recovery at startup. */
void corrupt_storage()
{
    start();
    configure();
    REQUIRE(command(true) == SocketResult::Ok);
    socket_test::corrupt_storage();
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    esp_err_t loaded = ESP_OK;
    REQUIRE(controllers_init(&loaded) == ESP_OK && loaded != ESP_OK);
    step();
    auto s = status();
    REQUIRE(!boolean(s.get(), "enabled"));
    REQUIRE(cJSON_GetArraySize(field(s.get(), "items")) == 0);
    Json leaks(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
    REQUIRE(cJSON_IsString(field(leaks.get(), "error")));
    REQUIRE(!socket_test::relay(0));
}

/** @brief Check behavior when an input is already low at startup. */
void startup_low()
{
    start();
    socket_test::input(0, false);
    configure(with_input);
    for (int i = 0; i < 20; ++i)
        step();
    REQUIRE(!state());
    socket_test::input(0, true);
    step();
    step();
    REQUIRE(!state());
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(state());
    reboot(true);
    step();
    step();
    REQUIRE(state());
    socket_test::input(0, true);
    step();
    step();
    step(300'000);
    REQUIRE(state());
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!state());
}

/** @brief Check handling of invalid switch feedback. */
void input_failure()
{
    start();
    configure(with_input);
    step();
    socket_test::input(0, false, false);
    step();
    auto s = status();
    REQUIRE(cJSON_IsNull(field(item(s.get()), "inputLevel")));
    REQUIRE(boolean(item(s.get()), "available"));
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(state() && socket_test::relay(0));
    REQUIRE(command(false) == SocketResult::Ok);
    REQUIRE(!state());
    socket_test::input(0, true, true);
    step();
    step();
    socket_test::fail_fram_commit();
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!state());
    for (int i = 0; i < 10; ++i)
        step();
    REQUIRE(!state());  // Failed press is consumed, never retried while held.
    socket_test::input(0, true);
    step();
    step();
    step(300'000);
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(state());
}

/**
 * @brief Submit an MQTT command and decode the controller response.
 * @param text Text to parse or send.
 * @param retained Whether the broker marked the MQTT message retained.
 * @param uptime Test clock used to evaluate the command deadline.
 * @return Parsed response to the MQTT command.
 */
Json mqtt(const std::string& text, bool retained = false, std::int64_t uptime = 1000)
{
    Json j(socket_mqtt_command(text, retained, "test-boot", uptime), cJSON_Delete);
    REQUIRE(j);
    return j;
}

/**
 * @brief Construct a sequenced MQTT command with an explicit boot ID and deadline.
 * @param seq MQTT sequence number.
 * @param on Requested output state.
 * @param boot Boot identifier targeted by the request.
 * @param deadline Expiry time of the simulated command.
 * @return Serialized MQTT message body.
 */
std::string mqtt_payload(unsigned seq,
                         bool on,
                         const std::string& boot = "test-boot",
                         unsigned deadline = 20'000)
{
    return "{\"id\":\"socket-1\",\"value\":" + std::string(on ? "true" : "false") + ",\"bootId\":\""
           + boot + "\",\"sequence\":" + std::to_string(seq)
           + ",\"expiresAtUptimeMs\":" + std::to_string(deadline) + "}";
}

/** @brief Check MQTT state changes and their confirmations. */
void mqtt_set()
{
    start();
    configure();
    socket_mqtt_test_reset();
    auto ack = mqtt(mqtt_payload(1, true));
    REQUIRE(boolean(ack.get(), "ok"));
    REQUIRE(state() && socket_test::relay(0));
    ack = mqtt(mqtt_payload(2, false));
    REQUIRE(boolean(ack.get(), "ok"));
    REQUIRE(!state());
    REQUIRE(socket_mqtt_sequence() == 2);
    reboot();
    REQUIRE(!state());
    const auto seq = socket_mqtt_sequence();
    for (const auto& invalid :
         std::vector<std::string>{"{",
                                  R"({"value":"true"})",
                                  mqtt_payload(3, true, "other-boot"),
                                  mqtt_payload(3, true, "test-boot", 1000),
                                  mqtt_payload(3, true, "test-boot", 90'000)}) {
        ack = mqtt(invalid);
        REQUIRE(!boolean(ack.get(), "ok"));
        REQUIRE(!state());
        REQUIRE(socket_mqtt_sequence() == seq);
    }
    ack = mqtt(mqtt_payload(3, true), true);
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(!state());
    ack = mqtt(
        R"({"id":"socket-1\u0000evil","value":true,"bootId":"test-boot","sequence":3,"expiresAtUptimeMs":20000})");
    REQUIRE(!boolean(ack.get(), "ok"));
}

/** @brief Check rejection of repeated or obsolete MQTT requests. */
void mqtt_replay()
{
    start();
    configure();
    socket_mqtt_test_reset();
    const auto request = mqtt_payload(1, true);
    auto ack = mqtt(request);
    REQUIRE(boolean(ack.get(), "ok"));
    REQUIRE(command(false) == SocketResult::Ok);
    ack = mqtt(request);
    REQUIRE(boolean(ack.get(), "ok"));
    REQUIRE(boolean(ack.get(), "duplicate"));
    REQUIRE(!state());
    ack = mqtt(mqtt_payload(1, false));
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(!state());
    ack = mqtt(mqtt_payload(2, true));
    REQUIRE(boolean(ack.get(), "ok"));
    REQUIRE(state());
    ack = mqtt(request);
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(state());
    REQUIRE(command(false) == SocketResult::Ok);
    ack = mqtt(mqtt_payload(3, true), false, 21'000);
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(!state());
    socket_test::fail_fram_commit();
    ack = mqtt(mqtt_payload(3, true));
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(!state());
    ack = mqtt(mqtt_payload(3, true));
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(boolean(ack.get(), "duplicate"));
    REQUIRE(!state());
    socket_test::advance(30'000'000);
    ack = mqtt(mqtt_payload(
        4, true));  // Parser sees old time=1000ms, controller sees deadline already expired.
    REQUIRE(!boolean(ack.get(), "ok"));
    REQUIRE(!state() && !socket_test::relay(0));
}

/** @brief Check the controller state published after an MQTT operation. */
void mqtt_snapshot()
{
    start();
    configure();
    socket_mqtt_test_reset();
    std::atomic<bool> okay{true};
    std::thread writer([&] {
        for (unsigned i = 1; i <= 100; ++i) {
            auto a = mqtt(mqtt_payload(i, i % 2));
            if (!boolean(a.get(), "ok"))
                okay = false;
        }
    });
    for (int i = 0; i < 300; ++i) {
        Json s(socket_mqtt_status_json(), cJSON_Delete);
        REQUIRE(s);
        const auto seq = static_cast<unsigned>(field(s.get(), "commandSequence")->valuedouble);
        if (boolean(item(s.get()), "state") != (seq % 2 == 1)
            || boolean(item(s.get()), "actual") != (seq % 2 == 1))
            okay = false;
    }
    writer.join();
    REQUIRE(okay);
    REQUIRE(socket_mqtt_sequence() == 100);
}

const std::string light =
    R"([{"id":"light-1","name":"Потолок","relayId":"rly-0/2","inputId":"in-0/2"}])";

/** @brief Check independent operation and persistence of lighting channels. */
void lights_basic()
{
    start();
    configure();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Lights, light) == SocketResult::Ok);
    step();
    auto current = module(ControllerKind::Lights);
    REQUIRE(boolean(current.get(), "enabled"));
    REQUIRE(!module_state(ControllerKind::Lights));
    const auto rev = module_revision(ControllerKind::Lights);
    const auto socket_rev = revision();
    socket_test::fail_fram_commit();
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::StorageError);
    REQUIRE(!socket_test::relay(1) && socket_test::relay(0));
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    REQUIRE(socket_test::relay(1));
    REQUIRE(module_revision(ControllerKind::Lights) == rev && revision() == socket_rev);
    reboot();
    REQUIRE(state() && module_state(ControllerKind::Lights));
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    step();
    socket_test::input(1, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!module_state(ControllerKind::Lights));
    REQUIRE(state());
    for (int i = 0; i < 20; ++i)
        step();
    REQUIRE(!module_state(ControllerKind::Lights));
    socket_test::input(1, true);
    step();
    step();
    REQUIRE(!module_state(ControllerKind::Lights));
    socket_test::input(1, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(module_state(ControllerKind::Lights));
    std::string error;
    REQUIRE(socket_controller_set_relay("rly-0/2", false, error) == SocketResult::Ok);
    REQUIRE(!module_state(ControllerKind::Lights));
    reboot();
    REQUIRE(!module_state(ControllerKind::Lights) && state());
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Lights, light, false) == SocketResult::Ok);
    REQUIRE(!module_state(ControllerKind::Lights) && !socket_test::relay(1));
    REQUIRE(state());
}

/**
 * @brief Find a hardware resource in the combined ownership report.
 * @param aggregate Complete resource ownership report.
 * @param id Identifier of the selected device or channel.
 * @return Matching entry in the shared resource listing.
 */
const cJSON* resource(const cJSON* aggregate, const char* id)
{
    for (const auto* r = field(aggregate, "resources")->child; r; r = r->next)
        if (std::string(cJSON_GetStringValue(field(r, "id"))) == id)
            return r;
    throw std::runtime_error("Resource missing");
}

/** @brief Check assignment of analog channels to sensors. */
void analog_resources()
{
    start(kKinconyB8BoardProfileId);
    Json aggregate(controllers_status_json(), cJSON_Delete);
    REQUIRE(aggregate);
    REQUIRE(cJSON_GetArraySize(field(aggregate.get(), "resources")) == 27);
    for (const auto* id : {"sensA-0/1", "sensA-0/2", "sensA-0/3", "sensA-0/4"}) {
        const auto* port = resource(aggregate.get(), id);
        REQUIRE(std::string(cJSON_GetStringValue(field(port, "kind"))) == "analog-input");
        REQUIRE(cJSON_IsNull(field(port, "ownerController")) && !boolean(port, "conflict"));
    }
    REQUIRE(std::string(cJSON_GetStringValue(field(resource(aggregate.get(), "sens-0/1"), "kind")))
            == "sensor");
    REQUIRE(
        update(R"([{"id":"socket-1","name":"Socket","relayId":"rly-0/1","inputId":"sensA-0/1"}])")
        == SocketResult::InvalidInput);
}

/** @brief Check prevention of overlapping channel assignments. */
void resource_exclusivity()
{
    start();
    configure(with_input);
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"socket-1","name":"Lamp","relayId":"rly-0/1","inputId":""}])")
            == SocketResult::Conflict);
    REQUIRE(
        module_update(ControllerKind::Lights,
                      R"([{"id":"socket-1","name":"Lamp","relayId":"rly-0/2","inputId":"in-0/1"}])")
        == SocketResult::Conflict);
    REQUIRE(module_update(ControllerKind::Lights, light) == SocketResult::Ok);
    Json aggregate(controllers_status_json(), cJSON_Delete);
    REQUIRE(aggregate);
    REQUIRE(cJSON_GetArraySize(field(aggregate.get(), "resources")) == 40);
    REQUIRE(std::string(cJSON_GetStringValue(
                field(resource(aggregate.get(), "rly-0/2"), "ownerController")))
            == "lights");
    REQUIRE(cJSON_IsNull(field(resource(aggregate.get(), "sens-0/1"), "ownerController")));
    REQUIRE(!boolean(resource(aggregate.get(), "sens-0/1"), "conflict"));
    REQUIRE(update(with_input, false) == SocketResult::Ok);
    REQUIRE(
        module_update(ControllerKind::Lights,
                      R"([{"id":"light-1","name":"Lamp","relayId":"rly-0/2","inputId":"in-0/1"}])")
        == SocketResult::Conflict);
    REQUIRE(update("[]", false) == SocketResult::Ok);
    REQUIRE(
        module_update(ControllerKind::Lights,
                      R"([{"id":"light-1","name":"Lamp","relayId":"rly-0/1","inputId":"in-0/1"}])")
        == SocketResult::Ok);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
}

/** @brief Check simultaneous attempts to reserve the same resource. */
void concurrent_claims()
{
    start();
    const auto socket_rev = revision(), light_rev = module_revision(ControllerKind::Lights);
    std::atomic<bool> go{false};
    SocketResult a = SocketResult::Unavailable, b = a;
    const auto body = "{\"baseRevision\":" + std::to_string(socket_rev)
                      + ",\"enabled\":true,\"items\":" + one + "}";
    const auto other = "{\"baseRevision\":" + std::to_string(light_rev)
                       + ",\"enabled\":true,\"items\":" + one + "}";
    std::thread x([&] {
        auto j = parse(body);
        while (!go.load())
            std::this_thread::yield();
        std::string error;
        a = controller_update(ControllerKind::Sockets, j.get(), error);
    });
    std::thread y([&] {
        auto j = parse(other);
        while (!go.load())
            std::this_thread::yield();
        std::string error;
        b = controller_update(ControllerKind::Lights, j.get(), error);
    });
    go = true;
    x.join();
    y.join();
    REQUIRE((a == SocketResult::Ok && b == SocketResult::Conflict)
            || (b == SocketResult::Ok && a == SocketResult::Conflict));
    auto s = status(), l = module(ControllerKind::Lights);
    REQUIRE(cJSON_GetArraySize(field(s.get(), "items"))
                + cJSON_GetArraySize(field(l.get(), "items"))
            == 1);
}

/** @brief Check control of lighting channels over MQTT. */
void lights_mqtt()
{
    start();
    configure();
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"socket-1","name":"Lamp","relayId":"rly-0/2","inputId":""}])")
            == SocketResult::Ok);
    socket_mqtt_test_reset();
    const auto payload = mqtt_payload(1, true);
    auto a = mqtt(payload);
    REQUIRE(boolean(a.get(), "ok"));
    Json b(controller_mqtt_command(ControllerKind::Lights, payload, false, "test-boot", 1000),
           cJSON_Delete);
    REQUIRE(b && boolean(b.get(), "ok"));
    REQUIRE(state() && module_state(ControllerKind::Lights));
    REQUIRE(socket_mqtt_sequence() == 1 && controller_mqtt_sequence(ControllerKind::Lights) == 1);
    REQUIRE(module_command(ControllerKind::Lights, false, "socket-1") == SocketResult::Ok);
    b.reset(controller_mqtt_command(ControllerKind::Lights, payload, false, "test-boot", 1000));
    REQUIRE(boolean(b.get(), "duplicate"));
    REQUIRE(!module_state(ControllerKind::Lights) && state());
    a = mqtt(mqtt_payload(2, false));
    REQUIRE(boolean(a.get(), "ok"));
    REQUIRE(!state());
    REQUIRE(controller_mqtt_sequence(ControllerKind::Lights) == 1);
}

/** @brief Check rejection of commands targeting obsolete module revisions. */
void mqtt_revision_fence()
{
    start();
    configure();
    const auto old_socket_revision = revision();
    const auto light = ControllerKind::Lights;
    REQUIRE(module_update(light,
                          R"([{"id":"socket-1","name":"Lamp","relayId":"rly-0/2","inputId":""}])")
            == SocketResult::Ok);
    const auto old_light_revision = module_revision(light);
    configure(R"([{"id":"socket-1","name":"Socket","relayId":"rly-0/3","inputId":""}])");
    REQUIRE(module_update(light,
                          R"([{"id":"socket-1","name":"Lamp","relayId":"rly-0/4","inputId":""}])")
            == SocketResult::Ok);
    step();
    socket_mqtt_test_reset();

    const auto packet = [](unsigned sequence, unsigned revision, bool button = false) {
        auto payload = mqtt_payload(sequence, true);
        payload.pop_back();
        return payload + ",\"baseRevision\":" + std::to_string(revision)
               + (button ? ",\"expected\":false}" : "}");
    };
    std::string error;
    REQUIRE(
        controller_set_state(ControllerKind::Sockets, "socket-1", true, error, old_socket_revision)
        == SocketResult::Conflict);
    auto ack = mqtt(packet(1, old_socket_revision));
    REQUIRE(!boolean(ack.get(), "ok") && !socket_test::relay(2));

    const auto button_command = [&](unsigned sequence, unsigned revision) {
        const auto payload = packet(sequence, revision, true);
        return Json(controller_mqtt_command(light, payload, false, "test-boot", 1000),
                    cJSON_Delete);
    };
    ack = button_command(1, old_light_revision);
    REQUIRE(!boolean(ack.get(), "ok") && !socket_test::relay(3));
    ack = button_command(1, module_revision(light));
    REQUIRE(!boolean(ack.get(), "ok") && !boolean(ack.get(), "duplicate")
            && !socket_test::relay(3));

    ack = mqtt(packet(2, revision()));
    REQUIRE(boolean(ack.get(), "ok") && socket_test::relay(2));
    ack = button_command(2, module_revision(light));
    REQUIRE(boolean(ack.get(), "ok") && socket_test::relay(3));
}

/**
 * @brief Create a deterministic sensor address for configuration tests.
 * @param serial Serial number used to construct the ROM.
 * @return Reproducible ROM address for the test sensor.
 */
std::string sensor_rom(unsigned serial)
{
    unsigned char bytes[8] = {0x28,
                              static_cast<unsigned char>(serial),
                              static_cast<unsigned char>(serial >> 8),
                              0,
                              0,
                              0,
                              0,
                              0};
    unsigned char crc = 0;
    for (unsigned i = 0; i < 7; ++i) {
        auto byte = bytes[i];
        for (unsigned bit = 0; bit < 8; ++bit) {
            const bool mix = (crc ^ byte) & 1;
            crc >>= 1;
            if (mix)
                crc ^= 0x8c;
            byte >>= 1;
        }
    }
    bytes[7] = crc;
    const char* hex = "0123456789abcdef";
    std::string result;
    for (auto byte : bytes) {
        result += hex[byte >> 4];
        result += hex[byte & 15];
    }
    return result;
}

/**
 * @brief Build one weather sensor configuration entry.
 * @param id Identifier of the selected device or channel.
 * @param port Port assigned to the test device.
 * @param type Selected device or operation type.
 * @param address Optional 1-Wire address for this sensor.
 * @return JSON row describing a weather sensor.
 */
std::string meteo_row(const std::string& id,
                      const std::string& port = "sens-0/1",
                      const std::string& type = "dht22",
                      const std::string& address = "")
{
    return "{\"id\":\"" + id + "\",\"name\":\"" + id + "\",\"portId\":\"" + port
           + "\",\"sensorType\":\"" + type + "\",\"address\":\"" + address + "\"}";
}

/** @brief Check setup and activation of local weather sensors. */
void meteo_basic()
{
    start();
    configure();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Lights, light) == SocketResult::Ok);
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]")
            == SocketResult::Ok);
    REQUIRE(meteo_fake::enabled());
    REQUIRE(meteo_fake::configured().size() == 1);
    REQUIRE(meteo_fake::configured()[0].type == MeteoSensorType::Dht22);
    auto m = module(ControllerKind::Meteo);
    REQUIRE(cJSON_GetArraySize(field(field(m.get(), "ports"), "sensors")) == 8);
    REQUIRE(cJSON_IsNull(field(item(m.get()), "temperatureC")));
    REQUIRE(!boolean(item(m.get()), "available"));
    std::string error;
    REQUIRE(controller_set_state(ControllerKind::Meteo, "room", true, error)
            == SocketResult::InvalidInput);
    REQUIRE(controller_set_state_until(ControllerKind::Meteo, "room", true, 20000, error)
            == SocketResult::InvalidInput);
    const auto revision = module_revision(ControllerKind::Meteo);
    socket_test::fail_commit();
    const auto calls = meteo_fake::configure_calls();
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room", "sens-0/2") + "]")
            == SocketResult::StorageError);
    REQUIRE(module_revision(ControllerKind::Meteo) == revision);
    REQUIRE(meteo_fake::configure_calls() == calls);
    reboot();
    REQUIRE(state() && module_state(ControllerKind::Lights));
    m = module(ControllerKind::Meteo);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(m.get()), "portId"))) == "sens-0/1");
    REQUIRE(module_revision(ControllerKind::Meteo) == revision);
    Json all(controllers_status_json(), cJSON_Delete);
    REQUIRE(all && field(all.get(), "meteo"));
    REQUIRE(
        std::string(cJSON_GetStringValue(field(resource(all.get(), "sens-0/1"), "ownerController")))
        == "meteo");
}

/** @brief Check sensor port ownership and conflicting assignments. */
void meteo_resources()
{
    start();
    auto a = sensor_rom(1), b = sensor_rom(2);
    const auto rows = "[" + meteo_row("a", "sens-0/1", "onewire", a) + ","
                      + meteo_row("b", "sens-0/1", "onewire", b) + "]";
    REQUIRE(module_update(ControllerKind::Meteo, rows, false) == SocketResult::Ok);
    REQUIRE(!meteo_fake::enabled());
    REQUIRE(meteo_fake::configured().size() == 1);
    REQUIRE(meteo_fake::configured()[0].type == MeteoSensorType::OneWire);
    Json all(controllers_status_json(), cJSON_Delete);
    REQUIRE(!boolean(resource(all.get(), "sens-0/1"), "conflict"));
    REQUIRE(std::string(cJSON_GetStringValue(field(resource(all.get(), "sens-0/1"), "ownerId")))
            == "a");
    const auto rev = module_revision(ControllerKind::Meteo), commits = socket_test::commits();
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("a") + "," + meteo_row("b") + "]")
            == SocketResult::Conflict);
    REQUIRE(
        module_update(ControllerKind::Meteo,
                      "[" + meteo_row("a") + "," + meteo_row("b", "sens-0/1", "onewire", b) + "]")
        == SocketResult::Conflict);
    REQUIRE(module_update(ControllerKind::Meteo,
                          "[" + meteo_row("a", "sens-0/1", "onewire", a) + ","
                              + meteo_row("b", "sens-0/1", "onewire", a) + "]")
            == SocketResult::Conflict);
    REQUIRE(module_revision(ControllerKind::Meteo) == rev && socket_test::commits() == commits);
    for (const auto& bad :
         std::vector<std::string>{meteo_row("x", "sens-0/99"),
                                  meteo_row("x", "sens-0/1", "ds18b20", a),
                                  meteo_row("x", "sens-0/1", "onewire", ""),
                                  meteo_row("x", "sens-0/1", "onewire", "2800000000000000"),
                                  meteo_row("x", "sens-0/1", "dht22", a)})
        REQUIRE(module_update(ControllerKind::Meteo, "[" + bad + "]")
                == SocketResult::InvalidInput);
    auto upper = b;
    for (auto& c : upper)
        if (c >= 'a' && c <= 'f')
            c -= 32;
    REQUIRE(module_update(ControllerKind::Meteo,
                          "[" + meteo_row("b", "sens-0/1", "onewire", upper) + "]")
            == SocketResult::Ok);
    auto m = module(ControllerKind::Meteo);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(m.get()), "address"))) == b);
}

/** @brief Check conversion of weather samples into controller status. */
void meteo_readings()
{
    start();
    const auto a = sensor_rom(1), b = sensor_rom(2);
    const auto rows = "[" + meteo_row("a", "sens-0/1", "onewire", a) + ","
                      + meteo_row("b", "sens-0/1", "onewire", b) + ","
                      + meteo_row("humidity", "sens-0/2") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, rows) == SocketResult::Ok);
    socket_test::advance(20'000);
    const auto now = esp_timer_get_time() / 1000;
    MeteoPortReading bus;
    bus.available = true;
    bus.lastSuccessMs = now;
    bus.devices = {{a, true, 21.25, now, ""}, {b, true, -5.5, now, ""}};
    meteo_fake::reading("sens-0/1", bus);
    MeteoPortReading dht;
    dht.available = true;
    dht.temperatureC = 25.5;
    dht.humidityPct = 56.25;
    dht.lastSuccessMs = now;
    meteo_fake::reading("sens-0/2", dht);
    auto m = module(ControllerKind::Meteo);
    REQUIRE(boolean(item(m.get(), 0), "available") && boolean(item(m.get(), 1), "available"));
    REQUIRE(field(item(m.get(), 0), "temperatureC")->valuedouble == 21.25);
    REQUIRE(field(item(m.get(), 1), "temperatureC")->valuedouble == -5.5);
    REQUIRE(cJSON_IsNull(field(item(m.get(), 0), "humidityPct")));
    REQUIRE(cJSON_GetArraySize(field(item(m.get(), 0), "devices")) == 2);
    REQUIRE(cJSON_GetArraySize(field(item(m.get(), 1), "devices")) == 0);
    REQUIRE(field(item(m.get(), 2), "humidityPct")->valuedouble == 56.25);
    REQUIRE(cJSON_GetArraySize(field(item(m.get(), 2), "devices")) == 0);
    const auto display = controller_meteo_display_readings("b", "humidity");
    REQUIRE(display.room.status == MeteoReadingStatus::Fresh);
    REQUIRE(display.room.temperatureC == -5.5 && !display.room.humidityPct);
    REQUIRE(display.floor.status == MeteoReadingStatus::Fresh);
    REQUIRE(display.floor.temperatureC == 25.5 && !display.floor.humidityPct);
    const auto swapped = controller_meteo_display_readings("humidity", "b");
    REQUIRE(swapped.room.temperatureC == 25.5 && swapped.room.humidityPct == 56.25);
    REQUIRE(swapped.floor.temperatureC == -5.5 && !swapped.floor.humidityPct);
    Json compact(controller_status_json(ControllerKind::Meteo, false), cJSON_Delete);
    REQUIRE(cJSON_GetArraySize(field(item(compact.get(), 0), "devices")) == 0);
    REQUIRE(cJSON_GetArraySize(field(item(compact.get(), 1), "devices")) == 0);
    REQUIRE(field(item(compact.get(), 0), "temperatureC")->valuedouble == 21.25);
    REQUIRE(field(item(compact.get(), 1), "temperatureC")->valuedouble == -5.5);
    bus.devices[0].available = false;
    bus.devices[0].error = "CRC failure";
    meteo_fake::reading("sens-0/1", bus);
    m = module(ControllerKind::Meteo);
    REQUIRE(!boolean(item(m.get(), 0), "available")
            && cJSON_IsNull(field(item(m.get(), 0), "temperatureC")));
    REQUIRE(boolean(item(m.get(), 1), "available"));
    socket_test::advance(16'000'000);
    m = module(ControllerKind::Meteo);
    REQUIRE(!boolean(item(m.get(), 1), "available") && !boolean(item(m.get(), 2), "available"));
    REQUIRE(cJSON_IsNull(field(item(m.get(), 1), "temperatureC")));
    REQUIRE(field(item(m.get(), 1), "ageMs")->valuedouble == 16000);
    REQUIRE(module_update(ControllerKind::Meteo, rows, false) == SocketResult::Ok);
    m = module(ControllerKind::Meteo);
    REQUIRE(!boolean(item(m.get(), 0), "available"));
}

/** @brief Check discovery of sensors on configured ports. */
void meteo_scan()
{
    start();
    const auto rows = "[" + meteo_row("room") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, rows, false) == SocketResult::Ok);
    const auto rev = module_revision(ControllerKind::Meteo), commits = socket_test::commits();
    const auto calls = meteo_fake::scan_calls();
    auto scan = [&](const std::string& port,
                    bool refresh = false,
                    const std::string& id = "",
                    unsigned base = 0) {
        cJSON* out = nullptr;
        std::string error;
        const auto result = controller_meteo_scan(port, refresh, out, error, id, base);
        Json json(out, cJSON_Delete);
        if (result == SocketResult::Ok) {
            REQUIRE(json && boolean(json.get(), "ok"));
        } else
            REQUIRE(!json);
        return result;
    };
    REQUIRE(scan("sens-0/1") == SocketResult::Conflict);
    REQUIRE(scan("sens-0/1", true, "other", rev) == SocketResult::Conflict);
    REQUIRE(scan("sens-0/1", true, "room", rev + 1) == SocketResult::Conflict);
    REQUIRE(meteo_fake::scan_calls() == calls);
    REQUIRE(scan("sens-0/1", true, "room", rev) == SocketResult::Ok);
    REQUIRE(scan("sens-0/2") == SocketResult::Ok);
    REQUIRE(scan("sens-0/99") == SocketResult::NotFound);
    REQUIRE(module_revision(ControllerKind::Meteo) == rev && socket_test::commits() == commits);
    REQUIRE(meteo_fake::configured()[0].type == MeteoSensorType::Dht22);
    MeteoScanSnapshot complete;
    complete.complete = true;
    complete.devices = {{sensor_rom(1), false, 0, -1, ""}};
    meteo_fake::scan("sens-0/2", complete);
    cJSON* output = nullptr;
    std::string error;
    REQUIRE(controller_meteo_scan("sens-0/2", false, output, error) == SocketResult::Ok);
    Json json(output, cJSON_Delete);
    REQUIRE(boolean(json.get(), "complete") && !boolean(json.get(), "busy"));
    REQUIRE(cJSON_GetArraySize(field(json.get(), "devices")) == 1);
    REQUIRE(module_update(ControllerKind::Meteo,
                          "[" + meteo_row("room", "sens-0/1", "onewire", sensor_rom(1)) + "]")
            == SocketResult::Ok);
    REQUIRE(scan("sens-0/1") == SocketResult::Ok);
}

/** @brief Check external weather sensors on the B8 board. */
void meteo_external_b8()
{
    start(kKinconyB8BoardProfileId);
    const auto initial = module(ControllerKind::Meteo);
    const auto* ports = field(field(initial.get(), "ports"), "sensors");
    REQUIRE(cJSON_GetArraySize(ports) == 7);
    std::string rows{"["};
    for (int i = 0; i < 3; ++i) {
        const auto id = std::to_string(i + 1);
        const auto port = "sens-ext-0/" + id;
        REQUIRE(std::string(cJSON_GetStringValue(cJSON_GetArrayItem(ports, 4 + i))) == port);
        const auto rom = sensor_rom(i + 1);
        MeteoScanSnapshot scan;
        scan.complete = true;
        scan.devices = {{rom, false, 0, -1, ""}};
        meteo_fake::scan(port, scan);
        cJSON* output = nullptr;
        std::string error;
        REQUIRE(controller_meteo_scan(port, false, output, error) == SocketResult::Ok);
        Json result(output, cJSON_Delete);
        REQUIRE(boolean(result.get(), "complete"));
        REQUIRE(cJSON_GetArraySize(field(result.get(), "devices")) == 1);
        if (i > 0)
            rows += ',';
        rows += meteo_row("room-" + id, port, "onewire", rom);
    }
    REQUIRE(module_update(ControllerKind::Meteo, rows + ']') == SocketResult::Ok);
    reboot();
    const auto configured = meteo_fake::configured();
    REQUIRE(configured.size() == 3);
    const auto now = esp_timer_get_time() / 1000;
    for (std::size_t i = 0; i < configured.size(); ++i) {
        const auto port = "sens-ext-0/" + std::to_string(i + 1);
        REQUIRE(configured[i].portId == port && configured[i].type == MeteoSensorType::OneWire);
        MeteoPortReading reading;
        reading.available = true;
        reading.lastSuccessMs = now;
        reading.devices = {{sensor_rom(i + 1), true, 21.25 + i, now, ""}};
        meteo_fake::reading(port, reading);
    }
    const auto status = module(ControllerKind::Meteo);
    for (int i = 0; i < 3; ++i) {
        REQUIRE(boolean(item(status.get(), i), "available"));
        REQUIRE(cJSON_GetNumberValue(field(item(status.get(), i), "temperatureC")) == 21.25 + i);
    }
}

/**
 * @brief Build a thermostat entry with relay and sensor assignments.
 * @param id Identifier of the selected device or channel.
 * @param relay Relay selected for this controller.
 * @param source Identifier of the assigned measurement source.
 * @param mode Requested operating mode.
 * @param setpoint Requested regulation temperature.
 * @param hysteresis Width of the temperature switching band.
 * @param input Optional input used to toggle the thermostat.
 * @return JSON row describing a thermostat.
 */
std::string thermostat_row(const std::string& id = "heat",
                           const std::string& relay = "rly-0/1",
                           const std::string& source = "room",
                           const std::string& mode = "heating",
                           double setpoint = 22,
                           double hysteresis = 2,
                           const std::string& input = "")
{
    return "{\"id\":\"" + id + "\",\"name\":\"" + id + "\",\"relayId\":\"" + relay
           + "\",\"meteoId\":\"" + source + "\",\"inputId\":\"" + input + "\",\"mode\":\"" + mode
           + "\",\"setpointC\":" + std::to_string(setpoint)
           + ",\"hysteresisC\":" + std::to_string(hysteresis) + "}";
}

/** @brief Initialize the thermostat test configuration. */
void thermostat_start()
{
    start();
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]")
            == SocketResult::Ok);
}

/**
 * @brief Submit a thermostat configuration and return the service result.
 * @param rows Serialized configuration entries.
 * @param enabled Whether to enable the requested feature.
 * @return Result of applying the thermostat configuration.
 */
SocketResult thermostat_config(const std::string& rows = "[" + thermostat_row() + "]",
                               bool enabled = true)
{
    return module_update(ControllerKind::Thermostats, rows, enabled);
}

// Existing regulation scenarios explicitly enable each row. New flag scenarios
// use thermostat_config directly to verify the default OFF contract.
/**
 * @brief Apply a thermostat patch to the active configuration.
 * @param rows Serialized configuration entries.
 * @param enabled Whether to enable the requested feature.
 * @return Result of the thermostat update.
 */
SocketResult thermostat_update(const std::string& rows = "[" + thermostat_row() + "]",
                               bool enabled = true)
{
    const auto result = thermostat_config(rows, enabled);
    if (result != SocketResult::Ok)
        return result;
    auto parsed = parse(rows);
    for (const auto* row = parsed->child; row; row = row->next) {
        std::string error;
        REQUIRE(
            controller_thermostat_set_enabled(cJSON_GetStringValue(field(row, "id")), true, error)
            == SocketResult::Ok);
    }
    return result;
}

/**
 * @brief Read the current demand for a thermostat zone.
 * @param i Zero-based channel index.
 * @return True while the controller requests heat.
 */
bool demand(unsigned i = 0)
{
    return module_state(ControllerKind::Thermostats, i);
}

/** @brief Check analog thermistor readings in the weather controller. */
void ntc_meteo()
{
    start(kKinconyB8BoardProfileId);
    auto meteo = module(ControllerKind::Meteo);
    const auto* analog = field(field(meteo.get(), "ports"), "analogInputs");
    REQUIRE(cJSON_GetArraySize(analog) == 2);
    REQUIRE(std::string(cJSON_GetStringValue(cJSON_GetArrayItem(analog, 0))) == "sensA-0/1");
    REQUIRE(std::string(cJSON_GetStringValue(cJSON_GetArrayItem(analog, 1))) == "sensA-0/2");
    const auto row = [](const std::string& port, int beta) {
        return "{\"id\":\"room\",\"name\":\"NTC\",\"portId\":\"" + port
               + "\",\"sensorType\":\"ntc10k\",\"address\":\"\",\"ntc\":{\"beta\":"
               + std::to_string(beta) + ",\"referenceMv\":1260}}";
    };
    REQUIRE(module_update(ControllerKind::Meteo, "[" + row("sensA-0/3", 3950) + "]")
            == SocketResult::InvalidInput);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + row("sensA-0/1", 0) + "]")
            == SocketResult::InvalidInput);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + row("sensA-0/1", 3435) + "]")
            == SocketResult::Ok);
    REQUIRE(meteo_fake::configured().empty());
    reboot();
    meteo = module(ControllerKind::Meteo);
    const auto* ntc = field(item(meteo.get()), "ntc");
    REQUIRE(cJSON_GetNumberValue(field(ntc, "beta")) == 3435);
    REQUIRE(cJSON_GetNumberValue(field(ntc, "referenceMv")) == 1260);
    REQUIRE(!boolean(item(meteo.get()), "available"));

    analog_fake::reading("sensA-0/1", {1.26F, esp_timer_get_time()});
    meteo = module(ControllerKind::Meteo);
    REQUIRE(boolean(item(meteo.get()), "available"));
    REQUIRE(std::abs(cJSON_GetNumberValue(field(item(meteo.get()), "temperatureC")) - 25.0)
            < 0.001);
    REQUIRE(cJSON_IsNull(field(item(meteo.get()), "humidityPct")));
    step(2'501'000);
    meteo = module(ControllerKind::Meteo);
    REQUIRE(!boolean(item(meteo.get()), "available"));
    REQUIRE(cJSON_IsNull(field(item(meteo.get()), "temperatureC")));

    REQUIRE(
        thermostat_update("[" + thermostat_row("heat", "rly-0/1", "room", "heating", 30.0) + "]")
        == SocketResult::Ok);
    for (int i = 0; i < 70; ++i) {
        analog_fake::reading("sensA-0/1", {1.26F, esp_timer_get_time()});
        step(1'000'000);
    }
    REQUIRE(demand() && socket_test::relay(0));
    analog_fake::reading("sensA-0/1", {0.0F, esp_timer_get_time()});
    step();
    REQUIRE(!demand() && !socket_test::relay(0));
}

/** @brief Check exposure of weather measurements to Modbus clients. */
void modbus_meteo_server()
{
    start(kKinconyB8BoardProfileId);
    auto meteo = module(ControllerKind::Meteo);
    REQUIRE(boolean(field(meteo.get(), "ports"), "rs485CpuTemperature"));
    const auto* defaults = field(meteo.get(), "rs485Server");
    REQUIRE(!boolean(defaults, "enabled"));
    REQUIRE(cJSON_GetNumberValue(field(defaults, "address")) == 1);

    const auto local = meteo_row("room", "sens-0/1");
    const auto ntc = R"({"id":"local-ntc","name":"NTC","portId":"sensA-0/1",
                         "sensorType":"ntc10k","address":""})";
    const auto remote = R"({"id":"remote","name":"Remote NTC","portId":"rs485",
         "sensorType":"modbus_rtu","address":"",
         "modbus":{"address":7,"channel":1,"function":4,"temperatureRegister":5,
                   "temperatureScale":0.1,"humidityRegister":null,"humidityScale":0.1,
                   "sensorModel":"ntc10k"}})";
    const auto rows = "[" + local + "," + ntc + "," + remote + "]";
    const std::string channels = R"([{"channel":1,"meteoId":"room","metric":"temperature"},
            {"channel":3,"meteoId":"room","metric":"humidity"},
            {"channel":2,"source":"cpu","metric":"temperature"},
            {"channel":5,"source":"cpu","metric":"temperature"},
            {"channel":32,"meteoId":"local-ntc","metric":"temperature"}])";
    std::string error;
    const auto saveServer = [&](const std::string& mapping, int address = 4) {
        auto body = parse(
            "{\"baseRevision\":" + std::to_string(module_revision(ControllerKind::Meteo))
            + ",\"enabled\":true,\"rs485Server\":{\"enabled\":true,\"address\":"
            + std::to_string(address) + ",\"channels\":" + mapping + "},\"items\":" + rows + "}");
        return controller_update(ControllerKind::Meteo, body.get(), error);
    };
    REQUIRE(saveServer(channels, 0) == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":33,"meteoId":"room","metric":"temperature"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"meteoId":"local-ntc","metric":"humidity"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"meteoId":"remote","metric":"temperature"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"source":"cpu","metric":"humidity"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"source":"other","metric":"temperature"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"source":"cpu","meteoId":"room","metric":"temperature"}])")
            == SocketResult::InvalidInput);
    REQUIRE(saveServer(R"([{"channel":1,"meteoId":"room","metric":"temperature"},
                           {"channel":1,"meteoId":"room","metric":"humidity"}])")
            == SocketResult::InvalidInput);
    if (saveServer(channels) != SocketResult::Ok)
        throw std::runtime_error(error);
    REQUIRE(!modbus_meteo_fake::enabled());
    REQUIRE(modbus_meteo_fake::configured().size() == 1);
    meteo = module(ControllerKind::Meteo);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(meteo.get(), 2), "sensorModel")))
            == "ntc10k");

    MeteoPortReading dht;
    dht.available = true;
    dht.temperatureC = -6.25;
    dht.humidityPct = 54.34;
    dht.lastSuccessMs = esp_timer_get_time() / 1000;
    meteo_fake::reading("sens-0/1", dht);
    std::array<std::uint16_t, 5> words{};
    auto server = modbus_meteo_fake::server();
    chip_temperature_fake::set(42.25F);
    modbus_meteo_server_read_channels(server, 0, words.data(), words.size());
    REQUIRE(words[0] == kModbusMeteoUnavailable);  // Sample predates this binding.
    REQUIRE(words[1] == 423 && words[4] == 423 && chip_temperature_fake::reads() == 1);
    step(10'000);
    dht.lastSuccessMs = esp_timer_get_time() / 1000;
    meteo_fake::reading("sens-0/1", dht);
    analog_fake::reading("sensA-0/1", {1.24F, esp_timer_get_time()});
    modbus_meteo_server_read_channels(server, 0, words.data(), words.size());
    REQUIRE(words[0] == static_cast<std::uint16_t>(-63));
    REQUIRE(words[1] == 423);
    REQUIRE(words[2] == 543);
    modbus_meteo_server_read_channels(server, 28, words.data(), 4);
    REQUIRE(words[0] == kModbusMeteoUnavailable && words[3] == 250);
    REQUIRE(chip_temperature_fake::reads() == 2);

    step(15'100'000);
    modbus_meteo_server_read_channels(server, 0, words.data(), words.size());
    REQUIRE(words[0] == kModbusMeteoUnavailable && words[2] == kModbusMeteoUnavailable);
    REQUIRE(module_update(ControllerKind::Meteo, rows, false) == SocketResult::Ok);
    REQUIRE(modbus_meteo_fake::server() == server);
    dht.lastSuccessMs = esp_timer_get_time() / 1000;
    meteo_fake::reading("sens-0/1", dht);
    modbus_meteo_server_read_channels(server, 0, words.data(), words.size());
    REQUIRE(words[0] == kModbusMeteoUnavailable && words[2] == kModbusMeteoUnavailable);
    REQUIRE(words[1] == 423 && words[4] == 423);
    chip_temperature_fake::set(std::nullopt);
    modbus_meteo_server_read_channels(server, 0, words.data(), words.size());
    REQUIRE(words[1] == kModbusMeteoUnavailable && words[4] == kModbusMeteoUnavailable);
    REQUIRE(chip_temperature_fake::reads() == 1);

    REQUIRE(module_update(ControllerKind::Meteo, "[" + std::string(ntc) + "," + remote + "]")
            == SocketResult::Ok);
    server = modbus_meteo_fake::server();
    REQUIRE(server.enabled && server.address == 4);
    REQUIRE(server.channels.size() == 3 && server.channels[2].channel == 32);
    REQUIRE(server.channels[0].source == ModbusMeteoSource::Cpu);
    REQUIRE(server.channels[1].source == ModbusMeteoSource::Cpu);
}

/** @brief Check use of Modbus sensor values by a local thermostat. */
void modbus_meteo_thermostat()
{
    start();
    const auto rows = R"([
        {"id":"warmer","name":"Тёплый датчик","portId":"rs485","sensorType":"modbus_rtu","address":"",
         "modbus":{"address":7,"channel":1,"function":3,"temperatureRegister":5,"temperatureScale":0.1,
                   "humidityRegister":6,"humidityScale":0.1}},
        {"id":"colder","name":"Холодный датчик","portId":"rs485","sensorType":"modbus_rtu","address":"",
         "modbus":{"address":7,"channel":2,"function":4,"temperatureRegister":11,"temperatureScale":1,
                   "humidityRegister":null,"humidityScale":1}}])";
    const auto configureBus = [&](unsigned baud) {
        auto request =
            parse("{\"baseRevision\":" + std::to_string(module_revision(ControllerKind::Meteo))
                  + ",\"enabled\":true,\"rs485\":{\"baudRate\":" + std::to_string(baud)
                  + ",\"parity\":\"even\",\"stopBits\":1},\"items\":" + rows + "}");
        std::string error;
        REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error) == SocketResult::Ok);
    };
    configureBus(9600);
    const auto configured = modbus_meteo_fake::configured();
    REQUIRE(modbus_meteo_fake::enabled() && configured.size() == 2);
    REQUIRE(configured[0].id == "warmer" && configured[1].id == "colder");
    REQUIRE(configured[0].binding.slaveAddress == configured[1].binding.slaveAddress);
    REQUIRE(configured[0].binding.channel == 1 && configured[1].binding.channel == 2);

    auto rejected = parse(rows);
    auto* duplicate =
        cJSON_GetObjectItemCaseSensitive(cJSON_GetArrayItem(rejected.get(), 1), "modbus");
    cJSON_ReplaceItemInObject(duplicate, "channel", cJSON_CreateNumber(1));
    char* encoded = cJSON_PrintUnformatted(rejected.get());
    REQUIRE(encoded);
    const std::string duplicateRows(encoded);
    cJSON_free(encoded);
    REQUIRE(module_update(ControllerKind::Meteo, duplicateRows) == SocketResult::Conflict);
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/1", "colder") + "]")
            == SocketResult::Ok);

    const auto publish = [&] {
        const auto now = esp_timer_get_time() / 1000;
        modbus_meteo_fake::reading("warmer", {true, 27, 43, now, ""});
        modbus_meteo_fake::reading("colder", {true, 17, std::nullopt, now, ""});
        socket_controller_test_step();
    };
    const auto warmThroughDwell = [&] {
        for (unsigned second = 0; second < 62; ++second) {
            socket_test::advance(1'000'000);
            publish();
        }
        REQUIRE(demand() && socket_test::relay(0));
    };
    warmThroughDwell();
    const auto meteo = module(ControllerKind::Meteo);
    REQUIRE(cJSON_GetNumberValue(field(item(meteo.get()), "temperatureC")) == 27);
    REQUIRE(cJSON_GetNumberValue(field(item(meteo.get()), "humidityPct")) == 43);
    REQUIRE(cJSON_GetNumberValue(field(item(meteo.get(), 1), "temperatureC")) == 17);
    REQUIRE(cJSON_IsNull(field(item(meteo.get(), 1), "humidityPct")));
    auto display = controller_meteo_display_readings("warmer", "colder");
    REQUIRE(display.room.status == MeteoReadingStatus::Fresh);
    REQUIRE(display.room.name == "Тёплый датчик");
    REQUIRE(display.room.temperatureC == 27 && display.room.humidityPct == 43);
    REQUIRE(display.floor.status == MeteoReadingStatus::Fresh);
    REQUIRE(display.floor.temperatureC == 17 && !display.floor.humidityPct);
    display = controller_meteo_display_readings("", "warmer");
    REQUIRE(display.room.status == MeteoReadingStatus::Unassigned);
    REQUIRE(display.floor.status == MeteoReadingStatus::Fresh);
    REQUIRE(display.floor.name == "Тёплый датчик");
    REQUIRE(display.floor.temperatureC == 27 && !display.floor.humidityPct);
    REQUIRE(controller_meteo_display_readings("colder", "").room.temperatureC == 17);
    auto thermostat = module(ControllerKind::Thermostats);
    REQUIRE(boolean(item(thermostat.get()), "sensorAvailable"));
    REQUIRE(cJSON_GetNumberValue(field(item(thermostat.get()), "temperatureC")) == 17);

    step(15'100'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    display = controller_meteo_display_readings("warmer", "colder");
    REQUIRE(display.room.status == MeteoReadingStatus::Stale && !display.room.humidityPct);
    REQUIRE(display.floor.status == MeteoReadingStatus::Stale && !display.floor.temperatureC);
    thermostat = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(thermostat.get()), "sensorAvailable"));

    warmThroughDwell();
    REQUIRE(demand() && socket_test::relay(0));
    step(20'000);
    configureBus(19200);
    REQUIRE(modbus_meteo_fake::bus().baudRate == 19200);
    step(20'000);
    display = controller_meteo_display_readings("warmer", "colder");
    REQUIRE(display.floor.status == MeteoReadingStatus::Unavailable && !display.floor.temperatureC);
    REQUIRE(!demand() && !socket_test::relay(0));
    thermostat = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(thermostat.get()), "sensorAvailable"));  // Prior binding's sample.
    publish();
    thermostat = module(ControllerKind::Thermostats);
    REQUIRE(boolean(item(thermostat.get()), "sensorAvailable"));
    REQUIRE(!demand() && !socket_test::relay(0));  // Fresh data still honors OFF dwell.
    REQUIRE(controller_meteo_display_readings("warmer", "colder").floor.temperatureC == 17);

    modbus_meteo_fake::reset();
    reboot();
    REQUIRE(modbus_meteo_fake::bus().baudRate == 19200);
    REQUIRE(modbus_meteo_fake::configured().size() == 2);
    REQUIRE(!demand() && !socket_test::relay(0));
    thermostat = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(thermostat.get()), "sensorAvailable"));
    REQUIRE(module_update(ControllerKind::Meteo, rows, false) == SocketResult::Ok);
    REQUIRE(controller_meteo_display_readings("warmer", "colder").room.status
            == MeteoReadingStatus::Disabled);
    REQUIRE(controller_meteo_display_readings("deleted", "").room.status
            == MeteoReadingStatus::Missing);
}

/**
 * @brief Inject an unfiltered reading and optionally advance the worker.
 * @param value Injected sensor temperature in degrees Celsius.
 * @param valid Whether the simulated reading is trustworthy.
 * @param port Port assigned to the test device.
 * @param run Whether to advance the controller after injecting a sample.
 */
void raw_temperature(double value,
                     bool valid = true,
                     const std::string& port = "sens-0/1",
                     bool run = true)
{
    socket_test::advance(20'000);
    MeteoPortReading reading;
    reading.available = valid;
    reading.temperatureC = value;
    reading.humidityPct = 50;
    reading.lastSuccessMs = valid ? esp_timer_get_time() / 1000 : -1;
    if (!valid)
        reading.error = "CRC fault";
    meteo_fake::reading(port, reading);
    if (run)
        socket_controller_test_step();
}

// Legacy threshold/resource scenarios settle the default protection time with
// regular successful measurements. Exact timing/fault scenarios use raw_temperature.
/**
 * @brief Supply a sample and optionally run a thermostat update.
 * @param value Temperature in degrees Celsius.
 * @param valid Whether the simulated reading is trustworthy.
 * @param port Port assigned to the test device.
 * @param run Whether to advance controller logic after injecting the reading.
 */
void temperature(double value,
                 bool valid = true,
                 const std::string& port = "sens-0/1",
                 bool run = true)
{
    raw_temperature(value, valid, port, run);
    if (!valid || !run)
        return;
    for (unsigned second = 0; second < 70; second += 5) {
        auto snapshot = module(ControllerKind::Thermostats);
        bool waiting = false;
        for (auto* row = field(snapshot.get(), "items")->child; row; row = row->next)
            waiting = waiting || field(row, "holdRemainingSeconds")->valuedouble > 0;
        if (!waiting)
            return;
        socket_test::advance(5'000'000);
        raw_temperature(value, true, port);
    }
    REQUIRE(false);  // A protection interval must expire without NVS or network involvement.
}

/**
 * @brief Hold a fixed reading through a simulated timing interval.
 * @param value Temperature in degrees Celsius during the hold interval.
 * @param us Duration in microseconds.
 * @param port Port assigned to the test device.
 */
void hold_temperature(double value, std::int64_t us, const std::string& port = "sens-0/1")
{
    while (us > 0) {
        const auto interval = std::min<std::int64_t>(us, 1'000'000);
        REQUIRE(interval >= 20'000);
        socket_test::advance(interval - 20'000);
        raw_temperature(value, true, port);
        us -= interval;
    }
}

/** @brief Check relay transitions across the heating hysteresis band. */
void thermostat_heating()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    const auto commits = socket_test::commits(), rev = module_revision(ControllerKind::Thermostats);
    temperature(21);
    REQUIRE(!demand() && !socket_test::relay(0));
    temperature(20);
    REQUIRE(demand() && socket_test::relay(0));
    temperature(21.9);
    REQUIRE(demand());
    temperature(22);
    REQUIRE(!demand());
    temperature(20.1);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    REQUIRE(
        thermostat_update("[" + thermostat_row("heat", "rly-0/1", "room", "heating", 23, 3) + "]")
        == SocketResult::Ok);
    temperature(21.5);
    REQUIRE(demand());  // Healthy edit holds inside new band.
    const auto after_edit = socket_test::commits();
    for (int i = 0; i < 50; ++i) {
        temperature(i % 2 ? 23 : 20);
        REQUIRE(demand() == (i % 2 == 0));
    }
    REQUIRE(socket_test::commits() == after_edit);
    REQUIRE(after_edit == commits + 2);  // New config: one FRAM seed and one NVS commit.
    REQUIRE(module_revision(ControllerKind::Thermostats) == rev + 1);
    temperature(20);
    REQUIRE(demand());
    meteo_fake::reset();
    reboot();
    REQUIRE(!demand() && !socket_test::relay(0));
    temperature(21.5);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
}

/** @brief Check cooling control with a shared temperature source. */
void thermostat_cooling_shared()
{
    thermostat_start();
    const auto rows = "[" + thermostat_row("heat") + ","
                      + thermostat_row("cool", "rly-0/2", "room", "cooling") + "]";
    REQUIRE(thermostat_update(rows) == SocketResult::Ok);
    const auto commits = socket_test::commits();
    temperature(23);
    REQUIRE(!demand(0) && !demand(1));
    temperature(24);
    REQUIRE(!demand(0) && demand(1));
    temperature(22.1);
    REQUIRE(demand(1));
    temperature(22);
    REQUIRE(!demand(1));
    temperature(20);
    REQUIRE(demand(0) && !demand(1));
    temperature(21.9);
    REQUIRE(demand(0) && !demand(1));
    temperature(22);
    REQUIRE(!demand(0) && !demand(1));
    REQUIRE(socket_test::commits() == commits);
    Json all(controllers_status_json(), cJSON_Delete);
    REQUIRE(
        std::string(cJSON_GetStringValue(field(resource(all.get(), "rly-0/1"), "ownerController")))
        == "thermostats");
    REQUIRE(
        std::string(cJSON_GetStringValue(field(resource(all.get(), "sens-0/1"), "ownerController")))
        == "meteo");
    REQUIRE(!boolean(resource(all.get(), "sens-0/1"), "conflict"));
}

/** @brief Check thermostat handling of missing and invalid samples. */
void thermostat_faults()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    temperature(20, false);
    REQUIRE(demand()
            && socket_test::relay(
                0));  // Last valid sample remains inside its original freshness budget.
    temperature(22);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    socket_test::advance(15'001'000);
    socket_controller_test_step();
    REQUIRE(!demand() && !socket_test::relay(0));
    auto s = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(s.get()), "sensorAvailable")
            && cJSON_IsNull(field(item(s.get()), "temperatureC")));
    temperature(21);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]", false)
            == SocketResult::Ok);
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]")
            == SocketResult::Ok);
    temperature(21);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    REQUIRE(module_update(ControllerKind::Meteo, "[]") == SocketResult::Ok);
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    s = module(ControllerKind::Thermostats);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(s.get()), "meteoId"))) == "room");
    REQUIRE(!boolean(item(s.get()), "sensorAvailable"));
    REQUIRE(
        thermostat_update("[" + thermostat_row("heat", "rly-0/1", "room", "heating", 24, 3) + "]")
        == SocketResult::Ok);
    REQUIRE(thermostat_update("[" + thermostat_row("other", "rly-0/2", "room") + "]")
            == SocketResult::InvalidInput);
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/1", "missing") + "]")
            == SocketResult::InvalidInput);
    meteo_fake::reset();
    reboot();
    REQUIRE(!demand() && !socket_test::relay(0));
}

/** @brief Check selection of the correct sensor after configuration changes. */
void thermostat_source_binding()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    auto renamed = parse(meteo_row("room"));
    cJSON_ReplaceItemInObject(renamed.get(), "name", cJSON_CreateString("Renamed"));
    char* encoded = cJSON_PrintUnformatted(renamed.get());
    REQUIRE(encoded);
    const auto row = std::string(encoded);
    cJSON_free(encoded);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + row + "]") == SocketResult::Ok);
    step(20'000);
    REQUIRE(demand());
    temperature(20, true, "sens-0/2", false);  // Cache is fresh, but from before the port edit.
    socket_test::advance(2'000);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room", "sens-0/2") + "]")
            == SocketResult::Ok);
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    auto s = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(s.get()), "sensorAvailable"));
    temperature(21, true, "sens-0/2");
    REQUIRE(!demand());
    temperature(20, true, "sens-0/2");
    REQUIRE(demand());
    const auto rom = sensor_rom(1);
    REQUIRE(module_update(ControllerKind::Meteo,
                          "[" + meteo_row("room", "sens-0/2", "onewire", rom) + "]")
            == SocketResult::Ok);
    step(20'000);
    REQUIRE(!demand());
    socket_test::advance(20'000);
    const auto now = esp_timer_get_time() / 1000;
    MeteoPortReading bus;
    bus.available = true;
    bus.devices = {{rom, true, 20, now, ""}};
    meteo_fake::reading("sens-0/2", bus);
    socket_controller_test_step();
    REQUIRE(!demand());
    for (unsigned i = 0; i < 61; ++i) {
        socket_test::advance(1'000'000);
        bus.devices[0].lastSuccessMs = esp_timer_get_time() / 1000;
        meteo_fake::reading("sens-0/2", bus);
        socket_controller_test_step();
    }
    REQUIRE(demand());
}

/** @brief Check invalid setpoints, bindings and output assignments. */
void thermostat_validation()
{
    thermostat_start();
    const std::vector<std::string> invalid = {
        thermostat_row("heat", "rly-0/99"),
        thermostat_row("heat", "rly-0/1", "missing"),
        thermostat_row("heat", "rly-0/1", "room", "other"),
        thermostat_row("heat", "rly-0/1", "room", "heating", -55.1),
        thermostat_row("heat", "rly-0/1", "room", "heating", 125.1),
        thermostat_row("heat", "rly-0/1", "room", "heating", 22.11),
        thermostat_row("heat", "rly-0/1", "room", "heating", 22, .1),
        thermostat_row("heat", "rly-0/1", "room", "heating", 22, 1.5),
        thermostat_row("heat", "rly-0/1", "room", "heating", 22, 21)};
    for (const auto& row : invalid)
        REQUIRE(thermostat_update("[" + row + "]") == SocketResult::InvalidInput);
    REQUIRE(thermostat_update() == SocketResult::Ok);
    auto request =
        parse("{\"baseRevision\":999,\"enabled\":true,\"items\":[" + thermostat_row() + "]}");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Thermostats, request.get(), error)
            == SocketResult::Conflict);
    REQUIRE(controller_set_state(ControllerKind::Thermostats, "heat", true, error)
            == SocketResult::InvalidInput);
    REQUIRE(socket_controller_set_relay("rly-0/1", true, error) == SocketResult::Conflict);
    REQUIRE(module_update(ControllerKind::Sockets, one) == SocketResult::Conflict);
    REQUIRE(thermostat_update("[" + thermostat_row("a") + "," + thermostat_row("b") + "]")
            == SocketResult::Conflict);
    REQUIRE(
        thermostat_update("[" + thermostat_row("a") + "," + thermostat_row("a", "rly-0/2") + "]")
        == SocketResult::InvalidInput);
    REQUIRE(thermostat_update("[" + thermostat_row() + "]", false) == SocketResult::Ok);
    REQUIRE(socket_controller_set_relay("rly-0/1", true, error) == SocketResult::Conflict);
    REQUIRE(
        thermostat_update("[" + thermostat_row("heat", "rly-0/1", "room", "heating", -55, 20) + "]")
        == SocketResult::Ok);
    REQUIRE(
        thermostat_update("[" + thermostat_row("heat", "rly-0/1", "room", "cooling", 125, 1) + "]")
        == SocketResult::Ok);
}

/** @brief Check relay state during a thermostat configuration change. */
void thermostat_safe_config()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    const auto rev = module_revision(ControllerKind::Thermostats);
    socket_test::fail_commit();
    REQUIRE(thermostat_update("[" + thermostat_row() + "]", false) == SocketResult::StorageError);
    REQUIRE(!demand() && !socket_test::relay(0)
            && module_revision(ControllerKind::Thermostats) == rev);
    temperature(20);
    REQUIRE(demand() && socket_test::relay(0));
    socket_test::fail_commit();
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/2") + "]")
            == SocketResult::StorageError);
    REQUIRE(!demand() && !socket_test::relay(0) && !socket_test::relay(1));
    temperature(20);
    REQUIRE(demand() && socket_test::relay(0));
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/2") + "]") == SocketResult::Ok);
    REQUIRE(!demand() && !socket_test::relay(0) && !socket_test::relay(1));
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(1));
    temperature(20);
    REQUIRE(demand() && socket_test::relay(1));
    REQUIRE(thermostat_update("[]") == SocketResult::Ok);
    REQUIRE(!socket_test::relay(1));
}

/** @brief Check return to regulation after a hardware fault. */
void thermostat_hardware_recovery()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    socket_test::fail_write_after_apply();
    temperature(20);
    REQUIRE(!demand() && !socket_test::relay(0));
    auto s = module(ControllerKind::Thermostats);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(s.get()), "error"))).size() > 0);
    socket_test::advance(1'100'000);
    temperature(20);
    REQUIRE(demand());
    socket_test::relay_valid(0, false);
    step(20'000);
    REQUIRE(!demand());
    s = module(ControllerKind::Thermostats);
    REQUIRE(cJSON_IsNull(field(item(s.get()), "actual")));
    socket_test::relay_valid(0, true);
    temperature(21);
    REQUIRE(!demand() && !socket_test::relay(0));
    temperature(20);
    REQUIRE(demand());
    socket_test::physical_relay(0, false);
    temperature(21);
    REQUIRE(!demand() && !socket_test::relay(0));
    socket_test::physical_relay(0, true);
    temperature(21);
    REQUIRE(!demand() && !socket_test::relay(0));
}

/** @brief Check removal of heat demand after stale sensor data. */
void thermostat_expiry()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    hold_temperature(23, 61'000'000);
    temperature(20, true, "sens-0/1", false);
    const auto commits = socket_test::commits();
    socket_test::advance(14'900'000);
    socket_test::advance_on_relay_read(200'000);
    socket_controller_test_step();
    REQUIRE(!demand() && !socket_test::relay(0));
    temperature(20, true, "sens-0/1", false);
    socket_test::advance(14'900'000);
    socket_test::advance_on_relay_write(200'000);
    socket_controller_test_step();
    REQUIRE(!demand() && !socket_test::relay(0));
    REQUIRE(socket_test::commits() == commits);
    for (const auto& event : socket_test::events())
        REQUIRE(event != "relay:rly-0/1:on");
}

/** @brief Check sample expiration after a rejected configuration update. */
void thermostat_failed_update_expiry()
{
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    const auto revision = module_revision(ControllerKind::Thermostats);
    auto event_begin = socket_test::events().size();
    socket_test::advance_on_commit(16'000'000);
    socket_test::fail_commit();
    REQUIRE(thermostat_update("[" + thermostat_row() + "]", false) == SocketResult::StorageError);
    REQUIRE(!demand() && !socket_test::relay(0));
    REQUIRE(module_revision(ControllerKind::Thermostats) == revision);
    auto events = socket_test::events();
    for (std::size_t i = event_begin; i < events.size(); ++i)
        REQUIRE(events[i] != "relay:rly-0/1:on");
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    temperature(20);
    REQUIRE(demand());
    event_begin = socket_test::events().size();
    socket_test::advance_on_relay_write(16'000'000);
    socket_test::fail_write_after_apply();
    REQUIRE(thermostat_update("[" + thermostat_row() + "]", false) == SocketResult::Unavailable);
    REQUIRE(!demand() && !socket_test::relay(0));
    events = socket_test::events();
    for (std::size_t i = event_begin; i < events.size(); ++i)
        REQUIRE(events[i] != "relay:rly-0/1:on");
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
}

/**
 * @brief Inspect a Boolean state property of a thermostat.
 * @param key Name of the requested entry.
 * @param i Zero-based channel index.
 * @return Value of the selected thermostat status flag.
 */
bool thermostat_flag(const char* key = "enabled", unsigned i = 0)
{
    auto s = module(ControllerKind::Thermostats);
    return boolean(item(s.get(), i), key);
}

/**
 * @brief Request an enable-state change for one thermostat.
 * @param enabled Whether to enable the requested feature.
 * @param id Identifier of the selected device or channel.
 * @return Result of toggling thermostat operation.
 */
SocketResult thermostat_switch(bool enabled, const std::string& id = "heat")
{
    std::string error;
    return controller_thermostat_set_enabled(id, enabled, error);
}

/**
 * @brief Build a thermostat configuration with its local switch.
 * @param relay Relay selected for this controller.
 * @param source Identifier of the assigned measurement source.
 * @param mode Requested operating mode.
 * @param input Input used to toggle the thermostat.
 * @return Thermostat configuration with a physical button assignment.
 */
std::string thermostat_button_row(const std::string& relay = "rly-0/1",
                                  const std::string& source = "room",
                                  const std::string& mode = "heating",
                                  const std::string& input = "in-0/1")
{
    return thermostat_row("heat", relay, source, mode, 22, 2, input);
}

/** @brief Check individual thermostat enable and disable operations. */
void thermostat_item_switch()
{
    thermostat_start();
    REQUIRE(thermostat_config() == SocketResult::Ok);
    const auto rev = module_revision(ControllerKind::Thermostats);
    temperature(20);
    REQUIRE(!thermostat_flag() && !demand() && !socket_test::relay(0));
    const auto commits = socket_test::commits();
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    REQUIRE(thermostat_flag() && !demand() && !socket_test::relay(0));
    REQUIRE(module_revision(ControllerKind::Thermostats) == rev
            && socket_test::commits() == commits + 1);
    step(20'000);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(!thermostat_flag() && !demand() && !socket_test::relay(0));
    const auto off_commits = socket_test::commits();
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(socket_test::commits() == off_commits);
    meteo_fake::reset();
    reboot();
    REQUIRE(!thermostat_flag());
    temperature(20);
    REQUIRE(!demand());
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    meteo_fake::reset();
    reboot();
    REQUIRE(thermostat_flag() && !demand());
    temperature(21);
    REQUIRE(!demand());
    temperature(20);
    REQUIRE(demand());
    REQUIRE(module_revision(ControllerKind::Thermostats) == rev);
}

/** @brief Check input-driven thermostat state changes. */
void thermostat_item_buttons()
{
    thermostat_start();
    socket_test::input(0, false);
    REQUIRE(thermostat_config("[" + thermostat_button_row() + "]") == SocketResult::Ok);
    temperature(20);
    for (int i = 0; i < 5; ++i)
        step();
    REQUIRE(!thermostat_flag());
    socket_test::input(0, true);
    step(20'000);
    step(60'000);
    const auto before = socket_test::commits();
    socket_test::input(0, false);
    step(20'000);
    step(20'000);
    step(20'000);
    REQUIRE(thermostat_flag() && !demand());
    temperature(20);
    REQUIRE(demand());
    socket_test::input(0, true);
    step(10'000);
    socket_test::input(0, false);
    step(10'000);
    step(20'000);
    step(20'000);
    for (int i = 0; i < 100; ++i)
        step();
    REQUIRE(thermostat_flag());
    REQUIRE(socket_test::commits() == before + 1);  // A held LOW saves once.
    socket_test::input(0, true);
    step(20'000);
    step(60'000);
    socket_test::input(0, false);
    step(20'000);
    step(20'000);
    step(20'000);
    REQUIRE(!thermostat_flag() && !demand());
    REQUIRE(thermostat_config("[" + thermostat_button_row() + "]", false) == SocketResult::Ok);
    socket_test::input(0, true);
    step();
    step();
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!thermostat_flag());
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    step();
    REQUIRE(thermostat_flag() && !demand());
    REQUIRE(thermostat_config("[" + thermostat_button_row() + "]") == SocketResult::Ok);
    step(20'000);
    REQUIRE(thermostat_flag());  // Held LOW when master resumes is only a baseline.
    socket_test::input(0, true);
    step(20'000);
    step(60'000);
    socket_test::input(0, false);
    step(20'000);
    step(20'000);
    step(20'000);
    REQUIRE(!thermostat_flag());
}

/** @brief Check behavior when the thermostat switch input becomes invalid. */
void thermostat_item_input_fault()
{
    thermostat_start();
    REQUIRE(thermostat_config("[" + thermostat_button_row() + "]") == SocketResult::Ok);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    socket_test::input(0, false, false);
    temperature(20);
    auto s = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(s.get()), "inputAvailable")
            && cJSON_IsNull(field(item(s.get()), "inputLevel")));
    REQUIRE(std::string(cJSON_GetStringValue(field(item(s.get()), "inputError"))).size() > 0);
    REQUIRE(thermostat_flag() && demand());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(!thermostat_flag() && !demand());
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    socket_test::input(0, false, true);
    step();
    step();
    REQUIRE(thermostat_flag());
    socket_test::input(0, true);
    step();
    step();
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(!thermostat_flag());
    temperature(20, false);
    socket_test::input(0, true);
    step();
    step();
    step(300'000);
    socket_test::input(0, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(thermostat_flag() && !demand());  // Permission cannot bypass the fixed minimum OFF.
    auto cached = module(ControllerKind::Thermostats);
    REQUIRE(boolean(item(cached.get()), "sensorAvailable"));
    step(15'100'000);
    REQUIRE(thermostat_flag() && !demand());  // Permission stays enabled after the sample expires.
}

/** @brief Check thermostat switch ownership across configuration changes. */
void thermostat_item_claims_config()
{
    thermostat_start();
    REQUIRE(thermostat_config("[" + thermostat_button_row() + "]") == SocketResult::Ok);
    REQUIRE(!thermostat_flag());
    REQUIRE(module_update(ControllerKind::Sockets,
                          R"([{"id":"s","name":"S","relayId":"rly-0/2","inputId":"in-0/1"}])")
            == SocketResult::Conflict);
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"l","name":"L","relayId":"rly-0/2","inputId":"in-0/1"}])")
            == SocketResult::Conflict);
    REQUIRE(thermostat_config(
                "[" + thermostat_button_row() + ","
                + thermostat_row("other", "rly-0/2", "room", "cooling", 22, 2, "in-0/1") + "]")
            == SocketResult::Conflict);
    REQUIRE(thermostat_config("[" + thermostat_button_row("rly-0/1", "room", "heating", "in-0/99")
                              + "]")
            == SocketResult::InvalidInput);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    const auto rev = module_revision(ControllerKind::Thermostats);
    REQUIRE(
        thermostat_config("[" + thermostat_button_row("rly-0/2", "room", "cooling", "in-0/2") + "]")
        == SocketResult::Ok);
    REQUIRE(thermostat_flag() && module_revision(ControllerKind::Thermostats) == rev + 1);
    auto row = parse(thermostat_button_row("rly-0/2", "room", "cooling", "in-0/2"));
    cJSON_AddBoolToObject(row.get(), "enabled", false);
    char* raw = cJSON_PrintUnformatted(row.get());
    REQUIRE(raw);
    const auto invalid = std::string(raw);
    cJSON_free(raw);
    REQUIRE(thermostat_config("[" + invalid + "]") == SocketResult::InvalidInput);
    REQUIRE(thermostat_flag());
    REQUIRE(thermostat_config("[" + thermostat_row("new", "rly-0/3") + "]") == SocketResult::Ok);
    REQUIRE(!thermostat_flag());
}

/** @brief Check prevention of unsafe activation after a persistence fault. */
void thermostat_item_storage_inhibit()
{
    thermostat_start();
    REQUIRE(thermostat_config() == SocketResult::Ok);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    const auto rev = module_revision(ControllerKind::Thermostats);
    const auto begin = socket_test::events().size();
    socket_test::advance_on_commit(16'000'000);
    socket_test::fail_fram_commit();
    REQUIRE(thermostat_switch(false) == SocketResult::StorageError);
    REQUIRE(thermostat_flag() && thermostat_flag("inhibited") && !demand()
            && !socket_test::relay(0));
    const auto events = socket_test::events();
    for (std::size_t i = begin; i < events.size(); ++i)
        REQUIRE(events[i] != "relay:rly-0/1:on");
    for (int i = 0; i < 10; ++i)
        temperature(20);
    REQUIRE(!demand());
    REQUIRE(module_revision(ControllerKind::Thermostats) == rev);
    REQUIRE(
        thermostat_config("[" + thermostat_button_row("rly-0/2", "room", "cooling", "in-0/2") + "]")
        == SocketResult::Ok);
    REQUIRE(thermostat_flag() && thermostat_flag("inhibited"));
    temperature(24);
    REQUIRE(!demand());
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    REQUIRE(!thermostat_flag("inhibited"));
    temperature(24);
    REQUIRE(demand());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    socket_test::fail_fram_commit();
    REQUIRE(thermostat_switch(true) == SocketResult::StorageError);
    REQUIRE(!thermostat_flag() && thermostat_flag("inhibited") && !demand());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(!thermostat_flag("inhibited") && !thermostat_flag());
    // Failure consumes a physical press, without resetting its lockout.
    socket_test::input(1, true);
    step();
    socket_test::fail_fram_commit();
    socket_test::input(1, false);
    step();
    step(20'000);
    step(20'000);
    REQUIRE(thermostat_flag("inhibited") && !thermostat_flag());
    const auto count = socket_test::commits();
    for (int i = 0; i < 20; ++i)
        step();
    REQUIRE(socket_test::commits() == count && !thermostat_flag());
}

/** @brief Check stale readings after changing a thermostat enable flag. */
void thermostat_item_expiry()
{
    thermostat_start();
    REQUIRE(thermostat_config() == SocketResult::Ok);
    std::string error;
    const auto now = esp_timer_get_time() / 1000;
    const auto commits = socket_test::commits();
    REQUIRE(controller_thermostat_set_enabled_until("heat", true, now, error)
            == SocketResult::Conflict);
    REQUIRE(!thermostat_flag() && !thermostat_flag("inhibited"));
    socket_test::advance_on_relay_read(200'000);
    REQUIRE(controller_thermostat_set_enabled_until("heat", true, now + 100, error)
            == SocketResult::Conflict);
    REQUIRE(!thermostat_flag() && !thermostat_flag("inhibited")
            && socket_test::commits() == commits);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    const auto before = socket_test::commits();
    const auto deadline = esp_timer_get_time() / 1000 + 100;
    socket_test::advance_on_relay_write(200'000);
    REQUIRE(controller_thermostat_set_enabled_until("heat", false, deadline, error)
            == SocketResult::Conflict);
    REQUIRE(thermostat_flag() && thermostat_flag("inhibited") && !demand() && !socket_test::relay(0)
            && socket_test::commits() == before);
    const auto accept = esp_timer_get_time() / 1000 + 100;
    socket_test::advance_on_commit(200'000);
    REQUIRE(controller_thermostat_set_enabled_until("heat", true, accept, error)
            == SocketResult::Ok);
    REQUIRE(thermostat_flag() && !thermostat_flag("inhibited"));
    temperature(20);
    REQUIRE(demand());
    socket_test::advance(1'000'000);
    temperature(20);
    REQUIRE(demand());  // Deadline is not a regulation lease.
}

/** @brief Check remote changes to one thermostat through MQTT. */
void thermostat_item_mqtt()
{
    thermostat_start();
    REQUIRE(thermostat_config("[" + thermostat_row("socket-1", "rly-0/3") + "]")
            == SocketResult::Ok);
    configure();
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"socket-1","name":"L","relayId":"rly-0/2","inputId":""}])")
            == SocketResult::Ok);
    socket_mqtt_test_reset();
    const auto payload = mqtt_payload(1, true);
    auto a = mqtt(payload);
    Json b(controller_mqtt_command(ControllerKind::Lights, payload, false, "test-boot", 1000),
           cJSON_Delete);
    Json c(controller_mqtt_command(ControllerKind::Thermostats, payload, false, "test-boot", 1000),
           cJSON_Delete);
    REQUIRE(boolean(a.get(), "ok") && boolean(b.get(), "ok") && boolean(c.get(), "ok"));
    REQUIRE(thermostat_flag() && !demand() && !socket_test::relay(2));
    REQUIRE(socket_mqtt_sequence() == 1 && controller_mqtt_sequence(ControllerKind::Lights) == 1
            && controller_mqtt_sequence(ControllerKind::Thermostats) == 1);
    REQUIRE(thermostat_switch(false, "socket-1") == SocketResult::Ok);
    c.reset(
        controller_mqtt_command(ControllerKind::Thermostats, payload, false, "test-boot", 1000));
    REQUIRE(boolean(c.get(), "duplicate") && !thermostat_flag());
    for (const auto& invalid : std::vector<std::string>{mqtt_payload(2, true, "wrong-boot"),
                                                        mqtt_payload(2, true, "test-boot", 1000)}) {
        c.reset(controller_mqtt_command(
            ControllerKind::Thermostats, invalid, false, "test-boot", 1000));
        REQUIRE(!boolean(c.get(), "ok") && !thermostat_flag());
    }
    c.reset(controller_mqtt_command(
        ControllerKind::Thermostats, mqtt_payload(2, true), true, "test-boot", 1000));
    REQUIRE(!boolean(c.get(), "ok") && !thermostat_flag());
}

/** @brief Check application of per-zone relay recovery settings. */
void thermostat_recovery_policy()
{
    thermostat_start();
    REQUIRE(socket_test::recovery_policy_calls() == 16);
    for (unsigned i = 0; i < 16; ++i)
        REQUIRE(socket_test::recovery_policy(i) == HardwareRelayRecovery::Buffered);
    std::string error;
    REQUIRE(socket_controller_set_relay("rly-0/16", true, error) == SocketResult::Ok);
    REQUIRE(socket_test::relay(15));
    const auto initial_calls = socket_test::recovery_policy_calls();
    REQUIRE(thermostat_config("[" + thermostat_row() + "]", false) == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy_calls() == initial_calls + 16);
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Controller);
    REQUIRE(socket_test::recovery_policy(15) == HardwareRelayRecovery::Buffered
            && socket_test::relay(15));
    // Metadata registration must not actuate an already-ON manual relay.
    REQUIRE(hardware_io_set_relay_recovery("rly-0/16", HardwareRelayRecovery::Controller)
            == ESP_OK);
    REQUIRE(socket_test::relay(15));
    REQUIRE(hardware_io_set_relay_recovery("rly-0/16", HardwareRelayRecovery::Buffered) == ESP_OK);
    REQUIRE(socket_test::relay(15));
    const auto flag_calls = socket_test::recovery_policy_calls();
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy_calls() == flag_calls);
    REQUIRE(thermostat_config() == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand() && socket_test::relay(0));
    const auto calls = socket_test::recovery_policy_calls();
    socket_test::fail_commit();
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/2") + "]")
            == SocketResult::StorageError);
    REQUIRE(socket_test::recovery_policy_calls() == calls);
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Controller
            && socket_test::recovery_policy(1) == HardwareRelayRecovery::Buffered);
    temperature(20);
    REQUIRE(demand());
    const auto begin = socket_test::events().size();
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/2") + "]") == SocketResult::Ok);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Buffered
            && socket_test::recovery_policy(1) == HardwareRelayRecovery::Controller);
    REQUIRE(socket_test::relay(15));
    const auto events = socket_test::events();
    std::size_t off = events.size(), commit = events.size(), release = events.size();
    for (std::size_t i = begin; i < events.size(); ++i) {
        if (events[i] == "relay:rly-0/1:off" && off == events.size())
            off = i;
        if (events[i] == "commit" && commit == events.size())
            commit = i;
        if (events[i] == "policy:rly-0/1:buffered" && release == events.size())
            release = i;
    }
    REQUIRE(off < commit && commit < release && release < events.size());
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/2") + "]", false)
            == SocketResult::Ok);
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy(1) == HardwareRelayRecovery::Controller);
    REQUIRE(thermostat_config("[]", false) == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy(1) == HardwareRelayRecovery::Buffered
            && !socket_test::relay(1));
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/3") + "]", false)
            == SocketResult::Ok);
    REQUIRE(hardware_io_set_relay_recovery("rly-0/3", HardwareRelayRecovery::Buffered) == ESP_OK);
    const auto before_boot = socket_test::recovery_policy_calls();
    reboot();
    REQUIRE(socket_test::recovery_policy_calls() == before_boot + 16);
    REQUIRE(socket_test::recovery_policy(2) == HardwareRelayRecovery::Controller);
    REQUIRE(!socket_test::relay(2) && !thermostat_flag());
}

/**
 * @brief Build a thermostat entry with minimum relay dwell periods.
 * @param on Minimum active interval in seconds.
 * @param off Minimum inactive interval in seconds.
 * @param mode Requested operating mode.
 * @param source Local or remote Meteo binding.
 * @return Thermostat configuration with minimum switching intervals.
 */
std::string dwell_row(unsigned on,
                      unsigned off,
                      const std::string& mode = "heating",
                      const std::string& source = "room")
{
    auto row = parse(thermostat_row("heat", "rly-0/1", source, mode));
    cJSON_AddNumberToObject(row.get(), "minOnSeconds", on);
    cJSON_AddNumberToObject(row.get(), "minOffSeconds", off);
    char* text = cJSON_PrintUnformatted(row.get());
    REQUIRE(text);
    std::string result(text);
    cJSON_free(text);
    return result;
}

/** @brief Check minimum relay on and off times. */
void thermostat_dwell()
{
    REQUIRE(kThermostatMinimumCycleSeconds == 60);
    thermostat_start();
    REQUIRE(thermostat_update() == SocketResult::Ok);
    raw_temperature(20);
    REQUIRE(!demand());
    auto snapshot = module(ControllerKind::Thermostats);
    REQUIRE(field(item(snapshot.get()), "minOnSeconds")->valuedouble == 60);
    REQUIRE(field(item(snapshot.get()), "minOffSeconds")->valuedouble == 60);
    REQUIRE(std::string(cJSON_GetStringValue(field(item(snapshot.get()), "holdReason")))
            == "minimum_off");
    hold_temperature(20, 59'000'000);
    REQUIRE(!demand());
    hold_temperature(20, 1'100'000);
    REQUIRE(demand());
    raw_temperature(23);
    REQUIRE(demand());
    hold_temperature(23, 59'000'000);
    REQUIRE(demand());
    hold_temperature(23, 1'100'000);
    REQUIRE(!demand());
    hold_temperature(20, 59'000'000);
    REQUIRE(!demand());
    hold_temperature(20, 1'100'000);
    REQUIRE(demand());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(!demand() && !socket_test::relay(0));  // Explicit OFF bypasses minimum ON.
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    raw_temperature(20);
    REQUIRE(!demand());
    hold_temperature(20, 60'100'000);
    REQUIRE(demand());
    reboot();
    raw_temperature(20);
    REQUIRE(!demand());
    hold_temperature(20, 59'000'000);
    REQUIRE(!demand());
    hold_temperature(20, 1'100'000);
    REQUIRE(demand());
    socket_test::relay_valid(0, false);
    step(20'000);
    REQUIRE(!demand());  // Hardware fault bypasses minimum ON.
}

/** @brief Check independent dwell periods, persisted settings and edits during a hold. */
void thermostat_dwell_settings()
{
    for (const std::string mode : {"heating", "cooling"}) {
        thermostat_start();
        REQUIRE(thermostat_update("[" + dwell_row(2, 3, mode) + "]") == SocketResult::Ok);
        reboot();
        const double active = mode == "heating" ? 20 : 24;
        raw_temperature(active);
        auto snapshot = module(ControllerKind::Thermostats);
        REQUIRE(field(item(snapshot.get()), "minOnSeconds")->valuedouble == 2);
        REQUIRE(field(item(snapshot.get()), "minOffSeconds")->valuedouble == 3);
        REQUIRE(field(item(snapshot.get()), "holdRemainingSeconds")->valuedouble == 3);
        hold_temperature(active, 2'900'000);
        REQUIRE(!demand());
        hold_temperature(active, 200'000);
        REQUIRE(demand());
        raw_temperature(22);
        snapshot = module(ControllerKind::Thermostats);
        REQUIRE(std::string(cJSON_GetStringValue(field(item(snapshot.get()), "holdReason")))
                == "minimum_on");
        REQUIRE(field(item(snapshot.get()), "holdRemainingSeconds")->valuedouble == 2);
        hold_temperature(22, 1'800'000);
        REQUIRE(demand());
        hold_temperature(22, 200'000);
        REQUIRE(!demand());
        hold_temperature(active, 1'200'000);
        REQUIRE(!demand());
        // Shortening a hold must take time already spent OFF into account.
        REQUIRE(thermostat_config("[" + dwell_row(2, 1, mode) + "]") == SocketResult::Ok);
        raw_temperature(active);
        REQUIRE(demand());
        REQUIRE(thermostat_config("[" + dwell_row(0, 0, mode) + "]") == SocketResult::Ok);
        raw_temperature(22);
        REQUIRE(!demand());
        raw_temperature(active);
        REQUIRE(demand());
    }
    thermostat_start();
    REQUIRE(thermostat_update("[" + dwell_row(86400, 0) + "]") == SocketResult::Ok);
    REQUIRE(thermostat_config() == SocketResult::Ok);  // Older editor omits both fields.
    raw_temperature(20);
    REQUIRE(demand());
    raw_temperature(23);
    auto snapshot = module(ControllerKind::Thermostats);
    REQUIRE(field(item(snapshot.get()), "holdRemainingSeconds")->valuedouble == 86400);
    // The full-day countdown fits the minutes register but would overflow signed seconds.
    const auto request =
        parse("{\"baseRevision\":" + std::to_string(module_revision(ControllerKind::Meteo))
              + ",\"enabled\":true,\"items\":[" + meteo_row("room") +
              R"(],"rs485Server":{"enabled":true,"address":1,"channels":[
           {"channel":1,"source":"thermostats","itemId":"heat","metric":"holdRemainingSeconds"},
           {"channel":2,"source":"thermostats","itemId":"heat","metric":"holdRemainingMinutes"}]}})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error) == ControllerResult::Ok);
    std::uint16_t registers[2]{};
    modbus_meteo_server_read_channels(modbus_meteo_fake::server(), 0, registers, 2);
    REQUIRE(registers[0] == kModbusMeteoUnavailable && registers[1] == 1440);
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(!socket_test::relay(0));
    auto bad = parse(dwell_row(2, 3));
    cJSON_ReplaceItemInObject(bad.get(), "minOffSeconds", cJSON_CreateNumber(0.5));
    char* text = cJSON_PrintUnformatted(bad.get());
    REQUIRE(text);
    REQUIRE(thermostat_config("[" + std::string(text) + "]") == SocketResult::InvalidInput);
    cJSON_free(text);
    REQUIRE(thermostat_config("[" + dwell_row(86401, 0) + "]") == SocketResult::InvalidInput);
}

/** @brief Check use of cached readings only within the validity interval. */
void thermostat_cached_sample()
{
    thermostat_start();
    REQUIRE(thermostat_update("[" + dwell_row(3600, 0) + "]") == SocketResult::Ok);
    temperature(20);
    REQUIRE(demand());
    const auto success = esp_timer_get_time() / 1000;
    MeteoPortReading bad;
    bad.available = false;
    bad.temperatureC =
        0;  // Driver overwrites its unsuccessful read, retaining only the success time.
    bad.humidityPct = 0;
    bad.lastSuccessMs = success;
    bad.error = "CRC error";
    meteo_fake::reading("sens-0/1", bad);
    step(20'000);
    auto s = module(ControllerKind::Thermostats);
    REQUIRE(demand() && boolean(item(s.get()), "usingCachedTemperature"));
    REQUIRE(field(item(s.get()), "temperatureC")->valuedouble == 20);
    step(14'000'000);
    REQUIRE(demand());
    step(1'100'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    s = module(ControllerKind::Thermostats);
    REQUIRE(!boolean(item(s.get()), "sensorAvailable"));
    temperature(20);
    REQUIRE(demand());
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room", "sens-0/2") + "]")
            == SocketResult::Ok);
    step(20'000);
    REQUIRE(!demand());  // Cache may not cross a physical binding change.
}

/** @brief Revalidate the exact journal after an outage before resuming fresh boiler demand. */
void heating_storage_recheck()
{
    const auto requestHeat = [] {
        raw_temperature(19);
        for (unsigned i = 0; i < 30; ++i)
            step();
    };
    thermostat_start();
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"light-1","name":"Свет","relayId":"rly-0/3"}])")
            == SocketResult::Ok);
    REQUIRE(thermostat_update("[" + dwell_row(0, 0) + "]") == SocketResult::Ok);
    const auto body = parse(R"({"baseRevision":1,"enabled":true,"boilerRelayId":"rly-0/2",
        "pumpRelayId":"","floorThermostatIds":[],"airThermostatIds":["heat"],
        "valveOpenDelaySeconds":1,"restartRelayId":""})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Heating, body.get(), error) == SocketResult::Ok);
    requestHeat();
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    // An unsuccessful configuration write also invalidates the previously ready circuit.
    socket_test::fail_fram_commit();
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"light-1","name":"Lamp","relayId":"rly-0/3"}])")
            == SocketResult::StorageError);
    for (unsigned i = 0; i < 10; ++i) {
        step();
        REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    }
    requestHeat();
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    const auto commits = socket_test::fram_commits();
    socket_test::set_fram_present(false);
    Json missing(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(missing.get(), "valid"));
    requestHeat();
    REQUIRE(!socket_test::relay(1));
    socket_test::set_fram_present(true);
    step(16'000'000);
    step(2'000'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    raw_temperature(19);
    REQUIRE(!socket_test::relay(1));
    requestHeat();
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(socket_test::fram_commits() == commits);

    // Even a confirmed write before the next worker tick cannot preserve the
    // boiler demand or valve readiness acquired before a transient memory fault.
    socket_test::set_fram_present(false);
    Json outage(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(outage.get(), "valid"));
    socket_test::set_fram_present(true);
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    step();
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1) && socket_test::relay(2));
    for (unsigned i = 0; i < 9; ++i) {
        step();
        REQUIRE(!socket_test::relay(1));
    }
    requestHeat();
    REQUIRE(socket_test::relay(0) && socket_test::relay(1) && socket_test::relay(2));
    const auto recovered = socket_test::fram_commits();
    socket_test::corrupt_fram();
    Json corrupt(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(corrupt.get(), "valid"));
    requestHeat();
    REQUIRE(!socket_test::relay(1) && socket_test::fram_commits() == recovered);
}

/** @brief Lose the valve, pump or entire heating bank immediately before an ON write.
 * @param target Output whose preflight read triggers the simulated bank repair.
 * @param pump Pump identifier, or empty for a radiator-only circuit.
 */
void heating_reset_before_start(const std::string& target, const std::string& pump)
{
    thermostat_start();
    REQUIRE(thermostat_update("[" + dwell_row(0, 0) + "]") == SocketResult::Ok);
    const auto boiler = target == pump ? "rly-0/3" : target;
    const auto body =
        parse(R"({"baseRevision":1,"enabled":true,"boilerRelayId":")" + boiler
              + R"(","pumpRelayId":")" + pump + R"(","valveOpenDelaySeconds":1,)"
              + (pump.empty() ? R"("floorThermostatIds":[],"airThermostatIds":["heat"]})"
                              : R"("floorThermostatIds":["heat"],"airThermostatIds":[]})"));
    std::string error;
    REQUIRE(controller_update(ControllerKind::Heating, body.get(), error) == SocketResult::Ok);
    step();
    raw_temperature(19);
    for (unsigned i = 0; i < 9; ++i)
        step();
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1) && !socket_test::relay(2)
            && !socket_test::relay(8));

    // The first read checks drift. The second returns the last pre-write snapshot.
    // Repair just the bank of the relevant prerequisite, leaving the other bank intact.
    static constexpr auto repair = [](unsigned first) {
        for (unsigned i = first; i < first + 8; ++i) {
            socket_test::relay_valid(i, false);
            socket_test::physical_relay(i, false);
            socket_test::relay_valid(i, true);
        }
    };
    const bool pumpOnly = target != pump && pump == "rly-0/9";
    if (pumpOnly)
        socket_test::on_relay_read(target, [] {
            socket_test::on_relay_read("rly-0/3", [] {
                repair(8);
            });
        });
    else if (target == "rly-0/9")
        socket_test::on_relay_read(target, [] {
            socket_test::on_relay_read("rly-0/9", [] {
                repair(0);
            });
        });
    else
        socket_test::on_relay_read(target, [] {
            socket_test::on_relay_read("rly-0/3", [] {
                repair(0);
            });
        });
    const auto before = socket_test::events().size();
    step();
    REQUIRE(socket_test::relay(0) == pumpOnly);
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin() + before, events.end(), "relay:" + target + ":on")
            == events.end());
    REQUIRE(!socket_test::relay(1) && !socket_test::relay(2) && !socket_test::relay(8));
    for (unsigned i = 0; i < 15; ++i)
        step();
    REQUIRE(socket_test::relay(0) && socket_test::relay(boiler == "rly-0/3" ? 2 : 8));
    if (!pump.empty())
        REQUIRE(socket_test::relay(pump == "rly-0/2" ? 1 : 8));
}

/** @brief Check boiler demand from independent heating zones. */
void heating_branches()
{
    start();
    {
        const Json telemetry(heating_alarm_status_json(), cJSON_Delete);
        REQUIRE(!boolean(telemetry.get(), "enabled"));
        REQUIRE(!boolean(telemetry.get(), "boilerAssigned"));
        REQUIRE(!boolean(telemetry.get(), "pumpAssigned"));
        REQUIRE(cJSON_IsNull(field(telemetry.get(), "boilerActual")));
        REQUIRE(cJSON_IsNull(field(telemetry.get(), "pumpActual")));
    }
    const auto meteoRows =
        "[" + meteo_row("floor", "sens-0/1") + "," + meteo_row("air", "sens-0/2") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, meteoRows) == SocketResult::Ok);
    const auto thermostatRows = "[" + thermostat_row("floor", "rly-0/1", "floor") + ","
                                + thermostat_row("air", "rly-0/2", "air") + "]";
    REQUIRE(thermostat_update(thermostatRows) == SocketResult::Ok);
    const auto configure_heating = [](const std::string& pump, const std::string& floor) {
        const auto revision = module_revision(ControllerKind::Heating);
        const auto body = parse(
            "{\"baseRevision\":" + std::to_string(revision)
            + ",\"enabled\":true,\"boilerRelayId\":\"rly-0/4\",\"pumpRelayId\":\"" + pump
            + "\",\"floorThermostatIds\":" + floor
            + R"(,"airThermostatIds":["air"],"valveOpenDelaySeconds":1,"restartRelayId":"rly-0/5"})");
        std::string error;
        return controller_update(ControllerKind::Heating, body.get(), error);
    };
    REQUIRE(configure_heating("rly-0/1", R"(["floor"])") == SocketResult::Conflict);
    REQUIRE(configure_heating("", R"(["floor"])") == SocketResult::InvalidInput);
    REQUIRE(configure_heating("rly-0/3", R"(["floor"])") == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy(2) == HardwareRelayRecovery::Controller);
    REQUIRE(socket_test::recovery_policy(3) == HardwareRelayRecovery::Controller);
    std::string error;
    REQUIRE(controllers_set_relay("rly-0/3", true, error) == ControllerResult::Conflict);
    REQUIRE(controllers_set_relay("rly-0/4", true, error) == ControllerResult::Conflict);
    const auto show_outputs = [](bool pump, bool boiler) {
        const auto status = module(ControllerKind::Heating);
        REQUIRE(boolean(status.get(), "pumpDemand") == pump);
        REQUIRE(boolean(status.get(), "boilerDemand") == boiler);
        REQUIRE(boolean(status.get(), "pumpActual") == pump);
        REQUIRE(boolean(status.get(), "boilerActual") == boiler);
        const Json telemetry(heating_alarm_status_json(), cJSON_Delete);
        REQUIRE(boolean(telemetry.get(), "enabled"));
        REQUIRE(!boolean(telemetry.get(), "notify"));
        REQUIRE(boolean(telemetry.get(), "boilerAssigned"));
        REQUIRE(boolean(telemetry.get(), "pumpAssigned"));
        REQUIRE(boolean(telemetry.get(), "pumpActual") == pump);
        REQUIRE(boolean(telemetry.get(), "boilerActual") == boiler);
        REQUIRE(field(telemetry.get(), "boilerRelayId") == nullptr);
        REQUIRE(field(telemetry.get(), "pumpRelayId") == nullptr);
        REQUIRE(field(telemetry.get(), "boilerProtection") == nullptr);
    };
    const auto temperatures = [](double floor, double air) {
        raw_temperature(floor, true, "sens-0/1", false);
        raw_temperature(air, true, "sens-0/2");
    };

    for (unsigned i = 0; i < 65 && !socket_test::relay(0); ++i) {
        step(960'000);
        temperatures(19, 23);
    }
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    for (unsigned i = 0; i < 7; ++i)
        step();
    show_outputs(false, false);
    {
        const auto status = module(ControllerKind::Heating);
        const auto* floor = cJSON_GetArrayItem(field(status.get(), "thermostats"), 0);
        REQUIRE(boolean(floor, "demand") && boolean(floor, "valveActual")
                && !boolean(floor, "ready"));
    }

    const auto before_start = socket_test::events().size();
    for (unsigned i = 0; i < 4; ++i)
        step();
    show_outputs(true, true);
    const auto events = socket_test::events();
    REQUIRE(events.size() == before_start + 2);
    REQUIRE(events[before_start] == "relay:rly-0/3:on");
    REQUIRE(events[before_start + 1] == "relay:rly-0/4:on");

    socket_test::relay_valid(4, false);
    step();
    show_outputs(true, true);
    socket_test::relay_valid(4, true);
    socket_test::physical_relay(4, true);
    step();
    REQUIRE(!socket_test::relay(4));
    show_outputs(true, true);

    REQUIRE(thermostat_config("[" + thermostat_row("air", "rly-0/2", "air") + ","
                              + thermostat_row("floor", "rly-0/1", "floor") + "]")
            == SocketResult::Ok);
    step();
    show_outputs(true, true);

    raw_temperature(19, false, "sens-0/1");
    REQUIRE(demand(1));  // The thermostat still has a cached sample inside its own expiry.
    show_outputs(false, false);
    temperatures(19, 23);
    for (unsigned i = 0; i < 7; ++i)
        step();
    show_outputs(false, false);
    for (unsigned i = 0; i < 4; ++i)
        step();
    show_outputs(true, true);

    socket_test::relay_valid(2, false);
    step();
    REQUIRE(!socket_test::relay(3));
    {
        const auto status = module(ControllerKind::Heating);
        REQUIRE(cJSON_IsNull(field(status.get(), "pumpActual")));
        REQUIRE(!boolean(status.get(), "boilerDemand"));
        REQUIRE(cJSON_IsString(field(status.get(), "error")));
    }
    socket_test::relay_valid(2, true);
    step();
    show_outputs(false, false);
    for (unsigned i = 0; i < 12; ++i)
        step();
    show_outputs(true, true);

    // Both valves stay live past thermostat minimum ON before the floor closes.
    for (unsigned i = 0; i < 610; ++i) {
        if (i % 50 == 0)
            temperatures(19, 19);
        step();
    }
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    temperatures(23, 19);
    REQUIRE(!socket_test::relay(0) && socket_test::relay(1));
    show_outputs(false, true);
    temperatures(23, 23);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    show_outputs(false, false);

    const auto revision = module_revision(ControllerKind::Heating);
    meteo_fake::reset();
    reboot();
    REQUIRE(module_revision(ControllerKind::Heating) == revision);
    show_outputs(false, false);
    REQUIRE(configure_heating("", "[]") == SocketResult::Ok);
    const auto status = module(ControllerKind::Heating);
    REQUIRE(module_revision(ControllerKind::Heating) == revision + 1);
    REQUIRE(cJSON_IsNull(field(status.get(), "pumpActual")));
    {
        const Json telemetry(heating_alarm_status_json(), cJSON_Delete);
        REQUIRE(!boolean(telemetry.get(), "pumpAssigned"));
        REQUIRE(cJSON_IsNull(field(telemetry.get(), "pumpActual")));
        REQUIRE(boolean(telemetry.get(), "boilerAssigned"));
        REQUIRE(!boolean(telemetry.get(), "boilerActual"));
    }
    socket_test::advance(300'000, false);
    const Json stale(heating_alarm_status_json(), cJSON_Delete);
    REQUIRE(boolean(stale.get(), "boilerAssigned"));
    REQUIRE(cJSON_IsNull(field(stale.get(), "boilerActual")));
}

/** @brief Check circulation pump sequencing and delays. */
void heating_pump_delays()
{
    start();
    const auto meteo =
        "[" + meteo_row("floor", "sens-0/1") + "," + meteo_row("air", "sens-0/2") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, meteo) == SocketResult::Ok);
    REQUIRE(thermostat_update("[" + thermostat_row("floor", "rly-0/1", "floor") + ","
                              + thermostat_row("air", "rly-0/2", "air") + "]")
            == SocketResult::Ok);
    const auto configure_delays = [](const std::string& additional) {
        const auto revision = module_revision(ControllerKind::Heating);
        const auto body = parse(
            "{\"baseRevision\":" + std::to_string(revision)
            + R"(,"enabled":true,"boilerRelayId":"rly-0/4","pumpRelayId":"rly-0/3","floorThermostatIds":["floor"],"airThermostatIds":["air"],"valveOpenDelaySeconds":3)"
            + additional + "}");
        std::string error;
        return controller_update(ControllerKind::Heating, body.get(), error);
    };
    REQUIRE(configure_delays(R"(,"pumpOnDelaySeconds":1)") == SocketResult::InvalidInput);
    REQUIRE(configure_delays(R"(,"pumpOnDelaySeconds":0,"pumpOffDelaySeconds":2)")
            == SocketResult::InvalidInput);
    REQUIRE(configure_delays(R"(,"pumpOnDelaySeconds":1,"pumpOffDelaySeconds":2)")
            == SocketResult::Ok);
    REQUIRE(configure_delays("") == SocketResult::Ok);
    const auto settings = module(ControllerKind::Heating);
    REQUIRE(field(settings.get(), "pumpOnDelaySeconds")->valueint == 1);
    REQUIRE(field(settings.get(), "pumpOffDelaySeconds")->valueint == 2);

    const auto drive = [](double floor, double air, unsigned cycles) {
        for (unsigned cycle = 0; cycle < cycles; ++cycle) {
            raw_temperature(floor, true, "sens-0/1", false);
            raw_temperature(air, true, "sens-0/2", false);
            step(60'000);
        }
    };
    const auto waiting = [](std::string_view expected) {
        const auto status = module(ControllerKind::Heating);
        const auto* value = cJSON_GetStringValue(field(status.get(), "pumpDelayState"));
        return value && value == expected;
    };
    for (unsigned cycle = 0; cycle < 650 && !socket_test::relay(0); ++cycle)
        drive(19, 19, 1);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1) && waiting("waiting-on"));
    drive(19, 19, 9);
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(3));
    drive(19, 19, 1);
    REQUIRE(socket_test::relay(2) && socket_test::relay(3));  // One second, not one plus three.
    const auto first = module(ControllerKind::Heating);
    const auto* valves = field(first.get(), "thermostats");
    REQUIRE(boolean(cJSON_GetArrayItem(valves, 0), "ready"));
    REQUIRE(!boolean(cJSON_GetArrayItem(valves, 1), "ready"));

    drive(19, 19, 610);
    drive(23, 19, 1);
    REQUIRE(!socket_test::relay(0) && socket_test::relay(2) && waiting("waiting-off"));
    REQUIRE(socket_test::relay(3));  // The ready radiator can still request heat on its own.
    drive(23, 19, 19);
    REQUIRE(socket_test::relay(2));
    drive(23, 19, 1);
    REQUIRE(!socket_test::relay(2) && socket_test::relay(3));

    REQUIRE(configure_delays(R"(,"pumpOnDelaySeconds":1,"pumpOffDelaySeconds":65)")
            == SocketResult::Ok);
    drive(19, 23, 1210);
    REQUIRE(socket_test::relay(2) && !socket_test::relay(1) && socket_test::relay(3));
    drive(23, 23, 1);
    REQUIRE(!socket_test::relay(0) && socket_test::relay(2) && !socket_test::relay(3));
    REQUIRE(waiting("waiting-off"));
    for (unsigned cycle = 0; cycle < 620 && !socket_test::relay(0); ++cycle)
        drive(19, 23, 1);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(2) && !socket_test::relay(3));
    REQUIRE(waiting("waiting-on"));  // Renewed demand must first re-confirm an open floor path.
    drive(19, 23, 610);
    REQUIRE(socket_test::relay(2) && socket_test::relay(3));
    drive(23, 23, 1);
    REQUIRE(waiting("waiting-off") && socket_test::relay(2) && !socket_test::relay(3));
    raw_temperature(23, false, "sens-0/1");
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(3));
}

/** @brief Check supply and return sensor assignments for monitoring. */
void heating_monitoring_bindings()
{
    start(kKinconyB8BoardProfileId);
    const auto telemetry = [] {
        return Json(heating_alarm_status_json(), cJSON_Delete);
    };
    {
        const auto unassigned = telemetry();
        REQUIRE(cJSON_IsNull(field(unassigned.get(), "supplyTemperatureC")));
        REQUIRE(cJSON_IsNull(field(unassigned.get(), "returnTemperatureC")));
        REQUIRE(cJSON_IsArray(field(unassigned.get(), "floorTemperatures")));
        REQUIRE(cJSON_GetArraySize(field(unassigned.get(), "floorTemperatures")) == 0);
    }
    const auto rom = sensor_rom(1);
    const auto supply = meteo_row("supply", "sens-0/1", "onewire", rom);
    const std::string returnProbe = R"({"id":"return","name":"NTC","portId":"sensA-0/1",
        "sensorType":"ntc10k","address":"","ntc":{"beta":3950,"referenceMv":1260}})";
    const auto modbus = [](const std::string& id, int address, const std::string& model) {
        return "{\"id\":\"" + id + "\",\"name\":\"" + id
               + R"(","portId":"rs485","sensorType":"modbus_rtu","address":"",
                    "modbus":{"address":)"
               + std::to_string(address) + R"(,"channel":1,"function":4,"temperatureRegister":0,
                    "temperatureScale":0.1,"humidityRegister":null,"humidityScale":0.1)"
               + model + "}}";
    };
    const auto meteoRows = "[" + supply + "," + returnProbe + "," + meteo_row("air", "sens-0/2")
                           + "," + modbus("generic", 7, "") + ","
                           + modbus("rs-ntc", 8, R"(,"sensorModel":"ntc10k")") + ","
                           + modbus("fcplcn", 9, R"(,"sensorModel":"fcplcn")") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, meteoRows) == SocketResult::Ok);
    configure();
    REQUIRE(thermostat_config("[" + thermostat_row("floor", "rly-0/6", "air") + ","
                              + thermostat_row("floor-extra", "rly-0/7", "air") + ","
                              + thermostat_row("air", "rly-0/8", "air") + "]")
            == SocketResult::Ok);

    const auto change = [](const std::string& additional,
                           const std::string& floor = R"(["floor","floor-extra"])") {
        const auto revision = module_revision(ControllerKind::Heating);
        const auto body = parse(
            "{\"baseRevision\":" + std::to_string(revision)
            + R"(,"enabled":false,"boilerRelayId":"rly-0/4","pumpRelayId":"","floorThermostatIds":)"
            + floor + R"(,"airThermostatIds":["air"],"valveOpenDelaySeconds":180)" + additional
            + "}");
        std::string error;
        return controller_update(ControllerKind::Heating, body.get(), error);
    };
    REQUIRE(change(R"(,"supplyMeteoId":"another-plc/supply")") == SocketResult::InvalidInput);
    REQUIRE(change(R"(,"supplyMeteoId":"missing")") == SocketResult::Conflict);
    REQUIRE(change(R"(,"supplyMeteoId":"air")") == SocketResult::Conflict);
    REQUIRE(change(R"(,"returnMeteoId":"generic")") == SocketResult::Conflict);
    REQUIRE(change(R"(,"returnMeteoId":"fcplcn")") == SocketResult::Conflict);
    REQUIRE(change(R"(,"pumpReturnMeteoId":"air")") == SocketResult::Conflict);
    REQUIRE(change(R"(,"floorProbes":[{"thermostatId":"air","meteoId":"supply"}])")
            == SocketResult::InvalidInput);
    REQUIRE(change(R"(,"floorProbes":[{"thermostatId":"floor","meteoId":"air"}])")
            == SocketResult::Conflict);
    REQUIRE(change(R"(,"floorProbes":[{"thermostatId":"floor","meteoId":"missing"}])")
            == SocketResult::Conflict);
    REQUIRE(change(R"(,"floorProbes":[{"thermostatId":"floor","meteoId":"another-plc/supply"}])")
            == SocketResult::InvalidInput);
    REQUIRE(
        change(
            R"(,"floorProbes":[{"thermostatId":"floor","meteoId":"return"},{"thermostatId":"floor","meteoId":"supply"}])")
        == SocketResult::InvalidInput);
    REQUIRE(change(R"(,"restartRelayId":"rly-0/4")") == SocketResult::InvalidInput);
    REQUIRE(change(R"(,"restartRelayId":"rly-0/1")") == SocketResult::Conflict);
    std::string error;
    REQUIRE(controllers_set_relay("rly-0/5", true, error) == SocketResult::Ok);
    REQUIRE(socket_test::relay(4));
    const auto writes_before_assignment = socket_test::events().size();
    REQUIRE(
        change(
            R"(,"supplyMeteoId":"supply","returnMeteoId":"return","restartRelayId":"rly-0/5","pumpSupplyMeteoId":"return","pumpReturnMeteoId":"supply","floorProbes":[{"thermostatId":"floor","meteoId":"supply"}])")
        == SocketResult::Ok);
    REQUIRE(!socket_test::relay(4));
    REQUIRE(socket_test::recovery_policy(4) == HardwareRelayRecovery::Controller);
    REQUIRE(controllers_set_relay("rly-0/5", true, error) == SocketResult::Conflict);
    REQUIRE(update(R"([{"id":"socket-1","name":"Кухня","relayId":"rly-0/5","inputId":""}])")
            == SocketResult::Conflict);

    const auto old_revision = module_revision(ControllerKind::Heating);
    REQUIRE(change("") == SocketResult::Ok);
    REQUIRE(module_revision(ControllerKind::Heating) == old_revision);
    const auto readSupply = [&](bool available) {
        socket_test::advance(20'000);
        const auto now = esp_timer_get_time() / 1000;
        MeteoPortReading bus;
        bus.available = true;
        bus.lastSuccessMs = now;
        bus.devices = {{rom, available, 47.5, now, available ? "" : "CRC fault"}};
        meteo_fake::reading("sens-0/1", bus);
    };
    raw_temperature(22, true, "sens-0/2");
    readSupply(true);
    analog_fake::reading("sensA-0/1", {1.26F, esp_timer_get_time()});
    auto reading = module(ControllerKind::Heating);
    REQUIRE(!boolean(reading.get(), "enabled"));
    REQUIRE(field(reading.get(), "supplyTemperatureC")->valuedouble == 47.5);
    REQUIRE(std::abs(cJSON_GetNumberValue(field(reading.get(), "returnTemperatureC")) - 25.0)
            < 0.001);
    REQUIRE(std::abs(cJSON_GetNumberValue(field(reading.get(), "pumpSupplyTemperatureC")) - 25.0)
            < 0.001);
    REQUIRE(cJSON_GetNumberValue(field(reading.get(), "pumpReturnTemperatureC")) == 47.5);
    {
        const auto fresh = telemetry();
        REQUIRE(!boolean(fresh.get(), "enabled"));
        REQUIRE(cJSON_GetNumberValue(field(fresh.get(), "supplyTemperatureC")) == 47.5);
        REQUIRE(std::abs(cJSON_GetNumberValue(field(fresh.get(), "returnTemperatureC")) - 25.0)
                < 0.001);
        REQUIRE(field(fresh.get(), "supplyMeteoId") == nullptr);
        REQUIRE(field(fresh.get(), "returnMeteoId") == nullptr);
        REQUIRE(std::abs(cJSON_GetNumberValue(field(fresh.get(), "pumpSupplyTemperatureC")) - 25.0)
                < 0.001);
        REQUIRE(cJSON_GetNumberValue(field(fresh.get(), "pumpReturnTemperatureC")) == 47.5);
        REQUIRE(field(fresh.get(), "floorProbes") == nullptr);
        const auto* floors = field(fresh.get(), "floorTemperatures");
        REQUIRE(cJSON_GetArraySize(floors) == 2);
        const auto* floor = cJSON_GetArrayItem(floors, 0);
        REQUIRE(std::string_view(cJSON_GetStringValue(field(floor, "id"))) == "floor");
        REQUIRE(std::string_view(cJSON_GetStringValue(field(floor, "name"))) == "floor");
        REQUIRE(cJSON_GetNumberValue(field(floor, "temperatureC")) == 47.5);
        REQUIRE(cJSON_IsNull(field(cJSON_GetArrayItem(floors, 1), "temperatureC")));
    }
    readSupply(false);
    reading = module(ControllerKind::Heating);
    REQUIRE(cJSON_IsNull(field(reading.get(), "supplyTemperatureC")));
    REQUIRE(cJSON_IsNull(field(telemetry().get(), "supplyTemperatureC")));
    REQUIRE(cJSON_IsNull(field(cJSON_GetArrayItem(field(telemetry().get(), "floorTemperatures"), 0),
                               "temperatureC")));

    REQUIRE(change(R"(,"returnMeteoId":"rs-ntc")") == SocketResult::Ok);
    socket_test::advance(20'000);
    modbus_meteo_fake::reading("rs-ntc",
                               {true, 35.25, std::nullopt, esp_timer_get_time() / 1000, ""});
    reading = module(ControllerKind::Heating);
    REQUIRE(cJSON_GetNumberValue(field(reading.get(), "returnTemperatureC")) == 35.25);
    REQUIRE(cJSON_GetNumberValue(field(telemetry().get(), "returnTemperatureC")) == 35.25);
    socket_test::advance(120'000'000, false);
    REQUIRE(cJSON_IsNull(field(telemetry().get(), "returnTemperatureC")));

    // Replacing a configured probe with a DHT22 retains its ID without reporting new air readings.
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("supply", "sens-0/1") + "]")
            == SocketResult::Ok);
    raw_temperature(47.5);
    reading = module(ControllerKind::Heating);
    REQUIRE(cJSON_IsNull(field(reading.get(), "supplyTemperatureC")));
    REQUIRE(cJSON_IsNull(field(reading.get(), "returnTemperatureC")));
    REQUIRE(cJSON_IsNull(field(telemetry().get(), "supplyTemperatureC")));
    REQUIRE(std::string_view(field(reading.get(), "supplyMeteoId")->valuestring) == "supply");
    REQUIRE(cJSON_GetArraySize(field(reading.get(), "floorProbes")) == 1);
    REQUIRE(change(R"(,"supplyMeteoId":"supply")") == SocketResult::Ok);

    reboot();
    REQUIRE(!socket_test::relay(4));
    REQUIRE(controllers_set_relay("rly-0/5", true, error) == SocketResult::Conflict);
    reading = module(ControllerKind::Heating);
    REQUIRE(std::string_view(field(reading.get(), "supplyMeteoId")->valuestring) == "supply");
    const auto writes = socket_test::events();
    REQUIRE(std::find(writes.begin() + writes_before_assignment, writes.end(), "relay:rly-0/5:on")
            == writes.end());
    const auto* binding = cJSON_GetArrayItem(field(reading.get(), "floorProbes"), 0);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(binding, "meteoId"))) == "supply");
    REQUIRE(change("", R"(["floor-extra"])") == SocketResult::Ok);
    reading = module(ControllerKind::Heating);
    REQUIRE(cJSON_GetArraySize(field(reading.get(), "floorProbes")) == 0);
    REQUIRE(change(R"(,"supplyMeteoId":"","returnMeteoId":"","restartRelayId":"","floorProbes":[])")
            == SocketResult::Ok);
    REQUIRE(socket_test::recovery_policy(4) == HardwareRelayRecovery::Buffered);
}

/** @brief Check the boiler interlock under simulated fault conditions. */
void heating_boiler_protection()
{
    start();
    const auto rom = sensor_rom(47);
    REQUIRE(module_update(ControllerKind::Meteo,
                          "[" + meteo_row("room") + ","
                              + meteo_row("supply", "sens-0/2", "onewire", rom) + "]")
            == SocketResult::Ok);
    REQUIRE(thermostat_update("[" + thermostat_row("air", "rly-0/1", "room") + "]")
            == SocketResult::Ok);
    const auto configure_guard = [](std::string guard, std::string source = "supply") {
        const auto revision = module_revision(ControllerKind::Heating);
        auto body = parse(
            "{\"baseRevision\":" + std::to_string(revision)
            + R"(,"enabled":true,"boilerRelayId":"rly-0/4","pumpRelayId":"","restartRelayId":"rly-0/5","floorThermostatIds":[],"airThermostatIds":["air"],"valveOpenDelaySeconds":1,"supplyMeteoId":")"
            + source + "\"" + guard + "}");
        std::string error;
        return controller_update(ControllerKind::Heating, body.get(), error);
    };
    const std::string guard =
        R"(,"boilerProtection":{"targetC":60,"deltaC":10,"delaySeconds":10,"restartOffSeconds":1,"restart":true,"notify":true})";
    REQUIRE(configure_guard(guard, "") == SocketResult::InvalidInput);
    REQUIRE(configure_guard(guard, "room") == SocketResult::Conflict);
    REQUIRE(
        configure_guard(
            R"(,"boilerProtection":{"targetC":60,"deltaC":10,"delaySeconds":10.5,"restartOffSeconds":1,"restart":true,"notify":true})")
        == SocketResult::InvalidInput);
    REQUIRE(configure_guard(guard) == SocketResult::Ok);
    REQUIRE(configure_guard("") == SocketResult::Ok);  // An older editor preserves protection.
    const auto drive = [&](double temperature, unsigned cycles, bool available = true) {
        for (unsigned index = 0; index < cycles; ++index) {
            socket_test::advance(100'000);
            const auto now = esp_timer_get_time() / 1000;
            MeteoPortReading room;
            room.available = true;
            room.lastSuccessMs = now;
            room.temperatureC = 19;
            meteo_fake::reading("sens-0/1", room);
            MeteoPortReading supply;
            supply.available = true;
            supply.lastSuccessMs = now;
            supply.devices = {{rom, available, temperature, now, available ? "" : "CRC fault"}};
            meteo_fake::reading("sens-0/2", supply);
            socket_controller_test_step();
        }
    };
    const auto status_is = [](const char* key, std::string_view expected) {
        const auto status = module(ControllerKind::Heating);
        const auto* value = cJSON_GetStringValue(field(status.get(), key));
        return value && value == expected;
    };
    const auto alarm = [] {
        Json status(heating_alarm_status_json(), cJSON_Delete);
        REQUIRE(boolean(status.get(), "notify"));
        return boolean(status.get(), "alarm");
    };
    const auto cuts = [] {
        const auto events = socket_test::events();
        return std::count(events.begin(), events.end(), "relay:rly-0/5:on");
    };

    drive(50, 120);
    REQUIRE(status_is("boilerProtectionState", "idle") && !alarm() && cuts() == 0);
    drive(61, 550);
    REQUIRE(socket_test::relay(3) && status_is("boilerProtectionState", "normal"));
    drive(50, 80);
    REQUIRE(status_is("boilerProtectionState", "waiting") && !alarm());
    drive(0, 1, false);
    REQUIRE(status_is("boilerProtectionState", "sensor-unavailable") && !alarm());
    drive(50, 100);
    REQUIRE(!alarm() && cuts() == 0);
    drive(50, 1);
    REQUIRE(alarm() && status_is("boilerProtectionRestartState", "pulsing"));
    REQUIRE(!socket_test::relay(3) && socket_test::relay(4) && cuts() == 1);
    socket_test::advance(1'000'000);  // GPIO safety expires without another Heating cycle.
    REQUIRE(!socket_test::relay(4));
    reboot();
    REQUIRE(alarm() && status_is("boilerProtectionRestartState", "attempted"));
    drive(50, 730);
    REQUIRE(alarm() && socket_test::relay(3) && !socket_test::relay(4) && cuts() == 1);
    drive(0, 1, false);
    REQUIRE(alarm());
    drive(59, 1);
    REQUIRE(alarm());
    const auto commits_before_clear = socket_test::nvs_commits();
    socket_test::fail_commit();
    drive(60, 1);
    REQUIRE(!alarm() && status_is("boilerProtectionRestartState", "unavailable"));
    drive(60, 9);
    REQUIRE(socket_test::nvs_commits() == commits_before_clear);
    drive(0, 1, false);  // Once warm recovery is confirmed, the pending write can be retried.
    REQUIRE(socket_test::nvs_commits() == commits_before_clear + 1);
    REQUIRE(!alarm() && status_is("boilerProtectionRestartState", "idle"));

    drive(50, 100);
    socket_test::fail_commit();
    drive(50, 1);
    REQUIRE(alarm() && status_is("boilerProtectionRestartState", "unavailable"));
    drive(50, 30);
    REQUIRE(cuts() == 1 && !socket_test::relay(4));

    drive(60, 1);  // Clear the earlier incident after the injected one-off NVS failure.
    const std::string power_rows =
        R"([{"id":"grid","name":"Ввод","phaseCount":3,"inputIds":["in-0/2","in-0/3","in-0/4"],"notify":true}])";
    REQUIRE(module_update(ControllerKind::Power, power_rows) == SocketResult::Ok);
    auto with_power = [&](std::string_view id) {
        return guard.substr(0, guard.size() - 1) + ",\"powerLineId\":\"" + std::string(id) + "\"}";
    };
    REQUIRE(configure_guard(with_power("missing")) == SocketResult::Conflict);
    REQUIRE(configure_guard(with_power("grid")) == SocketResult::Ok);
    REQUIRE(configure_guard(guard) == SocketResult::Ok);  // Legacy nested body keeps the binding.
    const auto set_phase = [](unsigned index, bool present, bool known = true) {
        const auto level = board_profile_active().inputs[index].activeHigh;
        socket_test::input(index, present ? level : !level, known);
    };
    set_phase(1, false);
    set_phase(2, true);
    set_phase(3, true);
    drive(50, 130);
    REQUIRE(socket_test::relay(3) && status_is("boilerProtectionState", "power-off"));
    REQUIRE(!alarm() && cuts() == 1);
    set_phase(1, false, false);
    drive(50, 1);
    REQUIRE(status_is("boilerProtectionState", "power-unavailable") && !alarm());
    set_phase(1, true);
    drive(50, 90);
    REQUIRE(status_is("boilerProtectionState", "waiting"));
    set_phase(2, false);
    drive(50, 1);
    REQUIRE(status_is("boilerProtectionState", "power-off"));
    set_phase(2, true);
    drive(50, 100);
    REQUIRE(!alarm() && cuts() == 1);
    drive(50, 1);
    REQUIRE(alarm() && cuts() == 2 && socket_test::relay(4));
    set_phase(1, false);  // A downstream line naturally loses power during the cut.
    drive(50, 5);
    REQUIRE(status_is("boilerProtectionState", "power-off"));
    REQUIRE(status_is("boilerProtectionRestartState", "pulsing") && socket_test::relay(4));
    drive(50, 5);
    REQUIRE(!socket_test::relay(4) && cuts() == 2);
    drive(60, 10);
    REQUIRE(alarm() && status_is("boilerProtectionState", "power-off"));
    REQUIRE(module_update(ControllerKind::Power, "[]") == SocketResult::Ok);
    drive(60, 10);
    REQUIRE(alarm() && status_is("boilerProtectionState", "power-unavailable"));
    REQUIRE(configure_guard(guard) == SocketResult::Ok);
    reboot();
    REQUIRE(alarm() && status_is("boilerProtectionState", "power-unavailable"));
    const auto saved = module(ControllerKind::Heating);
    const auto* binding = field(field(saved.get(), "boilerProtection"), "powerLineId");
    REQUIRE(std::string_view(cJSON_GetStringValue(binding)) == "grid");
    REQUIRE(module_update(ControllerKind::Power, power_rows) == SocketResult::Ok);
    set_phase(1, true);
    set_phase(2, true);
    set_phase(3, true);
    drive(60, 1);
    REQUIRE(!alarm() && cuts() == 2);

    const std::string remote_plc = "fcplcn-0123456789abcdef0123456789abcdef";
    const std::string qualified = remote_plc + "/grid";
    const auto request_power = [](std::string_view expected) {
        Json request(boiler_power_request("boot-guard", esp_timer_get_time()), cJSON_Delete);
        REQUIRE(request);
        const auto* sources = field(request.get(), "sources");
        REQUIRE(cJSON_GetArraySize(sources) == (expected.empty() ? 0 : 1));
        if (!expected.empty())
            REQUIRE(cJSON_GetStringValue(cJSON_GetArrayItem(sources, 0)) == expected);
        return static_cast<unsigned>(cJSON_GetNumberValue(field(request.get(), "sequence")));
    };
    const auto reply_power = [&](unsigned sequence,
                                 std::string_view power,
                                 unsigned duration,
                                 bool retained = false,
                                 std::string_view own_id = "fcplcn-own") {
        const auto packet =
            R"({"bootId":"boot-guard","sequence":)" + std::to_string(sequence) + R"(,"source":")"
            + remote_plc + R"(","sourceName":"Котельная","id":"grid","name":"Ввод","power":)"
            + std::string(power) + R"(,"validForMs":)" + std::to_string(duration) + "}";
        return boiler_power_receive(packet, retained, own_id, "boot-guard", esp_timer_get_time());
    };
    drive(61, 650);  // Re-establish the thermostat's confirmed demand after the previous reboot.
    REQUIRE(socket_test::relay(3));
    boiler_power_connection(true);
    const auto discover = request_power("");
    REQUIRE(configure_guard(with_power(qualified)) == SocketResult::Conflict);
    REQUIRE(!reply_power(discover, "true", 3000, true));
    REQUIRE(!reply_power(discover, "true", 3000, false, remote_plc));
    REQUIRE(!reply_power(discover, "true", 3001));
    REQUIRE(reply_power(discover, "null", 0));
    REQUIRE(!reply_power(discover, "true", 3000));
    const auto editor = module(ControllerKind::Heating);
    const auto* catalogue = field(editor.get(), "remotePowerLines");
    REQUIRE(cJSON_GetArraySize(catalogue) == 1);
    REQUIRE(cJSON_GetStringValue(field(cJSON_GetArrayItem(catalogue, 0), "id")) == qualified);
    Json compact(controller_status_json(ControllerKind::Heating, false), cJSON_Delete);
    REQUIRE(!field(compact.get(), "remotePowerLines"));
    REQUIRE(configure_guard(with_power(qualified)) == SocketResult::Ok);
    REQUIRE(status_is("boilerProtectionState", "power-unavailable"));
    REQUIRE(reply_power(request_power(qualified), "false", 3000));
    drive(50, 10);
    REQUIRE(status_is("boilerProtectionState", "power-off") && !alarm());
    const auto late = request_power(qualified);
    drive(50, 5);
    REQUIRE(reply_power(late, "true", 400));  // Metadata is accepted after the power grant expires.
    REQUIRE(status_is("boilerProtectionState", "power-unavailable"));
    REQUIRE(socket_test::relay(3));
    for (unsigned sample = 0; sample < 100; ++sample) {
        if (sample % 10 == 0)
            REQUIRE(reply_power(request_power(qualified), "true", 3000));
        drive(50, 1);
    }
    REQUIRE(!alarm() && cuts() == 2);
    drive(50, 1);
    REQUIRE(alarm() && cuts() == 3 && socket_test::relay(4));
    const auto before_disconnect = request_power(qualified);
    boiler_power_connection(false);
    REQUIRE(!reply_power(before_disconnect, "true", 3000));
    drive(50, 5);
    REQUIRE(status_is("boilerProtectionState", "power-unavailable") && socket_test::relay(4));
    drive(50, 5);
    REQUIRE(!socket_test::relay(4) && cuts() == 3);
    drive(60, 1);
    REQUIRE(alarm());
    reboot();
    const auto restored = module(ControllerKind::Heating);
    REQUIRE(cJSON_GetStringValue(field(field(restored.get(), "boilerProtection"), "powerLineId"))
            == qualified);
    REQUIRE(alarm() && status_is("boilerProtectionState", "power-unavailable"));
}

/** @brief Check reporting of phase presence and loss. */
void power_monitoring()
{
    start(kFcplc080806BoardProfileId);  // Closed contacts are explicitly active HIGH on this board.
    const auto kind = ControllerKind::Power;
    auto status = module(kind);
    REQUIRE(boolean(status.get(), "supported") && !boolean(status.get(), "enabled"));
    configure(with_input);
    REQUIRE(module_update(
                kind,
                R"([{"id":"bad","name":"Bad","phaseCount":1,"inputIds":["in-0/1"],"notify":true}])")
            == SocketResult::Conflict);
    REQUIRE(module_update(
                kind,
                R"([{"id":"bad","name":"Bad","phaseCount":3,"inputIds":["in-0/2"],"notify":true}])")
            == SocketResult::InvalidInput);
    REQUIRE(
        module_update(
            kind,
            R"([{"id":"bad","name":"Bad","phaseCount":3,"inputIds":["in-0/2","in-0/2","in-0/3"],"notify":true}])")
        == SocketResult::InvalidInput);
    const std::string rows =
        R"([{"id":"grid","name":"Ввод","phaseCount":3,"inputIds":["in-0/2","in-0/3","in-0/4"],"notify":true},
            {"id":"backup","name":"Резерв","phaseCount":1,"inputIds":["in-0/5"],"notify":false}])";
    const auto relay_events = [] {
        auto events = socket_test::events();
        events.erase(std::remove_if(events.begin(),
                                    events.end(),
                                    [](const auto& event) {
                                        return event.compare(0, 6, "relay:") != 0;
                                    }),
                     events.end());
        return events;
    };
    const auto before = relay_events();
    REQUIRE(module_update(kind, rows) == SocketResult::Ok);
    REQUIRE(update(R"([{"id":"socket-1","name":"Кухня","relayId":"rly-0/1","inputId":"in-0/3"}])")
            == SocketResult::Conflict);
    auto phase = [](const cJSON* row, const char* field_name, int index) {
        return cJSON_GetArrayItem(field(row, field_name), index);
    };
    auto advance = [](unsigned samples) {
        for (unsigned sample = 0; sample < samples; ++sample)
            step();
    };
    for (unsigned input = 1; input < 5; ++input)
        socket_test::input(input, true);
    step();
    status = module(kind);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(status.get()), "status")))
            == "online");
    REQUIRE(cJSON_IsTrue(phase(item(status.get()), "phasePresent", 0)));
    REQUIRE(cJSON_IsTrue(phase(item(status.get(), 1), "phasePresent", 0)));
    REQUIRE(cJSON_GetArraySize(field(field(status.get(), "ports"), "inputs")) == 8);
    Json power_source(boiler_power_source("boot-source"), cJSON_Delete);
    REQUIRE(boolean(item(power_source.get()), "power"));
    REQUIRE(cJSON_GetNumberValue(field(item(power_source.get()), "validForMs")) == 3000);

    socket_test::input(2, false);
    advance(29);
    socket_test::input(3, false);
    step();
    status = module(kind);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(status.get()), "status")))
            == "outage");
    REQUIRE(cJSON_IsFalse(phase(item(status.get()), "phasePresent", 1)));
    REQUIRE(cJSON_IsFalse(phase(item(status.get()), "phaseAlarms", 1)));
    power_source.reset(boiler_power_source("boot-source"));
    REQUIRE(cJSON_IsFalse(field(item(power_source.get()), "power")));
    REQUIRE(cJSON_GetNumberValue(field(item(power_source.get()), "validForMs")) > 0);
    step();
    status.reset(controller_status_json(kind, false));
    REQUIRE(!field(status.get(), "ports"));
    REQUIRE(cJSON_IsTrue(phase(item(status.get()), "phaseAlarms", 1)));
    REQUIRE(cJSON_IsFalse(phase(item(status.get()), "phaseAlarms", 2)));

    socket_test::input(2, false, false);
    step();
    status = module(kind);
    REQUIRE(cJSON_IsNull(phase(item(status.get()), "phasePresent", 1)));
    REQUIRE(cJSON_IsNull(phase(item(status.get()), "phaseAlarms", 1)));
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(status.get()), "status")))
            == "outage");
    socket_test::input(3, true);
    step();
    status = module(kind);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(status.get()), "status")))
            == "unknown");

    socket_test::input(2, false);
    advance(20);
    step(500'000);  // Fresh again, but the missing sampling interval breaks continuity.
    advance(11);
    status = module(kind);
    REQUIRE(cJSON_IsFalse(phase(item(status.get()), "phaseAlarms", 1)));
    step(300'000, false);
    status = module(kind);
    REQUIRE(cJSON_IsNull(phase(item(status.get()), "phaseAlarms", 1)));
    REQUIRE(module_update(kind, rows, false) == SocketResult::Ok);
    status = module(kind);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(status.get()), "status")))
            == "disabled");
    REQUIRE(cJSON_IsNull(phase(item(status.get()), "phasePresent", 1)));
    REQUIRE(relay_events() == before);
    reboot();
    status = module(kind);
    REQUIRE(!boolean(status.get(), "enabled") && boolean(item(status.get()), "notify"));
    REQUIRE(cJSON_GetArraySize(field(item(status.get()), "inputIds")) == 3);
}

/**
 * @brief Verify hidden contact changes after a confirmed press, for either board polarity.
 * @param pressed Electrical input level while the contact is pressed.
 */
void button_between_steps(bool pressed)
{
    const bool previous = state();
    const auto excursion = [](bool level) {
        socket_test::input(0, !level);
        socket_test::advance(20'000, true);  // Driver samples while the controller is busy.
        socket_test::input(0, level);
        step(20'000);
    };
    step(320'000);  // Held beyond lockout.
    socket_test::input(0, !pressed);
    step(20'000);
    step(50'000);
    socket_test::input(0, pressed);
    step(20'000);
    step(20'000);
    excursion(pressed);
    REQUIRE(state() == previous && socket_test::relay(0) == previous);
    step(20'000);
    REQUIRE(state() == previous);
    step(20'000);
    REQUIRE(state() != previous);  // The first sample after the excursion counted.

    step(320'000);
    socket_test::input(0, !pressed);
    step(20'000);
    step(20'000);
    excursion(!pressed);  // Two release intervals shorter than 50 ms cannot rearm.
    socket_test::input(0, pressed);
    for (unsigned i = 0; i < 4; ++i)
        step(20'000);
    REQUIRE(state() != previous);
    reboot(!pressed);
    REQUIRE(state() != previous && socket_test::relay(0) != previous);
}

/** @brief Check confirmation of a local button operation. */
void button_confirmation()
{
    start();
    configure(with_input);
    socket_test::input(0, false);
    step(20'000);
    REQUIRE(!state());
    socket_controller_test_step();
    socket_controller_test_step();
    REQUIRE(!state());  // Re-reading one cached I/O sample cannot confirm a press.
    step(20'000);
    REQUIRE(!state());
    socket_test::input(0, true);
    step(20'000);
    socket_test::input(0, false);
    step(20'000);
    step(20'000);
    REQUIRE(!state());  // A HIGH interruption resets the consecutive LOW count.
    step(20'000);
    REQUIRE(state());
    for (unsigned i = 0; i < 30; ++i)
        step(20'000);
    REQUIRE(state());  // Held LOW triggers once.
    button_between_steps(false);
}

/** @brief Check restoration of controller state from FRAM. */
void fram_states()
{
    start();
    configure();
    REQUIRE(module_update(ControllerKind::Lights, light) == SocketResult::Ok);
    step();
    const auto flash_writes = socket_test::nvs_commits();
    const auto fram_writes = socket_test::fram_commits();
    const auto sockets_revision = revision();
    const auto lights_revision = module_revision(ControllerKind::Lights);
    for (unsigned i = 0; i < 20; ++i) {
        REQUIRE(command(i % 2 == 0) == SocketResult::Ok);
        REQUIRE(module_command(ControllerKind::Lights, i % 2 == 0) == SocketResult::Ok);
    }
    REQUIRE(socket_test::nvs_commits() == flash_writes);
    REQUIRE(socket_test::fram_commits() == fram_writes + 40);
    REQUIRE(revision() == sockets_revision
            && module_revision(ControllerKind::Lights) == lights_revision);
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    reboot();
    REQUIRE(state() && module_state(ControllerKind::Lights));
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(socket_test::nvs_commits() == flash_writes);
}

/** @brief Check output initialization when persistent state is unavailable. */
void fram_safe_boot()
{
    for (unsigned fault = 0; fault < 3; ++fault) {
        socket_controller_test_reset();
        start();
        configure();
        REQUIRE(command(true) == SocketResult::Ok);
        const auto flash_writes = socket_test::nvs_commits();
        if (fault == 0)
            socket_test::set_fram_present(false);
        else if (fault == 1)
            socket_test::corrupt_fram();
        else
            socket_test::erase_fram();
        reboot();
        REQUIRE(!socket_test::relay(0));
        REQUIRE(socket_test::nvs_commits() == flash_writes);
        if (fault == 0) {
            REQUIRE(command(true) == SocketResult::StorageError);
            REQUIRE(!socket_test::relay(0));
            REQUIRE(command(false) == SocketResult::StorageError);
            REQUIRE(!socket_test::relay(0));
            socket_test::set_fram_present(true);
        }
        const auto fram_writes = socket_test::fram_commits();
        REQUIRE(command(false) == SocketResult::Ok);
        REQUIRE(socket_test::fram_commits() > fram_writes);
        auto recovered = status();
        REQUIRE(std::string(field(item(recovered.get()), "error")->valuestring).empty());
        reboot();
        REQUIRE(!state() && !socket_test::relay(0));
        REQUIRE(socket_test::nvs_commits() == flash_writes);
    }
}

/** @brief Check consistency between configuration and saved FRAM state. */
void fram_config_transaction()
{
    start();
    configure();
    REQUIRE(command(true) == SocketResult::Ok);
    const auto base = revision();
    for (unsigned i = 0; i < 3; ++i) {
        socket_test::fail_commit();
        REQUIRE(update(one, false) == SocketResult::StorageError);
        REQUIRE(revision() == base && state() && socket_test::relay(0));
    }
    reboot();
    REQUIRE(state() && socket_test::relay(0) && revision() == base);
    socket_test::fail_fram_commit();
    const auto flash_writes = socket_test::nvs_commits();
    REQUIRE(update(one, false) == SocketResult::StorageError);
    REQUIRE(socket_test::nvs_commits() == flash_writes);
    reboot();
    REQUIRE(state() && socket_test::relay(0));
}

/** @brief Check restoration of individual thermostat enable flags. */
void fram_thermostat_flags()
{
    thermostat_start();
    REQUIRE(thermostat_config() == SocketResult::Ok);
    const auto flash_writes = socket_test::nvs_commits();
    const auto fram_writes = socket_test::fram_commits();
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    REQUIRE(thermostat_flag());
    REQUIRE(thermostat_switch(false) == SocketResult::Ok);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    REQUIRE(socket_test::nvs_commits() == flash_writes);
    REQUIRE(socket_test::fram_commits() == fram_writes + 3);
    reboot();
    REQUIRE(thermostat_flag() && !demand() && !socket_test::relay(0));
    REQUIRE(socket_test::nvs_commits() == flash_writes);
}

/**
 * @brief Check encoding of compact runtime state records.
 * @param boardId Hardware profile identifier.
 */
void packed_states(const char* boardId)
{
    start(boardId);
    const auto& board = board_profile_active();
    std::string items = "[";
    for (std::size_t row = 0; row < board.relayCount; ++row) {
        if (row != 0)
            items += ',';
        items += "{\"id\":\"socket-" + std::to_string(row) + "\",\"name\":\"Socket "
                 + std::to_string(row) + "\",\"relayId\":\"" + board.relays[row].name + "\"}";
    }
    configure(items + ']');
    for (std::size_t row = 0; row < board.relayCount; ++row)
        if (row % 3 != 1)
            REQUIRE(command(true, "socket-" + std::to_string(row)) == SocketResult::Ok);
    reboot();
    for (std::size_t row = 0; row < board.relayCount; ++row) {
        REQUIRE(state(row) == (row % 3 != 1));
        REQUIRE(socket_test::relay(row) == (row % 3 != 1));
    }
    Json storage(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(storage && boolean(storage.get(), "valid"));
    REQUIRE(field(storage.get(), "payloadBytes")->valuedouble == 9 + (board.relayCount + 7) / 8);
    const auto capacity = board.stateMemory->capacityBytes;
    REQUIRE(field(storage.get(), "reservedBytes")->valuedouble
            == (capacity < 512 ? capacity : 512));
}

/** @brief Check diagnostics exposed for state-memory faults. */
void fram_diagnostics()
{
    start();
    const auto probe = [] {
        Json result(controllers_probe_state_storage_json(), cJSON_Delete);
        REQUIRE(result);
        return result;
    };
    const auto number = [](const cJSON* root, const char* name) {
        const auto* value = field(root, name);
        REQUIRE(cJSON_IsNumber(value));
        return value->valuedouble;
    };
    auto empty = probe();
    REQUIRE(boolean(empty.get(), "available") && boolean(empty.get(), "valid"));
    REQUIRE(number(empty.get(), "payloadBytes") == 9);
    configure();
    REQUIRE(module_update(ControllerKind::Lights, light) == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]")
            == SocketResult::Ok);
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/3") + "]") == SocketResult::Ok);
    step();
    REQUIRE(command(true) == SocketResult::Ok);
    REQUIRE(module_command(ControllerKind::Lights, true) == SocketResult::Ok);
    REQUIRE(thermostat_switch(true) == SocketResult::Ok);
    const auto flash_writes = socket_test::nvs_commits();
    const auto fram_writes = socket_test::fram_commits();
    const auto events = socket_test::events();
    std::vector<bool> levels;
    for (unsigned i = 0; i < 16; ++i)
        levels.push_back(socket_test::relay(i));
    const auto unchanged = [&] {
        REQUIRE(state() && module_state(ControllerKind::Lights) && thermostat_flag());
        REQUIRE(socket_test::nvs_commits() == flash_writes);
        REQUIRE(socket_test::fram_commits() == fram_writes);
        REQUIRE(socket_test::events() == events);
        for (unsigned i = 0; i < levels.size(); ++i)
            REQUIRE(socket_test::relay(i) == levels[i]);
    };
    auto healthy = probe();
    REQUIRE(boolean(healthy.get(), "available") && boolean(healthy.get(), "valid"));
    REQUIRE(number(healthy.get(), "capacityBytes") == 8192);
    REQUIRE(number(healthy.get(), "reservedBytes") == 512);
    REQUIRE(number(healthy.get(), "usedBytes") == 512);
    REQUIRE(number(healthy.get(), "freeBytes") == 7680);
    REQUIRE(number(healthy.get(), "payloadBytes") == 12);  // Three flags plus security state.
    REQUIRE(number(healthy.get(), "address") == 0x50);
    REQUIRE(std::string(cJSON_GetStringValue(field(healthy.get(), "model"))) == "FM24CL64B-GTR");
    REQUIRE(std::string(cJSON_GetStringValue(field(healthy.get(), "busId"))) == "io-expanders");
    unchanged();
    socket_test::set_fram_present(false);
    auto missing = probe();
    REQUIRE(!boolean(missing.get(), "available") && !boolean(missing.get(), "valid"));
    REQUIRE(number(missing.get(), "payloadBytes") == 0);
    unchanged();
    socket_test::set_fram_present(true);
    auto recovered = probe();
    REQUIRE(boolean(recovered.get(), "available") && boolean(recovered.get(), "valid"));
    REQUIRE(number(recovered.get(), "payloadBytes") == 12);
    REQUIRE(std::string(cJSON_GetStringValue(field(recovered.get(), "error"))).empty());
    unchanged();
    socket_test::corrupt_fram();
    auto corrupt = probe();
    REQUIRE(boolean(corrupt.get(), "available") && !boolean(corrupt.get(), "valid"));
    REQUIRE(number(corrupt.get(), "payloadBytes") == 0);
    unchanged();
    socket_test::erase_fram();
    auto blank = probe();
    REQUIRE(boolean(blank.get(), "available") && !boolean(blank.get(), "valid"));
    REQUIRE(number(blank.get(), "payloadBytes") == 0);
    unchanged();
}

#include "security_checks.inc"
#include "legacy_checks.inc"

const std::string tank_two =
    R"([{"id":"tank","name":"Бак","pumpRelayId":"rly-0/1","valveRelayId":"rly-0/2","levelInputs":["in-0/1","in-0/2"],"fillLevel":2}])";
const std::string tank_three =
    R"([{"id":"tank","name":"Бак","pumpRelayId":"rly-0/1","valveRelayId":"rly-0/2","levelInputs":["in-0/1","in-0/2","in-0/3"],"fillLevel":3}])";

/** @brief Advance the simulated level inputs through their debounce period. */
void tank_settle()
{
    for (unsigned n = 0; n < 4; ++n)
        step(25'000);
}

/**
 * @brief Inspect the discrete fill estimate published by the controller.
 * @param value Expected percentage of water in the tank.
 */
void tank_percent(unsigned value)
{
    auto s = module(ControllerKind::Tanks);
    REQUIRE(boolean(item(s.get()), "available"));
    REQUIRE(field(item(s.get()), "levelPct")->valuedouble == value);
}

/** @brief Request a change in tank monitoring. */
void tank_enable()
{
    std::string error;
    REQUIRE(controller_tank_set_enabled("tank", true, error) == ControllerResult::Ok);
    tank_settle();
}

/** @brief Check events emitted when controller states change. */
void controller_event_logs()
{
    start();
    configure();
    static std::vector<std::string> events;
    events.clear();
    fcplcn::log::install_sink(
        [](fcplcn::log::Level, const char* module, const char* format, std::va_list args) {
            std::array<char, 320> message{};
            std::vsnprintf(message.data(), message.size(), format, args);
            events.push_back(std::string(module) + " " + message.data());
        });
    const auto contains = [&](const char* fragment) {
        return std::any_of(events.begin(), events.end(), [&](const std::string& line) {
            return line.find(fragment) != std::string::npos;
        });
    };
    REQUIRE(command(true) == ControllerResult::Ok);
    REQUIRE(contains("sockets «Кухня» (socket-1): реле rly-0/1 — включено"));
    const auto afterOn = events.size();
    REQUIRE(command(true) == ControllerResult::Ok);
    step();
    REQUIRE(events.size() == afterOn);
    REQUIRE(command(false) == ControllerResult::Ok);
    REQUIRE(contains("sockets «Кухня» (socket-1): реле rly-0/1 — выключено"));
    REQUIRE(update("[]") == ControllerResult::Ok);

    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    tank_enable();
    REQUIRE(contains("tanks «Бак» (tank): уровень 0%"));
    REQUIRE(contains("реле крана rly-0/2 — включено"));
    socket_test::input(0, false);
    tank_settle();
    REQUIRE(contains("уровень 0% → 50%"));
    REQUIRE(contains("реле насоса rly-0/1 — включено"));
    socket_test::input(1, false);
    tank_settle();
    REQUIRE(contains("уровень 50% → 100%"));
    REQUIRE(contains("реле крана rly-0/2 — выключено"));
    socket_test::input(0, true);
    tank_settle();
    REQUIRE(contains("Ошибка уровней"));
    REQUIRE(contains("реле насоса rly-0/1 — выключено"));
    const auto afterFault = events.size();
    tank_settle();
    REQUIRE(events.size() == afterFault);
    socket_test::input(1, true);
    tank_settle();
    REQUIRE(contains("уровень 100% → 0%"));
    REQUIRE(contains("работа восстановлена"));
    fcplcn::log::install_sink(nullptr);
}

/** @brief Check fill estimates and control behavior with two level switches. */
void tank_levels()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "enabled"));
    tank_enable();
    tank_percent(0);
    REQUIRE(!socket_test::relay(0) && socket_test::relay(1));
    socket_test::input(0, false);
    step(10'000);  // The pump waits for debounce; the unchanged fill contact keeps its valve open.
    REQUIRE(!socket_test::relay(0) && socket_test::relay(1));
    tank_settle();
    tank_percent(50);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    socket_test::input(1, false);
    step(10'000);
    REQUIRE(socket_test::relay(0));  // Higher-level changes must not cycle the drain pump.
    tank_settle();
    tank_percent(100);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    socket_test::input(0, true);  // Physically impossible upper-wet / lower-dry.
    step();
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    auto bad = module(ControllerKind::Tanks);
    REQUIRE(!boolean(item(bad.get()), "available"));
    REQUIRE(cJSON_IsNull(field(item(bad.get()), "levelPct")));
    socket_test::input(1, true);
    tank_settle();
    tank_percent(0);
    REQUIRE(!socket_test::relay(0) && socket_test::relay(1));
    std::string error;
    REQUIRE(controller_set_state(ControllerKind::Tanks, "tank", true, error)
            == ControllerResult::InvalidInput);
}

/** @brief A verified excursion resets debounce and drops only its dependent running output. */
void tank_between_steps()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    socket_test::input(0, false);
    std::string error;
    REQUIRE(controller_tank_set_enabled("tank", true, error) == ControllerResult::Ok);
    step(25'000);
    step(25'000);
    socket_test::input(0, true);
    socket_test::advance(20'000);
    socket_test::input(0, false);
    step(25'000);
    step(25'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/1:on") == events.end());
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/2:on") == events.end());
    step(25'000);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));

    socket_test::input(1, false);
    socket_test::advance(20'000);
    socket_test::input(1, true);
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    step(25'000);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    step(25'000);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    step(25'000);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    tank_percent(50);
}

/** @brief Check intermediate readings with a third tank sensor. */
void tank_three_levels()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_three) == ControllerResult::Ok);
    tank_enable();
    for (unsigned n = 0; n < 3; ++n) {
        socket_test::input(n, false);
        if (n == 1) {
            step(10'000);
            REQUIRE(socket_test::relay(0) && socket_test::relay(1));
        }
        tank_settle();
        tank_percent(n == 0 ? 33 : n == 1 ? 67 : 100);
        REQUIRE(socket_test::relay(0));
        REQUIRE(socket_test::relay(1) == (n != 2));
    }
    for (const auto mask : {2U, 4U, 5U, 6U}) {
        for (unsigned n = 0; n < 3; ++n)
            socket_test::input(n, !(mask & (1U << n)));
        step();
        REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
        auto status = module(ControllerKind::Tanks);
        REQUIRE(!boolean(item(status.get()), "available"));
        REQUIRE(cJSON_IsNull(field(item(status.get()), "levelPct")));
    }
    for (unsigned n = 0; n < 3; ++n)
        socket_test::input(n, false);
    tank_settle();
    std::string lower = tank_three;
    lower[lower.find("fillLevel") + 11] = '1';
    REQUIRE(module_update(ControllerKind::Tanks, lower) == ControllerResult::Ok);
    socket_test::input(1, true);
    socket_test::input(2, true);
    tank_settle();
    tank_percent(33);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
}

/**
 * @brief Change a level between the last tank sample and an attempted relay write.
 * @param settings Tank with one to three level inputs.
 * @param relay Output whose first ON must be rejected.
 * @param change Contact or epoch change during relay feedback.
 */
void tank_guarded_start(const std::string& settings, const char* relay, void (*change)())
{
    socket_controller_test_reset();
    start();
    REQUIRE(module_update(ControllerKind::Tanks, settings) == ControllerResult::Ok);
    std::string error;
    REQUIRE(controller_tank_set_enabled("tank", true, error) == ControllerResult::Ok);
    socket_test::input(0, false);
    step(25'000);
    step(25'000);
    socket_test::on_relay_read(relay, change);
    step(25'000);
    const auto events = socket_test::events();
    const auto on = std::string("relay:") + relay + ":on";
    REQUIRE(std::find(events.begin(), events.end(), on) == events.end());
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));

    // Even an immediate return to the original levels requires a new debounce period.
    socket_test::input(0, false);
    socket_test::input(1, true);
    socket_test::input(2, true);
    step(25'000);
    step(25'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    step(25'000);
    REQUIRE(socket_test::relay(0));
    REQUIRE(boolean(item(module(ControllerKind::Tanks).get()), "available"));
}

/** @brief Check tank enable state and contradictory level feedback. */
void tank_flags_faults()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    tank_enable();
    socket_test::input(0, false);
    tank_settle();
    REQUIRE(socket_test::relay(0));
    // Generation changes invalidate an identical-looking status before the worker runs.
    socket_test::input(0, false, false);
    socket_test::input(0, false, true);
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    step(10'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    tank_settle();
    tank_percent(50);
    socket_test::relay_valid(0, false);
    socket_test::relay_valid(0, true);
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    step(10'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    tank_settle();
    tank_percent(50);
    socket_test::input(0, false, false);
    step();
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    socket_test::input(0, false, true);
    step(10'000);
    REQUIRE(!socket_test::relay(0));
    tank_settle();
    tank_percent(50);
    std::string error;
    socket_test::advance_on_relay_read(400'000);
    step(10'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    step(10'000);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    tank_settle();
    tank_percent(50);
    const auto state_writes = socket_test::fram_commits();
    REQUIRE(controller_tank_set_enabled("tank", true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(socket_test::fram_commits() == state_writes);
    REQUIRE(controller_tank_set_enabled("tank", false, error) == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    tank_settle();
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    tank_enable();
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Controller);
    REQUIRE(socket_test::recovery_policy(1) == HardwareRelayRecovery::Controller);
    REQUIRE(controllers_set_relay("rly-0/1", true, error) == ControllerResult::Conflict);
    REQUIRE(controllers_set_relay("rly-0/2", false, error) == ControllerResult::Conflict);
    REQUIRE(controller_tank_set_enabled_until("tank", false, 1, error)
            == ControllerResult::Conflict);
    REQUIRE(socket_test::relay(0));
    const auto flash = socket_test::nvs_commits();
    socket_test::fail_fram_commit();
    REQUIRE(controller_tank_set_enabled("tank", false, error) == ControllerResult::StorageError);
    REQUIRE(boolean(item(module(ControllerKind::Tanks).get()), "enabled"));
    tank_settle();
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(socket_test::nvs_commits() == flash);
    tank_enable();
    tank_percent(50);
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    socket_test::input(0, false);
    REQUIRE(controllers_init() == ESP_OK);
    REQUIRE(boolean(item(module(ControllerKind::Tanks).get()), "enabled"));
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    tank_settle();
    tank_percent(50);

    const std::string tank_one =
        R"([{"id":"tank","name":"Бак","pumpRelayId":"rly-0/1","valveRelayId":"","levelInputs":["in-0/1"],"fillLevel":1}])";
    tank_guarded_start(tank_one, "rly-0/1", [] {
        socket_test::input(0, true);
    });
    // A write can energize the pump before its readback fails. Stop it in the same step.
    socket_test::input(0, true);
    step();
    REQUIRE(!socket_test::relay(0));
    socket_test::input(0, false);
    step(25'000);
    step(25'000);
    socket_test::fail_write_after_apply();
    const auto first = socket_test::events().size();
    step(25'000);
    const auto events = socket_test::events();
    REQUIRE(events.size() >= first + 2 && events[first] == "relay:rly-0/1:on"
            && events[first + 1] == "relay:rly-0/1:off");
    REQUIRE(!socket_test::relay(0));
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));

    tank_guarded_start(tank_two, "rly-0/2", [] {
        // The pump has started by the time the valve checks its own guards.
        socket_test::on_relay_read("rly-0/2", [] {
            REQUIRE(socket_test::relay(0));
            socket_test::input(1, false);
        });
    });
    tank_guarded_start(tank_three, "rly-0/1", [] {
        socket_test::input(2, false);  // Wet top with a dry middle is inconsistent.
    });
    tank_guarded_start(tank_three, "rly-0/1", [] {
        socket_test::input(1, true, false);
        socket_test::input(1, true);  // Same level, different input epoch.
    });
}

/** @brief Check validation of tank inputs and actuator bindings. */
void tank_validation()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    REQUIRE(update(one) == ControllerResult::Conflict);
    REQUIRE(update(R"([{"id":"x","name":"X","relayId":"rly-0/3","inputId":"in-0/2"}])")
            == ControllerResult::Conflict);
    const auto base = module_revision(ControllerKind::Tanks);
    for (const auto& fields :
         {R"("levelInputs":[],"fillLevel":1)",
          R"("levelInputs":["in-0/1","in-0/1"],"fillLevel":2)",
          R"("levelInputs":["in-0/1"],"fillLevel":2)",
          R"("levelInputs":["in-0/1","in-0/2","in-0/3","in-0/4"],"fillLevel":3)"}) {
        const std::string row =
            std::string(
                R"([{"id":"tank","name":"Бак","pumpRelayId":"rly-0/1","valveRelayId":"rly-0/2",)")
            + fields + "}]";
        REQUIRE(module_update(ControllerKind::Tanks, row) == ControllerResult::InvalidInput);
    }
    REQUIRE(module_revision(ControllerKind::Tanks) == base);
    const std::string one_level =
        R"([{"id":"tank","name":"Бак","pumpRelayId":"","valveRelayId":"","levelInputs":["in-0/1"],"fillLevel":1}])";
    REQUIRE(module_update(ControllerKind::Tanks, one_level) == ControllerResult::Ok);
    tank_enable();
    tank_percent(0);
    socket_test::input(0, false);
    tank_settle();
    tank_percent(100);
    auto state = module(ControllerKind::Tanks);
    REQUIRE(cJSON_IsNull(field(item(state.get()), "pumpActual")));
}

/** @brief Check tank hardware assignments on older board profiles. */
void tank_legacy_profile()
{
    start("fcplc-080806-3v1");
    socket_test::input(0, false);
    socket_test::input(1, false);
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    tank_enable();
    tank_percent(0);
    socket_test::input(0, true);
    tank_settle();
    tank_percent(50);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
}

#include "irrigation_checks.inc"
#include "thermostat_remote_checks.inc"
#include "buttons_checks.inc"
#include "leaks_checks.inc"

/**
 * @brief Disconnect MQTT after the ready path was chosen, just before a heating relay starts.
 * @param boiler Drop the remote reading on the boiler's final read, or on the pump's.
 */
void heating_remote_loss(bool boiler)
{
    thermostat_start();
    const std::string source = "fcplcn-thermometer";
    const auto reference = source + "/room";
    REQUIRE(thermostat_update("[" + dwell_row(0, 0, "heating", reference) + "]")
            == SocketResult::Ok);
    const auto body = parse(R"({"baseRevision":1,"enabled":true,"boilerRelayId":"rly-0/3",)"
                            R"("pumpRelayId":"rly-0/2","valveOpenDelaySeconds":1,)"
                            R"("floorThermostatIds":["heat"],"airThermostatIds":[]})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Heating, body.get(), error) == SocketResult::Ok);
    step();
    const auto prepare = [&] {
        thermostat_temperature_connection(true);
        REQUIRE(temperature_reply(request_temperature(reference), source, "room", "19"));
        step(20'000);
        for (unsigned i = 0; i < 9; ++i)
            step();
        REQUIRE(socket_test::relay(0) && !socket_test::relay(1) && !socket_test::relay(2));
    };
    prepare();
    static constexpr auto disconnect = [] {
        thermostat_temperature_connection(false);
    };
    // The first read checks drift, the second is the last read before the ON write.
    if (boiler)
        socket_test::on_relay_read("rly-0/3", [] {
            socket_test::on_relay_read("rly-0/3", disconnect);
        });
    else
        socket_test::on_relay_read("rly-0/2", [] {
            socket_test::on_relay_read("rly-0/2", disconnect);
        });
    const auto before = socket_test::events().size();
    step();
    const auto events = socket_test::events();
    const auto* target = boiler ? "relay:rly-0/3:on" : "relay:rly-0/2:on";
    REQUIRE(std::find(events.begin() + before, events.end(), target) == events.end());
    REQUIRE(!socket_test::relay(1) && !socket_test::relay(2));
    step();
    REQUIRE(!socket_test::relay(0));
    prepare();
    step();
    REQUIRE(socket_test::relay(0) && socket_test::relay(1) && socket_test::relay(2));
}

/**
 * @brief A repaired relay must complete a new OFF interval before accepting a heat request.
 * @param remote Use a continuously refreshed remote reading instead of the local sensor.
 */
void thermostat_relay_before_start(bool remote)
{
    thermostat_start();
    const std::string source = "fcplcn-thermometer";
    const std::string reference = remote ? source + "/room" : "room";
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/1", reference) + "]")
            == SocketResult::Ok);
    if (remote)
        thermostat_temperature_connection(true);
    const auto sample = [&](int value) {
        if (remote) {
            REQUIRE(temperature_reply(
                request_temperature(reference), source, "room", std::to_string(value)));
            step(1'000'000);
        } else {
            hold_temperature(value, 1'000'000);
        }
    };
    for (unsigned i = 0; i <= kThermostatMinimumCycleSeconds; ++i)
        sample(23);
    // The controller sees the old, healthy OFF snapshot, then the I/O worker repairs the bank.
    socket_test::on_relay_read("rly-0/1", [] {
        socket_test::relay_valid(0, false);
        socket_test::relay_valid(0, true);
    });
    sample(19);
    for (unsigned i = 0; i < kThermostatMinimumCycleSeconds; ++i)
        sample(19);
    for (const auto& event : socket_test::events())
        REQUIRE(event != "relay:rly-0/1:on");
    REQUIRE(!demand() && !socket_test::relay(0));
    sample(19);
    REQUIRE(demand() && socket_test::relay(0));
}

/** @brief Identify each guard or leak alarm once, across overlapping contacts and retries. */
void alarm_identity()
{
    const auto alarm = [](const cJSON* row, bool restored = false) {
        if (restored)
            REQUIRE(boolean(row, "alarmRestored"));
        else
            REQUIRE(!field(row, "alarmRestored"));
        const auto* id = field(row, "alarmId");
        REQUIRE(cJSON_IsString(id));
        const std::string value = id->valuestring;
        REQUIRE(!value.empty() && value.size() <= 64);
        REQUIRE(value.find_first_not_of(
                    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
                == std::string::npos);
        return value;
    };
    security_start(0, 30);
    REQUIRE(security_arm(true) == ControllerResult::Ok);
    REQUIRE(!field(security_status().get(), "alarmId"));
    socket_test::input(0, true);
    security_samples();
    REQUIRE(security_phase() == "entry_delay");
    const auto guard = alarm(security_status().get());
    socket_test::input(1, false);
    security_samples();
    REQUIRE(security_phase() == "alarm");
    REQUIRE(alarm(security_status().get()) == guard);
    socket_test::input(0, false);
    socket_test::input(1, true);
    security_samples();
    socket_test::fail_fram_commit();
    REQUIRE(security_arm(false) == ControllerResult::StorageError);
    REQUIRE(alarm(security_status().get()) == guard);
    REQUIRE(security_arm(false) == ControllerResult::Ok);
    REQUIRE(!field(security_status().get(), "alarmId"));
    REQUIRE(security_arm(true) == ControllerResult::Ok);
    socket_test::input(1, false);
    security_samples();
    const auto nextGuard = alarm(security_status().get());
    REQUIRE(nextGuard != guard);
    security_reboot();
    const auto restoredGuard = alarm(security_status().get(), true);
    REQUIRE(security_flag("triggered") && restoredGuard != nextGuard);
    REQUIRE(alarm(security_status().get(), true) == restoredGuard);
    REQUIRE(security_arm(false) == ControllerResult::Ok);
    REQUIRE(!field(security_status().get(), "alarmRestored"));

    socket_controller_test_reset();
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    REQUIRE(!field(item(leak_status().get()), "alarmId"));
    socket_test::input(0, false);
    step();
    const auto leak = alarm(item(leak_status().get()));
    REQUIRE(leak != guard);
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    step();
    REQUIRE(alarm(item(leak_status().get())) == leak);
    socket_test::input(0, true);
    socket_test::input(1, false);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);
    REQUIRE(alarm(item(leak_status().get())) == leak);
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(!field(item(leak_status().get()), "alarmId"));
    socket_test::input(1, true);
    step();
    const auto nextLeak = alarm(item(leak_status().get()));
    REQUIRE(nextLeak != leak);
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    socket_test::input(1, false);
    REQUIRE(socket_controller_init() == ESP_OK);
    const auto restoredLeak = alarm(item(leak_status().get()), true);
    REQUIRE(restoredLeak != nextLeak);
    leak_settle();
    REQUIRE(alarm(item(leak_status().get()), true) == restoredLeak);
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(!field(item(leak_status().get()), "alarmRestored"));
}

/** @brief Check Modbus access to controller channel states. */
void modbus_controller_server()
{
    setup_irrigation();
    const std::string long_rule =
        R"({"id":"long","name":"Long","relayId":"rly-0/4","days":[1],"startTime":"07:00","durationMinutes":1440})";
    REQUIRE(module_update(irrigation, "[" + morning + "," + overlap + "," + long_rule + "]")
            == ControllerResult::Ok);
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("long", true, error) == ControllerResult::Ok);
    configure(R"([{"id":"socket-1","name":"Socket","relayId":"rly-0/6","inputId":""}])");
    REQUIRE(command(true) == ControllerResult::Ok);
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"lamp","name":"Lamp","relayId":"rly-0/7","inputId":""}])")
            == ControllerResult::Ok);
    const auto meteo_rows = "[" + meteo_row("room") + "]";
    REQUIRE(module_update(ControllerKind::Meteo, meteo_rows) == ControllerResult::Ok);
    REQUIRE(
        thermostat_config("[" + thermostat_row("climate", "rly-0/8", "room", "cooling", 22.5) + "]")
        == ControllerResult::Ok);
    const auto zones = "[" + security_zone("door", "in-0/4", "reed", true) + "]";
    REQUIRE(security_update(security_request(30, 15, true, zones).get()) == ControllerResult::Ok);
    REQUIRE(
        module_update(ControllerKind::Buttons, "[" + button_rule("key", 5, "lights", "lamp") + "]")
        == ControllerResult::Ok);
    const auto leak_zone =
        R"([{"id":"leak","name":"Leak","relayId":"rly-0/5","sensors":[{"id":"floor","name":"Floor","inputId":"in-0/6","contact":"no"}]}])";
    REQUIRE(module_update(ControllerKind::Leaks, leak_zone) == ControllerResult::Ok);
    release_standalone_button(5);
    socket_test::input(5, false);
    controller_irrigation_test_clock(mondayStart);
    step();
    MeteoPortReading reading;
    reading.available = true;
    reading.temperatureC = -6.25;
    reading.humidityPct = 50;
    reading.lastSuccessMs = esp_timer_get_time() / 1000;
    meteo_fake::reading("sens-0/1", reading);

    const auto save = [&](const std::string& channels) {
        const auto request = parse(
            "{\"baseRevision\":" + std::to_string(module_revision(ControllerKind::Meteo))
            + ",\"enabled\":true,\"items\":" + meteo_rows
            + ",\"rs485Server\":{\"enabled\":true,\"address\":1,\"channels\":" + channels + "}}");
        return controller_update(ControllerKind::Meteo, request.get(), error);
    };
    REQUIRE(save(R"([{"channel":1,"source":"security","itemId":"","metric":"lastKeyName"}])")
            == ControllerResult::InvalidInput);
    REQUIRE(save(R"([{"channel":1,"source":"security","itemId":"zone/key","metric":"latched"}])")
            == ControllerResult::InvalidInput);
    const std::string channels = R"([
        {"channel":1,"source":"sockets","itemId":"","metric":"enabled"},
        {"channel":2,"source":"sockets","itemId":"socket-1","metric":"actual"},
        {"channel":3,"source":"sockets","itemId":"socket-1","metric":"inputLevel"},
        {"channel":4,"source":"lights","itemId":"lamp","metric":"actual"},
        {"channel":5,"source":"thermostats","itemId":"climate","metric":"setpointC"},
        {"channel":6,"source":"thermostats","itemId":"climate","metric":"mode"},
        {"channel":7,"source":"thermostats","itemId":"climate","metric":"temperatureC"},
        {"channel":8,"source":"security","itemId":"","metric":"phase"},
        {"channel":9,"source":"security","itemId":"","metric":"entryDelaySeconds"},
        {"channel":10,"source":"security","itemId":"door","metric":"entryDelay"},
        {"channel":11,"source":"tanks","itemId":"tank","metric":"levelPct"},
        {"channel":12,"source":"tanks","itemId":"tank","metric":"level1Wet"},
        {"channel":13,"source":"tanks","itemId":"tank","metric":"level3Wet"},
        {"channel":14,"source":"irrigation","itemId":"morning","metric":"startMinute"},
        {"channel":15,"source":"irrigation","itemId":"morning","metric":"daysMask"},
        {"channel":16,"source":"irrigation","itemId":"long","metric":"remainingSeconds"},
        {"channel":17,"source":"irrigation","itemId":"long","metric":"remainingMinutes"},
        {"channel":18,"source":"buttons","itemId":"key","metric":"pressed"},
        {"channel":19,"source":"leaks","itemId":"leak","metric":"valveOpen"},
        {"channel":20,"source":"leaks","itemId":"leak/floor","metric":"wet"},
        {"channel":21,"source":"leaks","itemId":"leak/floor","metric":"latched"},
        {"channel":22,"source":"leaks","itemId":"leak/floor","metric":"available"},
        {"channel":23,"source":"lights","itemId":"missing","metric":"actual"}
    ])";
    if (save(channels) != ControllerResult::Ok)
        throw std::runtime_error(error);
    const auto server = modbus_meteo_fake::server();
    constexpr auto unknown = kModbusMeteoUnavailable;
    const std::array<std::uint16_t, 24> expected{
        1, 1,       unknown, 0,  225, 1,       static_cast<std::uint16_t>(-63),
        0, 15,      1,       50, 1,   unknown, 420,
        5, unknown, 1440,    0,  0,   1,       1,
        1, unknown, unknown};
    std::array<std::uint16_t, expected.size()> registers{};
    cJSON_Hooks hooks{[](std::size_t) -> void* {
                          return nullptr;
                      },
                      nullptr};
    cJSON_InitHooks(&hooks);
    modbus_meteo_server_read_channels(server, 0, registers.data(), registers.size());
    cJSON_InitHooks(nullptr);
    for (std::size_t n = 0; n < registers.size(); ++n)
        if (registers[n] != expected[n])
            throw std::runtime_error("Register " + std::to_string(n) + " got "
                                     + std::to_string(registers[n]) + ", expected "
                                     + std::to_string(expected[n]));

    REQUIRE(module_update(ControllerKind::Buttons, "[]") == ControllerResult::Ok);
    REQUIRE(module_update(ControllerKind::Lights, "[]") == ControllerResult::Ok);
    modbus_meteo_server_read_channels(server, 3, registers.data(), 3);
    REQUIRE(registers[0] == unknown && registers[1] == 225 && registers[2] == 1);
    reboot();
    REQUIRE(modbus_meteo_fake::server() == server);
}

/** @brief Check tank monitoring commands and feedback through MQTT. */
void tank_mqtt()
{
    start();
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    socket_mqtt_test_reset();
    const auto payload = std::string(
        R"({"bootId":"test-boot","sequence":1,"id":"tank","value":true,"expiresAtUptimeMs":10000})");
    Json response(controller_mqtt_command(ControllerKind::Tanks, payload, false, "test-boot", 1000),
                  cJSON_Delete);
    REQUIRE(boolean(response.get(), "ok"));
    REQUIRE(boolean(item(module(ControllerKind::Tanks).get()), "enabled"));
    std::string error;
    REQUIRE(controller_tank_set_enabled("tank", false, error) == ControllerResult::Ok);
    response.reset(
        controller_mqtt_command(ControllerKind::Tanks, payload, false, "test-boot", 1000));
    REQUIRE(boolean(response.get(), "duplicate"));
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "enabled"));
}

/** @brief Check stale revision handling for automation commands. */
void automation_mqtt_revision_fence()
{
    thermostat_start();
    const auto thermostat = ControllerKind::Thermostats;
    const auto tank = ControllerKind::Tanks;
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/4") + "]") == SocketResult::Ok);
    REQUIRE(module_update(tank, tank_two) == SocketResult::Ok);
    REQUIRE(module_update(irrigation, "[" + unboundMorning + "]") == SocketResult::Ok);
    const auto thermostat_revision = module_revision(thermostat);
    const auto tank_revision = module_revision(tank);
    const auto irrigation_revision = module_revision(irrigation);
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/6") + "]") == SocketResult::Ok);
    REQUIRE(module_update(tank, tank_three) == SocketResult::Ok);
    auto rebound = unboundMorning;
    rebound.replace(rebound.find("rly-0/3"), 7, "rly-0/5");
    REQUIRE(module_update(irrigation, "[" + rebound + "]") == SocketResult::Ok);
    socket_mqtt_test_reset();

    const auto check = [](ControllerKind kind, std::string_view id, unsigned old_revision) {
        const auto uptime = esp_timer_get_time() / 1000;
        const auto command = [&](unsigned sequence, unsigned revision) {
            std::string packet = R"({"bootId":"test-boot","value":true,"id":")";
            packet += id;
            packet += "\",\"sequence\":" + std::to_string(sequence)
                      + ",\"baseRevision\":" + std::to_string(revision)
                      + ",\"expiresAtUptimeMs\":" + std::to_string(uptime + 1000) + "}";
            return Json(controller_mqtt_command(kind, packet, false, "test-boot", uptime),
                        cJSON_Delete);
        };
        const auto commits = socket_test::commits();
        auto ack = command(1, old_revision);
        REQUIRE(!boolean(ack.get(), "ok") && controller_mqtt_sequence(kind) == 1);
        REQUIRE(!boolean(item(module(kind).get()), "enabled") && socket_test::commits() == commits);
        ack = command(2, module_revision(kind));
        REQUIRE(boolean(ack.get(), "ok") && boolean(item(module(kind).get()), "enabled"));
    };
    check(thermostat, "heat", thermostat_revision);
    check(tank, "tank", tank_revision);
    check(irrigation, "morning", irrigation_revision);
}

}  // namespace

/**
 * @brief Dispatch the requested controller scenario against simulated hardware.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    const std::vector<std::pair<std::string, std::function<void()>>> tests = {
        {"fcplc_cold_boot", fcplc_cold_boot},
        {"fcplc_switch_timeout", fcplc_switch_timeout},
        {"controller_event_logs", controller_event_logs},
        {"irrigation_no_tank", irrigation_no_tank},
        {"irrigation_remote_grant", irrigation_remote_grant},
        {"irrigation_remote_reboot", irrigation_remote_reboot},
        {"irrigation_rebind", irrigation_rebind},
        {"irrigation_clock", irrigation_clock},
        {"irrigation_clock_rollback", irrigation_clock_rollback},
        {"irrigation_tank_off", irrigation_tank_off},
        {"irrigation_dry_before_open", irrigation_dry_before_open},
        {"irrigation_bounce_before_open", irrigation_bounce_before_open},
        {"irrigation_between_steps", irrigation_between_steps},
        {"irrigation_peer_interruption", irrigation_peer_interruption},
        {"irrigation_peer_upper_level", irrigation_peer_upper_level},
        {"irrigation_peer_guard_top", irrigation_peer_guard<false>},
        {"irrigation_peer_source_read", irrigation_peer_source_read},
        {"irrigation_peer_source_continuity", irrigation_peer_source_continuity},
        {"irrigation_peer_guard_bottom", irrigation_peer_guard<true>},
        {"irrigation_peer_write_failure", irrigation_peer_write_failure},
        {"irrigation_during_save", irrigation_during_save},
        {"irrigation_deferred_grant", irrigation_deferred_grant},
        {"irrigation_deferred_relay", irrigation_deferred_relay},
        {"irrigation_relay_before_open", irrigation_relay_before_open},
        {"irrigation_run", irrigation_run},
        {"irrigation_water", irrigation_water},
        {"irrigation_validation", irrigation_validation},
        {"irrigation_eeprom", irrigation_eeprom},
        {"tank_levels", tank_levels},
        {"tank_between_steps", tank_between_steps},
        {"tank_three_levels", tank_three_levels},
        {"tank_flags_faults", tank_flags_faults},
        {"tank_validation", tank_validation},
        {"tank_legacy_profile", tank_legacy_profile},
        {"tank_mqtt", tank_mqtt},
        {"automation_mqtt_revision_fence", automation_mqtt_revision_fence},
        {"alarm_identity", alarm_identity},
        {"leaks_trip", leaks_trip},
        {"leaks_close_sequence", leaks_close_sequence},
        {"leaks_validation", leaks_validation},
        {"leaks_nc", leaks_nc},
        {"leaks_staggered", leaks_staggered},
        {"leaks_reboot", leaks_reboot},
        {"leaks_faults", leaks_faults},
        {"leaks_storage", leaks_storage},
        {"leaks_storage_recheck", leaks_storage_recheck},
        {"leaks_between_steps", leaks_between_steps},
        {"leaks_claims", leaks_claims},
        {"leaks_confirmation", leaks_confirmation},
        {"leaks_wet_during_feedback", leaks_wet_during_feedback},
        {"leaks_input_wait", leaks_input_wait},
        {"leaks_wet_during_preflight", leaks_wet_during_preflight},
        {"leaks_automatic_deadline", leaks_automatic_deadline},
        {"leaks_revision", leaks_revision},
        {"leaks_board_change", leaks_board_change},
        {"defaults", defaults},
        {"persistence", persistence},
        {"edges", edges},
        {"exclusive_inputs", exclusive_inputs},
        {"validation", validation},
        {"reconfigure", reconfigure},
        {"disable", disable},
        {"storage_failure", storage_failure},
        {"hardware_failure", hardware_failure},
        {"recovery", recovery},
        {"concurrent", concurrent},
        {"corrupt_storage", corrupt_storage},
        {"mqtt_set", mqtt_set},
        {"mqtt_replay", mqtt_replay},
        {"startup_low", startup_low},
        {"input_failure", input_failure},
        {"mqtt_snapshot", mqtt_snapshot},
        {"lights_basic", lights_basic},
        {"analog_resources", analog_resources},
        {"resource_exclusivity", resource_exclusivity},
        {"concurrent_claims", concurrent_claims},
        {"lights_mqtt", lights_mqtt},
        {"meteo_basic", meteo_basic},
        {"meteo_resources", meteo_resources},
        {"meteo_readings", meteo_readings},
        {"modbus_meteo_thermostat", modbus_meteo_thermostat},
        {"modbus_meteo_server", modbus_meteo_server},
        {"modbus_controller_server", modbus_controller_server},
        {"mqtt_revision_fence", mqtt_revision_fence},
        {"standalone_buttons_local", standalone_buttons_local},
        {"standalone_buttons_remote", standalone_buttons_remote},
        {"standalone_buttons_rs485", standalone_buttons_rs485},
        {"modbus_coil_server", modbus_coil_server},
        {"modbus_control_no_port", modbus_control_no_port},
        {"standalone_buttons_mqtt_cas", standalone_buttons_mqtt_cas},
        {"meteo_scan", meteo_scan},
        {"meteo_external_b8", meteo_external_b8},
        {"ntc_meteo", ntc_meteo},
        {"thermostat_heating", thermostat_heating},
        {"thermostat_remote_grant", thermostat_remote_grant},
        {"thermostat_remote_storage", thermostat_remote_storage},
        {"thermostat_cooling_shared", thermostat_cooling_shared},
        {"thermostat_faults", thermostat_faults},
        {"thermostat_source_binding", thermostat_source_binding},
        {"thermostat_validation", thermostat_validation},
        {"thermostat_safe_config", thermostat_safe_config},
        {"thermostat_hardware_recovery", thermostat_hardware_recovery},
        {"thermostat_local_relay_before_start",
         [] {
             thermostat_relay_before_start(false);
         }},
        {"thermostat_remote_relay_before_start",
         [] {
             thermostat_relay_before_start(true);
         }},
        {"thermostat_expiry", thermostat_expiry},
        {"thermostat_failed_update_expiry", thermostat_failed_update_expiry},
        {"thermostat_item_switch", thermostat_item_switch},
        {"thermostat_item_buttons", thermostat_item_buttons},
        {"thermostat_item_input_fault", thermostat_item_input_fault},
        {"thermostat_item_claims_config", thermostat_item_claims_config},
        {"thermostat_item_storage_inhibit", thermostat_item_storage_inhibit},
        {"thermostat_item_expiry", thermostat_item_expiry},
        {"thermostat_item_mqtt", thermostat_item_mqtt},
        {"thermostat_recovery_policy", thermostat_recovery_policy},
        {"thermostat_dwell", thermostat_dwell},
        {"thermostat_dwell_settings", thermostat_dwell_settings},
        {"thermostat_cached_sample", thermostat_cached_sample},
        {"heating_branches", heating_branches},
        {"heating_storage_recheck", heating_storage_recheck},
        {"heating_remote_pump_loss",
         [] {
             heating_remote_loss(false);
         }},
        {"heating_remote_boiler_loss",
         [] {
             heating_remote_loss(true);
         }},
        {"heating_boiler_reset",
         [] {
             heating_reset_before_start("rly-0/3", "rly-0/2");
         }},
        {"heating_pump_valve_reset",
         [] {
             heating_reset_before_start("rly-0/9", "rly-0/9");
         }},
        {"heating_boiler_pump_reset",
         [] {
             heating_reset_before_start("rly-0/3", "rly-0/9");
         }},
        {"heating_radiator_reset",
         [] {
             heating_reset_before_start("rly-0/9", "");
         }},
        {"heating_pump_delays", heating_pump_delays},
        {"heating_monitoring_bindings", heating_monitoring_bindings},
        {"heating_boiler_protection", heating_boiler_protection},
        {"power_monitoring", power_monitoring},
        {"button_confirmation", button_confirmation},
        {"fram_states", fram_states},
        {"fram_safe_boot", fram_safe_boot},
        {"fram_config_transaction", fram_config_transaction},
        {"fram_thermostat_flags", fram_thermostat_flags},
        {"fram_diagnostics", fram_diagnostics},
        {"packed_fram_states",
         [] {
             packed_states(kCurrentBoardProfileId);
         }},
        {"packed_b8_states",
         [] {
             packed_states(kKinconyB8BoardProfileId);
         }},
        {"packed_b16_states",
         [] {
             packed_states(kKinconyB16BoardProfileId);
         }},
        {"security_module_enable", security_module_enable},
        {"security_optional_hardware", security_optional_hardware},
        {"security_zones", security_zones},
        {"security_reed_card_types", security_reed_card_types},
        {"security_keys", security_keys},
        {"security_key_read_timing", security_key_read_timing},
        {"security_delays", security_delays},
        {"security_persistence", security_persistence},
        {"security_faults", security_faults},
        {"security_enrollment", security_enrollment},
        {"security_claims", security_claims},
        {"security_deadlines", security_deadlines},
        {"security_entry_reboot", security_entry_reboot},
        {"security_mqtt", security_mqtt},
        {"security_config_held_key", security_config_held_key},
        {"security_hub_touch", security_hub_touch},
        {"security_hub_freshness", security_hub_freshness},
        {"security_hub_fence", security_hub_fence},
        {"security_hub_busy", security_hub_busy},
        {"security_hub_failure_event", security_hub_failure_event},
        {"security_hub_contact_before_lease", security_hub_contact_before_lease},
        {"legacy_buttons", legacy_buttons},
        {"legacy_button_recovery", legacy_button_recovery},
        {"legacy_thermostat_button", legacy_thermostat_button},
        {"legacy_security_zones", legacy_security_zones},
        {"legacy_security_recovery", legacy_security_recovery}};
    try {
        REQUIRE(argc == 2);
        for (const auto& t : tests)
            if (t.first == argv[1]) {
                t.second();
                std::cout << "PASS FCPLCn sockets " << t.first << '\n';
                return 0;
            }
        throw std::runtime_error("Unknown case");
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
