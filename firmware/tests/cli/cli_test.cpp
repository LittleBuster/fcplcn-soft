/**
 * @file cli_test.cpp
 * @brief USB console sessions, configuration commands and file transfers.
 */
// Exercise the real session with byte streams, persisted settings, controllers and web auth.
#include "../ota/stubs/esp_app_desc.h"
#include "../ota/stubs/esp_app_format.h"
#include "../ota/stubs/platform.h"
#include "cli/session.h"
#include "config/backup.h"
#include "config/config.h"
#include "controllers/socket_controller.h"
#include "driver/usb_serial_jtag.h"
#include "hardware/board_profile.h"
#include "hardware/usb_console.h"
#include "mbedtls/base64.h"
#include "platform/checksum.h"
#include "security/auth.h"
#include "services.h"
#include "system/firmware_update.h"
#include "test_platform.h"

#include <array>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <iostream>
#include <openssl/evp.h>
#include <sstream>
#include <stdexcept>

namespace {
using namespace fcplcn::cli;

#define REQUIRE(c)                                                                                 \
    do {                                                                                           \
        if (!(c))                                                                                  \
            throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__)        \
                                     + ": " #c);                                                   \
    } while (false)

/**
 * @brief Require a named JSON field and borrow its value.
 * @param node JSON node to inspect.
 * @param name Name of the requested property.
 * @return Borrowed pointer to the requested member.
 */
const cJSON* field(const cJSON* node, const char* name)
{
    return cJSON_GetObjectItemCaseSensitive(node, name);
}

/**
 * @brief Initialize the test system and its simulated devices.
 * @param fcplc_080806 Whether to select the FCPLC-080806 hardware profile.
 */
void boot(bool fcplc_080806)
{
    backup_test::reset();
    backup_test::set_mac_suffix(0x112233);
    REQUIRE(settings_store_init() == ESP_OK);
    REQUIRE(config_init() == ESP_OK);
    if (fcplc_080806) {
        Json request(cJSON_CreateObject(), cJSON_Delete);
        cJSON_AddNumberToObject(request.get(), "baseRevision", config_get().revision);
        cJSON_AddStringToObject(cJSON_AddObjectToObject(request.get(), "hardware"),
                                "boardId",
                                kFcplc080806BoardProfileId);
        std::string error;
        bool network = false;
        REQUIRE(config_update(request.get(), error, network) == ESP_OK);
    }
    REQUIRE(board_profile_activate(config_get().hardware.boardId));
    REQUIRE(auth_init() == ESP_OK);
    REQUIRE(socket_controller_init() == ESP_OK);
    backup_test::advance(100'000);
    socket_controller_test_step();
}

struct Console {
    std::string text;
    Output output{[](void* context, std::string_view chunk) {
                      static_cast<std::string*>(context)->append(chunk);
                  },
                  &text};
    Session session{output};
    std::int64_t now = 0;

    /**
     * @brief Pass input bytes to the USB console.
     * @param input Characters to deliver to the USB console.
     */
    void send(std::string_view input)
    {
        text.clear();
        session.poll(input, ++now, true);
    }

    /**
     * @brief Search captured terminal output for an expected fragment.
     * @param value Text expected in the console output.
     * @return True if the captured text contains the requested fragment.
     */
    bool has(std::string_view value) const
    {
        return text.find(value) != std::string::npos;
    }

    /**
     * @brief Authenticate the console by sending a username and password.
     * @param user Username entered at the console.
     * @param password Password supplied by the test account.
     */
    void login(const std::string& user = "admin", const std::string& password = "")
    {
        send("\r\n");
        REQUIRE(has("login: "));
        send(user + "\r\n");
        REQUIRE(has("Password: "));
        send(password + "\r\n");
        REQUIRE(password.empty() || !has(password));
        REQUIRE(has("FCPLCn# "));
    }
};

/**
 * @brief Check the text and layout returned by a help request.
 * @param c Console session used to exchange commands and replies.
 * @param input Console input that should print the help table.
 */
void check_help(Console& c, std::string_view input)
{
    c.send(input);
    std::istringstream lines(c.text);
    unsigned rows = 0;
    for (std::string line; std::getline(lines, line);) {
        if (line.compare(0, 2, "  ") != 0)
            continue;  // Ignore the echoed command and terminal prompts.
        ++rows;
        // All help glyphs, including Cyrillic, occupy one terminal cell each.
        std::string cells;
        for (unsigned char ch : line)
            if ((ch & 0xc0) != 0x80)
                cells.push_back(ch < 128 ? static_cast<char>(ch) : 'x');
        auto gap = cells.find("  ", 2);
        if (gap > 35)
            gap = 35;  // A long command may leave only one space before the description.
        if (cells.size() < 37 || cells.size() > 80 || cells[2] == ' ' || cells[35] != ' '
            || cells.find_first_not_of(' ', gap) != 36)
            throw std::runtime_error("Misaligned CLI help row: " + line);
    }
    REQUIRE(rows > 0);
}

// A response has one blank line between the echo and body and one before the next prompt.
/**
 * @brief Verify blank lines around command output and the next prompt.
 * @param c Console session used to exchange commands and replies.
 * @param echo Expected echoed command.
 */
void check_spacing(const Console& c, std::string echo)
{
    const auto prefix = echo + "\n\n";
    const auto prompt = c.text.rfind("\n\nFCPLCn");
    REQUIRE(c.text.compare(0, prefix.size(), prefix) == 0);
    REQUIRE(prompt != std::string::npos && prompt > prefix.size());
    REQUIRE(c.text.rfind('\n') == prompt + 1);
    REQUIRE(c.text[prefix.size()] != '\n' && c.text[prompt - 1] != '\n');
}

/** @brief Check blank lines between responses and prompts. */
void command_spacing()
{
    Console c;
    c.login();
    c.send("show user\r\n");
    REQUIRE(c.text == "show user\n\nlogin: admin\n\nFCPLCn# ");
    c.send("unknown-command\r");
    REQUIRE(c.has("Неизвестная команда"));
    check_spacing(c, "unknown-command");
    c.send("\r\n");
    REQUIRE(c.text == "\nFCPLCn# ");
    c.send("conf\r");
    REQUIRE(c.text == "conf\nFCPLCn conf# ");
    c.send("wifi\r");
    c.send("sta password\r");
    REQUIRE(c.text == "sta password\nPassword: ");
    c.send("not-echoed\r");
    REQUIRE(c.text == "\nFCPLCn conf(wifi)# ");
    c.send("end\r");
    REQUIRE(c.text == "end\nFCPLCn# ");
}

/**
 * @brief Verify command visibility and alignment within a configuration submenu.
 * @param c Console session used to exchange commands and replies.
 * @param submenu Whether the prompt is inside a configuration section.
 */
void config_help(Console& c, bool submenu)
{
    check_help(c, "?");
    REQUIRE(!c.has("show") && (!submenu || c.has("apply")));
    check_spacing(c, "?");
    check_help(c, "help\r");
    REQUIRE(!c.has("show"));
    check_spacing(c, "help");
    c.send("\t");
    REQUIRE(c.has("exit") && !c.has("show"));
    check_spacing(c, "");
    c.send("show ?");
    REQUIRE(c.has("end") && !c.has("show hardware"));
    check_spacing(c, "show ?");
    c.send("show help\r");
    REQUIRE(c.has("end") && !c.has("show hardware"));
    check_spacing(c, "show help");
    c.send("show \t");
    REQUIRE(c.text == "show ");  // No section completions even after the explicit prefix.
    c.send("\x7f\x7f\x7f\x7f\x7f");
}

/** @brief Check deletion and completion of commands in the terminal line editor. */
void editing()
{
    Console c;
    c.login();
    c.send("sh\t");
    REQUIRE(c.has("ow "));
    c.send("w\t");
    REQUIRE(c.has("ifi "));
    c.send("\r\n");
    REQUIRE(c.has("192.0.2.10"));

    c.send("show r\t");
    REQUIRE(c.has("rs485") && c.has("running-config"));
    // Choosing one of several matches must preserve the typed prefix.
    c.send("s485\r");
    REQUIRE(c.has("Режим CLIENT"));
    c.send("conf system\rname ГостинаяЮ\x08Я\x7f\r");
    c.send("show\r");
    REQUIRE(c.has("name: Гостиная\n"));
    c.send("end\r");

    c.send("conf w\t\r");
    REQUIRE(c.has("FCPLCn conf(wifi)# "));
    c.send("sta ss\t");
    REQUIRE(c.has("id "));
    c.send("Дом\rshow\r");
    REQUIRE(c.has("Дом"));
    c.send("sta p\t\r");
    REQUIRE(c.has("Password: "));
    c.send("\x1b[A\t");
    REQUIRE(c.text.empty());
    c.send("\x03");
    c.send("show har\t");
    REQUIRE(c.has("dware "));
    c.send("\x03");

    check_help(c, "?");
    REQUIRE(c.has("FCPLCn# "));
    c.send("\r");
    REQUIRE(!c.has("FCPLCn# "));
    c.send("\n");
    REQUIRE(!c.has("FCPLCn# "));
    check_help(c, "show ?\r\n");
    REQUIRE(c.has("FCPLCn# ") && c.text.find("FCPLCn# ") == c.text.rfind("FCPLCn# "));
}

/** @brief Check recall of commands using the arrow keys. */
void history()
{
    Console c;
    c.login();
    c.send("show user\rshow version\rshow version\rshow wifi");
    // A single arrow can span several USB packets.
    c.send("\x1b");
    c.send("[");
    c.send("A");
    REQUIRE(c.has("show version"));
    c.send("\x1b[A");
    REQUIRE(c.has("show user"));  // Consecutive duplicates occupy one slot.
    c.send("\x1b[B");
    REQUIRE(c.has("show version"));
    c.send("\x1b[");
    c.send("B");
    REQUIRE(c.has("show wifi"));
    c.send("\r");
    REQUIRE(c.has("192.0.2.10"));  // Enter must execute the restored draft.

    constexpr std::array<std::string_view, 11> commands{
        "show user",
        "show version",
        "show network",
        "show wifi",
        "show rs485",
        "show profiles",
        "show display",
        "show hardware",
        "show board",
        "show clock",
        "show firmware",
    };
    for (auto line : commands)
        c.send(std::string(line) + "\r");
    for (std::size_t i = commands.size() - 1; i > 0; --i) {
        c.send("\x1b[A");
        REQUIRE(c.has(commands[i]));
    }
    c.send("\x1b[A");
    REQUIRE(!c.has(commands.front()));
    c.send("\r");
    REQUIRE(c.has("test-build"));
    c.send("logout\r");
    c.login();
    c.send("\x1b[A");
    REQUIRE(!c.has("show "));
}

/** @brief Check exclusion of sensitive inputs from command recall. */
void private_history()
{
    Console c;
    REQUIRE(auth_change_user("", "private-login", std::string("login-secret")) == AuthResult::Ok);
    c.login("private-login", "login-secret");
    const auto recall = [&] {
        std::string arrows;
        for (int i = 0; i < 10; ++i)
            arrows += "\x1b[A";
        c.send(arrows);
    };
    recall();
    REQUIRE(!c.has("private-login") && !c.has("login-secret"));

    c.send("conf wifi\rsta password\rhidden-wifi\rsta password accidental-inline\r");
    recall();
    REQUIRE(!c.has("hidden-wifi") && !c.has("accidental-inline"));
    c.send("\x03");
    c.send("conf user\rpasswd\rnew-secret\rnew-secret\r");
    recall();
    REQUIRE(!c.has("new-secret"));
    c.send("\x03");
    c.send("restore 2 0\rRESTORE\re30=\r");  // Deliberately invalid CRC, no commit.
    REQUIRE(c.has("ERR ") && !cli_test::restarts);
    recall();
    REQUIRE(!c.has("RESTORE") && !c.has("e30="));
}

/** @brief Check console behavior during a USB link interruption. */
void usb_link()
{
    namespace usb = fcplcn::usb;
    using namespace usb_test;
    REQUIRE(usb::init() == ESP_OK && usb::connected() && ticks == 0);
    Console c;
    c.login();
    c.text.clear();
    for (char ch : std::string_view("show ")) {
        if (ch == ' ')
            link_at = ticks + 3;
        c.session.poll({&ch, 1}, ++c.now, usb::connected());
    }
    REQUIRE(ticks == 3 && c.session.active() && c.text == "show ");
    link_at = ticks + 2;
    REQUIRE(usb::send(c.text) == usb::SendResult::Sent && sent == "show " && writes == 1);
    c.send("usb\r");
    REQUIRE(c.has("Краткие потери сигнала") && c.has("FCPLCn# "));
    REQUIRE(usb::diagnostics().recovered >= 2);

    results = {0};
    REQUIRE(usb::send("usb") == usb::SendResult::Sent && sent == "show usb" && writes == 3);
    results = {0, 0};
    REQUIRE(usb::send("x") == usb::SendResult::WriteFailed && writes == 5 && sent == "show usb");
    results = {2};
    REQUIRE(usb::send("abc") == usb::SendResult::WriteFailed && writes == 6
            && sent == "show usbab");
    REQUIRE(usb::diagnostics().retries == 2 && usb::diagnostics().failures >= 2);

    c.send("show ");
    const auto start = ticks;
    link_at = ticks + 100;
    c.session.poll({}, ++c.now, usb::connected());
    REQUIRE(!c.session.active() && ticks - start == 5);  // 40 ms plus one tick boundary.
    REQUIRE(usb::send("x") == usb::SendResult::Disconnected && writes == 6
            && usb::diagnostics().disconnects);
    link_at = ticks;
    c.send("user\r");
    REQUIRE(c.has("login: ") && !c.has("admin") && !c.has("FCPLCn# "));
}

/** @brief Check console login, prompt transitions and explicit logout. */
void session()
{
    Console c;
    c.send("show user");
    REQUIRE(!c.session.active() && c.text.empty());
    c.send("\r\nadmin\r\nwrong-secret\r\n");
    REQUIRE(c.has("login: ") && !c.has("wrong-secret") && !c.has("FCPLCn#"));
    backup_test::advance(60'000'000);
    c.send("admin\r\n\r\n");
    REQUIRE(c.has("FCPLCn# "));
    check_help(c, "?");
    REQUIRE(c.has("conf") && c.has("logout") && c.has("show user"));
    check_spacing(c, "?");
    check_help(c, "help\r");
    REQUIRE(c.has("show hardware") && c.has("show rs485"));
    check_spacing(c, "help");
    check_help(c, "show ?");
    REQUIRE(c.has("show rs485") && c.has("show hardware"));
    check_help(c, "conf ?");
    check_help(c, "clock\r");
    c.send("conf\r");
    config_help(c, false);
    c.send("end\r");

    struct Draft {
        std::string mode, edit, expected;
    };

    const Draft drafts[] = {
        {"wifi", "sta ssid DraftWiFi", "DraftWiFi"},
        {"hub", "host draft.local", "draft.local"},
        {"system", "name DraftPLC", "DraftPLC"},
        {"rs485", "baud 19200", "19200"},
        {"user", "username draft-user", "draft-user"},
        {"ethernet", "ip 192.0.2.81", "192.0.2.81"},
    };
    for (const auto& draft : drafts) {
        if (draft.mode == "ethernet" && !board_profile_active().w5500.present)
            continue;
        c.send("conf " + draft.mode + "\r");
        REQUIRE(c.has("conf(" + draft.mode + ")# "));
        config_help(c, true);
        c.send(draft.edit + "\r");
        c.send("show\r");
        REQUIRE(c.has(draft.expected));
        check_spacing(c, "show");
        c.send("end\r");
    }
    c.send("conf wifi\rsta ssid unsaved\r\x03");
    REQUIRE(c.has("FCPLCn# ") && config_get().wifi.sta.ssid != "unsaved");
    c.send("conf system\rname " + std::string(1100, 'a') + "\rapply\r");
    REQUIRE(c.has("FCPLCn# ") && config_get().device.name == "FCPLCn");
    c.send("logout\r\n");
    REQUIRE(!c.session.active());
    c.login();
    c.send("show ");
    c.session.poll("", c.now += 3'600'000, true);
    REQUIRE(c.session.active() && c.text == "show ");
    c.send("user\r");
    REQUIRE(c.has("login: admin") && c.has("FCPLCn# "));
    c.send("conf wifi\rsta ssid Untouched\rsta password\rhidden");
    REQUIRE(!c.has("hidden"));
    c.session.poll("", c.now += 300'000, true);
    REQUIRE(c.session.active() && !c.has("hidden"));
    c.send("value\rshow\r");
    REQUIRE(c.has("Untouched") && !c.has("hidden") && !c.has("value"));
    c.send("exit\r\n");
    REQUIRE(c.has("FCPLCn conf# ") && !c.has("login: "));
    c.send("exit\r\n");
    REQUIRE(c.has("FCPLCn# ") && !c.has("login: "));
    c.send("exit\r\n");
    REQUIRE(c.session.active() && c.has("Сеанс завершён.") && c.has("login: "));
    REQUIRE(c.text.find("login: ") == c.text.rfind("login: "));
    c.text.clear();
    c.session.poll("", c.now += 3'600'000, true);
    REQUIRE(c.session.active() && c.text.empty());
    c.send("admin\r\n\r\n");
    REQUIRE(c.has("FCPLCn# "));
    c.send("\x1b[A");
    REQUIRE(c.text.empty());
    c.session.poll("", c.now, false);
    REQUIRE(!c.session.active());
    c.login();
    c.send("\x04");
    REQUIRE(!c.session.active());
    command_spacing();
    editing();
    history();
    private_history();
}

/** @brief Check account changes and credential validation. */
void user()
{
    Console c;
    REQUIRE(auth_change_user("", "owner", std::string("old-secret")) == AuthResult::Ok);
    c.login("owner", "old-secret");
    c.send("conf user\rusername operator\rpasswd\rnew-secret\rdifferent\rshow\r");
    REQUIRE(c.has("не совпадают") && !c.has("new-secret") && !c.has("different"));
    c.send("password\rnew-secret\rnew-secret\rapply\r");
    REQUIRE(!c.has("new-secret") && c.has("Current password: "));
    REQUIRE(auth_get_username() == "owner");
    c.send("wrong-old-password\r");
    REQUIRE(!c.has("wrong-old-password") && auth_get_username() == "owner");
    backup_test::advance(60'000'000);
    c.send("apply\r");
    REQUIRE(c.has("Current password: "));
    c.send("old-secret\r\n");
    REQUIRE(!c.has("old-secret") && !c.session.active());
    REQUIRE(auth_get_username() == "operator");
    httpd_req_t request;
    AuthCookie cookie;
    REQUIRE(auth_login(&request, "operator", "new-secret", cookie) == AuthResult::Ok);
    c.login("operator", "new-secret");
    c.send("conf wifi\rsta ssid stale\r");
    REQUIRE(auth_change_user("new-secret", "operator", std::string("changed")) == AuthResult::Ok);
    c.send("apply\r");
    REQUIRE(!c.session.active() && config_get().wifi.sta.ssid != "stale");
}

/** @brief Check wired and wireless configuration commands. */
void network()
{
    Console c;
    c.login();
    c.send("conf wifi\rsta enable\rsta ssid \"My WiFi\"\rsta password\r");
    REQUIRE(c.has("FCPLCn conf(wifi)# ") && c.has("Password: "));
    c.send("wifi-secret\rshow\r");
    REQUIRE(!c.has("wifi-secret") && c.has("My WiFi") && !config_get().wifi.sta.enabled);
    Console uploader;
    uploader.login();
    uploader.send("ota 1000 " + std::string(64, '0') + "\rOTA\r");
    REQUIRE(uploader.has("READY "));
    c.send("apply\r");
    REQUIRE(!config_get().wifi.sta.enabled && !cli_test::networkApplies);
    uploader.send("\x03");
    c.send("apply\r");
    REQUIRE(c.has("FCPLCn# ") && cli_test::networkApplies == 1);
    const auto sta = config_get().wifi.sta;
    REQUIRE(sta.enabled && sta.ssid == "My WiFi" && sta.password == "wifi-secret");
    c.send("conf\rethernet\rdhcp off\rip 192.168.11.20\rgateway 192.168.11.1\rwrite\r");
    REQUIRE(!config_get().ethernet.dhcp && config_get().ethernet.ip == "192.168.11.20");
    c.send(
        "conf hub\rhost broker.local\rport 1884\rusername plc\rpassword\rbroker-secret\rshow\rapply\r");
    REQUIRE(!c.has("broker-secret"));
    const auto broker = config_get().linux;
    REQUIRE(broker.host == "broker.local" && broker.port == 1884 && broker.username == "plc"
            && broker.password == "broker-secret");
    c.send("show network\rshow running-config\r");
    REQUIRE(c.has("192.0.2.10") && c.has("My WiFi") && c.has("broker.local"));
    REQUIRE(!c.has("wifi-secret") && !c.has("broker-secret"));
    c.send("conf wifi\rap channel 5\rapply\r");
    REQUIRE(config_get().wifi.ap.channel == 5 && config_get().wifi.sta.password == "wifi-secret");
    c.send("conf wifi\rsta password\rshort\rapply\r");
    REQUIRE(config_get().wifi.sta.password == "wifi-secret" && c.has("conf(wifi)"));
}

/** @brief Check system information and maintenance settings. */
void test_system()
{
    Console c;
    c.login();
    c.send(
        "conf system\rname \"Мой ПЛК\"\rtimezone UTC-3\rntp off\rntp server clock.local\rapply\r");
    const auto config = config_get();
    REQUIRE(config.device.name == "Мой ПЛК" && config.time.timezone == "UTC-3");
    REQUIRE(!config.time.ntpEnabled && config.time.ntpServer == "clock.local");
    REQUIRE(cli_test::timeApplies == 1);
    c.send("show system\rshow hardware\r");
    REQUIRE(c.has("test-build") && c.has("321123") && c.has(board_profile_active().id));
    c.send("conf system\rname stale\r");
    Json concurrent(cJSON_Parse(R"({"device":{"name":"from web"}})"), cJSON_Delete);
    cJSON_AddNumberToObject(concurrent.get(), "baseRevision", config.revision);
    bool changed = false;
    std::string error;
    REQUIRE(config_update(concurrent.get(), error, changed) == ESP_OK);
    c.send("apply\r");
    REQUIRE(config_get().device.name == "from web" && c.has("conf(system)"));
    c.text.clear();
    c.output.line("ssid\x1b[2J\r\nnext");
    REQUIRE(c.text == "ssid?[2J??next\n");
}

/**
 * @brief Retrieve the status of the configured weather sensors.
 * @return Weather sensor status document.
 */
Json meteo()
{
    return Json(controller_status_json(ControllerKind::Meteo, false), cJSON_Delete);
}

/** @brief Check serial configuration commands and accepted parameter ranges. */
void rs485()
{
    Console c;
    c.login();
    Json request(cJSON_Parse(R"({"enabled":true,"items":[
        {"id":"hall","name":"Hall","portId":"sens-0/1","sensorType":"dht22","address":""},
        {"id":"supply","name":"Supply","portId":"rs485","sensorType":"modbus_rtu","address":"",
        "modbus":{"address":23,"channel":1,"function":4,"temperatureRegister":4,
                  "temperatureScale":0.125,"humidityRegister":null,"humidityScale":1}}
    ]})"),
                 cJSON_Delete);
    const auto save = [&] {
        const auto status = meteo();
        cJSON_DeleteItemFromObjectCaseSensitive(request.get(), "baseRevision");
        cJSON_AddNumberToObject(
            request.get(), "baseRevision", field(status.get(), "revision")->valuedouble);
        std::string error;
        REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error)
                == ControllerResult::Ok);
    };
    save();
    c.send("conf rs485\rbaud 19200\rparity odd\rstop-bits 2\rmode server\raddress 8\r");
    c.send("show sources\r");
    REQUIRE(c.has("Hall") && c.has("lights") && !c.has("Supply"));
    c.send("baud 9600junk\raddress 248\rchannel 1 cpu\rchannel 1 meteo hall humidity\r"
           "channel 2 cpu\rno channel 2\rcontrol 1 lights lamp\rshow\r");
    REQUIRE(c.has("19200") && c.has("humidity"));
    REQUIRE(!cJSON_IsTrue(field(field(meteo().get(), "rs485Server"), "enabled")));
    c.send("apply\r");
    REQUIRE(c.has("FCPLCn# "));
    const auto status = meteo();
    const auto* bus = field(status.get(), "rs485");
    REQUIRE(field(bus, "baudRate")->valueint == 19200 && field(bus, "stopBits")->valueint == 2);
    REQUIRE(std::string_view(field(bus, "parity")->valuestring) == "odd");
    const auto* server = field(status.get(), "rs485Server");
    REQUIRE(cJSON_IsTrue(field(server, "enabled")) && field(server, "address")->valueint == 8);
    REQUIRE(cJSON_GetArraySize(field(server, "channels")) == 1);
    REQUIRE(cJSON_GetArraySize(field(server, "controls")) == 1);
    const auto* sensors = field(status.get(), "items");
    REQUIRE(cJSON_IsTrue(field(status.get(), "enabled")) && cJSON_GetArraySize(sensors) == 2);
    const auto* binding = field(cJSON_GetArrayItem(sensors, 1), "modbus");
    REQUIRE(field(binding, "temperatureScale")->valuedouble == 0.125);
    REQUIRE(cJSON_IsNull(field(binding, "humidityRegister")));
    c.send("show rs485\r");
    REQUIRE(c.has("crcErrors") && c.has("Supply") && c.has("lamp"));
    c.send("conf rs485\rbaud 38400\r");
    cJSON_SetBoolValue(cJSON_GetObjectItemCaseSensitive(request.get(), "enabled"), false);
    save();
    c.send("apply\r");
    const auto concurrent = meteo();
    REQUIRE(c.has("conf(rs485)") && cJSON_IsFalse(field(concurrent.get(), "enabled")));
    REQUIRE(field(field(concurrent.get(), "rs485"), "baudRate")->valueint == 19200);
}

/** @brief Check display and manual setting of PLC time. */
void test_clock()
{
    Console c;
    c.login();
    c.send("clock set 2024-02-29 07:00:00\r");
    REQUIRE(c.has("OK clock\n") && c.has("rtc") && c.has("pool.ntp.org"));
    REQUIRE(cli_test::lastEpoch == 1709164800 && cli_test::expectedZone == "UTC-7");
    for (const auto* invalid : {"2025-02-29 07:00:00",
                                "2024-03-01 24:00:00",
                                "2024-03-01 00:00:60",
                                "2024-01-01 06:59:59",
                                "unix 1704067199",
                                "unix 4102444800",
                                "unix 1704067200x"}) {
        c.send(std::string("clock set ") + invalid + "\r");
        REQUIRE(!c.has("OK clock") && cli_test::clockWrites == 1);
    }
    c.send("clock set unix 4102444799\r");
    REQUIRE(cli_test::lastEpoch == 4102444799LL && cli_test::expectedZone.empty());
    c.send("conf system\rtimezone CET-1CEST,M3.5.0,M10.5.0/3\rapply\r");
    c.send("clock set 2026-03-01 12:00:00\r");
    REQUIRE(!c.has("OK clock") && cli_test::clockWrites == 2);
    REQUIRE(setenv("TZ", config_get().time.timezone.c_str(), 1) == 0);
    tzset();
    c.send("clock set 2026-03-29 02:30:00\rclock set 2026-10-25 02:30:00\r");
    REQUIRE(!c.has("OK clock") && cli_test::clockWrites == 2);
    c.send("clock set 2026-10-25 03:30:00\r");
    REQUIRE(c.has("OK clock") && cli_test::clockWrites == 3);
}

// Exercise confirmations through the same authenticated line editor used for passwords.
/** @brief Check maintenance operations and explicit confirmation handling. */
void maintenance()
{
    Console c;
    c.login();
    c.send("show firmware\r");
    REQUIRE(c.has("runningPartition") && c.has("ota_0") && !c.has("uploadId"));
    c.send("reboot\r");
    REQUIRE(c.has("CONFIRM REBOOT") && !cli_test::restarts);
    c.send("yes\r");
    REQUIRE(c.has("ERR ") && !cli_test::restarts);
    c.send("factory-reset\r\x03");
    REQUIRE(c.has("FCPLCn# ") && !cli_test::restarts && !settings_restore_pending());
    c.send("reboot\r");
    c.session.poll("", c.now += 300'000, true);
    REQUIRE(c.session.active() && c.has("ERR ") && c.has("FCPLCn# "));
    c.send("REBOOT\r");
    REQUIRE(!cli_test::restarts && c.has("CONFIRM REBOOT"));
    c.send("\x04");
    c.login();
    c.send("factory-reset\r");
    REQUIRE(auth_change_user("", "other", std::nullopt) == AuthResult::Ok);
    c.send("FACTORY-RESET\r");
    REQUIRE(!cli_test::restarts && !settings_restore_pending() && !c.session.active());
    c.login("other");
    c.send("reboot\rREBOOT\r");
    REQUIRE(c.has("OK reboot") && cli_test::restarts == 1);
}

/** @brief Check restoration of factory settings after explicit confirmation. */
void factory_reset()
{
    Console c;
    c.login();
    c.send("factory-reset\r");
    REQUIRE(c.has("CONFIRM FACTORY-RESET"));
    backup_test::fail_commit();
    c.send("FACTORY-RESET\r");
    REQUIRE(c.has("ERR ") && !cli_test::restarts && !settings_restore_pending());
    // A failed commit must release the restart reservation.
    c.send("factory-reset\rFACTORY-RESET\r");
    REQUIRE(c.has("OK reboot") && cli_test::restarts == 1 && settings_restore_pending());
}

/**
 * @brief Encode a binary test file for USB transfer.
 * @param bytes Binary payload for this operation.
 * @return Base64 representation of the supplied bytes.
 */
std::string encode(std::string_view bytes)
{
    std::string result((bytes.size() + 2) / 3 * 4 + 1, '\0');
    result.resize(EVP_EncodeBlock(reinterpret_cast<unsigned char*>(result.data()),
                                  reinterpret_cast<const unsigned char*>(bytes.data()),
                                  static_cast<int>(bytes.size())));
    return result;
}

// Follow the wire protocol, including the offset acknowledgement before each next frame.
/**
 * @brief Deliver a test file in chunks to the receiving session.
 * @param c Console session used to exchange commands and replies.
 * @param bytes Binary payload for this operation.
 */
void upload(Console& c, std::string_view bytes)
{
    constexpr auto chunk = 576U;
    REQUIRE(c.has("CONFIRM RESTORE\nREADY 576\n") || c.has("CONFIRM OTA\nREADY 576\n"));
    for (std::size_t offset = 0; offset < bytes.size(); offset += chunk) {
        const auto frame = encode(bytes.substr(offset, chunk));
        c.send(frame + "\r");
        REQUIRE(!c.has(frame));
        if (offset + chunk < bytes.size())
            REQUIRE(c.text == "ACK " + std::to_string(offset + chunk) + "\n");
    }
}

/**
 * @brief Calculate the checksum expected by the transfer protocol.
 * @param bytes Binary payload for this operation.
 * @return CRC-32 of the file bytes.
 */
std::uint32_t checksum(std::string_view bytes)
{
    return fcplcn::util::crc32(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size());
}

/** @brief Check console backup export and import. */
void backup_restore()
{
    Console c;
    c.login();
    c.send("conf wifi\rsta ssid Lab\rsta password\rbackup-secret\rapply\r");
    c.send("backup\r");
    REQUIRE(c.has("CONFIRM BACKUP") && !c.has("DATA "));
    c.send("yes\r");
    REQUIRE(c.has("ERR ") && !c.has("DATA "));
    c.send("backup\rBACKUP\r");
    REQUIRE(c.has("OK backup") && !c.has("backup-secret"));
    REQUIRE(c.has("CONFIRM BACKUP\nBACKUP "));
    const auto header = c.text.find("\nBACKUP ");
    REQUIRE(header != std::string::npos);
    REQUIRE(c.text.find("\n\n", header) > c.text.find("OK backup"));
    std::istringstream input(c.text.substr(header + 1));
    std::string word, encoded, bytes;
    std::size_t size = 0;
    std::uint32_t crc = 0;
    REQUIRE(input >> word >> size >> crc);
    REQUIRE(size > 576 && size <= kBackupMaxDocumentBytes);
    while (input >> word && word == "DATA") {
        REQUIRE(input >> encoded);
        std::array<unsigned char, 576> decoded{};
        std::size_t count = 0;
        REQUIRE(mbedtls_base64_decode(decoded.data(),
                                      decoded.size(),
                                      &count,
                                      reinterpret_cast<const unsigned char*>(encoded.data()),
                                      encoded.size())
                == 0);
        bytes.append(reinterpret_cast<const char*>(decoded.data()), count);
    }
    REQUIRE(word == "OK" && bytes.size() == size && crc == checksum(bytes));
    REQUIRE(bytes.find("backup-secret") != std::string::npos);

    const auto restore = "restore " + std::to_string(size) + " ";
    const auto request = restore + std::to_string(crc) + "\rRESTORE\r";
    c.send("restore " + std::to_string(kBackupMaxDocumentBytes + 1) + " 0\r");
    REQUIRE(c.has("ERR ") && !c.has("CONFIRM "));
    c.send(restore + std::to_string(crc ^ 1U) + "\rRESTORE\r");
    upload(c, bytes);
    REQUIRE(c.has("ERR ") && !cli_test::restarts && !settings_restore_pending());
    c.send(request);
    c.send(std::string(768, '!') + "\r");
    REQUIRE(c.has("ERR ") && !c.has("!!!") && !cli_test::restarts);
    c.send(request);
    upload(c, bytes);
    REQUIRE(c.has("OK reboot") && cli_test::restarts == 1 && settings_restore_pending());
}

// Use the OTA fixture's SDK ABI, including the app descriptor that the production
// image gate checks before erasing anything. The final chunk has Base64 padding.
/**
 * @brief Build reproducible bytes for a firmware upload.
 * @return Synthetic firmware image for the selected transfer case.
 */
std::string image()
{
    std::string bytes(1300, 'x');
    esp_image_header_t header{};
    header.magic = ESP_IMAGE_HEADER_MAGIC;
    header.segment_count = 1;
    header.chip_id = ESP_CHIP_ID_ESP32S3;
    esp_image_segment_header_t segment{0x3c000000, static_cast<std::uint32_t>(bytes.size() - 32)};
    esp_app_desc_t descriptor{};
    descriptor.magic_word = ESP_APP_DESC_MAGIC_WORD;
    std::strcpy(descriptor.project_name, "FCPLCn");
    std::strcpy(descriptor.version, "1.2.3");
    std::memcpy(bytes.data(), &header, sizeof(header));
    std::memcpy(bytes.data() + sizeof(header), &segment, sizeof(segment));
    std::memcpy(bytes.data() + sizeof(header) + sizeof(segment), &descriptor, sizeof(descriptor));
    return bytes;
}

/** @brief Check the console firmware update workflow. */
void ota()
{
    Console c;
    c.login();
    const auto bytes = image();
    const auto command = "ota " + std::to_string(bytes.size()) + " ";
    const auto bad_hash = command + std::string(64, '0') + "\rOTA\r";
    c.send(bad_hash);
    REQUIRE(c.has("READY 576") && !c.has("uploadId") && !ota_test::begins);
    c.send(encode(std::string(576, 'x')) + "\r");
    REQUIRE(c.has("ERR ") && !ota_test::begins && !firmware_update_busy());
    c.send(bad_hash);
    c.send(encode(bytes.substr(0, 576)) + "\r");
    REQUIRE(c.has("ACK 576") && firmware_update_busy());
    c.send("\x03");
    REQUIRE(!firmware_update_busy() && ota_test::aborts == 1);
    c.send(bad_hash);
    c.session.poll("", c.now, false);
    REQUIRE(!firmware_update_busy() && !c.session.active());
    c.login();
    c.send(bad_hash);
    upload(c, bytes);
    REQUIRE(c.has("ERR ") && !cli_test::restarts && !ota_test::selections);
    ota_test::reset();
    std::array<unsigned char, 32> digest{};
    unsigned size = 0;
    REQUIRE(EVP_Digest(bytes.data(), bytes.size(), digest.data(), &size, EVP_sha256(), nullptr)
            == 1);
    REQUIRE(size == digest.size());
    std::string sha;
    constexpr char hex[] = "0123456789abcdef";
    for (unsigned char byte : digest) {
        sha += hex[byte >> 4];
        sha += hex[byte & 15];
    }
    c.send(command + sha + "\rOTA\r");
    upload(c, bytes);
    REQUIRE(c.has("OK reboot") && cli_test::restarts == 1 && ota_test::selections == 1);
    REQUIRE(ota_test::flash.size() == bytes.size()
            && std::memcmp(ota_test::flash.data(), bytes.data(), bytes.size()) == 0);
}

/** @brief Check commands supported by the FCPLC-080806 board profile. */
void fcplc_080806()
{
    Console c;
    c.login();
    c.send("show board\r");
    REQUIRE(c.has(kFcplc080806BoardProfileId));
    c.send("show rs485\rconf rs485\r");
    REQUIRE(c.has("RS-485 недоступен") && !c.has("conf(rs485)#"));
    c.send("conf ethernet\r");
    REQUIRE(c.has("нет Ethernet") && !c.has("conf(ethernet)#"));
    c.send("conf wifi\rsta ssid Lab\rsta enable\rapply\r");
    REQUIRE(config_get().wifi.sta.enabled && config_get().wifi.sta.ssid == "Lab");
}
}  // namespace

/**
 * @brief Start the selected USB console conversation against simulated services.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    try {
        REQUIRE(argc == 2);
        const std::string_view name = argv[1];
        boot(name == "fcplc_080806");
        if (name == "session")
            session();
        else if (name == "usb")
            usb_link();
        else if (name == "user")
            user();
        else if (name == "network")
            network();
        else if (name == "system")
            test_system();
        else if (name == "rs485")
            rs485();
        else if (name == "clock")
            test_clock();
        else if (name == "maintenance")
            maintenance();
        else if (name == "factory_reset")
            factory_reset();
        else if (name == "backup_restore")
            backup_restore();
        else if (name == "ota")
            ota();
        else if (name == "fcplc_080806")
            fcplc_080806();
        else
            throw std::runtime_error("unknown test");
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
