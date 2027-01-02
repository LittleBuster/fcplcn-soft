/** @file management_test.cpp @brief Real service storage/controller tests behind private MQTT
 * envelopes. */
#include "network/management_mqtt.h"
#include "network/management_routes.h"
#include "config/config.h"
#include "config/backup.h"
#include "config/settings_store.h"
#include "controllers/socket_controller.h"
#include "hardware/board_profile.h"
#include "security/auth.h"
#include "platform/operation_context.h"
#include "test_platform.h"
#include "meteo_fake.h"
#include "ibutton_fake.h"
#include "esp_timer.h"
#include <atomic>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace management_test {
extern unsigned scans;
extern std::int64_t unix_time;
extern std::function<void()> during_hardware_read;
}  // namespace management_test

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
#define REQUIRE(c)                                                                                 \
    do {                                                                                           \
        if (!(c))                                                                                  \
            throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__)        \
                                     + ": " #c);                                                   \
    } while (false)
unsigned reservations = 0;
bool reserve_allowed = true;

/**
 * @brief Reserve the fake reboot worker without issuing a reset.
 * @return True if the test permits a reboot reservation.
 */
bool reserve_reboot()
{
    ++reservations;
    return reserve_allowed;
}

/**
 * @brief Obtain a borrowed field in an owned JSON test tree.
 * @param root Root JSON object.
 * @param key Name of the requested entry.
 * @return Borrowed pointer to the requested member.
 */
const cJSON* field(const cJSON* root, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(root, key);
}

/**
 * @brief Parse complete owned test JSON.
 * @param value Sample or setting supplied to the fixture.
 * @return Owned JSON tree for the supplied document.
 */
Json parse(const std::string& value)
{
    Json json(cJSON_Parse(value.c_str()), cJSON_Delete);
    REQUIRE(json);
    return json;
}

/**
 * @brief Serialize one borrowed JSON value for private protocol tests.
 * @param value Sample or setting supplied to the fixture.
 * @return Serialized JSON document.
 */
std::string print(const cJSON* value)
{
    char* raw = cJSON_PrintUnformatted(value);
    REQUIRE(raw);
    std::string result(raw);
    cJSON_free(raw);
    return result;
}

/**
 * @brief Read the numeric status of a private response.
 * @param outcome Recorded management dispatch result.
 * @return Numeric status of the management response.
 */
int status(const ManagementOutcome& outcome)
{
    auto value = parse(outcome.payload);
    return static_cast<int>(field(value.get(), "status")->valuedouble);
}

/** @brief Run one deterministic controller sampling step. */
void step()
{
    backup_test::advance(100'000);
    socket_controller_test_step();
}

/**
 * @brief Initialize real config/auth/controllers on isolated fake NVS and FRAM.
 * @param fresh Erase storage for a new case or preserve it across a simulated restart.
 */
void boot(bool fresh = true)
{
    socket_controller_test_reset();
    auth_test_reset();
    settings_store_test_reset();
    meteo_fake::reset();
    ibutton_fake::reset();
    backup_test::clear_pending();
    if (fresh)
        backup_test::reset();
    else
        backup_test::reboot_hardware();
    REQUIRE(settings_store_init() == ESP_OK);
    REQUIRE(config_init() == ESP_OK);
    REQUIRE(board_profile_activate(config_get().hardware.boardId));
    REQUIRE(auth_init() == ESP_OK);
    REQUIRE(socket_controller_init() == ESP_OK);
    step();
}

/** @brief A private-session fixture whose calls use production envelope and business dispatch. */
struct Fixture {
    ManagementProtocol protocol;
    unsigned next = 1;

    /**
     * @brief Build a bounded request for the current fake boot and monotonic time.
     * @param method HTTP method to simulate.
     * @param path Service path under test.
     * @param body Request body used by the test.
     * @return Serialized management request.
     */
    std::string
    request(const std::string& method, const std::string& path, const std::string& body = "")
    {
        auto root = parse("{}");
        cJSON_AddNumberToObject(root.get(), "schemaVersion", 1);
        cJSON_AddStringToObject(
            root.get(), "requestId", ("request-" + std::to_string(next)).c_str());
        cJSON_AddStringToObject(root.get(), "bootId", "native-boot");
        cJSON_AddNumberToObject(root.get(), "sequence", next++);
        cJSON_AddNumberToObject(
            root.get(), "expiresAtUptimeMs", esp_timer_get_time() / 1000 + 20'000);
        cJSON_AddStringToObject(root.get(), "method", method.c_str());
        cJSON_AddStringToObject(root.get(), "path", path.c_str());
        if (!body.empty()) {
            auto json = parse(body);
            cJSON_AddItemToObject(root.get(), "body", json.release());
        }
        return print(root.get());
    }

    /**
     * @brief Process a complete request through the real service dispatcher.
     * @param payload Data associated with the simulated request.
     * @param retained Whether the broker marked the MQTT message retained.
     * @return Outcome produced by the management protocol.
     */
    ManagementOutcome process(const std::string& payload, bool retained = false)
    {
        return protocol.process(payload,
                                retained,
                                "native-boot",
                                esp_timer_get_time() / 1000,
                                [](const ManagementRequest& request) {
                                    return management_dispatch(request, {reserve_reboot});
                                });
    }

    /**
     * @brief Build and execute one explicit service request.
     * @param method HTTP method to simulate.
     * @param path Service path under test.
     * @param body Request body used by the test.
     * @return Reply to the requested operation.
     */
    ManagementOutcome
    call(const std::string& method, const std::string& path, const std::string& body = "")
    {
        return process(request(method, path, body));
    }

    /**
     * @brief Read the module's current configuration revision.
     * @param module Controller module being configured.
     * @return Revision used by the next configuration update.
     */
    unsigned revision(const std::string& module)
    {
        const auto result = call("GET", "/controllers/" + module);
        REQUIRE(status(result) == 200);
        auto value = parse(result.payload);
        return static_cast<unsigned>(field(field(value.get(), "data"), "revision")->valuedouble);
    }

    /**
     * @brief Configure a static or Meteo module using its real current revision.
     * @param module Controller module being configured.
     * @param items Channel entries submitted to the controller.
     * @return Reply to the module configuration request.
     */
    ManagementOutcome configure(const std::string& module, const std::string& items)
    {
        return call("POST",
                    "/controllers/" + module,
                    "{\"baseRevision\":" + std::to_string(revision(module))
                        + ",\"enabled\":true,\"items\":" + items + "}");
    }
};

/** @brief Read the whole service inventory, including raw profile arrays and redacted settings. */
void reads()
{
    Fixture f;
    for (const auto* path : {"/config",
                             "/status",
                             "/board-profiles",
                             "/hardware",
                             "/controllers",
                             "/controllers/sockets",
                             "/controllers/lights",
                             "/controllers/meteo",
                             "/controllers/thermostats",
                             "/controllers/security",
                             "/controllers/tanks",
                             "/controllers/buttons",
                             "/controllers/leaks",
                             "/controllers/irrigation"}) {
        const auto result = f.call("GET", path);
        REQUIRE(status(result) == 200);
        auto response = parse(result.payload);
        REQUIRE(std::string(path) == "/board-profiles"
                    ? cJSON_IsArray(field(response.get(), "data"))
                    : cJSON_IsObject(field(response.get(), "data")));
    }
    auto config = parse(f.call("GET", "/config").payload);
    REQUIRE(std::string(
                cJSON_GetStringValue(field(field(field(config.get(), "data"), "user"), "username")))
            == "admin");
    REQUIRE(status(f.call("GET", "/login")) == 404);
    REQUIRE(status(f.call("POST", "/logout", "{}")) == 404);
}

/** @brief Reject retained, stale-boot, expired, ambiguous and unrecognized envelope forms. */
void validation()
{
    Fixture f;
    const auto original = f.request("GET", "/config");
    REQUIRE(status(f.process(original, true)) == 409);
    REQUIRE(f.protocol.sequence() == 0);
    for (const auto* key : {"bootId", "expiresAtUptimeMs", "schemaVersion"}) {
        auto json = parse(original);
        if (std::string(key) == "bootId")
            cJSON_SetValuestring(cJSON_GetObjectItemCaseSensitive(json.get(), key), "old-boot");
        else
            cJSON_SetNumberValue(cJSON_GetObjectItemCaseSensitive(json.get(), key), 0);
        REQUIRE(status(f.process(print(json.get()))) >= 400);
    }
    REQUIRE(status(f.call("GET", "/config?secret=1")) == 400);
    REQUIRE(status(f.call("GET", "/config", "{}")) == 400);
    REQUIRE(status(f.call("DELETE", "/config")) == 400);
    REQUIRE(status(f.process("{\"schemaVersion\":1,\"schemaVersion\":1}")) == 400);
    REQUIRE(status(f.process("[]")) == 400);
    REQUIRE(status(f.process(std::string(kManagementMaxRequestBytes + 1, 'x'))) == 400);
}

/** @brief Duplicate requests replay the exact private result without another configuration commit.
 */
void replay()
{
    Fixture f;
    const auto request = f.request("POST",
                                   "/config",
                                   "{\"baseRevision\":" + std::to_string(config_get().revision)
                                       + ",\"device\":{\"name\":\"Saved\"}}");
    const auto first = f.process(request);
    REQUIRE(status(first) == 200);
    REQUIRE(first.deferred.timeApply);
    const auto commits = backup_test::nvs_commits();
    const auto duplicate = f.process(request);
    REQUIRE(first.payload == duplicate.payload);
    REQUIRE(!duplicate.deferred.timeApply);
    REQUIRE(backup_test::nvs_commits() == commits);
    auto changed = parse(request);
    cJSON_SetValuestring(cJSON_GetObjectItemCaseSensitive(changed.get(), "path"), "/reboot");
    REQUIRE(status(f.process(print(changed.get()))) == 409);
    REQUIRE(status(f.call("GET", "/status")) == 200);
    REQUIRE(status(f.process(request)) == 409);
}

/** @brief Persist network/device settings with real revision conflicts and redacted ordinary reads.
 */
void config()
{
    Fixture f;
    const auto revision = config_get().revision;
    const auto saved = f.call(
        "POST",
        "/config",
        "{\"baseRevision\":" + std::to_string(revision)
            + ",\"device\":{\"name\":\"Managed PLC\"},\"linux\":{\"host\":\"hub.local\",\"password\":\"private-broker-password\"}}");
    REQUIRE(status(saved) == 200);
    REQUIRE(saved.deferred.networkApply);
    REQUIRE(config_get().device.name == "Managed PLC");
    const auto response = parse(saved.payload);
    const auto* receipt = field(response.get(), "data");
    REQUIRE(field(receipt, "revision")->valuedouble == revision + 1);
    REQUIRE(cJSON_IsTrue(field(receipt, "networkRestart")));
    REQUIRE(cJSON_IsFalse(field(receipt, "rebootRequired")));
    REQUIRE(status(f.call("POST", "/config", "{\"baseRevision\":" + std::to_string(revision) + "}"))
            == 409);
    REQUIRE(f.call("GET", "/config").payload.find("private-broker-password") == std::string::npos);
    REQUIRE(status(f.call("POST",
                          "/config",
                          "{\"baseRevision\":" + std::to_string(config_get().revision)
                              + ",\"hardware\":{\"boardId\":\"unknown-board\"}}"))
            == 400);
}

/** @brief Perform real CRUD and explicit state/permission operations for all controller families.
 */
void controllers()
{
    Fixture f;
    const std::string power_rows =
        R"([{"id":"grid","name":"Grid","phaseCount":1,"inputIds":["in-0/8"],"notify":true}])";
    const auto confirm_power = [](const ManagementOutcome& outcome, bool enabled) {
        REQUIRE(status(outcome) == 200);
        const auto response = parse(outcome.payload);
        const auto* data = field(response.get(), "data");
        REQUIRE(cJSON_IsTrue(field(data, "ok")));
        REQUIRE(cJSON_IsBool(field(data, "enabled")));
        REQUIRE(static_cast<bool>(cJSON_IsTrue(field(data, "enabled"))) == enabled);
        const auto* inputs = field(field(data, "ports"), "inputs");
        REQUIRE(cJSON_IsArray(inputs));
        REQUIRE(cJSON_GetArraySize(inputs) >= 8);
        REQUIRE(std::string_view(cJSON_GetStringValue(cJSON_GetArrayItem(inputs, 7))) == "in-0/8");
    };
    confirm_power(f.configure("power", power_rows), true);
    confirm_power(f.call("POST",
                         "/controllers/power",
                         "{\"baseRevision\":" + std::to_string(f.revision("power"))
                             + R"(,"enabled":false,"items":)" + power_rows + "}"),
                  false);
    confirm_power(f.configure("power", power_rows), true);
    REQUIRE(status(f.call("GET", "/controllers/power")) == 200);
    REQUIRE(status(f.call("POST", "/controllers/power/state", R"({"id":"grid","value":true})"))
            == 404);
    REQUIRE(status(f.configure("sockets",
                               R"([{"id":"plug","name":"Plug","relayId":"rly-0/1","inputId":""}])"))
            == 200);
    REQUIRE(status(f.call("POST", "/controllers/sockets/state", R"({"id":"plug","value":true})"))
            == 200);
    REQUIRE(backup_test::relay(0));
    REQUIRE(status(f.configure("lights",
                               R"([{"id":"lamp","name":"Lamp","relayId":"rly-0/2","inputId":""}])"))
            == 200);
    const auto light_revision = f.revision("lights");
    const auto light_packet = [](unsigned revision) {
        return R"({"id":"lamp","value":true,"baseRevision":)" + std::to_string(revision) + "}";
    };
    REQUIRE(status(f.call("POST", "/controllers/lights/state", light_packet(0))) == 400);
    REQUIRE(status(f.call("POST", "/controllers/lights/state", light_packet(light_revision - 1)))
            == 409);
    REQUIRE(!backup_test::relay(1));
    REQUIRE(status(f.call("POST", "/controllers/lights/state", light_packet(light_revision)))
            == 200);
    REQUIRE(backup_test::relay(1));
    REQUIRE(
        status(f.configure(
            "meteo",
            R"([{"id":"room","name":"Room","portId":"sens-0/1","sensorType":"dht22","address":""}])"))
        == 200);
    REQUIRE(
        status(f.configure(
            "thermostats",
            R"([{"id":"heat","name":"Heat","relayId":"rly-0/3","meteoId":"room","inputId":"","mode":"heating","setpointC":22,"hysteresisC":1}])"))
        == 200);
    const auto check_binding = [&](const std::string& module, const std::string& id) {
        const auto revision = f.revision(module);
        const auto enable = [&](unsigned base) {
            return status(f.call("POST",
                                 "/controllers/" + module + "/enabled",
                                 "{\"id\":\"" + id + "\",\"value\":true,\"baseRevision\":"
                                     + std::to_string(base) + "}"));
        };
        REQUIRE(enable(0) == 400);
        REQUIRE(enable(revision + 1) == 409);
        REQUIRE(enable(revision) == 200);
        auto current = parse(f.call("GET", "/controllers/" + module).payload);
        REQUIRE(field(field(current.get(), "data"), "commandRevisionVersion")->valuedouble == 1);
    };
    check_binding("thermostats", "heat");
    REQUIRE(
        status(f.call("POST", "/controllers/thermostats/enabled", R"({"id":"heat","value":false})"))
        == 200);
    REQUIRE(
        status(f.call(
            "POST",
            "/controllers/security",
            "{\"baseRevision\":" + std::to_string(f.revision("security"))
                + R"(,"enabled":true,"sirenRelayId":"rly-0/16","readerPortId":"","exitDelaySeconds":0,"entryDelaySeconds":0,"keys":[],"items":[{"id":"door","name":"Door","inputId":"in-0/16","sensorType":"reed","entryDelay":false}]})"))
        == 200);
    backup_test::input(15, false);
    step();
    step();
    step();
    const auto guardRevision = f.revision("security");
    const auto arm = [&](unsigned expected) {
        return status(f.call("POST",
                             "/controllers/security/armed",
                             R"({"value":true,"baseRevision":)" + std::to_string(expected) + "}"));
    };
    REQUIRE(arm(0) == 400);
    REQUIRE(arm(guardRevision + 1) == 409);
    REQUIRE(arm(guardRevision) == 200);
    REQUIRE(status(f.call("POST", "/controllers/security/armed", R"({"value":false})")) == 200);
    REQUIRE(
        status(f.configure(
            "tanks",
            R"([{"id":"tank","name":"Tank","pumpRelayId":"rly-0/4","valveRelayId":"rly-0/5","levelInputs":["in-0/4","in-0/5"],"fillLevel":2}])"))
        == 200);
    check_binding("tanks", "tank");
    REQUIRE(status(f.call("POST", "/controllers/tanks/enabled", R"({"id":"tank","value":true})"))
            == 200);
    backup_test::input(3, false);
    step();
    step();
    step();
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
    REQUIRE(status(f.call("POST", "/hardware/relay", R"({"id":"rly-0/4","value":false})")) == 409);
    REQUIRE(status(f.call("POST", "/controllers/tanks/enabled", R"({"id":"tank","value":false})"))
            == 200);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    REQUIRE(
        status(f.configure(
            "irrigation",
            R"([{"id":"garden","name":"Garden","relayId":"rly-0/6","tankId":"tank","days":[1,5],"startTime":"07:30","durationMinutes":15}])"))
        == 200);
    check_binding("irrigation", "garden");
    REQUIRE(
        status(f.call("POST", "/controllers/irrigation/enabled", R"({"id":"garden","value":true})"))
        == 200);
    REQUIRE(!backup_test::relay(5));
    REQUIRE(status(f.call("POST", "/hardware/relay", R"({"id":"rly-0/6","value":true})")) == 409);
    REQUIRE(status(f.call(
                "POST", "/controllers/irrigation/enabled", R"({"id":"garden","value":false})"))
            == 200);
    REQUIRE(
        status(f.configure("buttons",
                           R"([{"id":"lamp-button","name":"Lamp button","inputId":"in-0/4",)"
                           R"("targetDeviceId":"","targetKind":"lights","targetItemId":"lamp"}])"))
        == 409);
    REQUIRE(
        status(f.configure("buttons",
                           R"([{"id":"lamp-button","name":"Lamp button","inputId":"in-0/3",)"
                           R"("targetDeviceId":"","targetKind":"lights","targetItemId":"lamp"}])"))
        == 200);
    const auto buttons = parse(f.call("GET", "/controllers/buttons").payload);
    const auto* buttonsData = field(buttons.get(), "data");
    REQUIRE(cJSON_GetArraySize(field(buttonsData, "items")) == 1);
    REQUIRE(cJSON_GetArraySize(field(buttonsData, "targets")) == 5);
    backup_test::input(2, true);
    step();
    backup_test::input(2, false);
    step();
    step();
    step();
    REQUIRE(!backup_test::relay(1));
    REQUIRE(status(f.configure("sockets", "[]")) == 200);
    REQUIRE(!backup_test::relay(0));
    REQUIRE(status(f.call("POST", "/controllers/sockets/state", R"({"id":"plug","value":true})"))
            == 404);
}

/** @brief Enforce shared resource claims and prevent raw control of a thermostat-owned relay. */
void ownership()
{
    Fixture f;
    REQUIRE(
        status(f.configure(
            "meteo",
            R"([{"id":"room","name":"Room","portId":"sens-0/1","sensorType":"dht22","address":""}])"))
        == 200);
    REQUIRE(
        status(f.configure(
            "thermostats",
            R"([{"id":"heat","name":"Heat","relayId":"rly-0/3","meteoId":"room","inputId":"","mode":"heating","setpointC":22,"hysteresisC":1}])"))
        == 200);
    REQUIRE(status(f.call("POST", "/hardware/relay", R"({"id":"rly-0/3","value":true})")) == 409);
    REQUIRE(!backup_test::relay(2));
    REQUIRE(status(f.configure("lights",
                               R"([{"id":"bad","name":"Bad","relayId":"rly-0/3","inputId":""}])"))
            == 409);
    REQUIRE(status(f.call("POST", "/hardware/relay", R"({"id":"rly-0/4","value":true})")) == 200);
    REQUIRE(backup_test::relay(3));
}

/** @brief A manual ON captured before a socket claimed the relay cannot become its saved state. */
void relay_binding()
{
    Fixture f;
    const auto snapshot = [&] {
        const auto reply = f.call("GET", "/hardware");
        REQUIRE(status(reply) == 200);
        const auto root = parse(reply.payload);
        const auto* token = field(field(root.get(), "data"), "relayConfig");
        return token ? print(token) : std::string();
    };
    const auto command = [&](const std::string& token) {
        auto body = std::string(R"({"id":"rly-0/1","value":true)");
        if (!token.empty())
            body += R"(,"relayConfig":)" + token;
        return f.call("POST", "/hardware/relay", body + "}");
    };
    const auto before = snapshot();
    REQUIRE(status(f.configure("sockets",
                               R"([{"id":"plug","name":"Plug","relayId":"rly-0/1","inputId":""}])"))
            == 200);
    REQUIRE(!backup_test::relay(0));
    const auto events = backup_test::events();
    const auto commits = backup_test::commits();
    const auto stale = status(command(before));
    const bool on = backup_test::relay(0);
    const bool unchanged = events == backup_test::events() && commits == backup_test::commits();
    boot(false);
    std::cout << "Stale ON: status=" << stale << ", relay=" << on
              << ", after reboot=" << backup_test::relay(0) << '\n';
    REQUIRE(stale == 409);
    REQUIRE(!on && unchanged && !backup_test::relay(0));

    const auto current = snapshot();
    REQUIRE(!before.empty() && before != current);
    REQUIRE(status(command("null")) == 400);
    REQUIRE(status(command(R"("")")) == 400);
    REQUIRE(status(command("\"" + std::string(161, 'x') + "\"")) == 400);
    REQUIRE(!backup_test::relay(0));
    const auto confirmed = command(current);
    REQUIRE(status(confirmed) == 200);
    const auto root = parse(confirmed.payload);
    REQUIRE(print(field(field(field(root.get(), "data"), "hardware"), "relayConfig")) == current);
    REQUIRE(backup_test::relay(0));
    boot(false);
    REQUIRE(backup_test::relay(0));

    // A settings writer may release the socket between I/O sampling and building the response.
    const auto assigned = snapshot();
    const auto release = parse(R"({"enabled":true,"items":[],"baseRevision":)"
                               + std::to_string(f.revision("sockets")) + "}");
    management_test::during_hardware_read = [&] {
        std::string error;
        REQUIRE(socket_controller_update(release.get(), error) == SocketResult::Ok);
    };
    const auto interrupted = snapshot();
    management_test::during_hardware_read = {};
    REQUIRE(assigned == interrupted);
    REQUIRE(!backup_test::relay(0));
    REQUIRE(status(command(interrupted)) == 409);
    REQUIRE(!backup_test::relay(0));
}

/** @brief Queue bounded hardware and sensor searches without synchronous physical bus scans. */
void scans()
{
    Fixture f;
    REQUIRE(status(f.call("POST", "/hardware/scan", "{}")) == 200);
    REQUIRE(management_test::scans == 1);
    REQUIRE(
        status(f.call("POST", "/controllers/meteo/scan", R"({"portId":"sens-0/2","refresh":true})"))
        == 200);
    REQUIRE(meteo_fake::scan_calls() == 1);
    REQUIRE(status(f.call(
                "POST", "/controllers/security/scan", R"({"portId":"sens-0/8","refresh":true})"))
            == 200);
    REQUIRE(ibutton_fake::scan_calls() == 1);
    constexpr auto probe = "/network/rs485/probe";
    constexpr auto diagnostics = "/network/rs485/diagnostics";
    REQUIRE(status(f.call("GET", probe)) == 404);
    REQUIRE(status(f.call("POST", diagnostics, "{}")) == 404);
    REQUIRE(status(f.call("POST", probe, R"({"address":1,"function":6,"register":0})")) == 400);
    REQUIRE(status(f.call("POST", probe, R"({"address":1,"function":4,"register":0,"count":1})"))
            == 400);
    const auto accepted = f.call("POST", probe, R"({"address":1,"function":4,"register":0})");
    REQUIRE(status(accepted) == 200);
    const auto accepted_json = parse(accepted.payload);
    const auto* id = field(field(accepted_json.get(), "data"), "id");
    REQUIRE(cJSON_IsNumber(id) && id->valueint > 0);
    const auto observed = f.call("GET", diagnostics);
    REQUIRE(status(observed) == 200);
    const auto observed_json = parse(observed.payload);
    const auto* result = field(field(observed_json.get(), "data"), "probe");
    REQUIRE(field(result, "id")->valueint == id->valueint);
}

/** @brief Require the current password when changing the account through trusted MQTT. */
void user()
{
    Fixture f;
    REQUIRE(
        status(f.call("POST", "/user", R"({"username":"operator","newPassword":"new-password"})"))
        == 400);
    REQUIRE(status(f.call(
                "POST",
                "/user",
                R"({"username":"operator","currentPassword":"","newPassword":"new-password"})"))
            == 200);
    REQUIRE(auth_get_username() == "operator");
    REQUIRE(status(f.call("POST", "/user", R"({"username":"attacker","currentPassword":"wrong"})"))
            == 403);
    REQUIRE(auth_get_username() == "operator");
}

/** @brief Keep timezone revision checks and range validation on remotely set ESP time. */
void clock_case()
{
    Fixture f;
    REQUIRE(status(f.call("POST", "/time", R"({"unixTime":1})")) == 400);
    REQUIRE(status(f.call("POST", "/time", R"({"unixTime":1800000000,"timezone":"Changed"})"))
            == 409);
    REQUIRE(status(f.call("POST", "/time", R"({"unixTime":1800000000})")) == 200);
    REQUIRE(management_test::unix_time == 1800000000);
    const auto previous_timezone = config_get().time.timezone;
    const std::string next_timezone = previous_timezone == "UTC-3" ? "UTC-4" : "UTC-3";
    REQUIRE(status(f.call("POST",
                          "/config",
                          "{\"baseRevision\":" + std::to_string(config_get().revision)
                              + ",\"time\":{\"timezone\":\"" + next_timezone + "\"}}"))
            == 200);
    const auto set_time = [&](const std::string& timezone) {
        return f.call(
            "POST", "/time", "{\"unixTime\":1800000100,\"timezone\":\"" + timezone + "\"}");
    };
    REQUIRE(status(set_time(previous_timezone)) == 409);
    REQUIRE(management_test::unix_time == 1800000000);
    REQUIRE(status(set_time(next_timezone)) == 200);
    REQUIRE(management_test::unix_time == 1800000100);
}

/** @brief Return a complete private backup while ordinary configuration remains redacted. */
void backup()
{
    Fixture f;
    REQUIRE(status(f.call("POST",
                          "/config",
                          "{\"baseRevision\":" + std::to_string(config_get().revision)
                              + ",\"linux\":{\"password\":\"backup-secret\"}}"))
            == 200);
    REQUIRE(f.call("GET", "/config").payload.find("backup-secret") == std::string::npos);
    const auto exported = f.call("GET", "/config/backup");
    REQUIRE(status(exported) == 200);
    REQUIRE(exported.payload.find("backup-secret") != std::string::npos);
    auto reply = parse(exported.payload);
    REQUIRE(field(field(reply.get(), "data"), "version")->valuedouble == 10);
}

/** @brief Reserve reboot before an atomic same-board restore and never repeat its commit on retry.
 */
void restore()
{
    Fixture f;
    auto reply = parse(f.call("GET", "/config/backup").payload);
    auto body = parse("{}");
    cJSON_AddNumberToObject(body.get(), "baseRevision", config_get().revision);
    cJSON_AddItemToObject(
        body.get(), "document", cJSON_Duplicate(field(reply.get(), "data"), true));
    const auto request = f.request("POST", "/config/restore", print(body.get()));
    reserve_allowed = false;
    REQUIRE(status(f.process(request)) == 503);
    REQUIRE(!settings_restore_pending());
    reserve_allowed = true;
    const auto accepted = f.request("POST", "/config/restore", print(body.get()));
    const auto result = f.process(accepted);
    REQUIRE(status(result) == 200);
    REQUIRE(result.deferred.reboot);
    REQUIRE(settings_restore_pending());
    const auto commits = backup_test::nvs_commits();
    const auto cached = f.process(accepted);
    REQUIRE(cached.payload == result.payload);
    REQUIRE(!cached.deferred.reboot);
    REQUIRE(backup_test::nvs_commits() == commits);
    REQUIRE(status(f.call("POST",
                          "/config",
                          "{\"baseRevision\":" + std::to_string(config_get().revision) + "}"))
            == 409);
}

/** @brief Require confirmation and reboot reservation for a trusted-hub factory reset. */
void factory_reset()
{
    Fixture f;
    constexpr const char* route = "/config/factory-reset";
    REQUIRE(status(f.call("POST", route, R"({"confirm":false})")) == 400);
    REQUIRE(!settings_restore_pending());
    reserve_allowed = false;
    REQUIRE(status(f.call("POST", route, R"({"confirm":true})")) == 503);
    REQUIRE(!settings_restore_pending());
    reserve_allowed = true;
    const auto request = f.request("POST", route, R"({"confirm":true})");
    const auto accepted = f.process(request);
    REQUIRE(status(accepted) == 200);
    REQUIRE(accepted.deferred.reboot && settings_restore_pending());
    const auto response = parse(accepted.payload);
    REQUIRE(cJSON_IsTrue(field(field(response.get(), "data"), "rebootRequired")));
    const auto commits = backup_test::nvs_commits();
    const auto replay = f.process(request);
    REQUIRE(replay.payload == accepted.payload && !replay.deferred.reboot);
    REQUIRE(backup_test::nvs_commits() == commits);
}

/** @brief Preserve retain/offset/size/timeout checks across arbitrarily fragmented MQTT payloads.
 */
void fragments()
{
    Fixture f;
    const auto request =
        f.request("POST", "/unknown", "{\"padding\":\"" + std::string(35'000, 'x') + "\"}");
    ManagementFragments assembler;
    std::string complete;
    for (std::size_t offset = 0; offset < request.size(); offset += 997) {
        const auto length = std::min<std::size_t>(997, request.size() - offset);
        const bool done = assembler.append(std::string_view(request).substr(offset, length),
                                           offset,
                                           request.size(),
                                           false,
                                           100,
                                           complete);
        REQUIRE(done == (offset + length == request.size()));
    }
    REQUIRE(complete == request);
    REQUIRE(status(f.process(complete)) == 404);
    REQUIRE(!assembler.active());
    REQUIRE(!assembler.append("a", 0, 2, true, 100, complete));
    REQUIRE(!assembler.active());
    REQUIRE(!assembler.append("a", 0, 2, false, 100, complete));
    REQUIRE(!assembler.append("b", 1, 2, true, 101, complete));
    REQUIRE(!assembler.active());
    REQUIRE(!assembler.append("a", 0, 3, false, 100, complete));
    REQUIRE(!assembler.append("c", 2, 3, false, 101, complete));
    REQUIRE(!assembler.active());
    REQUIRE(!assembler.append("a", 0, 2, false, 100, complete));
    REQUIRE(!assembler.append("b", 1, 2, false, 5101, complete));
    REQUIRE(!assembler.active());
    REQUIRE(!assembler.append("a", 0, kManagementMaxRequestBytes + 1, false, 100, complete));
    REQUIRE(!assembler.append("a", 0, 2, false, 100, complete));
    assembler.reset();
    REQUIRE(!assembler.append("b", 1, 2, false, 101, complete));
}

/** @brief Keep a valid 60 KiB private reply and reject larger responses without truncating JSON. */
void large()
{
    Fixture f;
    const auto dispatch = [](const ManagementRequest&) {
        auto* body = cJSON_CreateObject();
        cJSON_AddStringToObject(body, "private", std::string(60'000, 'x').c_str());
        return ManagementRouteResult{200, body, {}};
    };
    const auto result = f.protocol.process(
        f.request("GET", "/large"), false, "native-boot", esp_timer_get_time() / 1000, dispatch);
    REQUIRE(status(result) == 200);
    REQUIRE(result.payload.size() > 60'000);
    const auto huge = f.protocol.process(f.request("GET", "/huge"),
                                         false,
                                         "native-boot",
                                         esp_timer_get_time() / 1000,
                                         [](const ManagementRequest&) {
                                             auto* body = cJSON_CreateObject();
                                             cJSON_AddStringToObject(
                                                 body, "private", std::string(70'000, 'x').c_str());
                                             return ManagementRouteResult{200, body, {}};
                                         });
    REQUIRE(status(huge) == 503);
    REQUIRE(huge.payload.size() < 1024);
}

/** @brief Reject queued old-generation work and recheck context before committing business state.
 */
void generation()
{
    Fixture f;
    std::atomic<std::uint64_t> generation{2};
    const auto request = f.request("POST",
                                   "/config",
                                   "{\"baseRevision\":" + std::to_string(config_get().revision)
                                       + ",\"device\":{\"name\":\"Must not save\"}}");
    const auto commits = backup_test::nvs_commits();
    auto dispatch = [](const ManagementRequest& request) {
        return management_dispatch(request, {reserve_reboot});
    };
    REQUIRE(
        status(f.protocol.process(
            request, false, "native-boot", esp_timer_get_time() / 1000, dispatch, &generation, 1))
        == 409);
    REQUIRE(f.protocol.sequence() == 0);
    REQUIRE(backup_test::nvs_commits() == commits);
    const auto cancelled = f.protocol.process(
        request,
        false,
        "native-boot",
        esp_timer_get_time() / 1000,
        [&](const ManagementRequest& value) {
            generation.store(3);
            return management_dispatch(value, {reserve_reboot});
        },
        &generation,
        2);
    REQUIRE(status(cancelled) == 409);
    REQUIRE(config_get().device.name != "Must not save");
    REQUIRE(backup_test::nvs_commits() == commits);
    OperationContext constraints{esp_timer_get_time() + 1000, nullptr, 0};
    ScopedOperationContext context(constraints);
    backup_test::advance(2000, false);
    std::string error;
    bool network = false;
    auto body = parse("{\"baseRevision\":" + std::to_string(config_get().revision)
                      + ",\"device\":{\"name\":\"Late\"}}");
    REQUIRE(config_update(body.get(), error, network) == ESP_ERR_INVALID_STATE);
    REQUIRE(backup_test::nvs_commits() == commits);
}

/** @brief Exercise manual and automatic valve commands through the MQTT management envelope. */
void leaks()
{
    Fixture f;
    const auto rows =
        R"([{"id":"water","name":"Вода","relayId":"rly-0/1","sensors":[{"id":"floor","name":"Пол","inputId":"in-0/1","contact":"no"}]},)"
        R"({"id":"utility","name":"Подсобная","relayId":"rly-0/2","sensors":[{"id":"pipe","name":"Труба","inputId":"in-0/2","contact":"no"}]}])";
    REQUIRE(status(f.configure("leaks", rows)) == 200);
    const auto revision = std::to_string(f.revision("leaks"));
    const auto open = [&](const std::string& base_revision,
                          const std::string& id = "water",
                          const std::string& extra = "") {
        return f.call("POST",
                      "/controllers/leaks/valve",
                      "{\"id\":\"" + id + "\",\"open\":true,\"baseRevision\":" + base_revision
                          + extra + "}");
    };
    const auto automatic = [&]() {
        return open(revision, "water", R"(,"automatic":true,"closeSequence":0)");
    };
    REQUIRE(status(f.call("POST", "/controllers/leaks/valve", R"({"id":"water","open":true})"))
            == 400);
    for (const auto* invalid : {"0", "-1", "1.5", "4294967296", "true", "\"2\"", "null"})
        REQUIRE(status(open(invalid)) == 400);
    REQUIRE(status(open(revision, "water", R"(,"automatic":"true")")) == 400);
    REQUIRE(status(open(revision, "water", R"(,"automatic":true)")) == 400);
    REQUIRE(status(f.call("POST",
                          "/controllers/leaks/valve",
                          R"({"id":"water","open":false,"closeSequence":0})"))
            == 400);
    for (const auto* invalid : {"-1", "1.5", "4294967296", "true", "\"2\"", "null"})
        REQUIRE(status(open(revision,
                            "water",
                            std::string(R"(,"automatic":true,"closeSequence":)") + invalid))
                == 400);
    REQUIRE(status(f.call("POST",
                          "/controllers/leaks/valve",
                          R"({"id":"water","open":false,"automatic":true})"))
            == 400);
    REQUIRE(status(open(std::to_string(std::stoul(revision) - 1))) == 409);
    REQUIRE(status(open(revision)) == 503);
    for (unsigned n = 0; n < 4; ++n)
        step();
    backup_test::input(1, true, false);
    REQUIRE(status(automatic()) == 409 && !backup_test::relay(0));
    backup_test::input(1, true);
    for (unsigned n = 0; n < 4; ++n)
        step();

    // The scene check saw the utility sensor go offline between worker ticks.
    const auto manual = [&](unsigned sequence) {
        return open(revision, "utility", R"(,"closeSequence":)" + std::to_string(sequence));
    };
    REQUIRE(status(open(revision, "utility")) == 409 && !backup_test::relay(1));
    REQUIRE(status(manual(0)) == 409 && !backup_test::relay(1));
    REQUIRE(status(manual(1)) == 200 && backup_test::relay(1));
    // The opening check is the only observer of this short wet sample.
    backup_test::input(1, false);
    REQUIRE(status(automatic()) == 409 && !backup_test::relay(0));
    REQUIRE(!backup_test::relay(1));
    backup_test::input(1, true);
    for (unsigned n = 0; n < 4; ++n)
        step();
    const auto latched = parse(automatic().payload);
    REQUIRE(field(latched.get(), "status")->valueint == 409 && !backup_test::relay(0));
    const auto* reason = cJSON_GetStringValue(field(field(latched.get(), "data"), "error"));
    REQUIRE(reason
            && std::string_view(reason).find("Зафиксирована протечка") != std::string_view::npos);
    // A delayed confirmation made before the incident cannot acknowledge the new alarm.
    REQUIRE(status(open(revision, "utility")) == 409 && !backup_test::relay(1));
    REQUIRE(status(manual(1)) == 409 && !backup_test::relay(1));
    backup_test::input(1, false);
    for (unsigned n = 0; n < 4; ++n)
        step();
    backup_test::input(1, true);
    for (unsigned n = 0; n < 4; ++n)
        step();
    REQUIRE(status(manual(2)) == 409 && !backup_test::relay(1));
    REQUIRE(status(manual(3)) == 200 && backup_test::relay(1));

    const auto commits = backup_test::fram_commits();
    const auto opened = automatic();
    REQUIRE(status(opened) == 200 && backup_test::relay(0));
    REQUIRE(backup_test::fram_commits() == commits);
    auto value = parse(opened.payload);
    const auto* data = field(value.get(), "data");
    REQUIRE(cJSON_IsTrue(field(data, "ok")) && field(data, "ports"));
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(field(data, "items"), 0), "valveOpen")));
    std::string error;
    const auto close = parse(R"({"id":"water","open":false})");
    REQUIRE(controller_leak_set_valve(close.get(), error) == ControllerResult::Ok);
    REQUIRE(status(automatic()) == 409 && !backup_test::relay(0));
    REQUIRE(controller_leak_set_valve(close.get(), error) == ControllerResult::Ok);
    REQUIRE(status(open(revision, "water", R"(,"automatic":true,"closeSequence":1)")) == 409);
    REQUIRE(!backup_test::relay(0));
    const auto after = parse(f.call("GET", "/controllers/leaks").payload);
    const auto* zones = field(field(after.get(), "data"), "items");
    REQUIRE(field(cJSON_GetArrayItem(zones, 0), "closeSequence")->valueint == 2);
    REQUIRE(field(cJSON_GetArrayItem(zones, 1), "closeSequence")->valueint == 3);
    REQUIRE(status(open(revision, "water", R"(,"automatic":true,"closeSequence":2)")) == 200);
    REQUIRE(backup_test::relay(0));
    REQUIRE(status(f.call("POST", "/controllers/leaks/state", R"({"id":"water","value":true})"))
            == 404);
    REQUIRE(status(f.call("POST", "/hardware/relay", R"({"id":"rly-0/1","value":true})")) == 409);
    REQUIRE(status(f.call(
                "POST", "/controllers/leaks/valve", R"({"id":"water","open":false,"value":true})"))
            == 400);
    // A manual open must also latch an intervening pulse, even with no worker tick.
    const auto beforePulse = backup_test::fram_commits();
    backup_test::input(0, false);
    REQUIRE(status(open(revision, "water", R"(,"closeSequence":2)")) == 503);
    REQUIRE(!backup_test::relay(0));
    REQUIRE(backup_test::fram_commits() > beforePulse);
    backup_test::input(0, true);
    REQUIRE(status(open(revision)) == 409);
    REQUIRE(status(open(revision, "water", R"(,"closeSequence":2)")) == 409);
    REQUIRE(status(open(revision, "water", R"(,"closeSequence":3)")) == 503);
    REQUIRE(status(f.call("POST", "/controllers/leaks/valve", R"({"id":"water","open":false})"))
            == 200);
    const auto read = f.call("GET", "/controllers/leaks");
    REQUIRE(status(read) == 200);
    value = parse(read.payload);
    REQUIRE(cJSON_IsTrue(
        field(cJSON_GetArrayItem(field(field(value.get(), "data"), "items"), 0), "latched")));
}

/** @brief Confirm mode changes without bypassing output ownership or fault and incident latches. */
void heating_scene()
{
    Fixture f;
    constexpr const char* route = "/controllers/heating/enabled";
    const auto toggle = [&](unsigned revision, bool enabled) {
        return f.call("POST",
                      route,
                      R"({"baseRevision":)" + std::to_string(revision) + R"(,"value":)"
                          + (enabled ? "true}" : "false}"));
    };
    const auto configure = [&](unsigned revision, bool complete = true) {
        return f.call("POST",
                      "/controllers/heating",
                      R"({"baseRevision":)" + std::to_string(revision)
                          + R"(,"enabled":false,"boilerRelayId":"rly-0/4","pumpRelayId":"",)"
                            R"("floorThermostatIds":[],"airThermostatIds":)"
                          + (complete ? R"(["heat"])" : "[]") + R"(,"valveOpenDelaySeconds":2})");
    };
    REQUIRE(status(toggle(f.revision("heating"), true)) == 409);
    REQUIRE(status(configure(f.revision("heating"), false)) == 200);
    REQUIRE(status(toggle(f.revision("heating"), true)) == 409 && !backup_test::relay(3));
    REQUIRE(
        status(f.configure(
            "meteo",
            R"([{"id":"room","name":"Room","sensorType":"dht22","portId":"sens-0/1","address":""}])"))
        == 200);
    REQUIRE(
        status(f.configure(
            "thermostats",
            R"([{"id":"heat","name":"Heat","relayId":"rly-0/3","meteoId":"room","inputId":"","mode":"heating","setpointC":22,"hysteresisC":1}])"))
        == 200);
    REQUIRE(status(configure(f.revision("heating"))) == 200);
    auto revision = f.revision("heating");
    REQUIRE(status(toggle(revision - 1, true)) == 409);
    REQUIRE(status(f.call("POST", route, R"({"value":true})")) == 400);
    const auto body = R"({"baseRevision":)" + std::to_string(revision);
    REQUIRE(status(f.call("POST", route, body + R"(,"value":1})")) == 400);
    REQUIRE(status(f.call("POST", route, body + R"(,"value":true,"restart":true})")) == 400);

    backup_test::raw_put(kSettingsNvsNamespace, "boiler_alert", {3});
    const auto result = toggle(revision, true);
    REQUIRE(status(result) == 200 && !backup_test::relay(3));
    auto value = parse(result.payload);
    const auto* data = field(value.get(), "data");
    REQUIRE(cJSON_IsTrue(field(data, "ok")) && cJSON_IsTrue(field(data, "enabled")));
    ++revision;
    REQUIRE(static_cast<unsigned>(field(data, "revision")->valuedouble) == revision);
    REQUIRE(status(toggle(revision, true)) == 200 && f.revision("heating") == revision);
    value.reset(heating_alarm_status_json());
    REQUIRE(cJSON_IsTrue(field(value.get(), "sceneControl")));
    REQUIRE(static_cast<unsigned>(field(value.get(), "revision")->valuedouble) == revision);

    REQUIRE(hardware_io_set_relay("rly-0/4", true) == ESP_OK);
    backup_test::fail_commit();
    REQUIRE(status(toggle(revision, false)) == 503 && !backup_test::relay(3));
    REQUIRE(f.revision("heating") == revision);
    REQUIRE(status(toggle(revision, true)) == 409);
    REQUIRE(status(toggle(revision, false)) == 200);
    ++revision;
    REQUIRE(status(toggle(revision, false)) == 200 && f.revision("heating") == revision);
    REQUIRE(status(toggle(revision, true)) == 409);
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "boiler_alert")
            == std::vector<unsigned char>{3});
    REQUIRE(status(configure(revision)) == 200);
    REQUIRE(status(toggle(revision, true)) == 200 && !backup_test::relay(3));
}

std::size_t allocation_calls = 0;
std::size_t fail_allocation = 0;
std::size_t live_json_allocations = 0;

/**
 * @brief Count cJSON allocations and simulate a single failed allocation per status request.
 * @param bytes Number of bytes requested for the status document.
 * @return Allocated memory, or null on allocation failure.
 */
void* status_allocate(std::size_t bytes)
{
    if (++allocation_calls == fail_allocation)
        return nullptr;
    auto* pointer = std::malloc(bytes);
    if (pointer)
        ++live_json_allocations;
    return pointer;
}

/**
 * @brief Account for release of cJSON allocations from the isolated status test.
 * @param pointer Allocation to release.
 */
void status_free(void* pointer)
{
    if (pointer)
        --live_json_allocations;
    std::free(pointer);
}

/** @brief Exercise ownership of all status subtrees, including board pins, on allocation errors. */
void status_allocation_failures()
{
    const ManagementRequest request{"test-status", "native-boot", "GET", "/status"};
    cJSON_Hooks hooks{status_allocate, status_free};
    cJSON_InitHooks(&hooks);

    auto result = management_dispatch(request, {});
    REQUIRE(result.status == 200 && result.data);
    REQUIRE(field(field(result.data, "hardware"), "pinMap"));
    cJSON_Delete(result.data);
    REQUIRE(live_json_allocations == 0);
    const auto allocations_per_response = allocation_calls;
    for (std::size_t failure = 1; failure <= allocations_per_response; ++failure) {
        allocation_calls = 0;
        fail_allocation = failure;
        cJSON_Delete(management_dispatch(request, {}).data);
        REQUIRE(live_json_allocations == 0);
    }
    cJSON_InitHooks(nullptr);
}

}  // namespace

/**
 * @brief Select one isolated native regression case for CTest.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    const std::vector<std::pair<std::string, std::function<void()>>> cases = {
        {"leaks", leaks},
        {"heating_scene", heating_scene},
        {"reads", reads},
        {"status_allocation_failures", status_allocation_failures},
        {"validation", validation},
        {"replay", replay},
        {"config", config},
        {"controllers", controllers},
        {"ownership", ownership},
        {"relay_binding", relay_binding},
        {"scans", scans},
        {"user", user},
        {"time", clock_case},
        {"backup", backup},
        {"restore", restore},
        {"factory_reset", factory_reset},
        {"fragments", fragments},
        {"large", large},
        {"generation", generation}};
    try {
        REQUIRE(argc == 2);
        boot();
        for (const auto& entry : cases)
            if (entry.first == argv[1]) {
                entry.second();
                std::cout << "PASS " << entry.first << '\n';
                return 0;
            }
        throw std::runtime_error("Unknown management test");
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
