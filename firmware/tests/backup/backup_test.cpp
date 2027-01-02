/**
 * @file backup_test.cpp
 * @brief Configuration backup, legacy migration and atomic restore behavior.
 */
#include "config/backup.h"
#include "config/config.h"
#include "security/auth.h"
#include "controllers/socket_controller.h"
#include "controllers/controller_internal.h"
#include "config/settings_store.h"
#include "config/startup_config_codec.h"
#include "hardware/board_profile.h"
#include "test_platform.h"
#include "cJSON.h"
#include "meteo_fake.h"
#include "modbus_meteo_fake.h"
#include "ibutton_fake.h"
#include "config/state_journal.h"
#include "platform/checksum.h"
#include "esp_timer.h"
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <functional>
#include <future>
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
 * @brief Borrow a required JSON field for an intentional test mutation.
 * @param j JSON object containing the requested data.
 * @param key Name of the requested entry.
 * @return Borrowed pointer to the member to be changed.
 */
cJSON* mutable_field(cJSON* j, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(j, key);
}

/**
 * @brief Read a required JSON string from a backup document.
 * @param j JSON object containing the requested data.
 * @param key Name of the requested entry.
 * @return Text representation used in the test.
 */
std::string text(const cJSON* j, const char* key)
{
    const auto* p = cJSON_GetStringValue(field(j, key));
    REQUIRE(p);
    return p;
}

/**
 * @brief Serialize a JSON fixture for a service request or comparison.
 * @param j JSON object containing the requested data.
 * @return Serialized JSON document.
 */
std::string print(const cJSON* j)
{
    char* s = cJSON_PrintUnformatted(j);
    REQUIRE(s);
    std::string out = s;
    cJSON_free(s);
    return out;
}

/**
 * @brief Read a test JSON document and require successful parsing.
 * @param s Serialized JSON document.
 * @return Owned JSON tree for the supplied document.
 */
Json parse(const std::string& s)
{
    Json j(cJSON_Parse(s.c_str()), cJSON_Delete);
    REQUIRE(j);
    return j;
}

/**
 * @brief Duplicate a JSON document before applying test mutations.
 * @param j JSON object containing the requested data.
 * @return Independent copy of the JSON value.
 */
Json copy(const cJSON* j)
{
    Json out(cJSON_Duplicate(j, true), cJSON_Delete);
    REQUIRE(out);
    return out;
}

/**
 * @brief Export the currently active settings as a backup document.
 * @return Complete backup document.
 */
Json document()
{
    std::string error;
    Json j(backup_export_json(error), cJSON_Delete);
    if (!j)
        throw std::runtime_error(error);
    return j;
}

/**
 * @brief Collect the current state exposed by the test subject.
 * @return Collected settings from the test store.
 */
SettingsSnapshot snapshot()
{
    SettingsSnapshot s;
    REQUIRE(settings_store_snapshot(s) == ESP_OK);
    return s;
}

/** @brief Advance the firmware worker through a test cycle. */
void step()
{
    backup_test::advance(100'000);
    socket_controller_test_step();
}

/**
 * @brief Initialize the test system and its simulated devices.
 * @param fresh Whether to initialize an empty test store.
 * @param suffix Suffix identifying the simulated board.
 * @param board Board profile for this boot.
 * @param card Removable storage fixture available at boot.
 */
void boot(bool fresh = false,
          unsigned suffix = 0x112233,
          const char* board = nullptr,
          const SettingsSnapshot* card = nullptr)
{
    socket_controller_test_reset();
    auth_test_reset();
    settings_store_test_reset();
    meteo_fake::reset();
    modbus_meteo_fake::reset();
    ibutton_fake::reset();
    backup_test::clear_pending();
    if (fresh)
        backup_test::reset();
    else
        backup_test::reboot_hardware();
    backup_test::set_mac_suffix(suffix);
    REQUIRE(settings_store_init() == ESP_OK);
    if (card)
        REQUIRE(settings_store_load_card(*card) == ESP_OK);
    REQUIRE(config_init() == ESP_OK);
    if (board) {
        auto patch = parse(std::string("{\"hardware\":{\"boardId\":\"") + board + "\"}}");
        cJSON_AddNumberToObject(patch.get(), "baseRevision", config_get().revision);
        std::string error;
        bool network_changed = false;
        REQUIRE(config_update(patch.get(), error, network_changed) == ESP_OK);
    }
    REQUIRE(board_profile_activate(config_get().hardware.boardId));
    REQUIRE(auth_init() == ESP_OK);
    REQUIRE(socket_controller_init() == ESP_OK);
    step();
}

/**
 * @brief Apply the fixture configuration for the upcoming cases.
 * @param body Request body used by the test.
 */
void configure(const std::string& body)
{
    auto j = parse(body);
    cJSON_AddNumberToObject(j.get(), "baseRevision", config_get().revision);
    std::string error;
    bool network = false;
    REQUIRE(config_update(j.get(), error, network) == ESP_OK);
}

/**
 * @brief Inspect the stored socket controller revision.
 * @return Stored revision of the socket configuration.
 */
unsigned socket_revision()
{
    Json j(socket_controller_status_json(), cJSON_Delete);
    return static_cast<unsigned>(field(j.get(), "revision")->valuedouble);
}

/** @brief Check selection of the persistent settings source on boot. */
void startup_storage_policy()
{
    settings_store_test_reset();
    backup_test::reset();
    std::string board;
    bool first_ap = false;
    REQUIRE(config_boot_board(board, &first_ap) == ESP_ERR_NVS_NOT_FOUND);
    REQUIRE(board.empty() && first_ap && backup_test::nvs_commits() == 0);
    REQUIRE(config_select_first_board(kCurrentBoardProfileId) == ESP_OK);
    const auto setup_commits = backup_test::nvs_commits();
    settings_store_test_reset();
    REQUIRE(config_boot_board(board, &first_ap) == ESP_OK);
    REQUIRE(board == kCurrentBoardProfileId && first_ap);
    REQUIRE(backup_test::nvs_commits() == setup_commits);

    boot(true);
    configure(R"({"device":{"name":"NVS config"}})");
    static SettingsSnapshot card;
    static bool available = true;
    static bool write_failure = false;
    settings_store_configure_card({
        [] {
            return available;
        },
        [](const SettingsSnapshot& next) {
            if (write_failure)
                return ESP_FAIL;
            card = next;
            return ESP_OK;
        },
    });
    const auto original = snapshot();
    const auto automatic = settings_store_storage_status();
    REQUIRE(automatic.target == SettingsSaveTarget::Auto);
    REQUIRE(automatic.source == SettingsSaveTarget::Nvs);
    REQUIRE(automatic.effectiveTarget == SettingsSaveTarget::Sd && automatic.sdAvailable);
    REQUIRE(config_storage_select(parse(R"({"target":"auto","saveCurrent":true})").get())
            == ESP_OK);
    REQUIRE(card.sections == original.sections && card.generation == original.generation);

    configure(R"({"device":{"name":"SD config"},"wifi":{"enabled":false}})");
    const auto saved_card = card;
    write_failure = true;
    REQUIRE(config_storage_select(parse(R"({"target":"sd","saveCurrent":true})").get())
            == ESP_FAIL);
    REQUIRE(settings_store_storage_status().target == SettingsSaveTarget::Auto);
    REQUIRE(snapshot().generation == saved_card.generation && card.sections == saved_card.sections);
    write_failure = false;
    available = false;
    REQUIRE(config_storage_select(parse(R"({"target":"sd"})").get()) == ESP_ERR_NOT_FOUND);
    REQUIRE(settings_store_storage_status().effectiveTarget == SettingsSaveTarget::Nvs);
    available = true;
    REQUIRE(config_storage_select(parse(R"({"target":"nvs"})").get()) == ESP_OK);
    configure(R"({"device":{"name":"Updated NVS config"}})");
    REQUIRE(card.sections == saved_card.sections);

    boot();
    REQUIRE(config_get().device.name == "Updated NVS config");
    settings_store_test_reset();
    REQUIRE(settings_store_init() == ESP_OK);
    REQUIRE(config_boot_board(board) == ESP_OK && board == board_profile_active().id);
    REQUIRE(settings_store_load_card(saved_card) == ESP_OK);
    SettingsBytes internal;
    REQUIRE(settings_store_boot_config(internal) == ESP_OK);
    REQUIRE(internal != saved_card.sections[0]);
    REQUIRE(config_init(true) == ESP_OK && config_get().device.name == "SD config");
    REQUIRE(config_get().wifi.enabled && config_get().wifi.ap.enabled);
    REQUIRE(snapshot().sections == saved_card.sections);
    REQUIRE(config_init() == ESP_OK && config_get().device.name == "SD config");
    REQUIRE(!config_get().wifi.enabled);
    REQUIRE(settings_store_storage_status().source == SettingsSaveTarget::Sd);
}

/**
 * @brief Configure the socket entries used by a restore case.
 * @param items Channel entries submitted to the controller.
 */
void sockets(const std::string& items)
{
    auto j = parse("{\"enabled\":true,\"items\":" + items
                   + ",\"baseRevision\":" + std::to_string(socket_revision()) + "}");
    std::string e;
    REQUIRE(socket_controller_update(j.get(), e) == SocketResult::Ok);
    step();
}

/** @brief Populate the source device before exporting its configuration. */
void source()
{
    boot(true);
    configure(
        u8R"({"device":{"name":"Котельная"},"wifi":{"ap":{"ssid":"Source AP","password":"ap-backup-secret"},"sta":{"ssid":"Source Router","password":"sta-backup-secret"}},"ethernet":{"dhcp":false,"ip":"10.20.30.40","netmask":"255.255.255.0","gateway":"10.20.30.1","dns":"10.20.30.1"},"linux":{"host":"hub.local","port":1884,"username":"source-plc","password":"mqtt-backup-secret"},"time":{"timezone":"UTC-3","ntpEnabled":true,"ntpServer":"clock.local"}})");
    REQUIRE(auth_change_user("", u8"оператор", std::string("web-backup-secret")) == AuthResult::Ok);
    sockets(
        u8R"([{"id":"kitchen","name":"Кухня","relayId":"rly-0/1","inputId":"in-0/1"},{"id":"hall","name":"Коридор","relayId":"rly-0/2","inputId":""}])");
    std::string error;
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::Ok);
}

/** @brief Check startup decoding of persisted settings. */
void startup_codec()
{
    source();
    auto saved = snapshot();
    saved.generation = 9'007'199'254'740'994;
    std::string file;
    REQUIRE(startup_config_encode(saved, file) == ESP_OK);
    auto json = parse(file);
    REQUIRE(!field(json.get(), "boardId"));
    REQUIRE(!field(json.get(), "user"));
    REQUIRE(!field(field(json.get(), "config"), "hardware"));
    REQUIRE(!field(field(json.get(), "config"), "display"));
    REQUIRE(file.find(config_get().hardware.boardId) == std::string::npos);
    REQUIRE(file.find("web-backup-secret") == std::string::npos);
    const auto commits = backup_test::nvs_commits();
    SettingsSnapshot loaded;
    REQUIRE(startup_config_decode(file, saved, loaded) == ESP_OK);
    REQUIRE(loaded.generation == saved.generation);
    REQUIRE(loaded.sections == saved.sections);
    REQUIRE(backup_test::nvs_commits() == commits);

    auto altered = copy(json.get());
    auto* config = mutable_field(altered.get(), "config");
    cJSON_AddItemToObject(config, "hardware", cJSON_CreateObject());
    REQUIRE(startup_config_decode(print(altered.get()), saved, loaded) != ESP_OK);
    REQUIRE(startup_config_decode(file + "{}", saved, loaded) != ESP_OK);
    REQUIRE(loaded.sections == saved.sections);

    auto* sockets = mutable_field(mutable_field(json.get(), "controllers"), "sockets");
    auto* row = cJSON_GetArrayItem(mutable_field(sockets, "items"), 0);
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(row, "relayId", cJSON_CreateString("rly-0/3")));
    REQUIRE(startup_config_decode(print(json.get()), saved, loaded) == ESP_OK);
    ControllerRecordIdentity original, edited;
    REQUIRE(controllers_record_identity(saved.sections[2], original));
    REQUIRE(controllers_record_identity(loaded.sections[2], edited));
    REQUIRE(original.key != edited.key);

    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(row, "relayId", cJSON_CreateString("unknown")));
    REQUIRE(startup_config_decode(print(json.get()), saved, loaded) != ESP_OK);
    REQUIRE(backup_test::nvs_commits() == commits);
}

/**
 * @brief Apply the backup document and observe the resulting configuration.
 * @param doc Backup document supplied for import.
 * @param revision Expected configuration revision.
 * @return Result of staging the supplied backup for restoration.
 */
BackupResult restore(const cJSON* doc, unsigned revision = 0)
{
    Json req(cJSON_CreateObject(), cJSON_Delete);
    cJSON_AddNumberToObject(req.get(), "baseRevision", revision ? revision : config_get().revision);
    cJSON_AddItemToObject(req.get(), "document", cJSON_Duplicate(doc, true));
    std::string error;
    return backup_stage_restore(req.get(), error);
}

/**
 * @brief Submit credentials to the test login endpoint.
 * @param username Login name of the test account.
 * @param password Password supplied by the test account.
 * @return Authentication result for the supplied credentials.
 */
AuthResult login(const std::string& username, const std::string& password)
{
    httpd_req_t req;
    AuthCookie cookie;
    return auth_login(&req, username, password, cookie);
}

/**
 * @brief Capture a settings snapshot for emulated removable storage.
 * @return Emulated card contents for the startup test.
 */
SettingsSnapshot& fake_card()
{
    static SettingsSnapshot card;
    return card;
}

/** @brief Route settings snapshots to the simulated removable card. */
void install_card_writer()
{
    settings_store_configure_card({[] {
                                       return true;
                                   },
                                   [](const SettingsSnapshot& next) {
                                       fake_card() = next;
                                       return ESP_OK;
                                   }});
}

/** @brief Check cleanup of persistent settings during factory reset. */
void factory_reset_storage()
{
    source();
    const auto active_board = config_get().hardware.boardId;
    REQUIRE(backup_test::relay(0));
    install_card_writer();
    configure(R"({"device":{"name":"Old card PLC"}})");
    auto old_card = fake_card();
    old_card.generation += 50;
    const auto before = snapshot();
    std::string error;
    for (const char* body : {"{}", R"({"confirm":false})", R"({"confirm":true,"extra":1})"})
        REQUIRE(backup_stage_factory_reset(parse(body).get(), error) == BackupResult::InvalidInput);
    auto confirmed = parse(R"({"confirm":true})");
    backup_test::fail_commit();
    REQUIRE(backup_stage_factory_reset(confirmed.get(), error) == BackupResult::StorageError);
    REQUIRE(snapshot().generation == before.generation && !settings_restore_pending());
    REQUIRE(backup_test::relay(0));
    REQUIRE(backup_stage_factory_reset(confirmed.get(), error) == BackupResult::Ok);
    REQUIRE(settings_restore_pending() && snapshot().factoryCardPending);

    boot();
    REQUIRE(config_get().hardware.boardId == active_board);
    REQUIRE(config_get().device.name == "FCPLCn");
    REQUIRE(config_get().wifi.enabled && config_get().wifi.ap.enabled);
    REQUIRE(config_get().ethernet.dhcp && config_get().linux.host.empty());
    REQUIRE(config_get().linux.username.empty() && config_get().linux.password.empty());
    REQUIRE(login("admin", "") == AuthResult::Ok);
    REQUIRE(!backup_test::relay(0));
    const auto defaults = document();
    const auto* sockets = field(field(defaults.get(), "controllers"), "sockets");
    REQUIRE(cJSON_GetArraySize(field(sockets, "items")) == 0);
    REQUIRE(cJSON_IsFalse(field(sockets, "enabled")));

    REQUIRE(settings_store_load_card(old_card) == ESP_ERR_INVALID_STATE);
    const SettingsCardBackend failed_card{[] {
                                              return true;
                                          },
                                          [](const SettingsSnapshot&) {
                                              return ESP_FAIL;
                                          }};
    REQUIRE(settings_store_sync_factory_card(failed_card) == ESP_FAIL);
    REQUIRE(snapshot().factoryCardPending);
    const SettingsCardBackend resetting_card{[] {
                                                 return true;
                                             },
                                             [](const SettingsSnapshot& next) {
                                                 fake_card() = next;
                                                 return ESP_OK;
                                             }};
    REQUIRE(settings_store_sync_factory_card(resetting_card) == ESP_OK);
    REQUIRE(!snapshot().factoryCardPending);
    REQUIRE(fake_card().sections == snapshot().sections);
    boot();
    REQUIRE(!snapshot().factoryCardPending && !backup_test::relay(0));
}

/** @brief Check selection of the authoritative account at startup. */
void startup_account_authority()
{
    source();
    const auto exported = document();
    const auto imported_user = snapshot().sections[1];
    boot(true);
    configure(R"({"device":{"name":"Internal PLC"}})");
    const auto internal = snapshot();
    install_card_writer();
    configure(R"({"device":{"name":"Card PLC"}})");
    const auto stale_card = fake_card();
    REQUIRE(auth_change_user("", "owner", std::string("local-secret")) == AuthResult::Ok);
    REQUIRE(fake_card().sections == stale_card.sections);
    backup_test::fail_commit();
    REQUIRE(auth_change_user("local-secret", "broken", std::string("failed-update"))
            == AuthResult::StorageError);
    REQUIRE(auth_get_username() == "owner");

    boot();
    REQUIRE(config_get().device.name == "Internal PLC");
    REQUIRE(snapshot().sections[2] == internal.sections[2]);
    REQUIRE(login("owner", "local-secret") == AuthResult::Ok);
    REQUIRE(login("admin", "") == AuthResult::InvalidCredentials);
    boot(false, 0x112233, nullptr, &stale_card);
    REQUIRE(config_get().device.name == "Card PLC");
    REQUIRE(login("owner", "local-secret") == AuthResult::Ok);
    const auto local_user = snapshot().sections[1];
    install_card_writer();
    REQUIRE(restore(exported.get()) == BackupResult::Ok);
    REQUIRE(fake_card().sections[1] == local_user);
    boot(false, 0x112233, nullptr, &fake_card());
    REQUIRE(config_get().device.name == u8"Котельная");
    REQUIRE(login("owner", "local-secret") == AuthResult::Ok);
    REQUIRE(settings_store_set_target(SettingsSaveTarget::Nvs) == ESP_OK);
    REQUIRE(restore(exported.get()) == BackupResult::Ok);
    boot();
    REQUIRE(snapshot().sections[1] == imported_user);
    REQUIRE(login(u8"оператор", "web-backup-secret") == AuthResult::Ok);
}

/** @brief Check handling of credentials on an older removable card. */
void startup_legacy_card_account()
{
    source();
    auto old_card = snapshot();
    const auto exported = document();
    std::string file;
    REQUIRE(startup_config_encode(old_card, file) == ESP_OK);
    auto legacy = parse(file);
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(legacy.get(), "version", cJSON_CreateNumber(1)));
    REQUIRE(cJSON_AddItemToObject(
        legacy.get(), "user", cJSON_Duplicate(field(exported.get(), "user"), true)));
    REQUIRE(startup_config_decode(print(legacy.get()), {}, old_card) == ESP_OK);

    boot(true);
    auto raw = backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);
    REQUIRE(raw.size() >= 34 && raw[8] == 2);
    raw[8] = 1;
    auto checksum = fcplcn::util::crc32(raw.data(), raw.size() - 4);
    for (unsigned index = 0; index < 4; ++index)
        raw[raw.size() - 4 + index] = static_cast<std::uint8_t>(checksum >> (8 * index));
    backup_test::raw_put(kSettingsNvsNamespace, kSettingsNvsKey, raw);

    boot(false, 0x112233, nullptr, &old_card);
    REQUIRE(login(u8"оператор", "web-backup-secret") == AuthResult::Ok);
    boot();
    REQUIRE(login(u8"оператор", "web-backup-secret") == AuthResult::Ok);
    REQUIRE(login("admin", "") == AuthResult::InvalidCredentials);
}

/** @brief Check fallback to FRAM for persisted controller states. */
void startup_fram_fallback_states()
{
    boot(true);
    sockets(R"([{"id":"fallback","name":"Internal","relayId":"rly-0/1","inputId":""}])");
    std::string error;
    REQUIRE(socket_controller_set_state("fallback", true, error) == SocketResult::Ok);
    install_card_writer();
    sockets(R"([{"id":"card","name":"Card","relayId":"rly-0/2","inputId":""}])");
    REQUIRE(socket_controller_set_state("card", true, error) == SocketResult::Ok);
    sockets(R"([{"id":"card","name":"Updated card","relayId":"rly-0/2","inputId":""}])");
    REQUIRE(socket_controller_set_state("card", false, error) == SocketResult::Ok);
    REQUIRE(socket_controller_set_state("card", true, error) == SocketResult::Ok);

    boot(false, 0x112233, nullptr, &fake_card());
    REQUIRE(!backup_test::relay(0) && backup_test::relay(1));
    boot();
    REQUIRE(backup_test::relay(0) && !backup_test::relay(1));
    const auto saved = document();
    const auto* rows = field(field(field(saved.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_GetArraySize(rows) == 1);
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, 0), "state")));
}

/** @brief Alternate SD and NVS after overwriting both journal slots. */
void startup_card_return()
{
    boot(true);
    sockets(R"([{"id":"internal","name":"Internal","relayId":"rly-0/1","inputId":""}])");
    std::string error;
    REQUIRE(socket_controller_set_state("internal", true, error) == SocketResult::Ok);
    install_card_writer();
    sockets(R"([{"id":"card","name":"Card","relayId":"rly-0/2","inputId":""}])");
    REQUIRE(socket_controller_set_state("card", true, error) == SocketResult::Ok);
    const auto card = fake_card();
    for (bool expected : {true, false, true}) {
        boot();
        REQUIRE(backup_test::relay(0) && !backup_test::relay(1));
        REQUIRE(socket_controller_set_state("internal", false, error) == SocketResult::Ok);
        const auto commits = backup_test::nvs_commits();
        REQUIRE(socket_controller_set_state("internal", true, error) == SocketResult::Ok);
        REQUIRE(backup_test::nvs_commits() == commits);
        boot(false, 0x112233, nullptr, &card);
        REQUIRE(!backup_test::relay(0) && backup_test::relay(1) == expected);
        const auto saved = document();
        const auto* rows = field(field(field(saved.get(), "controllers"), "sockets"), "items");
        REQUIRE(bool(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, 0), "state"))) == expected);
        REQUIRE(socket_controller_set_state("card", !expected, error) == SocketResult::Ok);
        REQUIRE(socket_controller_set_state("card", expected, error) == SocketResult::Ok);
        REQUIRE(socket_controller_set_state("card", !expected, error) == SocketResult::Ok);
    }
}

/** @brief Keep the card journal intact if the pre-eviction archive cannot be committed. */
void startup_card_archive_failure()
{
    boot(true);
    sockets(R"([{"id":"internal","name":"Internal","relayId":"rly-0/1","inputId":""}])");
    install_card_writer();
    sockets(R"([{"id":"card","name":"Card","relayId":"rly-0/2","inputId":""}])");
    std::string error;
    REQUIRE(socket_controller_set_state("card", true, error) == SocketResult::Ok);
    const auto card = fake_card();
    boot();
    const auto writes = backup_test::fram_commits();
    backup_test::fail_commit();
    REQUIRE(socket_controller_set_state("internal", true, error) == SocketResult::StorageError);
    REQUIRE(!backup_test::relay(0) && backup_test::fram_commits() == writes);
    boot(false, 0x112233, nullptr, &card);
    REQUIRE(backup_test::relay(1));
    boot();
    sockets(R"([{"id":"internal","name":"Updated","relayId":"rly-0/1","inputId":""}])");
    REQUIRE(socket_controller_set_state("internal", true, error) == SocketResult::Ok);
    boot(false, 0x112233, nullptr, &card);
    REQUIRE(!backup_test::relay(0) && backup_test::relay(1));
}

/** @brief Retain the old SD identity if a card replacement or even its rollback fails. */
void startup_card_replace_failure()
{
    boot(true);
    sockets(R"([{"id":"internal","name":"Internal","relayId":"rly-0/1","inputId":""}])");
    const auto expired_draft = snapshot();
    {
        const OperationContext expired{esp_timer_get_time()};
        const ScopedOperationContext scope(expired);
        const auto writer = [](const SettingsSnapshot&) {
            return ESP_OK;
        };
        REQUIRE(controllers_register_card(expired_draft, writer) == ESP_ERR_INVALID_STATE);
    }
    for (bool fail_rollback : {false, true}) {
        boot(true);
        sockets(R"([{"id":"internal","name":"Internal","relayId":"rly-0/1","inputId":""}])");
        install_card_writer();
        sockets(R"([{"id":"card","name":"Card","relayId":"rly-0/2","inputId":""}])");
        std::string error;
        REQUIRE(socket_controller_set_state("card", true, error) == SocketResult::Ok);
        const auto card = fake_card();
        const auto revision = socket_revision();
        auto draft = parse(R"({"enabled":true,"items":[]})");
        REQUIRE(cJSON_AddNumberToObject(draft.get(), "baseRevision", revision));
        static bool fail_undo;
        fail_undo = fail_rollback;
        settings_store_configure_card({[] {
                                           return true;
                                       },
                                       [](const SettingsSnapshot&) {
                                           if (fail_undo)
                                               backup_test::fail_commit();
                                           return ESP_FAIL;
                                       }});
        REQUIRE(socket_controller_update(draft.get(), error) == SocketResult::StorageError);
        REQUIRE(socket_revision() == revision);
        boot();
        REQUIRE(socket_controller_set_state("internal", true, error) == SocketResult::Ok);
        REQUIRE(socket_controller_set_state("internal", false, error) == SocketResult::Ok);
        boot(false, 0x112233, nullptr, &card);
        REQUIRE(!backup_test::relay(0) && backup_test::relay(1));
    }
}

/** @brief Check fallback to NVS for persisted controller states. */
void startup_nvs_fallback_states()
{
    boot(true, 0x112233, kWaveshareLcd4BoardProfileId);
    namespace details = fcplcn::controllers::detail;
    const auto save_states = [] {
        SettingsWriteGuard writer;
        REQUIRE(writer);
        std::lock_guard lock(details::controller_mutex);
        REQUIRE(details::save_states(details::configurations) == ESP_OK);
    };
    save_states();
    const auto internal = backup_test::raw_get(kSettingsNvsNamespace, "op_flags");
    REQUIRE(!internal.empty());
    install_card_writer();
    sockets("[]");
    save_states();
    const auto card_flags = backup_test::raw_get(kSettingsNvsNamespace, "op_flags");
    REQUIRE(card_flags != internal);
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "op_fallback") == internal);
    boot();
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "op_fallback") == internal);
    save_states();
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "op_flags") == internal);
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "op_card1") == card_flags);
    boot(false, 0x112233, nullptr, &fake_card());
    save_states();
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, "op_flags") == card_flags);
}

/**
 * @brief Mark a document with a historical backup version.
 * @param doc Backup document supplied for import.
 * @param version Historical format version to emulate.
 */
void set_legacy_version(cJSON* doc, unsigned version)
{
    REQUIRE(version >= 1 && version <= 9);
    cJSON_ReplaceItemInObject(doc, "version", cJSON_CreateNumber(version));
    cJSON_DeleteItemFromObject(mutable_field(doc, "controllers"), "irrigation");
    if (version < 9)
        cJSON_DeleteItemFromObject(mutable_field(doc, "controllers"), "tanks");
    if (version < 8)
        cJSON_DeleteItemFromObject(mutable_field(doc, "controllers"), "security");
}

/** @brief Check initialization from defaults without persisted settings. */
void defaults()
{
    boot(true);
    auto d = document();
    REQUIRE(text(d.get(), "format") == "fcplcn-config");
    REQUIRE(text(d.get(), "product") == "FCPLCn");
    REQUIRE(field(d.get(), "version")->valueint == 10);
    REQUIRE(text(field(field(d.get(), "config"), "device"), "name") == "FCPLCn");
    REQUIRE(text(field(d.get(), "user"), "algorithm") == "PBKDF2-HMAC-SHA256");
    REQUIRE(cJSON_GetArraySize(field(field(field(d.get(), "controllers"), "sockets"), "items"))
            == 0);
    const auto before = snapshot();
    auto again = document();
    REQUIRE(print(d.get()) == print(again.get()));
    REQUIRE(snapshot().generation == before.generation);
}

/** @brief Check restoration of an exported configuration on another test device. */
void clone()
{
    source();
    auto d = document();
    const auto expected = copy(field(d.get(), "config"));
    const auto expected_user = copy(field(d.get(), "user"));
    const auto expected_controllers = copy(field(d.get(), "controllers"));
    const auto source_id = device_id();
    Json visible(config_public_json(), cJSON_Delete);
    REQUIRE(print(visible.get()).find("ap-backup-secret") == std::string::npos);
    REQUIRE(print(visible.get()).find("mqtt-backup-secret") == std::string::npos);
    REQUIRE(text(field(field(field(d.get(), "config"), "wifi"), "ap"), "password")
            == "ap-backup-secret");
    REQUIRE(text(field(field(d.get(), "config"), "linux"), "password") == "mqtt-backup-secret");
    boot(true, 0x445566);
    const auto target_id = device_id();
    REQUIRE(target_id != source_id);
    const auto before_commits = backup_test::nvs_commits();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    REQUIRE(settings_restore_pending());
    REQUIRE(backup_test::nvs_commits() == before_commits + 1);
    REQUIRE(config_get().device.name == "FCPLCn");
    REQUIRE(auth_get_username() == "admin");
    REQUIRE(!backup_test::relay(0));
    boot(false, 0x445566);
    REQUIRE(device_id() == target_id);
    REQUIRE(config_get().device.name == u8"Котельная");
    REQUIRE(backup_test::relay(0) && !backup_test::relay(1));
    auto actual = document();
    REQUIRE(print(field(actual.get(), "config")) == print(expected.get()));
    REQUIRE(print(field(actual.get(), "user")) == print(expected_user.get()));
    REQUIRE(print(field(actual.get(), "controllers")) == print(expected_controllers.get()));
    REQUIRE(login(u8"оператор", "web-backup-secret") == AuthResult::Ok);
    REQUIRE(login("admin", "") == AuthResult::InvalidCredentials);
}

/**
 * @brief Verify that a rejected restore leaves all active settings intact.
 * @param invalid Deliberately malformed backup.
 * @param expected Expected result of the operation.
 */
void unchanged_after(const cJSON* invalid, BackupResult expected)
{
    const auto before = snapshot();
    const auto name = config_get().device.name;
    const auto user = auth_get_username();
    const auto relay = backup_test::relay(0);
    REQUIRE(restore(invalid) == expected);
    REQUIRE(snapshot().sections == before.sections);
    REQUIRE(snapshot().generation == before.generation);
    REQUIRE(!settings_restore_pending());
    REQUIRE(config_get().device.name == name && auth_get_username() == user
            && backup_test::relay(0) == relay);
}

/** @brief Check preservation of current settings after an invalid backup. */
void rejection()
{
    source();
    auto d = document();
    auto bad = copy(d.get());
    cJSON_ReplaceItemInObject(bad.get(), "boardId", cJSON_CreateString("different-board"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(d.get());
    cJSON_ReplaceItemInObject(bad.get(), "version", cJSON_CreateNumber(999));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    cJSON_ReplaceItemInObject(bad.get(), "product", cJSON_CreateString("Other"));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    cJSON_AddObjectToObject(mutable_field(bad.get(), "controllers"), "unknown-controller");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    auto* cfg = mutable_field(bad.get(), "config");
    cJSON_DeleteItemFromObject(mutable_field(cfg, "linux"), "password");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    cJSON_ReplaceItemInObject(
        mutable_field(bad.get(), "user"), "iterations", cJSON_CreateNumber(1));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    cJSON_ReplaceItemInObject(
        mutable_field(bad.get(), "user"), "hash", cJSON_CreateString(std::string(64, 'z').c_str()));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    auto* rows =
        mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "sockets"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(rows, 1), "relayId", cJSON_CreateString("rly-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(d.get());
    cJSON_AddStringToObject(
        mutable_field(mutable_field(bad.get(), "config"), "device"), "unexpected", "ignored?");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
}

/** @brief Check atomicity of restore when persistence fails. */
void failed_commit()
{
    source();
    auto d = document();
    configure(R"({"device":{"name":"Current target"}})");
    backup_test::fail_commit();
    unchanged_after(d.get(), BackupResult::StorageError);
    boot();
    REQUIRE(config_get().device.name == "Current target");
    REQUIRE(backup_test::relay(0));
}

/** @brief Check rejection of a restore using an obsolete revision. */
void cas()
{
    source();
    auto d = document();
    const auto before = snapshot();
    REQUIRE(restore(d.get(), config_get().revision + 1) == BackupResult::Conflict);
    REQUIRE(snapshot().sections == before.sections);
    REQUIRE(!settings_restore_pending());
    SettingsSnapshot replacement = before;
    replacement.generation = before.generation;
    REQUIRE(settings_store_stage(replacement, before.generation + 1) == ESP_ERR_INVALID_STATE);
    REQUIRE(!settings_restore_pending());
}

/** @brief Check treatment of an unfinished restore. */
void pending()
{
    source();
    auto d = document();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    std::string e;
    bool network = false;
    auto j = parse("{\"baseRevision\":" + std::to_string(config_get().revision)
                   + ",\"device\":{\"name\":\"Must not save\"}}");
    REQUIRE(config_update(j.get(), e, network) != ESP_OK);
    REQUIRE(auth_change_user("web-backup-secret", "other", std::string("new-password"))
            != AuthResult::Ok);
    REQUIRE(socket_controller_set_state("kitchen", false, e) != SocketResult::Ok);
    REQUIRE(socket_controller_set_relay("rly-0/16", true, e) != SocketResult::Ok);
    backup_test::input(0, false);
    step();
    REQUIRE(backup_test::relay(0));
    REQUIRE(!backup_test::relay(15));
    REQUIRE(snapshot().sections == staged.sections);
    SettingsWriteGuard gate;
    REQUIRE(!gate);
}

SettingsBytes legacy_socket_record(const SettingsBytes& combined, bool duplicateInput);

/**
 * @brief Populate the historical storage layout from a known settings snapshot.
 * @param source_snapshot Original settings before migration.
 */
void seed_legacy(const SettingsSnapshot& source_snapshot)
{
    SettingsBytes config = source_snapshot.sections[0];
    config.push_back(0);
    backup_test::raw_put("fcplcn_cfg", "config", config);
    backup_test::raw_put("fcplcn_auth", "account", source_snapshot.sections[1]);
    backup_test::raw_put("fcplcn_sockets", "runtime", source_snapshot.sections[2]);
}

/** @brief Check transfer from legacy settings into the current store. */
void migration()
{
    source();
    auto original = snapshot();
    original.sections[2] = legacy_socket_record(original.sections[2], false);
    backup_test::reset();
    settings_store_test_reset();
    seed_legacy(original);
    REQUIRE(settings_store_init() == ESP_OK);
    REQUIRE(snapshot().sections == original.sections);
    REQUIRE(backup_test::raw_has(kSettingsNvsNamespace, kSettingsNvsKey));
    REQUIRE(!backup_test::raw_has("fcplcn_cfg", "config"));
    REQUIRE(!backup_test::raw_has("fcplcn_auth", "account"));
    REQUIRE(!backup_test::raw_has("fcplcn_sockets", "runtime"));
    boot();
    REQUIRE(config_get().device.name == u8"Котельная");
    REQUIRE(login(u8"оператор", "web-backup-secret") == AuthResult::Ok);
    REQUIRE(backup_test::relay(0));
}

/** @brief Check preservation of older settings when migration fails. */
void migration_failure()
{
    source();
    const auto original = snapshot();
    backup_test::reset();
    settings_store_test_reset();
    seed_legacy(original);
    backup_test::fail_commit();
    REQUIRE(settings_store_init() != ESP_OK);
    REQUIRE(!backup_test::raw_has(kSettingsNvsNamespace, kSettingsNvsKey));
    REQUIRE(backup_test::raw_has("fcplcn_cfg", "config"));
    REQUIRE(backup_test::raw_has("fcplcn_auth", "account"));
    REQUIRE(backup_test::raw_has("fcplcn_sockets", "runtime"));
    backup_test::clear_pending();
    settings_store_test_reset();
    REQUIRE(settings_store_init() == ESP_OK);
    REQUIRE(snapshot().sections == original.sections);
}

/** @brief Check detection and recovery of a damaged configuration store. */
void corrupt_store()
{
    source();
    const auto original = snapshot();
    auto bytes = backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);
    bytes.back() ^= 1;
    backup_test::raw_put(kSettingsNvsNamespace, kSettingsNvsKey, bytes);
    seed_legacy(original);
    settings_store_test_reset();
    REQUIRE(settings_store_init() != ESP_OK);
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey) == bytes);
    REQUIRE(backup_test::raw_has("fcplcn_cfg", "config"));
}

/** @brief Check export and import at the configured capacity limits. */
void maximum()
{
    boot(true);
    const auto host = std::string(63, 'a') + '.' + std::string(63, 'b') + '.' + std::string(63, 'c')
                      + '.' + std::string(61, 'd');
    auto cfg = parse("{}");
    auto* device = cJSON_AddObjectToObject(cfg.get(), "device");
    cJSON_AddStringToObject(device, "name", std::string(64, 'N').c_str());
    auto* hub = cJSON_AddObjectToObject(cfg.get(), "linux");
    cJSON_AddStringToObject(hub, "host", host.c_str());
    cJSON_AddStringToObject(hub, "username", std::string(128, 'u').c_str());
    cJSON_AddStringToObject(hub, "password", std::string(128, 'p').c_str());
    configure(print(cfg.get()));
    Json rows(cJSON_CreateArray(), cJSON_Delete);
    for (unsigned i = 1; i <= 16; ++i) {
        auto* r = cJSON_CreateObject();
        cJSON_AddStringToObject(r, "id", (std::string(30, 's') + std::to_string(i)).c_str());
        cJSON_AddStringToObject(r, "name", std::string(64, 'L').c_str());
        cJSON_AddStringToObject(r, "relayId", ("rly-0/" + std::to_string(i)).c_str());
        cJSON_AddStringToObject(r, "inputId", ("in-0/" + std::to_string(i)).c_str());
        cJSON_AddItemToArray(rows.get(), r);
    }
    sockets(print(rows.get()));
    auto d = document();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    const auto bytes = backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);
    REQUIRE(bytes.size() <= kSettingsMaxBlobBytes);
    boot();
    REQUIRE(config_get().device.name.size() == 64);
    Json s(socket_controller_status_json(), cJSON_Delete);
    REQUIRE(cJSON_GetArraySize(field(s.get(), "items")) == 16);
    const auto before = snapshot();
    REQUIRE(
        settings_store_set(SettingsSection::Sockets, SettingsBytes(kSettingsMaxBlobBytes + 1, 1))
        != ESP_OK);
    REQUIRE(snapshot().sections == before.sections);
}

/** @brief Check blocking of concurrent writes during a restore. */
void gate()
{
    source();
    const auto before = snapshot();
    std::atomic<bool> held{false}, release{false}, started{false}, done{false};
    esp_err_t result = ESP_FAIL;
    std::thread writer([&] {
        SettingsWriteGuard guard;
        REQUIRE(guard);
        held = true;
        while (!release.load())
            std::this_thread::yield();
    });
    while (!held.load())
        std::this_thread::yield();
    std::thread importer([&] {
        started = true;
        result = settings_store_stage(before, before.generation);
        done = true;
    });
    while (!started.load())
        std::this_thread::yield();
    std::this_thread::sleep_for(std::chrono::milliseconds(15));
    REQUIRE(!done.load());
    release = true;
    writer.join();
    importer.join();
    REQUIRE(result == ESP_OK && settings_restore_pending());
}

std::size_t allocation_count = 0, failed_allocation = 0;

/**
 * @brief Allocate memory with a selectable failure point.
 * @param size Number of bytes.
 * @return Allocated buffer, or null when the failure is triggered.
 */
void* injected_malloc(std::size_t size)
{
    ++allocation_count;
    if (allocation_count == failed_allocation)
        return nullptr;
    return std::malloc(size);
}

/**
 * @brief Release memory obtained through the test allocation hook.
 * @param data Allocation to release.
 */
void injected_free(void* data)
{
    std::free(data);
}

struct AllocationInjection {
    /**
     * @brief Temporarily install JSON allocation fault injection.
     * @param fail Allocation number selected for failure.
     */
    explicit AllocationInjection(std::size_t fail)
    {
        allocation_count = 0;
        failed_allocation = fail;
        cJSON_Hooks h{injected_malloc, injected_free};
        cJSON_InitHooks(&h);
    }

    /** @brief Restore normal JSON allocation after the test scope. */
    ~AllocationInjection()
    {
        cJSON_InitHooks(nullptr);
    }
};

/** @brief Check fallback display settings when stored assignments cannot be used. */
void startup_display_fallback()
{
    constexpr auto config_index = static_cast<std::size_t>(SettingsSection::Config);
    boot(true);
    configure(R"({"display":{"waveshare-lcd-4":{"roomSensorId":"room","floorSensorId":"floor"}}})");
    auto fallback = snapshot();
    configure(R"({"device":{"name":"Card PLC"}})");
    const auto card = snapshot();
    std::string file;
    REQUIRE(startup_config_encode(card, file) == ESP_OK);
    REQUIRE(!field(field(parse(file).get(), "config"), "display"));

    SettingsSnapshot loaded;
    std::size_t count = 0;
    {
        AllocationInjection inject(0);
        REQUIRE(startup_config_decode(file, fallback, loaded) == ESP_OK);
        count = allocation_count;
    }
    REQUIRE(loaded.generation == card.generation && loaded.sections == card.sections);
    REQUIRE(count > 0);
    bool found_no_mem = false;
    for (std::size_t fail = 1; fail <= count; ++fail) {
        loaded = fallback;
        esp_err_t result;
        {
            AllocationInjection inject(fail);
            result = startup_config_decode(file, fallback, loaded);
        }
        found_no_mem |= result == ESP_ERR_NO_MEM;
        const auto& expected = result == ESP_OK ? card : fallback;
        REQUIRE(loaded.generation == expected.generation && loaded.sections == expected.sections);
    }
    REQUIRE(found_no_mem);

    // Older Flash records used an unscoped Waveshare display field.
    auto& fallback_config = fallback.sections[config_index];
    auto legacy = parse(std::string(fallback_config.begin(), fallback_config.end()));
    auto* legacy_display = cJSON_DetachItemFromObjectCaseSensitive(
        mutable_field(legacy.get(), "display"), kWaveshareLcd4BoardProfileId);
    REQUIRE(legacy_display);
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(legacy.get(), "display", legacy_display));
    const auto legacy_text = print(legacy.get());
    fallback_config.assign(legacy_text.begin(), legacy_text.end());
    REQUIRE(startup_config_decode(file, fallback, loaded) == ESP_OK);
    REQUIRE(loaded.generation == card.generation && loaded.sections == card.sections);

    // An older record without a display section is equivalent to an absent Flash record.
    cJSON_DeleteItemFromObjectCaseSensitive(legacy.get(), "display");
    const auto no_display_text = print(legacy.get());
    fallback_config.assign(no_display_text.begin(), no_display_text.end());
    REQUIRE(startup_config_decode(file, fallback, loaded) == ESP_OK);
    REQUIRE(loaded.sections[config_index] != card.sections[config_index]);
    const auto no_display = loaded;
    fallback_config.clear();
    REQUIRE(startup_config_decode(file, fallback, loaded) == ESP_OK);
    REQUIRE(loaded.generation == no_display.generation && loaded.sections == no_display.sections);
}

/** @brief Check handling of temporary allocation failure during restore. */
void allocation_failure()
{
    source();
    auto d = document();
    std::size_t count = 0;
    {
        AllocationInjection inject(0);
        REQUIRE(restore(d.get()) == BackupResult::Ok);
        count = allocation_count;
    }
    boot();
    REQUIRE(count > 50);
    for (std::size_t fail = 1; fail <= count; ++fail) {
        const auto before = snapshot();
        // The request was already fully parsed by HTTP. Fault injection targets
        // internal validation/serialization, not the caller's JSON fixture.
        Json request(cJSON_CreateObject(), cJSON_Delete);
        cJSON_AddNumberToObject(request.get(), "baseRevision", config_get().revision);
        cJSON_AddItemToObject(request.get(), "document", cJSON_Duplicate(d.get(), true));
        BackupResult result;
        std::string error;
        {
            AllocationInjection inject(fail);
            result = backup_stage_restore(request.get(), error);
        }
        if (result == BackupResult::Ok) {
            boot();
            auto actual = document();
            REQUIRE(print(field(actual.get(), "config")) == print(field(d.get(), "config")));
            REQUIRE(print(field(actual.get(), "user")) == print(field(d.get(), "user")));
            REQUIRE(print(field(actual.get(), "controllers"))
                    == print(field(d.get(), "controllers")));
        } else {
            REQUIRE(!settings_restore_pending());
            REQUIRE(snapshot().sections == before.sections);
            REQUIRE(snapshot().generation == before.generation);
        }
    }
    std::cout << "Checked " << count
              << " cJSON allocation failure positions without partial configuration\n";
}

/**
 * @brief Extract the controller document from a historical storage record.
 * @param record Stored controller record to inspect.
 * @return Controller configuration in the earlier schema.
 */
Json legacy_controller_json(const SettingsBytes& record)
{
    std::string error;
    Json modules(controllers_backup_json(record, error), cJSON_Delete);
    REQUIRE(modules);
    if (record == snapshot().sections[2]) {
        auto exported = document();
        return copy(field(exported.get(), "controllers"));
    }
    return modules;
}

/**
 * @brief Check the migrated record and the number of flash writes.
 * @param before Settings observed before migration.
 * @param flash_writes Expected number of writes during migration.
 */
void require_controller_migration(const SettingsSnapshot& before, unsigned flash_writes)
{
    const auto migrated = snapshot();
    REQUIRE(migrated.sections[0] == before.sections[0]
            && migrated.sections[1] == before.sections[1]);
    REQUIRE(migrated.sections[2] != before.sections[2]);
    const auto& record = migrated.sections[2];
    REQUIRE(record.size() > 26 && std::string(record.begin(), record.begin() + 8) == "FCCTRL11");
    REQUIRE(backup_test::nvs_commits() == flash_writes + 1);
    boot();
    REQUIRE(snapshot().sections == migrated.sections);
    REQUIRE(backup_test::nvs_commits() == flash_writes + 1);
}

/**
 * @brief Encode sockets in the original persisted controller format.
 * @param combined Whether to include combined controller settings.
 * @param duplicateInput Whether to encode competing input assignments.
 * @return Serialized legacy socket settings.
 */
SettingsBytes legacy_socket_record(const SettingsBytes& combined, bool duplicateInput = false)
{
    // Independently encode the historical FCSOCK01/v1 layout. New production
    // encoders emit FCCTRL11; using one would not test real migration.
    std::string error;
    auto combined_json = legacy_controller_json(combined);
    auto sockets_json = copy(field(combined_json.get(), "sockets"));
    REQUIRE(sockets_json);
    std::uint32_t revision = 0;
    REQUIRE(socket_record_revision(combined, revision, error));
    SettingsBytes bytes = {'F', 'C', 'S', 'O', 'C', 'K', '0', '1', 1, 0};
    const auto append_number = [&](std::uint32_t value) {
        for (unsigned i = 0; i < 4; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    };
    const auto append_text = [&](const std::string& value) {
        REQUIRE(value.size() <= 255);
        bytes.push_back(static_cast<std::uint8_t>(value.size()));
        bytes.insert(bytes.end(), value.begin(), value.end());
    };
    append_number(revision);
    bytes.push_back(cJSON_IsTrue(field(sockets_json.get(), "enabled")));
    append_text("wifi-relay-16-r2-stack");
    const auto* rows = field(sockets_json.get(), "items");
    bytes.push_back(static_cast<std::uint8_t>(cJSON_GetArraySize(rows)));
    unsigned index = 0;
    for (const auto* row = rows->child; row; row = row->next, ++index) {
        append_text(text(row, "id"));
        append_text(text(row, "name"));
        append_text(text(row, "relayId"));
        append_text(duplicateInput && index == 1 ? text(cJSON_GetArrayItem(rows, 0), "inputId")
                                                 : text(row, "inputId"));
        bytes.push_back(cJSON_IsTrue(field(row, "state")));
    }
    std::uint32_t crc = 0xffffffff;
    for (auto byte : bytes) {
        crc ^= byte;
        for (unsigned b = 0; b < 8; ++b)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    append_number(~crc);
    return bytes;
}

/** @brief Check selection of a board profile for older backups. */
void legacy_profile()
{
    source();
    auto original = snapshot();
    const std::string encoded(original.sections[0].begin(), original.sections[0].end());
    auto config = parse(encoded);
    cJSON_ReplaceItemInObject(mutable_field(config.get(), "hardware"),
                              "boardId",
                              cJSON_CreateString("wifi-relay-16-r2-stack"));
    const auto old = print(config.get());
    REQUIRE(settings_store_set(SettingsSection::Config, SettingsBytes(old.begin(), old.end()))
            == ESP_OK);
    REQUIRE(settings_store_set(SettingsSection::Sockets, legacy_socket_record(original.sections[2]))
            == ESP_OK);
    const auto stored_before_boot = snapshot();
    const auto commits_before_boot = backup_test::nvs_commits();
    boot();
    REQUIRE(config_get().hardware.boardId == "fcplcn-161608-1v0");
    REQUIRE(backup_test::relay(0));
    REQUIRE(!backup_test::relay(1));
    require_controller_migration(stored_before_boot, commits_before_boot);
    REQUIRE(board_profile_find("wifi-relay-16-r2-stack")
            == board_profile_find("fcplcn-161608-1v0"));
    REQUIRE(board_profile_activate("wifi-relay-16-r2-stack"));
    REQUIRE(board_profile_active().id == std::string("fcplcn-161608-1v0"));
    REQUIRE(board_profile_canonical_id("wifi-relay-16-r2-stack-other").empty());
    REQUIRE(board_profile_canonical_id("fcplcn-161608-1v0-other").empty());
    auto out = document();
    REQUIRE(text(out.get(), "boardId") == "fcplcn-161608-1v0");
    REQUIRE(text(field(field(out.get(), "config"), "hardware"), "boardId") == "fcplcn-161608-1v0");
}

/** @brief Check compatibility with the earlier backup format. */
void legacy_backup()
{
    source();
    auto old = document();
    cJSON_ReplaceItemInObject(old.get(), "boardId", cJSON_CreateString("wifi-relay-16-r2-stack"));
    cJSON_ReplaceItemInObject(mutable_field(mutable_field(old.get(), "config"), "hardware"),
                              "boardId",
                              cJSON_CreateString("wifi-relay-16-r2-stack"));
    boot(true, 0x445566);
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0));
    REQUIRE(config_get().device.name == u8"Котельная");
    auto out = document();
    REQUIRE(text(out.get(), "boardId") == "fcplcn-161608-1v0");
    REQUIRE(text(field(field(out.get(), "config"), "hardware"), "boardId") == "fcplcn-161608-1v0");
    REQUIRE(text(old.get(), "boardId")
            == "wifi-relay-16-r2-stack");  // Import never edits the caller's document.
    auto other = copy(old.get());
    cJSON_ReplaceItemInObject(other.get(), "boardId", cJSON_CreateString("different-board"));
    unchanged_after(other.get(), BackupResult::Conflict);
}

/**
 * @brief Attach a lighting circuit to a simulated relay and switch.
 * @param relay Relay selected for this controller.
 * @param input Button input assigned to the light.
 */
void configure_lights(const std::string& relay = "rly-0/3", const std::string& input = "in-0/3")
{
    Json current(controller_status_json(ControllerKind::Lights), cJSON_Delete);
    REQUIRE(current);
    auto body = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + ",\"enabled\":true,\"items\":[{\"id\":\"ceiling\",\"name\":\"Люстра\",\"relayId\":\""
        + relay + "\",\"inputId\":\"" + input + "\"}]}");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Lights, body.get(), error) == SocketResult::Ok);
    REQUIRE(controller_set_state(ControllerKind::Lights, "ceiling", true, error)
            == SocketResult::Ok);
}

/** @brief Check lighting configuration after export and restore. */
void lights_clone()
{
    source();
    configure_lights();
    auto d = document();
    REQUIRE(field(d.get(), "version")->valueint == 10);
    const auto expected = copy(field(d.get(), "controllers"));
    boot(true, 0x445566);
    configure_lights("rly-0/16", "");
    REQUIRE(backup_test::relay(15));
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    REQUIRE(backup_test::relay(15));
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && !backup_test::relay(1) && backup_test::relay(2)
            && !backup_test::relay(15));
    auto actual = document();
    REQUIRE(print(field(actual.get(), "controllers")) == print(expected.get()));
    std::string error;
    REQUIRE(socket_controller_set_relay("rly-0/3", false, error) == SocketResult::Ok);
    boot(false, 0x445566);
    REQUIRE(!backup_test::relay(2) && backup_test::relay(0));
}

/** @brief Check rejection of conflicting hardware claims during import. */
void resource_rejection()
{
    source();
    configure_lights();
    auto d = document();
    auto bad = copy(d.get());
    auto* lights =
        mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "lights"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(lights, 0), "relayId", cJSON_CreateString("rly-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(d.get());
    lights =
        mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "lights"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(lights, 0), "inputId", cJSON_CreateString("in-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(d.get());
    cJSON_DeleteItemFromObject(mutable_field(bad.get(), "controllers"), "lights");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
}

/** @brief Check conversion of original controller records. */
void legacy_v1()
{
    source();
    auto old = document();
    set_legacy_version(old.get(), 1);
    cJSON_DeleteItemFromObject(mutable_field(old.get(), "controllers"), "lights");
    cJSON_DeleteItemFromObject(mutable_field(old.get(), "controllers"), "meteo");
    cJSON_DeleteItemFromObject(mutable_field(old.get(), "controllers"), "thermostats");
    boot(true, 0x445566);
    configure_lights("rly-0/16", "");
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && !backup_test::relay(15));
    auto updated = document();
    REQUIRE(field(updated.get(), "version")->valueint == 10);
    const auto* lights = field(field(updated.get(), "controllers"), "lights");
    REQUIRE(cJSON_IsFalse(field(lights, "enabled")));
    REQUIRE(cJSON_GetArraySize(field(lights, "items")) == 0);
}

/** @brief Check rejection of legacy assignments that target the same resource. */
void legacy_conflict()
{
    source();
    const auto before = snapshot();
    REQUIRE(settings_store_set(SettingsSection::Controllers,
                               legacy_socket_record(before.sections[2], true))
            == ESP_OK);
    boot();
    REQUIRE(backup_test::relay(0) && !backup_test::relay(1));
    Json aggregate(controllers_status_json(), cJSON_Delete);
    REQUIRE(aggregate);
    bool conflict = false;
    for (const auto* r = field(aggregate.get(), "resources")->child; r; r = r->next)
        if (text(r, "id") == "in-0/1")
            conflict = cJSON_IsTrue(field(r, "conflict"));
    REQUIRE(conflict);
    backup_test::input(0, false);
    step();
    step();
    REQUIRE(backup_test::relay(0) && !backup_test::relay(1));
    std::string error;
    REQUIRE(socket_controller_set_state("kitchen", false, error) == SocketResult::Ok);
    boot();
    REQUIRE(!backup_test::relay(0) && !backup_test::relay(1));
    auto exported = document();
    unchanged_after(exported.get(), BackupResult::Conflict);
    sockets(
        u8R"([{"id":"kitchen","name":"Кухня","relayId":"rly-0/1","inputId":"in-0/1"},{"id":"hall","name":"Коридор","relayId":"rly-0/2","inputId":""}])");
    auto clean = document();
    REQUIRE(restore(clean.get()) == BackupResult::Ok);
}

/**
 * @brief Build a reproducible ROM for a weather sensor.
 * @param serial Serial number used to construct the ROM.
 * @return ROM address assigned to the test weather sensor.
 */
std::string meteo_rom(unsigned serial)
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
        for (unsigned b = 0; b < 8; ++b) {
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
 * @brief Build the weather sensor list used by backup tests.
 * @return Serialized list of weather sensors.
 */
std::string meteo_items()
{
    return "[{\"id\":\"outside\",\"name\":\"Улица\",\"portId\":\"sens-0/1\",\"sensorType\":\"onewire\",\"address\":\""
           + meteo_rom(1)
           + "\"},{\"id\":\"boiler\",\"name\":\"Котёл\",\"portId\":\"sens-0/1\",\"sensorType\":\"onewire\",\"address\":\""
           + meteo_rom(2)
           + "\"},{\"id\":\"room\",\"name\":\"Комната\",\"portId\":\"sens-0/2\",\"sensorType\":\"dht22\",\"address\":\"\"}]";
}

/**
 * @brief Apply a weather sensor list and module state.
 * @param rows Serialized configuration entries.
 * @param enabled Whether to enable the requested feature.
 */
void configure_meteo(const std::string& rows = meteo_items(), bool enabled = true)
{
    Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(current);
    auto body =
        parse("{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
              + ",\"enabled\":" + (enabled ? "true" : "false") + ",\"items\":" + rows + "}");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Meteo, body.get(), error) == ControllerResult::Ok);
}

/** @brief Check transfer of weather sensor settings. */
void meteo_clone()
{
    source();
    configure_lights();
    configure_meteo();
    auto d = document();
    REQUIRE(field(d.get(), "version")->valueint == 10);
    const auto expected = copy(field(d.get(), "controllers"));
    const auto* row =
        cJSON_GetArrayItem(field(field(field(d.get(), "controllers"), "meteo"), "items"), 0);
    REQUIRE(!field(row, "temperatureC") && !field(row, "devices") && !field(row, "state"));
    boot(true, 0x445566);
    const auto configure_count = meteo_fake::configure_calls();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    REQUIRE(!meteo_fake::enabled());
    REQUIRE(meteo_fake::configure_calls() == configure_count);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && backup_test::relay(2));
    REQUIRE(meteo_fake::enabled() && meteo_fake::configured().size() == 2);
    auto out = document();
    REQUIRE(print(field(out.get(), "controllers")) == print(expected.get()));
    Json status(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(
        cJSON_IsNull(field(cJSON_GetArrayItem(field(status.get(), "items"), 0), "temperatureC")));
    REQUIRE(restore(out.get()) == BackupResult::Ok);
    const auto before = snapshot();
    std::string error;
    const auto calls = meteo_fake::configure_calls();
    auto request =
        parse("{\"baseRevision\":" + std::to_string(field(status.get(), "revision")->valueint)
              + ",\"enabled\":false,\"items\":[]}");
    REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error)
            == ControllerResult::Conflict);
    cJSON* scan = nullptr;
    REQUIRE(controller_meteo_scan("sens-0/1", true, scan, error) == ControllerResult::Conflict);
    REQUIRE(!scan && meteo_fake::configure_calls() == calls
            && snapshot().sections == before.sections);
}

/** @brief Check rejection of invalid sensor settings in imported data. */
void meteo_rejection()
{
    source();
    configure_meteo();
    auto d = document();
    auto bad = copy(d.get());
    cJSON_DeleteItemFromObject(mutable_field(bad.get(), "controllers"), "meteo");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    auto* rows =
        mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "meteo"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(rows, 0), "address", cJSON_CreateString("2800000000000000"));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    rows = mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "meteo"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(rows, 0), "portId", cJSON_CreateString("sens-0/99"));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(d.get());
    rows = mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "meteo"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(rows, 1), "address", cJSON_CreateString(meteo_rom(1).c_str()));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(d.get());
    rows = mutable_field(mutable_field(mutable_field(bad.get(), "controllers"), "meteo"), "items");
    cJSON_ReplaceItemInObject(
        cJSON_GetArrayItem(rows, 2), "portId", cJSON_CreateString("sens-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
}

/**
 * @brief Encode controller state as a version 2 storage record.
 * @param current Record in the current storage format.
 * @return Version 2 settings bytes for migration.
 */
SettingsBytes legacy_v2_record(const SettingsBytes& current)
{
    std::string error;
    auto json = legacy_controller_json(current);
    std::uint32_t sockets_revision = 0, lights_revision = 0;
    REQUIRE(controllers_record_revisions(current, sockets_revision, lights_revision, error));
    SettingsBytes bytes = {'F', 'C', 'C', 'T', 'R', 'L', '0', '2', 2, 0};
    const auto number = [&](std::uint32_t value) {
        for (unsigned i = 0; i < 4; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    };
    const auto string = [&](const std::string& value) {
        bytes.push_back(static_cast<std::uint8_t>(value.size()));
        bytes.insert(bytes.end(), value.begin(), value.end());
    };
    string("wifi-relay-16-r2-stack");
    unsigned index = 0;
    for (const char* name : {"sockets", "lights"}) {
        const auto* module = field(json.get(), name);
        number(index++ == 0 ? sockets_revision : lights_revision);
        bytes.push_back(cJSON_IsTrue(field(module, "enabled")));
        const auto* rows = field(module, "items");
        bytes.push_back(static_cast<std::uint8_t>(cJSON_GetArraySize(rows)));
        for (const auto* row = rows->child; row; row = row->next) {
            string(text(row, "id"));
            string(text(row, "name"));
            string(text(row, "relayId"));
            string(text(row, "inputId"));
            bytes.push_back(cJSON_IsTrue(field(row, "state")));
        }
    }
    std::uint32_t crc = 0xffffffff;
    for (auto byte : bytes) {
        crc ^= byte;
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    number(~crc);
    return bytes;
}

/** @brief Check migration of version 2 controller records at startup. */
void legacy_v2_storage()
{
    source();
    configure_lights();
    const auto old = legacy_v2_record(snapshot().sections[2]);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto commits = backup_test::nvs_commits();
    boot();
    REQUIRE(backup_test::relay(0) && backup_test::relay(2));
    require_controller_migration(before, commits);
    REQUIRE(!meteo_fake::enabled());
    auto d = document();
    const auto* meteo = field(field(d.get(), "controllers"), "meteo");
    REQUIRE(cJSON_IsFalse(field(meteo, "enabled"))
            && cJSON_GetArraySize(field(meteo, "items")) == 0);
    configure_meteo();
    const auto upgraded = snapshot().sections[2];
    REQUIRE(std::string(upgraded.begin(), upgraded.begin() + 8) == "FCCTRL11");
    boot();
    REQUIRE(backup_test::relay(0) && backup_test::relay(2) && meteo_fake::enabled());
}

/** @brief Check import of a version 2 backup into the current format. */
void legacy_v2_backup()
{
    source();
    configure_lights();
    auto d = document();
    set_legacy_version(d.get(), 2);
    cJSON_DeleteItemFromObject(mutable_field(d.get(), "controllers"), "meteo");
    cJSON_DeleteItemFromObject(mutable_field(d.get(), "controllers"), "thermostats");
    boot(true, 0x445566);
    configure_meteo();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    REQUIRE(meteo_fake::enabled());
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && backup_test::relay(2) && !meteo_fake::enabled());
    auto out = document();
    REQUIRE(field(out.get(), "version")->valueint == 10);
    const auto* meteo = field(field(out.get(), "controllers"), "meteo");
    REQUIRE(cJSON_IsFalse(field(meteo, "enabled"))
            && cJSON_GetArraySize(field(meteo, "items")) == 0);
}

/** @brief Check round-trip behavior at the weather sensor limit. */
void maximum_meteo()
{
    boot(true);
    const auto host = std::string(63, 'a') + '.' + std::string(63, 'b') + '.' + std::string(63, 'c')
                      + '.' + std::string(61, 'd');
    auto cfg = parse("{}");
    auto* device = cJSON_AddObjectToObject(cfg.get(), "device");
    cJSON_AddStringToObject(device, "name", std::string(64, '\\').c_str());
    auto* wifi = cJSON_AddObjectToObject(cfg.get(), "wifi");
    for (const char* name : {"ap", "sta"}) {
        auto* side = cJSON_AddObjectToObject(wifi, name);
        cJSON_AddStringToObject(side, "ssid", std::string(32, '\\').c_str());
        cJSON_AddStringToObject(side, "password", std::string(63, '\1').c_str());
        if (std::string(name) == "ap") {
            cJSON_AddStringToObject(side, "ip", "192.168.255.253");
            cJSON_AddStringToObject(side, "netmask", "255.255.255.252");
        }
    }
    auto* eth = cJSON_AddObjectToObject(cfg.get(), "ethernet");
    cJSON_AddBoolToObject(eth, "dhcp", false);
    cJSON_AddStringToObject(eth, "ip", "172.168.255.253");
    cJSON_AddStringToObject(eth, "netmask", "255.255.255.252");
    cJSON_AddStringToObject(eth, "gateway", "172.168.255.254");
    cJSON_AddStringToObject(eth, "dns", "255.255.255.255");
    auto* hub = cJSON_AddObjectToObject(cfg.get(), "linux");
    cJSON_AddStringToObject(hub, "host", host.c_str());
    cJSON_AddStringToObject(hub, "username", std::string(128, '\\').c_str());
    cJSON_AddStringToObject(hub, "password", std::string(128, '\\').c_str());
    auto* time = cJSON_AddObjectToObject(cfg.get(), "time");
    cJSON_AddStringToObject(time, "timezone", std::string(96, '\\').c_str());
    cJSON_AddStringToObject(time, "ntpServer", host.c_str());
    configure(print(cfg.get()));
    Json rows(cJSON_CreateArray(), cJSON_Delete);
    for (unsigned i = 1; i <= 16; ++i) {
        const auto n = std::to_string(i);
        auto* row = cJSON_CreateObject();
        cJSON_AddStringToObject(row, "id", (std::string(32 - n.size(), 'r') + n).c_str());
        cJSON_AddStringToObject(row, "name", std::string(64, '\\').c_str());
        cJSON_AddStringToObject(row, "relayId", ("rly-0/" + n).c_str());
        cJSON_AddStringToObject(row, "inputId", ("in-0/" + n).c_str());
        cJSON_AddItemToArray(rows.get(), row);
    }
    sockets(print(rows.get()));
    Json meteo(cJSON_CreateArray(), cJSON_Delete);
    for (unsigned i = 1; i <= 16; ++i) {
        const auto n = std::to_string(i);
        auto* row = cJSON_CreateObject();
        cJSON_AddStringToObject(row, "id", (std::string(32 - n.size(), 'm') + n).c_str());
        cJSON_AddStringToObject(row, "name", std::string(64, '\\').c_str());
        cJSON_AddStringToObject(row, "portId", "sens-0/1");
        cJSON_AddStringToObject(row, "sensorType", "onewire");
        cJSON_AddStringToObject(row, "address", meteo_rom(i).c_str());
        cJSON_AddItemToArray(meteo.get(), row);
    }
    configure_meteo(print(meteo.get()));
    const auto config = snapshot();
    REQUIRE(config.sections[2].size() <= 4096 && config.sections[2].size() > 3800);
    REQUIRE(meteo_fake::configured().size() == 1);
    auto d = document();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    const auto raw = backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);
    REQUIRE(raw.size() <= kSettingsMaxBlobBytes && raw.size() > 6500);
    std::cout << "Maximum 16 relay + 16 meteo: controller record " << config.sections[2].size()
              << " B; complete NVS bundle " << raw.size() << "/" << kSettingsMaxBlobBytes << " B\n";
    boot();
    auto out = document();
    REQUIRE(cJSON_GetArraySize(field(field(field(out.get(), "controllers"), "meteo"), "items"))
            == 16);
    REQUIRE(cJSON_GetArraySize(field(field(field(out.get(), "controllers"), "sockets"), "items"))
            == 16);
}

/**
 * @brief Select the runtime enable state of a single thermostat.
 * @param id Identifier of the selected device or channel.
 * @param enabled Whether to enable the requested feature.
 */
void set_thermostat_enabled(const std::string& id, bool enabled)
{
    std::string error;
    REQUIRE(controller_thermostat_set_enabled(id, enabled, error) == ControllerResult::Ok);
}

/**
 * @brief Apply the thermostat list and optional runtime state.
 * @param rows Serialized configuration entries.
 * @param enabled Whether to enable the requested feature.
 * @param arm Whether to activate the configured fixture.
 */
void configure_thermostats(const std::string& rows, bool enabled = true, bool arm = true)
{
    Json current(controller_status_json(ControllerKind::Thermostats), cJSON_Delete);
    REQUIRE(current);
    auto items = parse(rows);
    for (auto* row = items->child; row; row = row->next) {
        if (!field(row, "inputId"))
            cJSON_AddStringToObject(row, "inputId", "");
    }
    auto body = parse("{\"baseRevision\":"
                      + std::to_string(field(current.get(), "revision")->valueint) + ",\"enabled\":"
                      + (enabled ? "true" : "false") + ",\"items\":" + print(items.get()) + "}");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Thermostats, body.get(), error)
            == ControllerResult::Ok);
    if (arm)
        for (const auto* row = items->child; row; row = row->next)
            set_thermostat_enabled(text(row, "id"), true);
}

/** @brief Check transfer of settings backed by NVS on Waveshare. */
void waveshare_nvs_clone()
{
    boot(true, 0x112233, kWaveshareLcd4BoardProfileId);
    configure(R"({"display":{"waveshare-lcd-4":{"roomSensorId":"room","floorSensorId":""}}})");
    const Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(current && cJSON_IsTrue(field(field(current.get(), "ports"), "rs485")));
    auto request = parse(R"({
        "enabled":true,"items":[],
        "rs485Server":{"enabled":true,"address":17,"channels":[
            {"channel":1,"source":"cpu","metric":"temperature"}
        ]}
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error) == ControllerResult::Ok);
    const auto startup = snapshot();
    SettingsSnapshot loaded;
    std::string file;
    REQUIRE(startup_config_encode(startup, file) == ESP_OK);
    REQUIRE(file.find(kWaveshareLcd4BoardProfileId) == std::string::npos);
    REQUIRE(text(field(field(parse(file).get(), "config"), "display"), "roomSensorId") == "room");
    REQUIRE(startup_config_decode(file, startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == startup.sections);

    const auto settings_before_states =
        backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);

    namespace details = fcplcn::controllers::detail;
    {
        SettingsWriteGuard writer;
        REQUIRE(writer);
        std::lock_guard lock(details::controller_mutex);
        REQUIRE(details::save_states(details::configurations) == ESP_OK);
    }

    const auto operative = backup_test::raw_get(kSettingsNvsNamespace, "op_flags");
    REQUIRE(operative.size() > StateJournalKey{}.size());
    REQUIRE(backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey) == settings_before_states);
    const auto saved = document();
    REQUIRE(text(saved.get(), "boardId") == kWaveshareLcd4BoardProfileId);
    const auto* display = field(field(saved.get(), "config"), "display");
    const auto* screen = field(display, kWaveshareLcd4BoardProfileId);
    REQUIRE(text(screen, "roomSensorId") == "room");
    REQUIRE(text(screen, "floorSensorId").empty());
    const auto saved_meteo = print(field(field(saved.get(), "controllers"), "meteo"));
    REQUIRE(backup_test::fram_commits() == 0);
    boot(false);
    REQUIRE(modbus_meteo_fake::server().enabled && modbus_meteo_fake::server().address == 17);
    REQUIRE(backup_test::fram_commits() == 0);

    auto corrupted = operative;
    corrupted.back() ^= 1U;  // Matching identity, invalid CRC.
    backup_test::raw_put(kSettingsNvsNamespace, "op_flags", corrupted);
    boot(false);
    const Json corrupted_status(controllers_state_storage_json(), cJSON_Delete);
    REQUIRE(field(corrupted_status.get(), "lastError")->valueint == ESP_ERR_INVALID_RESPONSE);
    const Json unavailable(backup_export_json(error), cJSON_Delete);
    REQUIRE(!unavailable);

    corrupted.front() ^= 1U;  // An unrelated identity must leave the startup seed usable.
    backup_test::raw_put(kSettingsNvsNamespace, "op_flags", corrupted);
    boot(false);
    REQUIRE(document());

    boot(true, 0x445566, kWaveshareLcd4BoardProfileId);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(print(field(field(restored.get(), "controllers"), "meteo")) == saved_meteo);
    REQUIRE(display_config_get(kWaveshareLcd4BoardProfileId).roomSensorId == "room");
    REQUIRE(display_config_get(kWaveshareLcd4BoardProfileId).floorSensorId.empty());
    REQUIRE(display_config_get(kKinconyB8BoardProfileId).roomSensorId.empty());
    REQUIRE(modbus_meteo_fake::server().address == 17);
    REQUIRE(backup_test::fram_commits() == 0);
}

/** @brief Check preservation of analog thermistor bindings. */
void ntc_meteo_clone()
{
    boot(true, 0x112233, kKinconyB8BoardProfileId);
    const Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    auto request = parse(R"({
        "enabled":true,
        "items":[{"id":"room","name":"Room","portId":"sensA-0/2","sensorType":"ntc10k",
                  "address":"","ntc":{"beta":3435,"referenceMv":1250}}]
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error) == ControllerResult::Ok);
    const auto saved = document();
    REQUIRE(cJSON_GetNumberValue(field(saved.get(), "version")) == 14);
    const auto* controllers = field(saved.get(), "controllers");
    const auto* meteo = field(controllers, "meteo");
    const auto* row = cJSON_GetArrayItem(field(meteo, "items"), 0);
    REQUIRE(text(row, "sensorType") == "ntc10k");
    REQUIRE(cJSON_GetNumberValue(field(field(row, "ntc"), "beta")) == 3435);
    REQUIRE(cJSON_GetNumberValue(field(field(row, "ntc"), "referenceMv")) == 1250);
    REQUIRE(!field(row, "temperatureC"));

    boot(true, 0x445566, kKinconyB8BoardProfileId);
    Json unsupported(cJSON_Duplicate(saved.get(), true), cJSON_Delete);
    cJSON_ReplaceItemInObject(unsupported.get(), "version", cJSON_CreateNumber(10));
    REQUIRE(restore(unsupported.get()) == BackupResult::InvalidInput);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(cJSON_GetNumberValue(field(restored.get(), "version")) == 14);
    REQUIRE(print(field(field(restored.get(), "controllers"), "meteo")) == print(meteo));
}

/** @brief Check preservation of the Modbus server configuration. */
void modbus_server_clone()
{
    boot(true, 0x112233, kKinconyB8BoardProfileId);
    const Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    auto request = parse(R"({
        "enabled":true,
        "rs485":{"baudRate":19200,"parity":"odd","stopBits":1},
        "rs485Server":{"enabled":true,"address":247,"channels":[
            {"channel":32,"meteoId":"room","metric":"temperature"},
            {"channel":1,"meteoId":"hall","metric":"humidity"},
            {"channel":2,"source":"cpu","metric":"temperature"}]},
        "items":[
            {"id":"hall","name":"Hall","portId":"sens-0/1","sensorType":"dht22","address":""},
            {"id":"room","name":"Room","portId":"sensA-0/2","sensorType":"ntc10k",
             "address":"","ntc":{"beta":3435,"referenceMv":1250}},
            {"id":"remote","name":"Remote NTC","portId":"rs485","sensorType":"modbus_rtu",
             "address":"","modbus":{"address":7,"channel":2,"function":4,"temperatureRegister":1,
                                  "temperatureScale":0.1,"humidityRegister":null,
                                  "humidityScale":0.1,"sensorModel":"ntc10k"}},
            {"id":"outside","name":"Remote FCPLCn","portId":"rs485","sensorType":"modbus_rtu",
             "address":"","modbus":{"address":8,"channel":32,"function":4,"temperatureRegister":31,
                                  "temperatureScale":0.1,"humidityRegister":4,
                                  "humidityScale":0.1,"sensorModel":"fcplcn"}}
        ]
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    Json invalidMap(cJSON_Duplicate(request.get(), true), cJSON_Delete);
    auto* invalidBinding = cJSON_GetObjectItem(
        cJSON_GetArrayItem(cJSON_GetObjectItem(invalidMap.get(), "items"), 3), "modbus");
    cJSON_ReplaceItemInObject(invalidBinding, "temperatureRegister", cJSON_CreateNumber(0));
    REQUIRE(controller_update(ControllerKind::Meteo, invalidMap.get(), error)
            == ControllerResult::InvalidInput);
    if (controller_update(ControllerKind::Meteo, request.get(), error) != ControllerResult::Ok)
        throw std::runtime_error(error);
    configure_lights();

    const auto saved = document();
    REQUIRE(cJSON_GetNumberValue(field(saved.get(), "version")) == 15);
    const auto* meteo = field(field(saved.get(), "controllers"), "meteo");
    const auto* server = field(meteo, "rs485Server");
    REQUIRE(cJSON_IsTrue(field(server, "enabled")));
    REQUIRE(cJSON_GetNumberValue(field(server, "address")) == 247);
    REQUIRE(cJSON_GetArraySize(field(server, "channels")) == 3);
    const auto* cpu_channel = cJSON_GetArrayItem(field(server, "channels"), 2);
    REQUIRE(text(cpu_channel, "source") == "cpu" && !field(cpu_channel, "meteoId"));
    const auto* remote = cJSON_GetArrayItem(field(meteo, "items"), 2);
    REQUIRE(text(field(remote, "modbus"), "sensorModel") == "ntc10k");
    REQUIRE(!field(remote, "sensorModel"));  // Only the live snapshot carries the top-level marker.
    const auto* preset = cJSON_GetArrayItem(field(meteo, "items"), 3);
    REQUIRE(text(field(preset, "modbus"), "sensorModel") == "fcplcn");
    const Json live(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(cJSON_IsTrue(field(field(live.get(), "ports"), "rs485FcplcnPreset")));
    REQUIRE(text(cJSON_GetArrayItem(field(live.get(), "items"), 3), "sensorModel") == "fcplcn");
    const auto section = static_cast<std::size_t>(SettingsSection::Controllers);
    const auto stored = snapshot().sections[section];
    REQUIRE(stored.size() > 10 && std::string(stored.begin(), stored.begin() + 8) == "FCCTRL16");

    boot(false, 0x112233);
    REQUIRE(!modbus_meteo_fake::enabled());
    REQUIRE(backup_test::relay(2));
    REQUIRE(modbus_meteo_fake::server().channels[0].meteoId == "room");
    REQUIRE(modbus_meteo_fake::server().channels[1].meteoId == "hall");
    REQUIRE(modbus_meteo_fake::server().channels[2].source == ModbusMeteoSource::Cpu);
    REQUIRE(modbus_meteo_fake::configured().front().binding.sensorModel
            == ModbusMeteoSensorModel::Ntc10k);
    REQUIRE(modbus_meteo_fake::configured().back().binding.sensorModel
            == ModbusMeteoSensorModel::Fcplcn);

    boot(true, 0x445566, kKinconyB8BoardProfileId);
    Json invalid(cJSON_Duplicate(saved.get(), true), cJSON_Delete);
    cJSON_ReplaceItemInObject(invalid.get(), "version", cJSON_CreateNumber(14));
    REQUIRE(restore(invalid.get()) == BackupResult::InvalidInput);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(print(field(field(restored.get(), "controllers"), "meteo")) == print(meteo));
    REQUIRE(modbus_meteo_fake::server().enabled && modbus_meteo_fake::server().address == 247);
    REQUIRE(modbus_meteo_fake::server().channels[2].source == ModbusMeteoSource::Cpu);
    REQUIRE(modbus_meteo_fake::configured().front().binding.sensorModel
            == ModbusMeteoSensorModel::Ntc10k);
    REQUIRE(modbus_meteo_fake::configured().back().binding.sensorModel
            == ModbusMeteoSensorModel::Fcplcn);

    auto sensorOnly = parse(print(saved.get()));
    auto* sensorOnlyMeteo =
        cJSON_GetObjectItem(cJSON_GetObjectItem(sensorOnly.get(), "controllers"), "meteo");
    cJSON_DeleteItemFromObjectCaseSensitive(sensorOnlyMeteo, "rs485Server");
    cJSON_DeleteItemFromArray(cJSON_GetObjectItem(sensorOnlyMeteo, "items"), 2);
    cJSON_DeleteItemFromArray(cJSON_GetObjectItem(sensorOnlyMeteo, "items"), 1);
    REQUIRE(restore(sensorOnly.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(modbus_meteo_fake::enabled() && !modbus_meteo_fake::server().enabled);
    REQUIRE(modbus_meteo_fake::configured().size() == 1
            && modbus_meteo_fake::configured().front().binding.sensorModel
                   == ModbusMeteoSensorModel::Fcplcn);
    REQUIRE(backup_test::relay(2));
    const auto clientRestored = document();
    REQUIRE(cJSON_GetNumberValue(field(clientRestored.get(), "version")) == 15);
    REQUIRE(print(field(field(clientRestored.get(), "controllers"), "meteo"))
            == print(sensorOnlyMeteo));
}

/** @brief Check restored Modbus sources for controller channels. */
void modbus_controller_sources_clone()
{
    boot(true, 0x112233, kKinconyB8BoardProfileId);
    configure_lights();
    Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(cJSON_IsTrue(field(field(current.get(), "ports"), "rs485ControllerSources")));
    const auto* objects = field(current.get(), "rs485Objects");
    const auto* lights = field(objects, "lights");
    REQUIRE(cJSON_IsArray(lights) && cJSON_GetArraySize(lights) == 1);
    REQUIRE(text(cJSON_GetArrayItem(lights, 0), "id") == "ceiling");
    for (const auto* kind : {"sockets",
                             "lights",
                             "thermostats",
                             "security",
                             "tanks",
                             "irrigation",
                             "buttons",
                             "leaks"})
        REQUIRE(cJSON_IsArray(field(objects, kind)));
    Json telemetry(controller_status_json(ControllerKind::Meteo, false), cJSON_Delete);
    REQUIRE(!field(telemetry.get(), "rs485Objects"));

    auto request = parse(R"({
        "enabled":false,
        "items":[],
        "rs485Server":{"enabled":true,"address":247,"channels":[
            {"channel":1,"source":"lights","itemId":"ceiling","metric":"actual"},
            {"channel":2,"source":"security","itemId":"","metric":"enabled"},
            {"channel":32,"source":"leaks","itemId":"zone/sensor","metric":"wet"}]}
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    for (const auto* bad :
         {R"({"channel":1,"source":"lights","itemId":"ceiling","metric":"name"})",
          R"({"channel":1,"source":"lights","itemId":"zone/sensor","metric":"actual"})",
          R"({"channel":1,"source":"buttons","itemId":"x","meteoId":"x","metric":"pressed"})",
          R"({"channel":1,"source":"leaks","itemId":"zone/sensor/extra","metric":"wet"})",
          R"({"channel":1,"source":"cpu","itemId":"","metric":"temperature"})"}) {
        auto invalid = copy(request.get());
        auto replacement = parse(bad);
        auto* channels = mutable_field(mutable_field(invalid.get(), "rs485Server"), "channels");
        REQUIRE(cJSON_ReplaceItemInArray(channels, 0, replacement.get()));
        replacement.release();
        REQUIRE(controller_update(ControllerKind::Meteo, invalid.get(), error)
                == ControllerResult::InvalidInput);
    }
    if (controller_update(ControllerKind::Meteo, request.get(), error) != ControllerResult::Ok)
        throw std::runtime_error(error);
    const auto saved = document();
    REQUIRE(cJSON_GetNumberValue(field(saved.get(), "version")) == 15);
    const auto* meteo = field(field(saved.get(), "controllers"), "meteo");
    REQUIRE(print(field(meteo, "rs485Server")) == print(field(request.get(), "rs485Server")));
    const auto section = static_cast<std::size_t>(SettingsSection::Controllers);
    const auto stored = snapshot().sections[section];
    REQUIRE(stored.size() > 10 && std::string(stored.begin(), stored.begin() + 8) == "FCCTRL16");
    boot(false, 0x112233);
    REQUIRE(!modbus_meteo_fake::enabled());
    const auto server = modbus_meteo_fake::server();
    REQUIRE(server.enabled && server.channels.size() == 3);
    REQUIRE(server.channels[0].source == ModbusMeteoSource::Controller
            && server.channels[0].controller == "lights" && server.channels[0].itemId == "ceiling"
            && server.channels[0].statusMetric == "actual");
    REQUIRE(server.channels[1].itemId.empty());
    REQUIRE(server.channels[2].itemId == "zone/sensor");
    REQUIRE(backup_test::relay(2));

    boot(true, 0x445566, kKinconyB8BoardProfileId);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(modbus_meteo_fake::server() == server);
    Json lights_before(controller_status_json(ControllerKind::Lights), cJSON_Delete);
    auto remove = parse(R"({"enabled":true,"items":[]})");
    cJSON_AddNumberToObject(
        remove.get(), "baseRevision", field(lights_before.get(), "revision")->valueint);
    REQUIRE(controller_update(ControllerKind::Lights, remove.get(), error) == ControllerResult::Ok);
    boot(false, 0x445566);
    REQUIRE(modbus_meteo_fake::server() == server);
    Json without_light(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(cJSON_GetArraySize(field(field(without_light.get(), "rs485Objects"), "lights")) == 0);
    std::uint16_t reading = 0;
    modbus_meteo_server_read_channels(server, 0, &reading, 1);
    REQUIRE(reading == kModbusMeteoUnavailable);
}

/** @brief Check restoration of Modbus weather sensors. */
void modbus_meteo_clone()
{
    source();
    const Json current(controller_status_json(ControllerKind::Meteo), cJSON_Delete);
    REQUIRE(current);
    auto request = parse(R"({
        "enabled":true,
        "rs485":{"baudRate":38400,"parity":"none","stopBits":2},
        "items":[
          {"id":"warehouse","name":"Склад","portId":"rs485","sensorType":"modbus_rtu","address":"",
           "modbus":{"address":23,"channel":1,"function":3,"temperatureRegister":65535,
                     "temperatureScale":0.010000000000000002,"humidityRegister":24,"humidityScale":0.1}},
          {"id":"supply","name":"Подача","portId":"rs485","sensorType":"modbus_rtu","address":"",
           "modbus":{"address":23,"channel":247,"function":4,"temperatureRegister":4,
                     "temperatureScale":0.125,"humidityRegister":null,"humidityScale":1}}
        ]
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    REQUIRE(controller_update(ControllerKind::Meteo, request.get(), error) == ControllerResult::Ok);
    configure_thermostats(R"([{"id":"supply-heat","name":"Нагрев","relayId":"rly-0/5",
        "meteoId":"supply","mode":"heating","setpointC":22,"hysteresisC":2}])");
    modbus_meteo_fake::reading("warehouse", {true, 18, 42, esp_timer_get_time() / 1000, ""});
    modbus_meteo_fake::reading("supply", {true, 15, {}, esp_timer_get_time() / 1000, ""});

    const auto startup = snapshot();
    SettingsSnapshot loaded;
    std::string file;
    REQUIRE(startup_config_encode(startup, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == startup.sections);

    const auto saved = document();
    REQUIRE(cJSON_GetNumberValue(field(saved.get(), "version")) == 11);
    const auto* controllers = field(saved.get(), "controllers");
    const auto* meteo = field(controllers, "meteo");
    REQUIRE(cJSON_GetNumberValue(field(field(meteo, "rs485"), "baudRate")) == 38400);
    const auto* items = field(meteo, "items");
    const auto* first = cJSON_GetArrayItem(items, 0);
    const auto* second = cJSON_GetArrayItem(items, 1);
    REQUIRE(first && second && !field(first, "temperatureC") && !field(first, "humidityPct"));
    REQUIRE(cJSON_GetNumberValue(field(field(first, "modbus"), "temperatureRegister")) == 65535);
    REQUIRE(cJSON_GetNumberValue(field(field(second, "modbus"), "channel")) == 247);
    REQUIRE(cJSON_IsNull(field(field(second, "modbus"), "humidityRegister")));
    const auto sectionIndex = static_cast<std::size_t>(SettingsSection::Controllers);
    const auto stored = snapshot().sections[sectionIndex];
    REQUIRE(stored.size() > 10 && std::string(stored.begin(), stored.begin() + 8) == "FCCTRL12");

    boot();
    const auto original = document();
    REQUIRE(print(field(original.get(), "controllers")) == print(controllers));
    const auto configured = modbus_meteo_fake::configured();
    REQUIRE(configured.size() == 2 && configured[1].binding.channel == 247);

    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    REQUIRE(!modbus_meteo_fake::enabled());  // Import remains staged until reboot.
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(cJSON_GetNumberValue(field(restored.get(), "version")) == 11);
    REQUIRE(print(field(restored.get(), "controllers")) == print(controllers));
    REQUIRE(modbus_meteo_same_bus(modbus_meteo_fake::bus(),
                                  {38400, fcplcn::modbus_rtu::Parity::None, 2}));
    const auto bindings = modbus_meteo_fake::configured();
    REQUIRE(bindings.size() == 2 && bindings[0].binding == configured[0].binding
            && bindings[1].binding == configured[1].binding);
    REQUIRE(!backup_test::relay(4));  // The persisted thermostat must wait for a new sample.
}

/** @brief Assign a leak sensor whose dry level matches the board fixture. */
void configure_dry_zone()
{
    std::string error;
    // The fixture starts with HIGH inputs. Match that dry level on both board profiles.
    const auto contact = board_profile_active().inputs[0].activeHigh ? "nc" : "no";
    const auto zone = parse(
        std::string(
            R"({"baseRevision":1,"enabled":true,"items":[{"id":"water","name":"Water","relayId":"rly-0/1","sensors":[{"id":"floor","name":"Floor","inputId":"in-0/1","contact":")")
        + contact + R"("}]}]})");
    REQUIRE(controller_update(ControllerKind::Leaks, zone.get(), error) == ControllerResult::Ok);
}

/**
 * @brief Open a valve with the revision and close counter from one fresh PLC snapshot.
 * @param[out] error Operation diagnostic.
 * @param zone Valve identifier in the current configuration.
 * @param automatic Whether to submit a timed scenario request instead of a human acknowledgement.
 * @return Result of the selected PLC command.
 */
ControllerResult
open_leak_valve(std::string& error, const char* zone = "water", bool automatic = false)
{
    Json snapshot(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
    const auto* revision = field(snapshot.get(), "revision");
    REQUIRE(cJSON_IsNumber(revision));
    const cJSON* row;
    cJSON_ArrayForEach(row, field(snapshot.get(), "items"))
    {
        if (text(row, "id") != zone)
            continue;
        const auto* sequence = field(row, "closeSequence");
        REQUIRE(cJSON_IsNumber(sequence));
        auto request = parse(R"({"open":true})");
        REQUIRE(cJSON_AddStringToObject(request.get(), "id", zone));
        REQUIRE(cJSON_AddNumberToObject(request.get(), "baseRevision", revision->valuedouble));
        REQUIRE(cJSON_AddNumberToObject(request.get(), "closeSequence", sequence->valuedouble));
        if (!automatic)
            return controller_leak_set_valve(request.get(), error);
        REQUIRE(cJSON_AddBoolToObject(request.get(), "automatic", true));
        return controller_leak_set_valve_until(
            request.get(), esp_timer_get_time() / 1000 + 10000, error);
    }
    throw std::runtime_error(std::string("Missing leak zone: ") + zone);
}

/** @brief Verify protective OFF while an actual settings transaction waits for the card. */
void slow_card_safety()
{
    struct Scenario {
        bool importing;
        bool fail_card;
        bool fail_latch;
        const char* board = kCurrentBoardProfileId;
    };

    const Scenario cases[] = {{false, true, false},
                              {true, true, false},
                              {true, true, true},
                              {false, false, false},
                              {false, false, true},
                              {false, false, false, kFcplc080806BoardProfileId},
                              {false, false, true, kFcplc080806BoardProfileId}};
    for (const auto& scenario : cases) {
        const bool importing = scenario.importing;
        const bool fail = scenario.fail_card;
        board_profile_test_reset();
        boot(true, 0x112233, scenario.board);
        const auto old = document();
        configure_dry_zone();
        std::string error;
        for (unsigned n = 0; n < 4; ++n)
            step();
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
        REQUIRE(backup_test::relay(0));
        const auto revision = snapshot().generation;

        static std::promise<void> entered, resume;
        static bool fail_write;
        entered = std::promise<void>{};
        resume = std::promise<void>{};
        fail_write = fail;
        auto entered_card = entered.get_future();
        settings_store_configure_card({[] {
                                           return true;
                                       },
                                       [](const SettingsSnapshot& next) {
                                           entered.set_value();
                                           resume.get_future().wait();
                                           if (fail_write)
                                               return ESP_FAIL;
                                           fake_card() = next;
                                           return ESP_OK;
                                       }});
        auto save = std::async(std::launch::async, [&] {
            if (importing)
                return restore(old.get()) == BackupResult::StorageError;
            const auto draft = parse(
                R"({"baseRevision":1,"enabled":true,"items":[{"id":"lamp","name":"Lamp","relayId":"rly-0/2","inputId":""}]})");
            std::string save_error;
            const auto outcome = controller_update(ControllerKind::Lights, draft.get(), save_error);
            return outcome
                   == (fail || scenario.fail_latch ? ControllerResult::StorageError
                                                   : ControllerResult::Ok);
        });
        const auto entered_result = entered_card.wait_for(std::chrono::seconds(3));
        bool held_open = false, closed = false, original_visible = false;
        if (entered_result == std::future_status::ready) {
            step();
            held_open = backup_test::relay(0);
            backup_test::input(0, false);
            step();
            closed = !backup_test::relay(0);
            backup_test::input(0, true);
            step();
            original_visible = snapshot().generation == revision && !settings_restore_pending();
            if (scenario.fail_latch)
                backup_test::set_fram_present(false);
        }
        resume.set_value();
        REQUIRE(save.get());
        REQUIRE(entered_result == std::future_status::ready);
        REQUIRE(held_open && closed && original_visible);
        REQUIRE(!settings_restore_pending() && snapshot().generation == revision + (fail ? 0 : 1));
        // A successful settings response must already cover the leak, even if power is
        // lost before the next worker tick. A failed import keeps the old identity.
        if (scenario.fail_latch) {
            REQUIRE(!backup_test::relay(0));
            // Simulate loss of power before the next retry on the published identity.
            backup_test::set_fram_present(true);
        }
        REQUIRE(!backup_test::relay(0));
        boot(false, 0x112233, nullptr, fail ? nullptr : &fake_card());
        Json leaks(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
        REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(field(leaks.get(), "items"), 0), "latched")));
    }
}

/** @brief An unrelated state/config write after a failed boot read must not clear a leak. */
void leak_boot_memory_failure()
{
    for (const auto* board : {kCurrentBoardProfileId, kFcplc080806BoardProfileId}) {
        board_profile_test_reset();
        boot(true, 0x112233, board);
        sockets(R"([{"id":"socket","name":"Socket","relayId":"rly-0/2","inputId":""}])");
        configure_dry_zone();
        std::string error;
        const auto try_open = [&] {
            for (unsigned n = 0; n < 6; ++n)
                step();
            return open_leak_valve(error, "water", true);
        };
        REQUIRE(try_open() == ControllerResult::Ok);
        backup_test::input(0, false);
        step();
        REQUIRE(!backup_test::relay(0));
        backup_test::input(0, true);
        boot();
        REQUIRE(try_open() == ControllerResult::Conflict);

        backup_test::set_fram_present(false);
        boot();
        backup_test::set_fram_present(true);
        REQUIRE(try_open() != ControllerResult::Ok);
        REQUIRE(socket_controller_set_state("socket", true, error) == SocketResult::Ok);
        REQUIRE(try_open() == ControllerResult::Conflict);
        REQUIRE(!backup_test::relay(0));
        sockets("[]");
        boot();
        REQUIRE(try_open() == ControllerResult::Conflict);
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
        boot();
        REQUIRE(try_open() == ControllerResult::Ok);
    }
}

/** @brief A manual acknowledgement can recover a dry zone without writes from other modules. */
void leak_boot_memory_recovery()
{
    for (const auto* board : {kCurrentBoardProfileId, kFcplc080806BoardProfileId}) {
        board_profile_test_reset();
        boot(true, 0x112233, board);
        configure_dry_zone();
        std::string error;
        backup_test::set_fram_present(false);
        boot();
        for (unsigned n = 0; n < 6; ++n)
            step();
        REQUIRE(open_leak_valve(error) != ControllerResult::Ok);
        REQUIRE(!backup_test::relay(0));
        backup_test::set_fram_present(true);
        for (unsigned n = 0; n < 60; ++n)
            step();
        REQUIRE(open_leak_valve(error, "water", true) != ControllerResult::Ok);
        REQUIRE(!backup_test::relay(0));
        backup_test::fail_fram_commit();
        REQUIRE(open_leak_valve(error) == ControllerResult::StorageError);
        REQUIRE(!backup_test::relay(0));
        REQUIRE(open_leak_valve(error, "water", true) != ControllerResult::Ok);
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
        REQUIRE(backup_test::relay(0));
        boot();
        REQUIRE(!backup_test::relay(0));
    }
}

/** @brief A real wet edge during a failed startup read must supersede the old dry journal. */
void leak_boot_during_outage()
{
    for (const auto* board : {kCurrentBoardProfileId, kFcplc080806BoardProfileId}) {
        board_profile_test_reset();
        boot(true, 0x112233, board);
        configure_dry_zone();
        std::string error;
        backup_test::set_fram_present(false);
        boot();
        const auto commits = backup_test::nvs_commits();
        for (unsigned n = 0; n < 6; ++n)
            step();
        REQUIRE(backup_test::nvs_commits() == commits);
        backup_test::input(0, false);
        for (unsigned n = 0; n < 60; ++n)
            step();
        backup_test::input(0, true);
        step();
        backup_test::set_fram_present(true);
        boot();
        for (unsigned n = 0; n < 6; ++n)
            step();
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Conflict);
        REQUIRE(!backup_test::relay(0));
        REQUIRE(backup_test::nvs_commits() == commits + 1);
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
        boot();
        for (unsigned n = 0; n < 6; ++n)
            step();
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Ok);
    }
}

/** @brief Preserve both wet contacts across a journal outage and acknowledge each separately. */
void leak_journal_outage()
{
    for (const auto* board : {kCurrentBoardProfileId, kFcplc080806BoardProfileId}) {
        board_profile_test_reset();
        boot(true, 0x112233, board);
        const auto contact = board_profile_active().inputs[0].activeHigh ? "nc" : "no";
        auto zones = parse(
            std::string(
                R"({"baseRevision":1,"enabled":true,"items":[{"id":"a","name":"A","relayId":"rly-0/1","sensors":[{"id":"s1","name":"A","inputId":"in-0/1","contact":")")
            + contact
            + R"("}]},{"id":"b","name":"B","relayId":"rly-0/2","sensors":[{"id":"s2","name":"B","inputId":"in-0/2","contact":")"
            + contact + R"("}]}]})");
        std::string error;
        REQUIRE(controller_update(ControllerKind::Leaks, zones.get(), error)
                == ControllerResult::Ok);
        const auto restart = [] {
            boot();
            for (unsigned n = 0; n < 6; ++n)
                step();
            REQUIRE(!backup_test::relay(0) && !backup_test::relay(1));
        };
        const auto latched = [](int row) {
            Json status(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
            return cJSON_IsTrue(
                field(cJSON_GetArrayItem(field(status.get(), "items"), row), "latched"));
        };
        restart();
        REQUIRE(open_leak_valve(error, "a", true) == ControllerResult::Ok);
        REQUIRE(open_leak_valve(error, "b", true) == ControllerResult::Ok);
        const auto writes = backup_test::nvs_commits();
        backup_test::set_fram_present(false);
        backup_test::input(0, false);
        backup_test::input(1, false);
        step();
        REQUIRE(!backup_test::relay(0) && !backup_test::relay(1));
        backup_test::input(0, true);
        backup_test::input(1, true);
        for (unsigned n = 0; n < 30; ++n)
            step();
        backup_test::set_fram_present(true);
        restart();
        REQUIRE(open_leak_valve(error, "a", true) == ControllerResult::Conflict);
        REQUIRE(!backup_test::relay(0) && latched(0) && latched(1));
        REQUIRE(backup_test::nvs_commits() == writes + 1);
        backup_test::fail_commit();
        REQUIRE(open_leak_valve(error, "a") == ControllerResult::StorageError);
        REQUIRE(!backup_test::relay(0));
        restart();
        REQUIRE(latched(0) && latched(1));
        REQUIRE(open_leak_valve(error, "a") == ControllerResult::Ok);
        restart();
        REQUIRE(!latched(0) && latched(1));
        REQUIRE(open_leak_valve(error, "a", true) == ControllerResult::Conflict);
        REQUIRE(open_leak_valve(error, "b") == ControllerResult::Ok);
        restart();
        REQUIRE(!latched(0) && !latched(1));
        REQUIRE(open_leak_valve(error, "a", true) == ControllerResult::Ok);
    }
}

/** @brief Backup v13 transfers leak wiring, but never a valve-open intent or alarm latches. */
void leaks_clone()
{
    boot(true);
    const auto old = document();
    const auto rows =
        R"([{"id":"water","name":"Вода","relayId":"rly-0/1","sensors":[{"id":"floor","name":"Пол","inputId":"in-0/1","contact":"no"}]}])";
    auto request =
        parse(std::string("{\"baseRevision\":1,\"enabled\":true,\"items\":") + rows + "}");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Leaks, request.get(), error) == ControllerResult::Ok);
    for (unsigned n = 0; n < 4; ++n)
        step();
    REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
    REQUIRE(backup_test::relay(0));
    backup_test::input(0, false);
    step();
    REQUIRE(!backup_test::relay(0));
    Json current(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(field(current.get(), "items"), 0), "latched")));
    sockets("[]");  // A later config commit includes the live leak latch as a controller seed.
    const auto startup = snapshot();
    SettingsSnapshot loaded;
    std::string file;
    REQUIRE(startup_config_encode(startup, file) == ESP_OK);
    REQUIRE(text(field(parse(file).get(), "controllerState"), "leakLatches") == "1");
    REQUIRE(startup_config_decode(file, startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == startup.sections);
    const auto saved = document();
    REQUIRE(field(saved.get(), "version")->valueint == 13);
    const auto* leaks = field(field(saved.get(), "controllers"), "leaks");
    REQUIRE(leaks);
    const auto* row = cJSON_GetArrayItem(field(leaks, "items"), 0);
    REQUIRE(!field(row, "valveOpen") && !field(row, "latched") && !field(row, "closeSequence"));
    REQUIRE(!field(cJSON_GetArrayItem(field(row, "sensors"), 0), "latched"));
    const auto bytes = snapshot().sections[2];
    REQUIRE(std::string(bytes.begin(), bytes.begin() + 8) == "FCCTRL14");
    boot();
    current.reset(controller_status_json(ControllerKind::Leaks));
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(field(current.get(), "items"), 0), "latched")));
    REQUIRE(!backup_test::relay(0));
    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto clone = document();
    REQUIRE(print(field(field(clone.get(), "controllers"), "leaks")) == print(leaks));
    current.reset(controller_status_json(ControllerKind::Leaks));
    REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(field(current.get(), "items"), 0), "latched")));
    REQUIRE(!backup_test::relay(0));
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    current.reset(controller_status_json(ControllerKind::Leaks));
    REQUIRE(cJSON_GetArraySize(field(current.get(), "items")) == 0);
    REQUIRE(cJSON_IsFalse(field(current.get(), "enabled")));
    REQUIRE(!backup_test::relay(0));
}

/** @brief Check preservation of independent input button assignments. */
void standalone_buttons_clone()
{
    source();
    const auto preceding = document();
    REQUIRE(field(preceding.get(), "version")->valueint == 10);
    const Json current(controller_status_json(ControllerKind::Buttons), cJSON_Delete);
    REQUIRE(current);
    auto request = parse(R"({
        "enabled":true,
        "items":[
          {"id":"scene","name":"Коридор","inputId":"in-0/3","targetDeviceId":"",
           "targetKind":"sockets","targetItemId":"hall"},
          {"id":"remote","name":"Гараж","inputId":"in-0/4","targetDeviceId":"fcplcn-garage",
           "targetKind":"lights","targetItemId":"lamp"}
        ]
    })");
    cJSON_AddNumberToObject(
        request.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    REQUIRE(controller_update(ControllerKind::Buttons, request.get(), error)
            == ControllerResult::Ok);
    const auto saved = document();
    REQUIRE(field(saved.get(), "version")->valueint == 12);
    const auto* controllers = field(saved.get(), "controllers");
    const auto* buttons = field(controllers, "buttons");
    REQUIRE(cJSON_IsTrue(field(buttons, "enabled")) && !field(buttons, "targets"));
    REQUIRE(!field(field(controllers, "meteo"), "rs485"));
    const auto sectionIndex = static_cast<std::size_t>(SettingsSection::Controllers);
    const auto stored = snapshot().sections[sectionIndex];
    REQUIRE(stored.size() > 10 && std::string(stored.begin(), stored.begin() + 8) == "FCCTRL13");

    boot();
    const auto original = document();
    REQUIRE(print(field(original.get(), "controllers")) == print(controllers));
    REQUIRE(backup_test::relay(0));  // Buttons do not change the existing journal state schema.
    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers")) == print(controllers));
    REQUIRE(backup_test::relay(0));
    REQUIRE(!controller_buttons_take_press("boot-clone"));
    REQUIRE(restore(preceding.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto fallback = document();
    REQUIRE(field(fallback.get(), "version")->valueint == 10);
    REQUIRE(!field(field(fallback.get(), "controllers"), "buttons"));
}

/** @brief Check restoration of Modbus control mappings. */
void modbus_control_clone()
{
    source();
    const auto kind = ControllerKind::Buttons;
    auto current = Json(controller_status_json(kind), cJSON_Delete);
    auto buttons = parse(R"({
        "enabled":true,
        "items":[
          {"id":"direct","name":"По шине","inputId":"in-0/3",
           "rs485":{"address":7,"channel":32,"action":"off"}},
          {"id":"local","name":"Коридор","inputId":"in-0/4","targetDeviceId":"",
           "targetKind":"sockets","targetItemId":"hall"}
        ]
    })");
    cJSON_AddNumberToObject(
        buttons.get(), "baseRevision", field(current.get(), "revision")->valueint);
    std::string error;
    REQUIRE(controller_update(kind, buttons.get(), error) == ControllerResult::Ok);
    const auto buttons_only = document();
    REQUIRE(field(buttons_only.get(), "version")->valueint == 16);
    const auto* buttons_config = field(field(buttons_only.get(), "controllers"), "buttons");
    REQUIRE(cJSON_IsObject(field(cJSON_GetArrayItem(field(buttons_config, "items"), 0), "rs485")));
    REQUIRE(!field(field(field(buttons_only.get(), "controllers"), "meteo"), "rs485Server"));
    boot();
    REQUIRE(backup_test::relay(0));
    const auto restarted = document();
    REQUIRE(print(field(field(restarted.get(), "controllers"), "buttons"))
            == print(buttons_config));

    current.reset(controller_status_json(ControllerKind::Meteo));
    auto meteo = parse(R"({
      "enabled":false,"items":[],
      "rs485Server":{"enabled":true,"address":7,"channels":[],
         "controls":[{"channel":32,"controller":"sockets","itemId":"hall"}]}
    })");
    cJSON_AddNumberToObject(
        meteo.get(), "baseRevision", field(current.get(), "revision")->valueint);
    REQUIRE(controller_update(ControllerKind::Meteo, meteo.get(), error) == ControllerResult::Ok);
    const auto saved = document();
    REQUIRE(field(saved.get(), "version")->valueint == 16);
    const auto section = static_cast<std::size_t>(SettingsSection::Controllers);
    const auto stored = snapshot().sections[section];
    REQUIRE(stored.size() > 10 && std::string(stored.begin(), stored.begin() + 8) == "FCCTRL17");
    auto bad = copy(saved.get());
    cJSON_ReplaceItemInObject(bad.get(), "version", cJSON_CreateNumber(15));
    REQUIRE(restore(bad.get()) == BackupResult::InvalidInput);

    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(saved.get(), "controllers")));
    REQUIRE(modbus_meteo_fake::server().controls.size() == 1
            && modbus_meteo_fake::server().controls[0].channel == 32);
    REQUIRE(backup_test::relay(0));
    REQUIRE(!controller_buttons_take_press("boot-clone"));
}

/**
 * @brief Build the thermostat definitions used in backup tests.
 * @return Serialized list of thermostats.
 */
std::string thermostat_items()
{
    return R"([{"id":"heat-1","name":"Тёплый пол","meteoId":"room","relayId":"rly-0/4","inputId":"in-0/4","mode":"heating","setpointC":22.5,"hysteresisC":1},{"id":"heat-2","name":"Радиатор","meteoId":"room","relayId":"rly-0/5","inputId":"in-0/5","mode":"heating","setpointC":23,"hysteresisC":2}])";
}

/**
 * @brief Inject the raw room reading into the sensor fixture.
 * @param value Injected room temperature in degrees Celsius.
 */
void raw_room_temperature(double value)
{
    backup_test::advance(1'000);
    MeteoPortReading reading;
    reading.available = true;
    reading.temperatureC = value;
    reading.humidityPct = 55;
    reading.lastSuccessMs = esp_timer_get_time() / 1000;
    meteo_fake::reading("sens-0/2", reading);
    step();
}

/**
 * @brief Supply a room temperature and let the controller process it.
 * @param value Room temperature in degrees Celsius.
 */
void room_temperature(double value)
{
    raw_room_temperature(value);
    for (unsigned second = 0; second < 70; second += 5) {
        Json current(controller_status_json(ControllerKind::Thermostats), cJSON_Delete);
        REQUIRE(current);
        bool waiting = false;
        for (auto* row = field(current.get(), "items")->child; row; row = row->next)
            waiting = waiting || field(row, "holdRemainingSeconds")->valuedouble > 0;
        if (!waiting)
            return;
        backup_test::advance(5'000'000);
        raw_room_temperature(value);
    }
    REQUIRE(false);
}

/** @brief Check preservation of thermostat sources and setpoints. */
void thermostat_clone()
{
    source();
    configure_lights();
    configure_meteo();
    configure_thermostats(thermostat_items());
    room_temperature(20);
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
    auto d = document();
    REQUIRE(field(d.get(), "version")->valueint == 10);
    const auto* saved = field(field(d.get(), "controllers"), "thermostats");
    const auto* row = cJSON_GetArrayItem(field(saved, "items"), 0);
    REQUIRE(!field(row, "state") && !field(row, "actual") && !field(row, "temperatureC"));
    const auto expected = copy(field(d.get(), "controllers"));
    boot(true, 0x445566);
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && backup_test::relay(2));
    REQUIRE(!backup_test::relay(3)
            && !backup_test::relay(4));  // No durable ON demand may be replayed.
    auto out = document();
    REQUIRE(print(field(out.get(), "controllers")) == print(expected.get()));
    const auto commits = backup_test::commits();
    room_temperature(20);
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
    room_temperature(23);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    REQUIRE(backup_test::commits() == commits);  // Autonomous transitions never write flash.
    REQUIRE(restore(out.get()) == BackupResult::Ok);
    std::string error;
    auto change = parse("{\"baseRevision\":1,\"enabled\":false,\"items\":[]}");
    REQUIRE(controller_update(ControllerKind::Thermostats, change.get(), error)
            == ControllerResult::Conflict);
}

/** @brief Verify thermostat timing, backup versions and journal identity on restore. */
void thermostat_dwell_clone()
{
    source();
    configure_meteo();
    auto rows = parse(thermostat_items());
    auto* custom = cJSON_GetArrayItem(rows.get(), 1);
    REQUIRE(cJSON_AddNumberToObject(custom, "minOnSeconds", 86400));
    REQUIRE(cJSON_AddNumberToObject(custom, "minOffSeconds", 0));
    configure_thermostats(print(rows.get()));
    const auto startup = snapshot();
    const auto& record = startup.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(record.size() > 10 && std::string(record.begin(), record.begin() + 8) == "FCCTRL25");
    std::string file;
    SettingsSnapshot loaded;
    REQUIRE(startup_config_encode(startup, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == startup.sections);

    const auto portable = document();
    REQUIRE(field(portable.get(), "version")->valueint == 24);
    const auto* controllers = field(portable.get(), "controllers");
    REQUIRE(!field(controllers, "heating"));
    const auto* items = field(field(controllers, "thermostats"), "items");
    const auto* first = cJSON_GetArrayItem(items, 0);
    const auto* second = cJSON_GetArrayItem(items, 1);
    REQUIRE(field(first, "minOnSeconds")->valueint == 60);
    REQUIRE(field(first, "minOffSeconds")->valueint == 60);
    REQUIRE(field(second, "minOnSeconds")->valueint == 86400);
    REQUIRE(field(second, "minOffSeconds")->valueint == 0);

    auto invalid = copy(portable.get());
    cJSON_SetNumberValue(mutable_field(invalid.get(), "version"), 10);
    unchanged_after(invalid.get(), BackupResult::InvalidInput);
    const auto invalid_items = [&]() {
        invalid = copy(portable.get());
        return mutable_field(
            mutable_field(mutable_field(invalid.get(), "controllers"), "thermostats"), "items");
    };
    for (const char* name : {"minOnSeconds", "minOffSeconds"}) {
        cJSON_DeleteItemFromObjectCaseSensitive(cJSON_GetArrayItem(invalid_items(), 0), name);
        unchanged_after(invalid.get(), BackupResult::InvalidInput);
        for (const auto value : {-1.0, 0.5, 86401.0}) {
            auto* row = cJSON_GetArrayItem(invalid_items(), 1);
            cJSON_SetNumberValue(mutable_field(row, name), value);
            unchanged_after(invalid.get(), BackupResult::InvalidInput);
        }
    }
    cJSON_DeleteItemFromArray(invalid_items(), 1);  // Only default durations remain.
    unchanged_after(invalid.get(), BackupResult::InvalidInput);

    boot(true, 0x445566);
    REQUIRE(restore(portable.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = document();
    REQUIRE(cJSON_Compare(field(restored.get(), "controllers"), controllers, true));
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3) && backup_test::relay(4));

    cJSON_SetNumberValue(mutable_field(custom, "minOnSeconds"), 60);
    cJSON_SetNumberValue(mutable_field(custom, "minOffSeconds"), 60);
    configure_thermostats(print(rows.get()), true, false);
    const auto defaults = document();
    REQUIRE(field(defaults.get(), "version")->valueint == 10);
    const auto* module = field(field(defaults.get(), "controllers"), "thermostats");
    for (const auto* row = field(module, "items")->child; row; row = row->next)
        REQUIRE(!field(row, "minOnSeconds") && !field(row, "minOffSeconds"));
}

/** @brief Check restoration of boiler and heating-zone settings. */
void heating_clone()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items(), true, false);
    const auto legacy = document();
    REQUIRE(field(legacy.get(), "version")->valueint == 10);
    REQUIRE(!field(field(legacy.get(), "controllers"), "heating"));

    auto request = parse(
        R"({"baseRevision":1,"enabled":true,"boilerRelayId":"rly-0/6","pumpRelayId":"rly-0/7","floorThermostatIds":["heat-1"],"airThermostatIds":["heat-2"],"valveOpenDelaySeconds":240})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Heating, request.get(), error)
            == ControllerResult::Ok);
    auto revised = copy(request.get());
    cJSON_SetNumberValue(mutable_field(revised.get(), "baseRevision"), 2);
    cJSON_SetNumberValue(mutable_field(revised.get(), "valveOpenDelaySeconds"), 300);
    REQUIRE(controller_update(ControllerKind::Heating, revised.get(), error)
            == ControllerResult::Ok);
    const auto startup = snapshot();
    const auto& record = startup.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(record.size() > 10 && std::string(record.begin(), record.begin() + 8) == "FCCTRL18");
    REQUIRE(backup_test::relay(0) && !backup_test::relay(5) && !backup_test::relay(6));

    std::string file;
    REQUIRE(startup_config_encode(startup, file) == ESP_OK);
    const auto startup_json = parse(file);
    REQUIRE(field(field(startup_json.get(), "revisions"), "heating")->valueint == 3);
    SettingsSnapshot loaded;
    REQUIRE(startup_config_decode(file, startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == startup.sections);

    const auto portable = document();
    REQUIRE(field(portable.get(), "version")->valueint == 17);
    const auto* heating = field(field(portable.get(), "controllers"), "heating");
    REQUIRE(heating && !field(heating, "baseRevision") && !field(heating, "items"));
    REQUIRE(field(heating, "valveOpenDelaySeconds")->valueint == 300);
    auto invalid = copy(portable.get());
    auto* invalid_heating = mutable_field(mutable_field(invalid.get(), "controllers"), "heating");
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(
        invalid_heating, "airThermostatIds", parse(R"(["missing"])").release()));
    unchanged_after(invalid.get(), BackupResult::Conflict);
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(
        invalid_heating, "airThermostatIds", parse(R"(["heat-1"])").release()));
    unchanged_after(invalid.get(), BackupResult::InvalidInput);

    boot();
    REQUIRE(backup_test::relay(0) && !backup_test::relay(5) && !backup_test::relay(6));
    const auto restarted = document();
    REQUIRE(print(field(restarted.get(), "controllers"))
            == print(field(portable.get(), "controllers")));
    REQUIRE(controller_update(ControllerKind::Heating, request.get(), error)
            == ControllerResult::Conflict);

    boot(true, 0x445566);
    REQUIRE(restore(portable.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && !backup_test::relay(5) && !backup_test::relay(6));
    const auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(portable.get(), "controllers")));

    // The v17 shape still loads; saving extra bindings selects v18 portable / FCCTRL19 binary.
    Json current(controller_status_json(ControllerKind::Heating), cJSON_Delete);
    const auto monitoring = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + R"(,"enabled":true,"boilerRelayId":"rly-0/6","pumpRelayId":"rly-0/7","floorThermostatIds":["heat-1"],"airThermostatIds":["heat-2"],"valveOpenDelaySeconds":300,"supplyMeteoId":"boiler","returnMeteoId":"outside","restartRelayId":"rly-0/8"})");
    REQUIRE(controller_update(ControllerKind::Heating, monitoring.get(), error)
            == ControllerResult::Ok);
    const auto new_startup = snapshot();
    const auto& new_record =
        new_startup.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(new_record.size() > 10
            && std::string(new_record.begin(), new_record.begin() + 8) == "FCCTRL19");
    REQUIRE(startup_config_encode(new_startup, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, new_startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == new_startup.sections);

    const auto monitored = document();
    REQUIRE(field(monitored.get(), "version")->valueint == 18);
    const auto* monitored_heating = field(field(monitored.get(), "controllers"), "heating");
    REQUIRE(std::string_view(field(monitored_heating, "supplyMeteoId")->valuestring) == "boiler");
    REQUIRE(std::string_view(field(monitored_heating, "returnMeteoId")->valuestring) == "outside");
    REQUIRE(std::string_view(field(monitored_heating, "restartRelayId")->valuestring) == "rly-0/8");
    REQUIRE(!field(monitored_heating, "supplyTemperatureC"));
    auto conflict = copy(monitored.get());
    auto* conflict_heating = mutable_field(mutable_field(conflict.get(), "controllers"), "heating");
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(
        conflict_heating, "restartRelayId", cJSON_CreateString("rly-0/1")));
    unchanged_after(conflict.get(), BackupResult::Conflict);

    auto old_monitoring = copy(monitored.get());
    auto* old_heating =
        mutable_field(mutable_field(old_monitoring.get(), "controllers"), "heating");
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(
        old_heating, "returnMeteoId", cJSON_CreateString("room")));
    boot(true, 0x445576);
    REQUIRE(restore(old_monitoring.get()) == BackupResult::Ok);
    boot(false, 0x445576);
    REQUIRE(backup_test::relay(0) && !backup_test::relay(7));
    REQUIRE(controllers_set_relay("rly-0/8", true, error) == ControllerResult::Conflict);
    const auto monitored_restore = document();
    REQUIRE(print(field(monitored_restore.get(), "controllers"))
            == print(field(old_monitoring.get(), "controllers")));

    current.reset(controller_status_json(ControllerKind::Heating));
    const auto protection = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + R"(,"enabled":true,"boilerRelayId":"rly-0/6","pumpRelayId":"rly-0/7","floorThermostatIds":["heat-1"],"airThermostatIds":["heat-2"],"valveOpenDelaySeconds":300,"pumpSupplyMeteoId":"outside","pumpReturnMeteoId":"boiler","boilerProtection":{"targetC":65.5,"deltaC":10.25,"delaySeconds":120,"restartOffSeconds":7,"restart":true,"notify":true}})");
    REQUIRE(controller_update(ControllerKind::Heating, protection.get(), error)
            == ControllerResult::Ok);
    const auto protected_startup = snapshot();
    const auto& protected_record =
        protected_startup.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(protected_record.size() > 10
            && std::string(protected_record.begin(), protected_record.begin() + 8) == "FCCTRL20");
    REQUIRE(startup_config_encode(protected_startup, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, protected_startup, loaded) == ESP_OK);
    REQUIRE(loaded.sections == protected_startup.sections);
    const auto protected_backup = document();
    REQUIRE(field(protected_backup.get(), "version")->valueint == 19);
    const auto* protected_heating = field(field(protected_backup.get(), "controllers"), "heating");
    REQUIRE(text(protected_heating, "pumpSupplyMeteoId") == "outside");
    REQUIRE(text(protected_heating, "pumpReturnMeteoId") == "boiler");
    const auto* saved_guard = field(protected_heating, "boilerProtection");
    REQUIRE(field(saved_guard, "targetC")->valuedouble == 65.5);
    REQUIRE(field(saved_guard, "deltaC")->valuedouble == 10.25);
    REQUIRE(field(saved_guard, "restartOffSeconds")->valueint == 7);
    REQUIRE(!field(protected_heating, "boilerProtectionAlarm"));
    boot(true, 0x445586);
    REQUIRE(restore(protected_backup.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    const auto protected_restore = document();
    REQUIRE(print(field(protected_restore.get(), "controllers"))
            == print(field(protected_backup.get(), "controllers")));

    boot(true, 0x445589);
    const auto only_delays = parse(
        R"({"baseRevision":1,"enabled":false,"boilerRelayId":"","pumpRelayId":"","floorThermostatIds":[],"airThermostatIds":[],"valveOpenDelaySeconds":180,"pumpOnDelaySeconds":null,"pumpOffDelaySeconds":25})");
    REQUIRE(controller_update(ControllerKind::Heating, only_delays.get(), error)
            == ControllerResult::Ok);
    const auto timed = document();
    REQUIRE(field(timed.get(), "version")->valueint == 22);
    const auto* timed_controllers = field(timed.get(), "controllers");
    const auto* timed_heating = field(timed_controllers, "heating");
    REQUIRE(!field(timed_controllers, "power") && !field(timed_heating, "boilerProtection"));
    REQUIRE(cJSON_IsNull(field(timed_heating, "pumpOnDelaySeconds")));
    REQUIRE(field(timed_heating, "pumpOffDelaySeconds")->valueint == 25);
    REQUIRE(restore(timed.get()) == BackupResult::Ok);
    boot(false, 0x445589);
    const auto timed_restored = document();
    REQUIRE(print(field(timed_restored.get(), "controllers")) == print(timed_controllers));

    auto floor_backup = copy(portable.get());
    const auto* floor_controllers = field(floor_backup.get(), "controllers");
    auto* floor_heating =
        mutable_field(mutable_field(floor_backup.get(), "controllers"), "heating");
    REQUIRE(cJSON_AddItemToObject(
        floor_heating,
        "floorProbes",
        parse(R"([{"thermostatId":"heat-1","meteoId":"outside"}])").release()));
    unchanged_after(floor_backup.get(), BackupResult::InvalidInput);
    cJSON_SetNumberValue(mutable_field(floor_backup.get(), "version"), 23);
    auto invalid_floor = copy(floor_backup.get());
    auto* invalid_floor_settings =
        mutable_field(mutable_field(invalid_floor.get(), "controllers"), "heating");
    REQUIRE(cJSON_ReplaceItemInObjectCaseSensitive(
        invalid_floor_settings,
        "floorProbes",
        parse(R"([{"thermostatId":"heat-2","meteoId":"outside"}])").release()));
    unchanged_after(invalid_floor.get(), BackupResult::InvalidInput);
    REQUIRE(restore(floor_backup.get()) == BackupResult::Ok);
    boot(false, 0x445589);
    REQUIRE(backup_test::relay(0));
    const auto floor_restored = document();
    REQUIRE(field(floor_restored.get(), "version")->valueint == 23);
    REQUIRE(print(field(floor_restored.get(), "controllers")) == print(floor_controllers));
    const auto floor_snapshot = snapshot();
    const auto& floor_record =
        floor_snapshot.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(floor_record.size() > 8
            && std::string(floor_record.begin(), floor_record.begin() + 8) == "FCCTRL24");
    REQUIRE(startup_config_encode(floor_snapshot, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, floor_snapshot, loaded) == ESP_OK);
    REQUIRE(loaded.sections == floor_snapshot.sections);

    // Floor probes can coexist with pump delays and a power interlock.
    auto full_floor = copy(protected_backup.get());
    auto* full_controllers = mutable_field(full_floor.get(), "controllers");
    auto* full_heating = mutable_field(full_controllers, "heating");
    cJSON_SetNumberValue(mutable_field(full_floor.get(), "version"), 23);
    REQUIRE(cJSON_AddStringToObject(
        mutable_field(full_heating, "boilerProtection"), "powerLineId", "grid"));
    REQUIRE(cJSON_AddItemToObject(
        full_controllers,
        "power",
        parse(
            R"({"enabled":true,"items":[{"id":"grid","name":"Ввод","phaseCount":1,"inputIds":["in-0/2"],"notify":false}]})")
            .release()));
    REQUIRE(cJSON_AddNumberToObject(full_heating, "pumpOnDelaySeconds", 8));
    REQUIRE(cJSON_AddNumberToObject(full_heating, "pumpOffDelaySeconds", 12));
    REQUIRE(cJSON_AddItemToObject(
        full_heating,
        "floorProbes",
        parse(R"([{"thermostatId":"heat-1","meteoId":"missing"}])").release()));
    REQUIRE(restore(full_floor.get()) == BackupResult::Ok);
    boot(false, 0x445589);
    const auto full_restored = document();
    REQUIRE(field(full_restored.get(), "version")->valueint == 23);
    REQUIRE(cJSON_Compare(field(full_restored.get(), "controllers"), full_controllers, true));

    auto* rows = mutable_field(mutable_field(full_controllers, "thermostats"), "items");
    for (auto* row = rows->child; row; row = row->next) {
        REQUIRE(cJSON_AddNumberToObject(row, "minOnSeconds", 0));
        REQUIRE(cJSON_AddNumberToObject(row, "minOffSeconds", 90));
    }
    unchanged_after(full_floor.get(), BackupResult::InvalidInput);
    cJSON_SetNumberValue(mutable_field(full_floor.get(), "version"), 24);
    REQUIRE(restore(full_floor.get()) == BackupResult::Ok);
    boot(false, 0x445589);
    const auto with_dwell = document();
    REQUIRE(field(with_dwell.get(), "version")->valueint == 24);
    REQUIRE(cJSON_Compare(field(with_dwell.get(), "controllers"), full_controllers, true));
}

/** @brief Check restoration of phase monitoring configuration. */
void power_clone()
{
    source();
    const auto legacy = document();
    REQUIRE(field(legacy.get(), "version")->valueint == 10);
    auto request = parse(
        R"({"baseRevision":1,"enabled":true,"items":[{"id":"grid","name":"Ввод","phaseCount":3,"inputIds":["in-0/2","in-0/3","in-0/4"],"notify":true}]})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Power, request.get(), error) == ControllerResult::Ok);
    const auto saved = snapshot();
    const auto& record = saved.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(record.size() > 10 && std::string(record.begin(), record.begin() + 8) == "FCCTRL21");
    std::string file;
    REQUIRE(startup_config_encode(saved, file) == ESP_OK);
    SettingsSnapshot loaded;
    REQUIRE(startup_config_decode(file, saved, loaded) == ESP_OK);
    REQUIRE(loaded.sections == saved.sections);
    const auto startup = parse(file);
    REQUIRE(field(field(startup.get(), "revisions"), "power")->valueint == 2);
    REQUIRE(!field(field(startup.get(), "revisions"), "heating"));
    const auto portable = document();
    REQUIRE(field(portable.get(), "version")->valueint == 20);
    const auto* controllers = field(portable.get(), "controllers");
    REQUIRE(!field(controllers, "heating") && field(controllers, "power"));
    const auto* line = cJSON_GetArrayItem(field(field(controllers, "power"), "items"), 0);
    REQUIRE(field(line, "phaseCount")->valueint == 3 && cJSON_IsTrue(field(line, "notify")));
    REQUIRE(!field(line, "phasePresent") && !field(line, "phaseAlarms"));

    auto bad = copy(portable.get());
    auto* bad_power = mutable_field(mutable_field(bad.get(), "controllers"), "power");
    auto* bad_line = cJSON_GetArrayItem(mutable_field(bad_power, "items"), 0);
    auto* inputs = mutable_field(bad_line, "inputIds");
    REQUIRE(cJSON_ReplaceItemInArray(inputs, 0, cJSON_CreateString("in-0/1")));
    unchanged_after(bad.get(), BackupResult::Conflict);

    boot(true, 0x445586);
    REQUIRE(restore(portable.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    const auto recovered = document();
    REQUIRE(print(field(recovered.get(), "controllers")) == print(controllers));
    REQUIRE(
        backup_test::relay(0));  // Power settings do not alter unrelated persisted output states.
    const auto heating = parse(
        R"({"baseRevision":1,"enabled":false,"boilerRelayId":"","pumpRelayId":"","floorThermostatIds":[],"airThermostatIds":[],"valveOpenDelaySeconds":180,"boilerProtection":{"targetC":0,"deltaC":10,"delaySeconds":120,"restartOffSeconds":5,"restart":false,"notify":false}})");
    REQUIRE(controller_update(ControllerKind::Heating, heating.get(), error)
            == ControllerResult::Ok);
    const auto combined = document();
    REQUIRE(field(combined.get(), "version")->valueint == 20);
    REQUIRE(restore(combined.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    const auto combined_restored = document();
    REQUIRE(print(field(combined_restored.get(), "controllers"))
            == print(field(combined.get(), "controllers")));
    Json heating_status(controller_status_json(ControllerKind::Heating), cJSON_Delete);
    cJSON_SetNumberValue(mutable_field(heating.get(), "baseRevision"),
                         field(heating_status.get(), "revision")->valueint);
    REQUIRE(cJSON_AddStringToObject(
        mutable_field(heating.get(), "boilerProtection"), "powerLineId", "grid"));
    REQUIRE(controller_update(ControllerKind::Heating, heating.get(), error)
            == ControllerResult::Ok);
    const auto protected_snapshot = snapshot();
    const auto& protected_record =
        protected_snapshot.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(protected_record.size() > 8
            && std::string(protected_record.begin(), protected_record.begin() + 8) == "FCCTRL22");
    REQUIRE(startup_config_encode(protected_snapshot, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, protected_snapshot, loaded) == ESP_OK);
    REQUIRE(loaded.sections == protected_snapshot.sections);
    const auto version21 = document();
    REQUIRE(field(version21.get(), "version")->valueint == 21);
    auto bad_version = copy(version21.get());
    cJSON_SetNumberValue(mutable_field(bad_version.get(), "version"), 20);
    unchanged_after(bad_version.get(), BackupResult::InvalidInput);
    auto dangling_copy = copy(version21.get());
    cJSON_DeleteItemFromObjectCaseSensitive(mutable_field(dangling_copy.get(), "controllers"),
                                            "power");
    REQUIRE(restore(dangling_copy.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    heating_status.reset(controller_status_json(ControllerKind::Heating));
    REQUIRE(text(field(heating_status.get(), "boilerProtection"), "powerLineId") == "grid");
    const std::string remote_line = "fcplcn-0123456789abcdef0123456789abcdef/grid";
    auto* dangling_heating =
        mutable_field(mutable_field(dangling_copy.get(), "controllers"), "heating");
    REQUIRE(
        cJSON_ReplaceItemInObjectCaseSensitive(mutable_field(dangling_heating, "boilerProtection"),
                                               "powerLineId",
                                               cJSON_CreateString(remote_line.c_str())));
    REQUIRE(restore(dangling_copy.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    heating_status.reset(controller_status_json(ControllerKind::Heating));
    REQUIRE(text(field(heating_status.get(), "boilerProtection"), "powerLineId") == remote_line);
    const auto remote_snapshot = snapshot();
    REQUIRE(startup_config_encode(remote_snapshot, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, remote_snapshot, loaded) == ESP_OK);
    REQUIRE(loaded.sections == remote_snapshot.sections);

    auto delays_backup = document();
    auto* delays_heating =
        mutable_field(mutable_field(delays_backup.get(), "controllers"), "heating");
    REQUIRE(cJSON_AddNumberToObject(delays_heating, "pumpOnDelaySeconds", 6));
    REQUIRE(cJSON_AddNumberToObject(delays_heating, "pumpOffDelaySeconds", 12));
    cJSON_SetNumberValue(mutable_field(delays_backup.get(), "version"), 22);
    REQUIRE(restore(delays_backup.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    auto delays_restored = document();
    REQUIRE(field(delays_restored.get(), "version")->valueint == 22);
    REQUIRE(print(field(delays_restored.get(), "controllers"))
            == print(field(delays_backup.get(), "controllers")));
    const auto delays_snapshot = snapshot();
    const auto& delays_record =
        delays_snapshot.sections[static_cast<std::size_t>(SettingsSection::Controllers)];
    REQUIRE(delays_record.size() > 8
            && std::string(delays_record.begin(), delays_record.begin() + 8) == "FCCTRL23");
    REQUIRE(startup_config_encode(delays_snapshot, file) == ESP_OK);
    REQUIRE(startup_config_decode(file, delays_snapshot, loaded) == ESP_OK);
    REQUIRE(loaded.sections == delays_snapshot.sections);
    REQUIRE(restore(legacy.get()) == BackupResult::Ok);
    boot(false, 0x445586);
    Json reset(controller_status_json(ControllerKind::Power), cJSON_Delete);
    REQUIRE(cJSON_IsFalse(field(reset.get(), "enabled")));
    REQUIRE(cJSON_GetArraySize(field(reset.get(), "items")) == 0);
    heating_status.reset(controller_status_json(ControllerKind::Heating));
    REQUIRE(cJSON_IsNull(field(heating_status.get(), "pumpOnDelaySeconds")));
    REQUIRE(field(heating_status.get(), "pumpOffDelaySeconds")->valueint == 0);
}

/** @brief Check rejection of invalid imported thermostats. */
void thermostat_rejection()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    auto d = document();
    const auto mutate = [&](const char* key, cJSON* replacement, BackupResult result) {
        auto bad = copy(d.get());
        auto* rows = mutable_field(
            mutable_field(mutable_field(bad.get(), "controllers"), "thermostats"), "items");
        cJSON_ReplaceItemInObject(cJSON_GetArrayItem(rows, 0), key, replacement);
        unchanged_after(bad.get(), result);
    };
    mutate("relayId", cJSON_CreateString("rly-0/1"), BackupResult::Conflict);
    mutate("inputId", cJSON_CreateString("in-0/1"), BackupResult::Conflict);
    mutate("inputId", cJSON_CreateString("in-0/99"), BackupResult::InvalidInput);
    mutate("enabled", cJSON_CreateString("yes"), BackupResult::InvalidInput);
    mutate("mode", cJSON_CreateString("drying"), BackupResult::InvalidInput);
    mutate("setpointC", cJSON_CreateNumber(126), BackupResult::InvalidInput);
    mutate("setpointC", cJSON_CreateNumber(22.55), BackupResult::InvalidInput);
    mutate("hysteresisC", cJSON_CreateNumber(0), BackupResult::InvalidInput);
    mutate("hysteresisC", cJSON_CreateNumber(1.5), BackupResult::InvalidInput);
    mutate("hysteresisC", cJSON_CreateNumber(21), BackupResult::InvalidInput);
    mutate("meteoId", cJSON_CreateString("invalid/source"), BackupResult::InvalidInput);
    auto with_obsolete = copy(d.get());
    auto* obsolete_rows = mutable_field(
        mutable_field(mutable_field(with_obsolete.get(), "controllers"), "thermostats"), "items");
    cJSON_AddNumberToObject(cJSON_GetArrayItem(obsolete_rows, 0), "minOnSeconds", 60);
    unchanged_after(with_obsolete.get(), BackupResult::InvalidInput);
    auto bad = copy(d.get());
    cJSON_DeleteItemFromObject(mutable_field(bad.get(), "controllers"), "thermostats");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
}

/** @brief Check rejection of a thermostat with an absent sensor binding. */
void thermostat_missing_source()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    room_temperature(20);
    configure_meteo("[]");
    step();
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    auto d = document();
    const auto* saved = field(field(d.get(), "controllers"), "thermostats");
    REQUIRE(text(cJSON_GetArrayItem(field(saved, "items"), 0), "meteoId") == "room");
    boot(true, 0x445566);
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    Json status(controller_status_json(ControllerKind::Thermostats), cJSON_Delete);
    REQUIRE(status);
    const auto* row = cJSON_GetArrayItem(field(status.get(), "items"), 0);
    REQUIRE(cJSON_IsFalse(field(row, "sensorAvailable")) && cJSON_IsNull(field(row, "temperatureC"))
            && !text(row, "error").empty());
    configure_meteo();
    room_temperature(20);
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
}

/**
 * @brief Encode controller state as a version 3 storage record.
 * @param current Record in the current storage format.
 * @return Version 3 settings bytes for migration.
 */
SettingsBytes legacy_v3_record(const SettingsBytes& current)
{
    std::string error;
    auto json = legacy_controller_json(current);
    std::uint32_t sr = 0, lr = 0, mr = 0;
    REQUIRE(controllers_record_revisions(current, sr, lr, mr, error));
    SettingsBytes bytes = {'F', 'C', 'C', 'T', 'R', 'L', '0', '3', 3, 0};
    const auto number = [&](std::uint32_t value) {
        for (unsigned i = 0; i < 4; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    };
    const auto string = [&](const std::string& value) {
        bytes.push_back(static_cast<std::uint8_t>(value.size()));
        bytes.insert(bytes.end(), value.begin(), value.end());
    };
    string("wifi-relay-16-r2-stack");
    unsigned index = 0;
    const unsigned revisions[] = {sr, lr, mr};
    for (const char* name : {"sockets", "lights", "meteo"}) {
        const auto* module = field(json.get(), name);
        number(revisions[index++]);
        bytes.push_back(cJSON_IsTrue(field(module, "enabled")));
        const auto* rows = field(module, "items");
        bytes.push_back(static_cast<std::uint8_t>(cJSON_GetArraySize(rows)));
        for (const auto* row = rows->child; row; row = row->next) {
            string(text(row, "id"));
            string(text(row, "name"));
            if (std::string(name) == "meteo") {
                string(text(row, "portId"));
                bytes.push_back(text(row, "sensorType") == "dht22" ? 1 : 2);
                string(text(row, "address"));
            } else {
                string(text(row, "relayId"));
                string(text(row, "inputId"));
                bytes.push_back(cJSON_IsTrue(field(row, "state")));
            }
        }
    }
    std::uint32_t crc = 0xffffffff;
    for (auto byte : bytes) {
        crc ^= byte;
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    number(~crc);
    return bytes;
}

/** @brief Check migration of version 3 controller records at startup. */
void legacy_v3_storage()
{
    source();
    configure_lights();
    configure_meteo();
    configure_thermostats(thermostat_items());
    const auto old = legacy_v3_record(snapshot().sections[2]);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto commits = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, commits);
    REQUIRE(backup_test::relay(0) && backup_test::relay(2) && !backup_test::relay(3)
            && !backup_test::relay(4));
    auto out = document();
    const auto* thermostats = field(field(out.get(), "controllers"), "thermostats");
    REQUIRE(cJSON_IsFalse(field(thermostats, "enabled"))
            && cJSON_GetArraySize(field(thermostats, "items")) == 0);
    REQUIRE(cJSON_GetArraySize(field(field(field(out.get(), "controllers"), "meteo"), "items"))
            == 3);
}

/** @brief Check import of a version 3 backup into the current format. */
void legacy_v3_backup()
{
    source();
    configure_lights();
    configure_meteo();
    auto d = document();
    set_legacy_version(d.get(), 3);
    cJSON_DeleteItemFromObject(mutable_field(d.get(), "controllers"), "thermostats");
    boot(true, 0x445566);
    configure_meteo();
    configure_thermostats(thermostat_items());
    room_temperature(20);
    REQUIRE(backup_test::relay(3));
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    const auto commits = backup_test::commits();
    step();
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    REQUIRE(snapshot().sections == staged.sections && backup_test::commits() == commits
            && settings_restore_pending());
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0) && backup_test::relay(2) && !backup_test::relay(3)
            && !backup_test::relay(4));
    auto out = document();
    REQUIRE(field(out.get(), "version")->valueint == 10);
    const auto* thermostats = field(field(out.get(), "controllers"), "thermostats");
    REQUIRE(cJSON_IsFalse(field(thermostats, "enabled"))
            && cJSON_GetArraySize(field(thermostats, "items")) == 0);
}

/** @brief Check restoration at the maximum thermostat count. */
void maximum_thermostats()
{
    maximum_meteo();
    sockets("[]");
    Json rows(cJSON_CreateArray(), cJSON_Delete);
    const auto meteoId = std::string(31, 'm') + "1";
    for (unsigned i = 1; i <= 16; ++i) {
        const auto n = std::to_string(i);
        auto* row = cJSON_CreateObject();
        cJSON_AddStringToObject(row, "id", (std::string(32 - n.size(), 't') + n).c_str());
        cJSON_AddStringToObject(row, "name", std::string(64, '\\').c_str());
        cJSON_AddStringToObject(row, "meteoId", meteoId.c_str());
        cJSON_AddStringToObject(row, "relayId", ("rly-0/" + n).c_str());
        cJSON_AddStringToObject(row, "inputId", ("in-0/" + n).c_str());
        cJSON_AddStringToObject(row, "mode", i % 2 ? "heating" : "cooling");
        cJSON_AddNumberToObject(row, "setpointC", i % 2 ? -55 : 125);
        cJSON_AddNumberToObject(row, "hysteresisC", 20);
        cJSON_AddNumberToObject(row, "minOnSeconds", 86400);
        cJSON_AddNumberToObject(row, "minOffSeconds", 86400);
        cJSON_AddItemToArray(rows.get(), row);
    }
    configure_thermostats(print(rows.get()));
    const auto configured = snapshot();
    REQUIRE(configured.sections[2].size() > 4096 && configured.sections[2].size() <= 5120);
    auto d = document();
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    const auto raw = backup_test::raw_get(kSettingsNvsNamespace, kSettingsNvsKey);
    REQUIRE(raw.size() > 7168 && raw.size() <= kSettingsMaxBlobBytes);
    std::cout << "Maximum 16 thermostats + 16 meteo: controller record "
              << configured.sections[2].size() << " B; NVS bundle " << raw.size() << "/"
              << kSettingsMaxBlobBytes << " B\n";
    boot();
    auto out = document();
    REQUIRE(print(field(out.get(), "controllers")) == print(field(d.get(), "controllers")));
    for (unsigned i = 0; i < 16; ++i)
        REQUIRE(!backup_test::relay(i));
}

/** @brief Check preservation of heating and cooling modes. */
void thermostat_modes_clone()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items(), true, false);
    room_temperature(20);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    Json status(controller_status_json(ControllerKind::Thermostats), cJSON_Delete);
    const auto revision = field(status.get(), "revision")->valueint;
    for (const auto* row = field(status.get(), "items")->child; row; row = row->next)
        REQUIRE(cJSON_IsFalse(field(row, "enabled")));
    const auto commits = backup_test::commits();
    backup_test::input(3, false);
    step();
    step();
    step();
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    status.reset(controller_status_json(ControllerKind::Thermostats));
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), 0), "enabled")));
    room_temperature(20);
    REQUIRE(backup_test::relay(3) && !backup_test::relay(4));
    REQUIRE(backup_test::commits() == commits + 1);
    status.reset(controller_status_json(ControllerKind::Thermostats));
    REQUIRE(field(status.get(), "revision")->valueint == revision);
    auto d = document();
    const auto* rows = field(field(field(d.get(), "controllers"), "thermostats"), "items");
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, 0), "enabled"))
            && cJSON_IsFalse(field(cJSON_GetArrayItem(rows, 1), "enabled")));
    REQUIRE(text(cJSON_GetArrayItem(rows, 0), "inputId") == "in-0/4");
    boot(true, 0x445566);
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    room_temperature(20);
    REQUIRE(backup_test::relay(3) && !backup_test::relay(4));
    auto out = document();
    REQUIRE(print(field(out.get(), "controllers")) == print(field(d.get(), "controllers")));
}

/**
 * @brief Encode a version 4 record or its selected historical extension.
 * @param current Record in the current storage format.
 * @param version5 Include the version 5 record extension.
 * @param version6 Include the version 6 record extension.
 * @return Version 4 settings bytes for migration.
 */
SettingsBytes
legacy_v4_record(const SettingsBytes& current, bool version5 = false, bool version6 = false)
{
    auto bytes = legacy_v3_record(current);
    bytes.resize(bytes.size() - 4);
    bytes[7] = version6 ? '6' : version5 ? '5' : '4';
    bytes[8] = version6 ? 6 : version5 ? 5 : 4;
    const auto number = [&](std::uint32_t value) {
        for (unsigned i = 0; i < 4; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    };
    const auto string = [&](const std::string& value) {
        bytes.push_back(static_cast<std::uint8_t>(value.size()));
        bytes.insert(bytes.end(), value.begin(), value.end());
    };
    std::string error;
    auto json = legacy_controller_json(current);
    std::uint32_t sr = 0, lr = 0, mr = 0, tr = 0;
    REQUIRE(controllers_record_revisions(current, sr, lr, mr, tr, error));
    const auto* module = field(json.get(), "thermostats");
    number(tr);
    bytes.push_back(cJSON_IsTrue(field(module, "enabled")));
    const auto* rows = field(module, "items");
    bytes.push_back(static_cast<std::uint8_t>(cJSON_GetArraySize(rows)));
    for (const auto* row = rows->child; row; row = row->next) {
        string(text(row, "id"));
        string(text(row, "name"));
        string(text(row, "meteoId"));
        string(text(row, "relayId"));
        if (version5 || version6) {
            string(text(row, "inputId"));
            bytes.push_back(cJSON_IsTrue(field(row, "enabled")));
        }
        bytes.push_back(text(row, "mode") == "heating" ? 1 : 2);
        const auto tenths = static_cast<std::uint16_t>(
            static_cast<std::int16_t>(std::round(field(row, "setpointC")->valuedouble * 10)));
        bytes.push_back(static_cast<std::uint8_t>(tenths));
        bytes.push_back(static_cast<std::uint8_t>(tenths >> 8));
        bytes.push_back(static_cast<std::uint8_t>(field(row, "hysteresisC")->valueint));
        if (version6) {
            number(0);
            number(86400);
        }
    }
    std::uint32_t crc = 0xffffffff;
    for (auto byte : bytes) {
        crc ^= byte;
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    number(~crc);
    return bytes;
}

/** @brief Check migration of version 4 controller records at startup. */
void legacy_v4_storage()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items(), true, false);
    const auto old = legacy_v4_record(snapshot().sections[2]);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto commits = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, commits);
    auto d = document();
    const auto* rows = field(field(field(d.get(), "controllers"), "thermostats"), "items");
    for (const auto* row = rows->child; row; row = row->next) {
        REQUIRE(cJSON_IsTrue(field(row, "enabled")));
        REQUIRE(text(row, "inputId").empty());
    }
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    backup_test::advance(61'000'000);
    raw_room_temperature(20);
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
}

/** @brief Check import of a version 4 backup into the current format. */
void legacy_v4_backup()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items(), true, false);
    auto d = document();
    set_legacy_version(d.get(), 4);
    auto* rows =
        mutable_field(mutable_field(mutable_field(d.get(), "controllers"), "thermostats"), "items");
    for (auto* row = rows->child; row; row = row->next) {
        cJSON_DeleteItemFromObject(row, "inputId");
        cJSON_DeleteItemFromObject(row, "enabled");
        cJSON_DeleteItemFromObject(row, "minOnSeconds");
        cJSON_DeleteItemFromObject(row, "minOffSeconds");
    }
    auto bad = copy(d.get());
    auto* badRows = mutable_field(
        mutable_field(mutable_field(bad.get(), "controllers"), "thermostats"), "items");
    cJSON_AddBoolToObject(cJSON_GetArrayItem(badRows, 0), "enabled", false);
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    boot(true, 0x445566);
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3) && !backup_test::relay(4));
    backup_test::advance(61'000'000);
    raw_room_temperature(20);
    REQUIRE(backup_test::relay(3) && backup_test::relay(4));
    auto out = document();
    REQUIRE(field(out.get(), "version")->valueint == 10);
    const auto* restoredRows =
        field(field(field(out.get(), "controllers"), "thermostats"), "items");
    for (const auto* row = restoredRows->child; row; row = row->next) {
        REQUIRE(cJSON_IsTrue(field(row, "enabled")));
        REQUIRE(text(row, "inputId").empty());
    }
}

/** @brief Check migration of version 5 controller records at startup. */
void legacy_v5_storage()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    const auto old = legacy_v4_record(snapshot().sections[2], true);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto flash_writes = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, flash_writes);
    auto d = document();
    const auto* rows = field(field(field(d.get(), "controllers"), "thermostats"), "items");
    for (const auto* row = rows->child; row; row = row->next) {
        REQUIRE(cJSON_IsTrue(field(row, "enabled")));
        REQUIRE(!field(row, "minOnSeconds"));
        REQUIRE(!field(row, "minOffSeconds"));
    }
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3));
    backup_test::advance(61'000'000);
    raw_room_temperature(20);
    REQUIRE(backup_test::relay(3));
}

/** @brief Check import of a version 5 backup into the current format. */
void legacy_v5_backup()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    auto d = document();
    set_legacy_version(d.get(), 5);
    auto* rows =
        mutable_field(mutable_field(mutable_field(d.get(), "controllers"), "thermostats"), "items");
    for (auto* row = rows->child; row; row = row->next) {
        cJSON_DeleteItemFromObject(row, "minOnSeconds");
        cJSON_DeleteItemFromObject(row, "minOffSeconds");
    }
    boot(true, 0x445566);
    REQUIRE(restore(d.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    auto out = document();
    REQUIRE(field(out.get(), "version")->valueint == 10);
    const auto* restored = field(field(field(out.get(), "controllers"), "thermostats"), "items");
    REQUIRE(!field(cJSON_GetArrayItem(restored, 0), "minOnSeconds"));
    REQUIRE(!field(cJSON_GetArrayItem(restored, 0), "minOffSeconds"));
    auto bad = copy(out.get());
    auto* badRows = mutable_field(
        mutable_field(mutable_field(bad.get(), "controllers"), "thermostats"), "items");
    cJSON_AddNumberToObject(cJSON_GetArrayItem(badRows, 0), "minOnSeconds", 0);
    unchanged_after(bad.get(), BackupResult::InvalidInput);  // v10 has no configurable durations.
}

/** @brief Check migration of version 6 controller records at startup. */
void legacy_v6_storage()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    const auto old = legacy_v4_record(snapshot().sections[2], false, true);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto commits = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, commits);
    auto output = document();
    REQUIRE(field(output.get(), "version")->valueint == 10);
    const auto* rows = field(field(field(output.get(), "controllers"), "thermostats"), "items");
    for (const auto* row = rows->child; row; row = row->next) {
        REQUIRE(!field(row, "minOnSeconds") && !field(row, "minOffSeconds"));
        REQUIRE(cJSON_IsTrue(field(row, "enabled")));
    }
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3));
    for (unsigned i = 0; i < 59; ++i) {
        backup_test::advance(900'000);
        raw_room_temperature(20);
    }
    REQUIRE(!backup_test::relay(3));
    backup_test::advance(2'000'000);
    raw_room_temperature(20);
    REQUIRE(backup_test::relay(3));
    for (unsigned i = 0; i < 61; ++i) {
        backup_test::advance(900'000);
        raw_room_temperature(24);
    }
    REQUIRE(!backup_test::relay(3));  // The obsolete 86400 second minimum ON is ignored.
}

/** @brief Check import of a version 6 backup into the current format. */
void legacy_v6_backup()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    auto old = document();
    set_legacy_version(old.get(), 6);
    auto* rows = mutable_field(
        mutable_field(mutable_field(old.get(), "controllers"), "thermostats"), "items");
    for (auto* row = rows->child; row; row = row->next) {
        cJSON_AddNumberToObject(row, "minOnSeconds", 86400);
        cJSON_AddNumberToObject(row, "minOffSeconds", 0);
    }
    for (bool missing : {false, true}) {
        auto bad = copy(old.get());
        auto* badrows = mutable_field(
            mutable_field(mutable_field(bad.get(), "controllers"), "thermostats"), "items");
        auto* row = cJSON_GetArrayItem(badrows, 0);
        if (missing)
            cJSON_DeleteItemFromObject(row, "minOnSeconds");
        else
            cJSON_ReplaceItemInObject(row, "minOffSeconds", cJSON_CreateNumber(86401));
        unchanged_after(bad.get(), BackupResult::InvalidInput);
    }
    boot(true, 0x445566);
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    auto output = document();
    REQUIRE(field(output.get(), "version")->valueint == 10);
    const auto* restored = field(field(field(output.get(), "controllers"), "thermostats"), "items");
    REQUIRE(!field(cJSON_GetArrayItem(restored, 0), "minOnSeconds"));
    REQUIRE(!field(cJSON_GetArrayItem(restored, 0), "minOffSeconds"));
    raw_room_temperature(20);
    REQUIRE(!backup_test::relay(3));  // Legacy v6 rows keep the default OFF interval.
    room_temperature(20);
    REQUIRE(backup_test::relay(3));
}

/** @brief Check application of thermostat runtime policy during import. */
void thermostat_policy_import()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items(), true, false);
    REQUIRE(backup_test::recovery_policy(3) == HardwareRelayRecovery::Controller
            && backup_test::recovery_policy(4) == HardwareRelayRecovery::Controller);
    REQUIRE(backup_test::recovery_policy(0) == HardwareRelayRecovery::Buffered);
    auto saved = document();
    boot(true, 0x445566);
    for (unsigned i = 0; i < 16; ++i)
        REQUIRE(backup_test::recovery_policy(i) == HardwareRelayRecovery::Buffered);
    const auto calls = backup_test::recovery_policy_calls();
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    REQUIRE(backup_test::recovery_policy_calls() == calls);
    for (unsigned i = 0; i < 16; ++i)
        REQUIRE(backup_test::recovery_policy(i) == HardwareRelayRecovery::Buffered);
    const auto commits = backup_test::commits();
    boot(false, 0x445566);
    REQUIRE(backup_test::recovery_policy_calls() == calls + 16);
    REQUIRE(backup_test::commits() == commits && snapshot().sections == staged.sections);
    REQUIRE(backup_test::recovery_policy(3) == HardwareRelayRecovery::Controller
            && backup_test::recovery_policy(4) == HardwareRelayRecovery::Controller);
    REQUIRE(backup_test::recovery_policy(0) == HardwareRelayRecovery::Buffered);
    REQUIRE(backup_test::relay(0) && !backup_test::relay(3) && !backup_test::relay(4));
}

/**
 * @brief Append the record checksum expected by the legacy loader.
 * @param bytes Serialized record to extend with its checksum.
 */
void append_record_crc(SettingsBytes& bytes)
{
    std::uint32_t crc = 0xffffffff;
    for (auto byte : bytes) {
        crc ^= byte;
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    crc = ~crc;
    for (unsigned i = 0; i < 4; ++i)
        bytes.push_back(static_cast<std::uint8_t>(crc >> (i * 8)));
}

/**
 * @brief Serialize the selected historical four-controller layout.
 * @param current Record in the current storage format.
 * @param version Historical format version to emulate.
 * @param live Runtime state to include in the historical record.
 * @return Serialized configuration for the four-module schema.
 */
SettingsBytes
legacy_four_module_record(const SettingsBytes& current, unsigned version, bool live = true)
{
    REQUIRE(version == 7 || version == 8);
    std::string error;
    Json controllers = live ? legacy_controller_json(current)
                            : Json(controllers_backup_json(current, error), cJSON_Delete);
    REQUIRE(controllers);
    std::uint32_t sr = 0, lr = 0, mr = 0, tr = 0;
    REQUIRE(controllers_record_revisions(current, sr, lr, mr, tr, error));
    SettingsBytes bytes = {'F',
                           'C',
                           'C',
                           'T',
                           'R',
                           'L',
                           '0',
                           static_cast<std::uint8_t>('0' + version),
                           static_cast<std::uint8_t>(version),
                           0};
    if (version == 8) {
        REQUIRE(current.size() > 26);
        bytes.insert(bytes.end(), current.begin() + 10, current.begin() + 26);
    }
    const auto number = [&](std::uint32_t value) {
        for (unsigned i = 0; i < 4; ++i)
            bytes.push_back(static_cast<std::uint8_t>(value >> (i * 8)));
    };
    const auto string = [&](const std::string& value) {
        REQUIRE(value.size() <= 255);
        bytes.push_back(static_cast<std::uint8_t>(value.size()));
        bytes.insert(bytes.end(), value.begin(), value.end());
    };
    string(kDefaultBoardProfileId);
    const std::uint32_t revisions[] = {sr, lr, mr, tr};
    unsigned index = 0;
    for (const char* name : {"sockets", "lights", "meteo", "thermostats"}) {
        const auto* module = field(controllers.get(), name);
        number(revisions[index++]);
        bytes.push_back(cJSON_IsTrue(field(module, "enabled")));
        const auto* rows = field(module, "items");
        bytes.push_back(static_cast<std::uint8_t>(cJSON_GetArraySize(rows)));
        for (const auto* row = rows->child; row; row = row->next) {
            string(text(row, "id"));
            string(text(row, "name"));
            if (std::string(name) == "meteo") {
                string(text(row, "portId"));
                bytes.push_back(text(row, "sensorType") == "dht22" ? 1 : 2);
                string(text(row, "address"));
            } else if (std::string(name) == "thermostats") {
                string(text(row, "meteoId"));
                string(text(row, "relayId"));
                string(text(row, "inputId"));
                bytes.push_back(cJSON_IsTrue(field(row, "enabled")));
                bytes.push_back(text(row, "mode") == "heating" ? 1 : 2);
                const auto target = static_cast<std::uint16_t>(static_cast<std::int16_t>(
                    std::round(field(row, "setpointC")->valuedouble * 10)));
                bytes.push_back(static_cast<std::uint8_t>(target));
                bytes.push_back(static_cast<std::uint8_t>(target >> 8));
                bytes.push_back(static_cast<std::uint8_t>(field(row, "hysteresisC")->valueint));
            } else {
                string(text(row, "relayId"));
                string(text(row, "inputId"));
                bytes.push_back(cJSON_IsTrue(field(row, "state")));
            }
        }
    }
    append_record_crc(bytes);
    return bytes;
}

/**
 * @brief Build the runtime state payload for a four-controller record.
 * @param controllers Controller record whose state is being converted.
 * @return Stored state matching the legacy four-module record.
 */
StateJournalPayload legacy_four_module_states(const cJSON* controllers)
{
    StateJournalPayload bytes{1};
    for (const char* name : {"sockets", "lights", "meteo", "thermostats"}) {
        const auto* rows = field(field(controllers, name), "items");
        const bool operative = std::string(name) != "meteo";
        bytes.push_back(static_cast<std::uint8_t>(operative ? cJSON_GetArraySize(rows) : 0));
        if (operative)
            for (const auto* row = rows->child; row; row = row->next)
                bytes.push_back(cJSON_IsTrue(
                    field(row, std::string(name) == "thermostats" ? "enabled" : "state")));
    }
    return bytes;
}

/** @brief Check migration of version 7 controller records at startup. */
void legacy_v7_storage()
{
    source();
    configure_meteo();
    configure_thermostats(thermostat_items());
    auto exported = document();
    const auto old = legacy_four_module_record(snapshot().sections[2], 7);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto flash_writes = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, flash_writes);
    REQUIRE(backup_test::relay(0));
    auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(exported.get(), "controllers")));
    backup_test::erase_fram();
    boot();
    REQUIRE(!backup_test::relay(0));
    REQUIRE(backup_test::nvs_commits() == flash_writes + 1);
}

/** @brief Check migration of version 8 controller records at startup. */
void legacy_v8_storage()
{
    source();
    std::string error;
    REQUIRE(socket_controller_set_state("kitchen", false, error) == SocketResult::Ok);
    configure_lights();
    configure_meteo();
    configure_thermostats(thermostat_items());
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::Ok);
    auto exported = document();
    const auto original = snapshot();
    const auto old = legacy_four_module_record(original.sections[2], 8, false);
    StateJournalKey key{};
    std::copy_n(old.begin() + 10, key.size(), key.begin());
    const auto payload = legacy_four_module_states(field(exported.get(), "controllers"));
    REQUIRE(payload[0] == 1);
    REQUIRE(state_journal_save(key, payload) == ESP_OK);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto flash_writes = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, flash_writes);
    REQUIRE(backup_test::relay(0));  // NVS kitchen seed was OFF; last FRAM state was ON.
    auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(exported.get(), "controllers")));
    const auto new_record = snapshot().sections[2];
    StateJournalKey new_key{};
    std::copy_n(new_record.begin() + 10, new_key.size(), new_key.begin());
    REQUIRE(new_key != key);
    StateJournalPayload migrated;
    REQUIRE(state_journal_load(new_key, migrated) == ESP_OK && migrated[0] == 0x84);
}

/** @brief Check migration of version 8 state when external memory is absent. */
void legacy_v8_missing_fram()
{
    source();
    const auto old = legacy_four_module_record(snapshot().sections[2], 8, true);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    backup_test::erase_fram();
    boot();
    REQUIRE(!backup_test::relay(0));  // Missing state cannot resurrect an old ON seed.
    auto restored = document();
    const auto* rows = field(field(field(restored.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(rows, 0), "state")));
    REQUIRE(snapshot().sections[2][8] == kControllerStorageVersion);
}

/** @brief Check recovery after an interrupted version 8 migration. */
void legacy_v8_migration_failure()
{
    source();
    std::string error;
    REQUIRE(socket_controller_set_state("kitchen", false, error) == SocketResult::Ok);
    configure_lights();
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::Ok);
    auto exported = document();
    const auto old = legacy_four_module_record(snapshot().sections[2], 8, false);
    StateJournalKey key{};
    std::copy_n(old.begin() + 10, key.size(), key.begin());
    REQUIRE(state_journal_save(key, legacy_four_module_states(field(exported.get(), "controllers")))
            == ESP_OK);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    backup_test::fail_commit();
    boot();
    REQUIRE(snapshot().sections[2] == old);
    REQUIRE(!backup_test::relay(0));
    const auto writes = backup_test::fram_commits();
    const auto result = socket_controller_set_state("kitchen", false, error);
    if (result == SocketResult::Ok) {
        REQUIRE(backup_test::fram_commits() > writes);
        boot();
        REQUIRE(!backup_test::relay(0));  // A confirmed OFF cannot restore the pre-migration ON.
    } else {
        REQUIRE(result == SocketResult::StorageError);
        boot();
        REQUIRE(
            backup_test::relay(0));  // Failed migration retained the previous authoritative key.
    }
}

/** @brief Check import of a version 7 backup into the current format. */
void legacy_v7_backup()
{
    source();
    auto old = document();
    set_legacy_version(old.get(), 7);
    boot(true, 0x445566);
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(0));
    auto updated = document();
    REQUIRE(field(updated.get(), "version")->valueint == 10);
    const auto* security = field(field(updated.get(), "controllers"), "security");
    REQUIRE(cJSON_IsFalse(field(security, "enabled")) && cJSON_IsFalse(field(security, "armed")));
    REQUIRE(cJSON_GetArraySize(field(security, "keys")) == 0
            && cJSON_GetArraySize(field(security, "items")) == 0);
}

/**
 * @brief Generate a reproducible key identifier for alarm tests.
 * @param serial Serial number used to construct the ROM.
 * @return Address of the simulated access key.
 */
std::string security_key_rom(unsigned serial)
{
    std::uint8_t bytes[8] = {1, static_cast<std::uint8_t>(serial), 0x12, 0x34, 0x56, 0x78, 0x9a, 0};
    std::uint8_t crc = 0;
    for (unsigned i = 0; i < 7; ++i) {
        auto byte = bytes[i];
        for (unsigned bit = 0; bit < 8; ++bit) {
            const auto mix = (crc ^ byte) & 1;
            crc >>= 1;
            if (mix)
                crc ^= 0x8c;
            byte >>= 1;
        }
    }
    bytes[7] = crc;
    constexpr char hex[] = "0123456789abcdef";
    std::string result;
    for (auto byte : bytes) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return result;
}

/**
 * @brief Collect the alarm module status after restoration.
 * @return Current security controller status document.
 */
Json security_status()
{
    Json result(controller_status_json(ControllerKind::Security), cJSON_Delete);
    REQUIRE(result);
    return result;
}

/**
 * @brief Set up the alarm zones and optional entry delay.
 * @param entryDelay Configured delay before raising the alarm.
 * @param delayed Whether to use delayed entry for the selected zone.
 */
void configure_security(unsigned entryDelay = 0, bool delayed = false)
{
    const auto current = security_status();
    auto request = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + ",\"enabled\":true,\"sirenRelayId\":\"rly-0/16\",\"readerPortId\":\"sens-0/8\",\"entryDelaySeconds\":0,\"exitDelaySeconds\":0,\"keys\":[{\"id\":\"owner\",\"name\":\"Хозяин\",\"address\":\""
        + security_key_rom(1)
        + "\"}],\"items\":[{\"id\":\"door\",\"name\":\"Дверь\",\"inputId\":\"in-0/16\",\"sensorType\":\"reed\",\"entryDelay\":false},{\"id\":\"motion\",\"name\":\"Прихожая\",\"inputId\":\"in-0/15\",\"sensorType\":\"motion\",\"entryDelay\":false}]}");
    backup_test::input(15, false);
    backup_test::input(14, true);
    cJSON_ReplaceItemInObject(request.get(), "entryDelaySeconds", cJSON_CreateNumber(entryDelay));
    cJSON_ReplaceItemInObject(cJSON_GetArrayItem(mutable_field(request.get(), "items"), 0),
                              "entryDelay",
                              cJSON_CreateBool(delayed));
    std::string error;
    const auto result = controller_update(ControllerKind::Security, request.get(), error);
    if (result != SocketResult::Ok)
        throw std::runtime_error("Security configure: " + error);
    ibutton_fake::release();
    step();
    step();
    step();
}

/**
 * @brief Select the alarm state before the next backup operation.
 * @param armed Requested security state.
 */
void arm_security(bool armed)
{
    std::string error;
    const auto result = controller_security_set_armed(armed, error);
    if (result != SocketResult::Ok)
        throw std::runtime_error("Security arm: " + error);
    step();
}

/** @brief Activate the test security input. */
void trigger_security()
{
    backup_test::input(15, true);
    step();
    step();
    step();
    const auto status = security_status();
    REQUIRE(cJSON_IsTrue(field(status.get(), "armed"))
            && cJSON_IsTrue(field(status.get(), "triggered")));
    REQUIRE(backup_test::relay(15));
}

/** @brief Alarm evidence survives an outage or failed commit before the worker retries. */
void alarm_journal_outage()
{
    for (const bool outage : {true, false}) {
        boot(true);
        configure_security(5, true);
        arm_security(true);
        const auto writes = backup_test::nvs_commits();
        if (outage)
            backup_test::set_fram_present(false);
        else
            backup_test::fail_fram_commit();
        trigger_security();
        backup_test::input(15, false);
        if (outage) {
            // New evidence must reach the marker inside the ordinary retry interval.
            backup_test::input(14, false);
            for (unsigned n = 0; n < 3; ++n)
                step();
            REQUIRE(backup_test::nvs_commits() == writes + 2);
            backup_test::input(14, true);
            for (unsigned n = 0; n < 30; ++n)
                step();
        }
        backup_test::set_fram_present(true);
        boot();
        const auto status = security_status();
        REQUIRE(cJSON_IsTrue(field(status.get(), "armed")));
        REQUIRE(cJSON_IsTrue(field(status.get(), "triggered")));
        REQUIRE(
            cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), 0), "latched")));
        REQUIRE(backup_test::relay(15));
        REQUIRE(bool(cJSON_IsTrue(
                    field(cJSON_GetArrayItem(field(status.get(), "items"), 1), "latched")))
                == outage);
        REQUIRE(backup_test::nvs_commits() == writes + (outage ? 2 : 0));
        backup_test::input(15, false);
        for (unsigned n = 0; n < 6; ++n)
            step();
        arm_security(false);
        if (outage) {
            std::string error;
            backup_test::fail_commit();
            REQUIRE(controller_security_set_armed(true, error) == ControllerResult::StorageError);
            REQUIRE(cJSON_IsFalse(field(security_status().get(), "armed")));
        }
        arm_security(true);
        boot();
        REQUIRE(!backup_test::relay(15));
        REQUIRE(cJSON_IsFalse(field(security_status().get(), "triggered")));
    }
}

/** @brief Simultaneous alarms are independent, and a fresh import cannot inherit stale markers. */
void simultaneous_journal_outage()
{
    boot(true);
    configure_dry_zone();
    configure_security();
    arm_security(true);
    const auto clean = document();
    backup_test::set_fram_present(false);
    backup_test::input(0, false);
    trigger_security();
    backup_test::set_fram_present(true);
    boot();
    const auto latched = [] {
        Json status(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
        return cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), 0), "latched"));
    };
    REQUIRE(latched() && backup_test::relay(15));
    REQUIRE(restore(clean.get()) == BackupResult::Ok);
    boot();
    REQUIRE(!latched() && !backup_test::relay(15));
    REQUIRE(cJSON_IsTrue(field(security_status().get(), "armed")));
    REQUIRE(cJSON_IsFalse(field(security_status().get(), "triggered")));
}

/**
 * @brief An unrelated first write after a failed boot read must retain the alarm zones.
 * @param settings Replace the controller record instead of updating an operative switch.
 */
void guard_boot_memory_recovery(bool settings)
{
    boot(true);
    sockets(
        R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":""},{"id":"b","name":"B","relayId":"rly-0/2","inputId":""}])");
    configure_security();
    arm_security(true);
    std::string error;
    REQUIRE(socket_controller_set_state("a", true, error) == SocketResult::Ok);
    backup_test::input(14, false);
    for (unsigned n = 0; n < 6; ++n)
        step();
    const auto check_alarm = [] {
        const auto status = security_status();
        REQUIRE(backup_test::relay(15) && cJSON_IsTrue(field(status.get(), "triggered")));
        REQUIRE(
            cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), 1), "latched")));
    };
    check_alarm();
    backup_test::set_fram_present(false);
    boot();
    backup_test::input(15, false);
    REQUIRE(!backup_test::relay(0));
    backup_test::set_fram_present(true);
    if (settings)
        sockets(R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":""}])");
    else
        REQUIRE(socket_controller_set_state("b", true, error) == SocketResult::Ok);
    check_alarm();
    REQUIRE(!backup_test::relay(0));
    boot();
    check_alarm();
    REQUIRE(!backup_test::relay(0) && backup_test::relay(1) == !settings);
}

/** @brief Retry a lost zone-mask read before an unrelated switch can commit an empty mask. */
void guard_boot_extension_timeout()
{
    boot(true);
    sockets(R"([{"id":"a","name":"A","relayId":"rly-0/1","inputId":""}])");
    configure_security();
    arm_security(true);
    backup_test::input(14, false);
    for (unsigned n = 0; n < 6; ++n)
        step();
    backup_test::input(14, true);
    const auto check_motion_alarm = [] {
        const auto status = security_status();
        REQUIRE(backup_test::relay(15) && cJSON_IsTrue(field(status.get(), "triggered")));
        const auto* zones = field(status.get(), "items");
        REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(zones, 1), "latched")));
        REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(zones, 0), "latched")));
    };
    check_motion_alarm();
    backup_test::timeout_guard_extension();
    boot();
    check_motion_alarm();
    std::string error;
    REQUIRE(socket_controller_set_state("a", true, error) == SocketResult::Ok);
    boot();
    REQUIRE(backup_test::relay(0));
    check_motion_alarm();
}

/** @brief A second contact during an outage cannot replace the first contact's NVS marker. */
void guard_boot_during_outage()
{
    boot(true);
    configure_security();
    arm_security(true);
    backup_test::set_fram_present(false);
    trigger_security();
    boot();
    backup_test::input(15, false);
    backup_test::input(14, false);
    for (unsigned n = 0; n < 6; ++n)
        step();
    backup_test::set_fram_present(true);
    boot();
    const auto status = security_status();
    REQUIRE(backup_test::relay(15) && cJSON_IsTrue(field(status.get(), "triggered")));
    for (int i = 0; i < 2; ++i)
        REQUIRE(
            cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), i), "latched")));
    // A failed disarm must still be retryable after the device comes back.
    backup_test::set_fram_present(false);
    boot();
    std::string error;
    REQUIRE(controller_security_set_armed(false, error) == ControllerResult::StorageError);
    backup_test::set_fram_present(true);
    arm_security(false);
    boot();
    REQUIRE(!backup_test::relay(15) && cJSON_IsFalse(field(security_status().get(), "armed")));
}

/** @brief A manual valve acknowledgement must not erase the guard zone behind a prior alarm. */
void leak_recovery_preserves_alarm()
{
    boot(true);
    configure_dry_zone();
    configure_security();
    arm_security(true);
    backup_test::input(14, false);
    for (unsigned n = 0; n < 6; ++n)
        step();
    backup_test::input(14, true);
    const auto motion_latched = [] {
        const auto status = security_status();
        return cJSON_IsTrue(field(cJSON_GetArrayItem(field(status.get(), "items"), 1), "latched"));
    };
    REQUIRE(motion_latched());
    backup_test::set_fram_present(false);
    boot();
    backup_test::input(15, false);
    backup_test::set_fram_present(true);
    for (unsigned n = 0; n < 6; ++n)
        step();
    std::string error;
    REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
    REQUIRE(motion_latched());
    boot();
    REQUIRE(motion_latched());
}

/** @brief Exercise a short contact pulse on the worker before the SD callback can return. */
void pulse_during_power_cut()
{
    const auto operations = backup_test::memory_accesses();
    const auto opens = backup_test::nvs_opens();
    const auto writes = backup_test::nvs_commits();
    backup_test::set_fram_present(false);
    // Both contacts are normally closed. Only the configured one is observed.
    for (const bool level : {false, true}) {
        backup_test::input(0, level);
        backup_test::input(7, level);
        for (unsigned n = 0; n < 3; ++n)
            step();
    }
    // The alarm stays latched past several retry intervals while SD remains blocked.
    REQUIRE(backup_test::nvs_commits() == writes + 1);
    for (unsigned n = 0; n < 35; ++n)
        step();
    REQUIRE(backup_test::nvs_opens() == opens + 1);
    REQUIRE(backup_test::nvs_commits() == writes + 1);
    REQUIRE(backup_test::memory_accesses() == operations);
    backup_test::cut_power();
}

/** @brief Configure two normally closed guard contacts on the board with a card slot. */
void configure_card_guard()
{
    std::string error;
    const auto zones = parse(R"({
            "baseRevision":1,"enabled":true,"sirenRelayId":"rly-0/8","readerPortId":"",
            "entryDelaySeconds":5,"exitDelaySeconds":0,"keys":[],"items":[
                {"id":"hall","name":"Hall","inputId":"in-0/7","sensorType":"reed","entryDelay":false},
                {"id":"door","name":"Door","inputId":"in-0/8","sensorType":"reed","entryDelay":true}
            ]})");
    REQUIRE(controller_update(ControllerKind::Security, zones.get(), error)
            == ControllerResult::Ok);
}

/**
 * @brief Configure two leak contacts on the board with a card slot.
 * @return The applied request for tests that also edit the sensor order.
 */
Json configure_card_leaks()
{
    std::string error;
    auto edit = parse(R"({"baseRevision":1,"enabled":true,"items":[
            {"id":"water","name":"Water","relayId":"rly-0/1","sensors":[
                {"id":"floor","name":"Floor","inputId":"in-0/1","contact":"nc"},
                {"id":"spare","name":"Spare","inputId":"in-0/3","contact":"nc"}
            ]}]})");
    REQUIRE(controller_update(ControllerKind::Leaks, edit.get(), error) == ControllerResult::Ok);
    return edit;
}

/**
 * @brief Keep independent emergency markers when switching between card and internal settings.
 * @param cardFirst Whether the first alarms belong to the card configuration.
 */
void alarm_storage_switch(bool cardFirst)
{
    board_profile_test_reset();
    boot(true, 0x112233, kFcplc080806BoardProfileId);
    configure_card_guard();
    configure_card_leaks();
    for (unsigned n = 0; n < 4; ++n)
        step();
    arm_security(true);
    // Keep the same sensors, but create a separate controller identity on the card.
    install_card_writer();
    sockets(R"([{"id":"card","name":"Card","relayId":"rly-0/2","inputId":""}])");
    const auto card = fake_card();
    const auto restart = [&](bool useCard) {
        backup_test::set_fram_present(true);
        boot(false, 0x112233, nullptr, useCard ? &card : nullptr);
        for (unsigned n = 0; n < 4; ++n)
            step();
        REQUIRE(cJSON_IsTrue(field(security_status().get(), "armed")));
        REQUIRE(!backup_test::relay(0));
    };
    std::string error;
    const auto alarm = [&](bool useCard) {
        restart(useCard);
        REQUIRE(!backup_test::relay(7));
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Ok);
        REQUIRE(backup_test::relay(0));
        backup_test::set_fram_present(false);
        for (const bool level : {false, true}) {
            backup_test::input(useCard ? 7 : 6, level);
            backup_test::input(useCard ? 2 : 0, level);
            for (unsigned n = 0; n < 4; ++n)
                step();
        }
        REQUIRE(backup_test::relay(7) && !backup_test::relay(0));
    };
    alarm(cardFirst);
    alarm(!cardFirst);

    // Acknowledge the second alarm first. Neither its sensor bits nor its reset
    // may replace the first configuration's pending emergency records.
    for (const bool useCard : {!cardFirst, cardFirst}) {
        restart(useCard);
        const auto guard = security_status();
        Json leaks(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
        const auto* zone = cJSON_GetArrayItem(field(leaks.get(), "items"), 0);
        REQUIRE(cJSON_IsTrue(field(guard.get(), "triggered")) && backup_test::relay(7));
        REQUIRE(cJSON_IsTrue(field(zone, "latched")));
        for (const auto* rows : {field(guard.get(), "items"), field(zone, "sensors")}) {
            REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, useCard ? 1 : 0), "latched")));
            REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(rows, useCard ? 0 : 1), "latched")));
        }
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Conflict);
        REQUIRE(!backup_test::relay(0));
        arm_security(false);
        arm_security(true);
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
        restart(useCard);
        REQUIRE(!backup_test::relay(7));
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Ok);
    }
}

/** @brief Protective input and settings change to exercise during the interrupted write. */
enum class CardCutCase { Guard, Leak, Reorder };

/**
 * @brief Lose power after a short alarm while a card write is still blocked.
 * @param scenario Observe the guard or leak during a light edit or a leak contact reorder.
 * @param newCard Whether the replacement startup file reached the card before power failed.
 */
void card_alarm_power_cut(CardCutCase scenario, bool newCard)
{
    const bool guard = scenario == CardCutCase::Guard;
    const bool reorder = scenario == CardCutCase::Reorder;
    board_profile_test_reset();
    boot(true, 0x112233, kFcplc080806BoardProfileId);
    std::string error;
    auto edit = parse(R"({"baseRevision":1,"enabled":true,"items":[
        {"id":"lamp","name":"Lamp","relayId":"rly-0/2","inputId":""}]})");
    if (guard) {
        configure_card_guard();
    } else if (reorder) {
        edit = configure_card_leaks();
        auto* sensors = mutable_field(mutable_field(edit.get(), "items")->child, "sensors");
        REQUIRE(cJSON_AddItemToArray(sensors, cJSON_DetachItemFromArray(sensors, 0)));
        cJSON_SetNumberValue(mutable_field(edit.get(), "baseRevision"), 2);
    } else
        configure_dry_zone();
    for (unsigned n = 0; n < 4; ++n)
        step();
    if (guard)
        arm_security(true);
    else
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
    REQUIRE(!backup_test::relay(7) && backup_test::relay(0) == !guard);
    install_card_writer();
    REQUIRE(settings_store_set_target(SettingsSaveTarget::Sd, true) == ESP_OK);
    const auto oldCard = fake_card();

    // Hold the writer inside the card callback and run the worker on its own thread.
    // The active and staged journal records are already durable at this point.
    const auto write = [](const SettingsSnapshot& next) {
        fake_card() = next;
        std::async(std::launch::async, pulse_during_power_cut).get();
        return ESP_FAIL;
    };
    settings_store_configure_card({[] {
                                       return true;
                                   },
                                   write});
    // Discard the return value. The simulated power cut already froze all persistent writes.
    controller_update(reorder ? ControllerKind::Leaks : ControllerKind::Lights, edit.get(), error);
    REQUIRE(fake_card().generation == oldCard.generation + 1);
    REQUIRE(!backup_test::relay(0) && backup_test::relay(7) == guard);
    backup_test::set_fram_present(true);
    const auto* startup = newCard ? &fake_card() : &oldCard;
    boot(false, 0x112233, nullptr, startup);
    for (unsigned n = 0; n < 4; ++n)
        step();
    Json lights(controller_status_json(ControllerKind::Lights), cJSON_Delete);
    REQUIRE(field(lights.get(), "revision")->valueint == (newCard && !reorder ? 2 : 1));
    if (guard) {
        const auto status = security_status();
        REQUIRE(cJSON_IsTrue(field(status.get(), "armed")));
        REQUIRE(cJSON_IsTrue(field(status.get(), "triggered")));
        const auto* zones = field(status.get(), "items");
        REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(zones, 0), "latched")));
        REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(zones, 1), "latched")));
        REQUIRE(backup_test::relay(7));
        arm_security(false);
        arm_security(true);
    } else {
        Json leaks(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
        const auto* zone = cJSON_GetArrayItem(field(leaks.get(), "items"), 0);
        REQUIRE(cJSON_IsTrue(field(zone, "latched")));
        if (reorder) {
            const auto* sensors = field(zone, "sensors");
            const auto* floor = cJSON_GetArrayItem(sensors, newCard ? 1 : 0);
            const auto* spare = cJSON_GetArrayItem(sensors, newCard ? 0 : 1);
            REQUIRE(text(floor, "inputId") == "in-0/1" && cJSON_IsTrue(field(floor, "latched")));
            REQUIRE(text(spare, "inputId") == "in-0/3" && cJSON_IsFalse(field(spare, "latched")));
        }
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Conflict);
        REQUIRE(!backup_test::relay(0));
        REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
    }
    // A confirmed acknowledgement retires the emergency marker for this configuration.
    boot(false, 0x112233, nullptr, startup);
    for (unsigned n = 0; n < 4; ++n)
        step();
    REQUIRE(!backup_test::relay(0) && !backup_test::relay(7));
    if (guard) {
        const auto status = security_status();
        REQUIRE(cJSON_IsTrue(field(status.get(), "armed")));
        REQUIRE(cJSON_IsFalse(field(status.get(), "triggered")));
    } else
        REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Ok);

    if (newCard) {
        // The pre-edit internal configuration remains a valid fallback. Confirming
        // the card copy must leave its independently owned evidence untouched.
        boot();
        for (unsigned n = 0; n < 4; ++n)
            step();
        if (guard) {
            const auto fallback = security_status();
            const auto* zones = field(fallback.get(), "items");
            REQUIRE(cJSON_IsTrue(field(fallback.get(), "triggered")) && backup_test::relay(7));
            REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(zones, 1), "latched")));
        } else {
            Json fallback(controller_status_json(ControllerKind::Leaks), cJSON_Delete);
            const auto* zone = cJSON_GetArrayItem(field(fallback.get(), "items"), 0);
            const auto* floor = cJSON_GetArrayItem(field(zone, "sensors"), 0);
            REQUIRE(text(floor, "inputId") == "in-0/1" && cJSON_IsTrue(field(floor, "latched")));
            REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Conflict);
            REQUIRE(!backup_test::relay(0));
        }
    }
}

/** @brief Check handling of a short alarm input while saving to the card. */
void security_pulse_during_card_save()
{
    struct Case {
        bool importing;
        bool failCard;
        bool failJournal;
    };

    const Case cases[] = {{false, false, false},
                          {false, true, false},
                          {true, false, false},
                          {true, true, false},
                          {true, true, true},
                          {false, false, true}};
    for (const auto& test : cases) {
        const bool importing = test.importing;
        const bool fail = test.failCard;
        const bool fail_journal = test.failJournal;
        boot(true);
        const auto unarmed_backup = document();
        // A delayed zone cannot receive a silent entry grace while its intrusion is RAM-only.
        configure_security(5, true);
        arm_security(true);
        const auto original = snapshot();
        static std::promise<void> entered, resume;
        static bool fail_write;
        entered = std::promise<void>{};
        resume = std::promise<void>{};
        fail_write = fail;
        auto entered_card = entered.get_future();
        settings_store_configure_card({[] {
                                           return true;
                                       },
                                       [](const SettingsSnapshot& next) {
                                           entered.set_value();
                                           resume.get_future().wait();
                                           if (fail_write)
                                               return ESP_FAIL;
                                           fake_card() = next;
                                           return ESP_OK;
                                       }});
        auto save = std::async(std::launch::async, [&] {
            if (importing)
                return restore(unarmed_backup.get())
                       == (fail ? BackupResult::StorageError : BackupResult::Ok);
            const auto draft = parse(
                R"({"baseRevision":1,"enabled":true,"items":[{"id":"lamp","name":"Lamp","relayId":"rly-0/2","inputId":""}]})");
            std::string error;
            const auto result = controller_update(ControllerKind::Lights, draft.get(), error);
            if (fail_journal)
                return result == ControllerResult::StorageError
                       && error.find("охран") != std::string::npos;
            return result == (fail ? ControllerResult::StorageError : ControllerResult::Ok);
        });
        const auto entered_result = entered_card.wait_for(std::chrono::seconds(3));
        bool siren_during = false, original_visible = false, writer_idle = false;
        if (entered_result == std::future_status::ready) {
            const auto staged_writes = backup_test::fram_commits();
            step();
            ibutton_fake::key(security_key_rom(1));
            step();
            backup_test::input(15, true);
            for (unsigned sample = 0; sample < 3; ++sample)
                step();
            siren_during = backup_test::relay(15);
            backup_test::input(15, false);
            for (unsigned sample = 0; sample < 3; ++sample)
                step();
            const auto status = security_status();
            original_visible = cJSON_IsTrue(field(status.get(), "armed"))
                               && cJSON_IsTrue(field(status.get(), "triggered"))
                               && snapshot().generation == original.generation;
            writer_idle = backup_test::fram_commits() == staged_writes;
        }
        if (fail_journal)
            backup_test::set_fram_present(false);
        resume.set_value();
        const bool acknowledged = save.get();
        backup_test::set_fram_present(true);
        REQUIRE(entered_result == std::future_status::ready);
        REQUIRE(siren_during && original_visible && writer_idle);
        REQUIRE(snapshot().generation == original.generation + (fail ? 0 : 1));

        if (importing && !fail) {
            REQUIRE(acknowledged);
            REQUIRE(settings_restore_pending() && backup_test::relay(15));
            boot(false, 0x112233, nullptr, &fake_card());
            REQUIRE(cJSON_IsFalse(field(security_status().get(), "armed")));
            REQUIRE(!backup_test::relay(15));
            continue;
        }
        REQUIRE(!settings_restore_pending() && backup_test::relay(15));
        // An ordinary save must flush against its final identity before returning, without
        // relying on another worker tick or on the contact still being active at reboot.
        boot(false, 0x112233, nullptr, fail ? nullptr : &fake_card());
        const auto restored = security_status();
        REQUIRE(cJSON_IsTrue(field(restored.get(), "armed")));
        REQUIRE(cJSON_IsTrue(field(restored.get(), "triggered")));
        REQUIRE(
            cJSON_IsTrue(field(cJSON_GetArrayItem(field(restored.get(), "items"), 0), "latched")));
        REQUIRE(backup_test::relay(15));
        REQUIRE(acknowledged);
        if (fail_journal) {
            backup_test::input(15, false);
            for (unsigned n = 0; n < 6; ++n)
                step();
            arm_security(false);
            arm_security(true);
            boot(false, 0x112233, nullptr, fail ? nullptr : &fake_card());
            REQUIRE(cJSON_IsTrue(field(security_status().get(), "armed")));
            REQUIRE(cJSON_IsFalse(field(security_status().get(), "triggered")));
            REQUIRE(!backup_test::relay(15));
        }
    }
}

/** @brief Check restoration of zones and security key assignments. */
void security_clone()
{
    source();
    configure_security();
    const auto flash_writes = backup_test::nvs_commits();
    arm_security(true);
    auto armed = document();
    REQUIRE(backup_test::nvs_commits() == flash_writes);
    REQUIRE(cJSON_IsTrue(field(field(field(armed.get(), "controllers"), "security"), "armed")));
    trigger_security();
    auto alarm = document();
    REQUIRE(backup_test::nvs_commits() == flash_writes);
    REQUIRE(field(alarm.get(), "version")->valueint == 10);
    auto expected = copy(field(alarm.get(), "controllers"));
    boot(true, 0x445566);
    REQUIRE(restore(alarm.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    auto staged_export = document();
    REQUIRE(print(field(staged_export.get(), "controllers")) == print(expected.get()));
    boot(false, 0x445566);
    REQUIRE(backup_test::relay(15));
    REQUIRE(backup_test::buzzer_alarm());
    for (const auto& event : backup_test::events())
        REQUIRE(event.rfind("beep:", 0) != 0);  // Restoring an armed alarm is not a new command.
    REQUIRE(backup_test::recovery_policy(15) == HardwareRelayRecovery::Controller);
    auto actual = document();
    REQUIRE(print(field(actual.get(), "controllers")) == print(expected.get()));
    REQUIRE(snapshot().sections == staged.sections);
    arm_security(false);
    REQUIRE(!backup_test::relay(15));
    REQUIRE(!backup_test::buzzer_alarm());
    REQUIRE(restore(armed.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto status = security_status();
    REQUIRE(cJSON_IsTrue(field(status.get(), "armed"))
            && cJSON_IsFalse(field(status.get(), "triggered")));
    REQUIRE(text(status.get(), "phase") == "armed");
    REQUIRE(!backup_test::buzzer_alarm());
}

/** @brief Check rejection of invalid security settings on import. */
void security_rejection()
{
    source();
    configure_security();
    configure_meteo();
    auto saved = document();
    auto bad = copy(saved.get());
    auto* security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    cJSON_AddStringToObject(security, "unknownField", "invalid");
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    auto* key = cJSON_GetArrayItem(mutable_field(security, "keys"), 0);
    cJSON_ReplaceItemInObject(key, "address", cJSON_CreateString("0100000000000000"));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    key = cJSON_GetArrayItem(mutable_field(security, "keys"), 0);
    cJSON_ReplaceItemInObject(key, "address", cJSON_CreateString(meteo_rom(1).c_str()));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    cJSON_ReplaceItemInObject(security, "sirenRelayId", cJSON_CreateString("rly-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    cJSON_ReplaceItemInObject(security, "readerPortId", cJSON_CreateString("sens-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    cJSON_ReplaceItemInObject(cJSON_GetArrayItem(mutable_field(security, "items"), 0),
                              "inputId",
                              cJSON_CreateString("in-0/1"));
    unchanged_after(bad.get(), BackupResult::Conflict);
    bad = copy(saved.get());
    security = mutable_field(mutable_field(bad.get(), "controllers"), "security");
    cJSON_ReplaceItemInObject(security, "triggered", cJSON_CreateBool(true));
    unchanged_after(bad.get(), BackupResult::InvalidInput);
    const auto before = backup_test::commits();
    ibutton_fake::release();
    step();
    ibutton_fake::key(security_key_rom(2));
    step();
    const auto status = security_status();
    REQUIRE(cJSON_IsFalse(field(status.get(), "armed")) && !backup_test::relay(15));
    REQUIRE(!text(status.get(), "lastKeyError").empty());
    REQUIRE(backup_test::commits() == before);
}

/** @brief Check preservation of entry delay in a backup. */
void security_entry_backup()
{
    source();
    configure_security(15, true);
    arm_security(true);
    backup_test::input(15, true);
    step();
    step();
    step();
    const auto entering = security_status();
    REQUIRE(text(entering.get(), "phase") == "entry_delay");
    REQUIRE(cJSON_IsTrue(field(entering.get(), "triggered")) && !backup_test::relay(15));
    auto saved = document();
    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    const auto restored = security_status();
    REQUIRE(text(restored.get(), "phase") == "alarm");
    REQUIRE(cJSON_IsTrue(field(restored.get(), "armed"))
            && cJSON_IsTrue(field(restored.get(), "triggered")));
    REQUIRE(backup_test::relay(15));  // Portable restore cannot create a fresh quiet entry delay.
}

/** @brief Check preservation of alarm configuration after a failed restore. */
void security_atomic_failure()
{
    source();
    configure_security();
    auto off = document();
    arm_security(true);
    trigger_security();
    auto before = snapshot();
    backup_test::fail_fram_commit();
    REQUIRE(restore(off.get()) == BackupResult::StorageError);
    REQUIRE(snapshot().sections == before.sections && !settings_restore_pending());
    for (unsigned i = 0; i < 3; ++i) {
        backup_test::fail_commit();
        REQUIRE(restore(off.get()) == BackupResult::StorageError);
        REQUIRE(snapshot().sections == before.sections && !settings_restore_pending());
    }
    boot(false);
    auto status = security_status();
    REQUIRE(cJSON_IsTrue(field(status.get(), "armed"))
            && cJSON_IsTrue(field(status.get(), "triggered")));
    REQUIRE(backup_test::relay(15));
    REQUIRE(restore(off.get()) == BackupResult::Ok);
    boot(false);
    status = security_status();
    REQUIRE(cJSON_IsFalse(field(status.get(), "armed"))
            && cJSON_IsFalse(field(status.get(), "triggered")));
    REQUIRE(!backup_test::relay(15));
}

/** @brief Check transfer of settings and runtime state through FRAM. */
void fram_export_restore()
{
    source();
    const auto flash_writes = backup_test::nvs_commits();
    const auto before = snapshot();
    std::string error;
    REQUIRE(socket_controller_set_state("kitchen", false, error) == SocketResult::Ok);
    auto off = document();
    const auto* rows = field(field(field(off.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(rows, 0), "state")));
    REQUIRE(snapshot().sections == before.sections);
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::Ok);
    auto on = document();
    rows = field(field(field(on.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, 0), "state")));
    REQUIRE(backup_test::nvs_commits() == flash_writes);
    REQUIRE(restore(off.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    REQUIRE(staged.sections[2] != before.sections[2]);
    auto staged_export = document();
    rows = field(field(field(staged_export.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_IsFalse(field(cJSON_GetArrayItem(rows, 0), "state")));
    boot(false);
    REQUIRE(!backup_test::relay(0));
    REQUIRE(restore(on.get()) == BackupResult::Ok);
    boot(false);
    REQUIRE(backup_test::relay(0));
}

/** @brief Check retry after a memory fault while exporting state. */
void fram_export_fault_recovery()
{
    source();
    const auto flash_writes = backup_test::nvs_commits();
    backup_test::set_fram_present(false);
    std::string error;
    Json failed(backup_export_json(error), cJSON_Delete);
    REQUIRE(!failed && !error.empty());
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::StorageError);
    REQUIRE(backup_test::nvs_commits() == flash_writes);
    backup_test::set_fram_present(true);
    const auto fram_writes = backup_test::fram_commits();
    REQUIRE(socket_controller_set_state("kitchen", true, error) == SocketResult::Ok);
    REQUIRE(error.empty() && backup_test::fram_commits() > fram_writes);
    REQUIRE(backup_test::nvs_commits() == flash_writes);
    auto healed = document();
    const auto* rows = field(field(field(healed.get(), "controllers"), "sockets"), "items");
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(rows, 0), "state")));
    boot(false);
    REQUIRE(backup_test::relay(0));
}

/** @brief Check rollback after external-memory failure during restore. */
void fram_restore_failure()
{
    // Restore staging runs under the settings writer, outside the ordinary controller lock.
    boot(true);
    configure_dry_zone();
    const auto active = document();
    for (unsigned n = 0; n < 4; ++n)
        step();
    std::string error;
    REQUIRE(open_leak_valve(error) == ControllerResult::Ok);
    backup_test::set_fram_present(false);
    REQUIRE(restore(active.get()) == BackupResult::StorageError);
    REQUIRE(!settings_restore_pending());
    step();
    REQUIRE(!backup_test::relay(0));
    backup_test::set_fram_present(true);
    for (unsigned n = 0; n < 15; ++n)
        step();
    REQUIRE(!backup_test::relay(0));
    REQUIRE(open_leak_valve(error, "water", true) == ControllerResult::Ok);

    source();
    auto saved = document();
    auto before = snapshot();
    backup_test::fail_fram_commit();
    REQUIRE(restore(saved.get()) == BackupResult::StorageError);
    REQUIRE(snapshot().sections == before.sections);
    REQUIRE(!settings_restore_pending());
    for (unsigned i = 0; i < 3; ++i) {
        backup_test::fail_commit();
        REQUIRE(restore(saved.get()) == BackupResult::StorageError);
        REQUIRE(snapshot().sections == before.sections);
        REQUIRE(!settings_restore_pending());
    }
    boot(false);
    REQUIRE(backup_test::relay(0));
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    boot(false);
    REQUIRE(backup_test::relay(0));
}

/** @brief Check migration of version 9 controller records at startup. */
void legacy_v9_storage()
{
    source();
    configure_lights();
    configure_meteo();
    configure_thermostats(thermostat_items());
    configure_security();
    arm_security(true);
    trigger_security();
    auto exported = document();
    auto old = snapshot().sections[2];
    // Reconstruct the five-module V9 fixture without tanks or irrigation.
    REQUIRE(old.size() > 40 && old[8] == 11);
    old.resize(old.size() - 16);
    old[6] = '0';
    old[7] = '9';
    old[8] = 9;
    append_record_crc(old);
    StateJournalKey key{};
    std::copy_n(old.begin() + 10, key.size(), key.begin());
    StateJournalPayload payload;
    REQUIRE(state_journal_load(key, payload) == ESP_OK && payload[0] == 0x84
            && payload.back() == 0);
    payload[0] = 0x82;
    payload.pop_back();  // irrigation count
    REQUIRE(payload.back() == 0);
    payload.pop_back();  // tank count
    REQUIRE(state_journal_save(key, payload) == ESP_OK);
    REQUIRE(settings_store_set(SettingsSection::Controllers, old) == ESP_OK);
    const auto before = snapshot();
    const auto flash_writes = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, flash_writes);
    REQUIRE(backup_test::relay(0) && backup_test::relay(15));
    auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(exported.get(), "controllers")));
    const auto* modules = field(restored.get(), "controllers");
    REQUIRE(cJSON_IsTrue(field(field(modules, "security"), "armed")));
    REQUIRE(cJSON_IsTrue(field(field(modules, "security"), "triggered")));
    const auto* thermostats = field(field(modules, "thermostats"), "items");
    REQUIRE(cJSON_IsTrue(field(cJSON_GetArrayItem(thermostats, 0), "enabled")));
    REQUIRE(cJSON_IsFalse(field(field(modules, "tanks"), "enabled")));
    const auto current = snapshot().sections[2];
    StateJournalKey migrated_key{};
    std::copy_n(current.begin() + 10, migrated_key.size(), migrated_key.begin());
    REQUIRE(migrated_key != key);
    REQUIRE(state_journal_load(migrated_key, payload) == ESP_OK && payload[0] == 0x84);
}

/** @brief Check import of a version 8 backup into the current format. */
void legacy_v8_backup()
{
    source();
    configure_security();
    arm_security(true);
    auto old = document();
    set_legacy_version(old.get(), 8);
    boot(true, 0x445566);
    REQUIRE(restore(old.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    auto restored = document();
    REQUIRE(field(restored.get(), "version")->valueint == 10);
    const auto* modules = field(restored.get(), "controllers");
    REQUIRE(cJSON_IsTrue(field(field(modules, "security"), "armed")));
    REQUIRE(cJSON_IsFalse(field(field(modules, "tanks"), "enabled")));
    REQUIRE(cJSON_GetArraySize(field(field(modules, "tanks"), "items")) == 0);
}

/** @brief Prepare a water tank with sensor assignments for export. */
void configure_tank()
{
    Json current(controller_status_json(ControllerKind::Tanks), cJSON_Delete);
    REQUIRE(current);
    auto request = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + R"(,"enabled":true,"items":[{"id":"tank","name":"Запас воды","pumpRelayId":"rly-0/6","valveRelayId":"rly-0/7","levelInputs":["in-0/6","in-0/7","in-0/8"],"fillLevel":3}]})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Tanks, request.get(), error) == ControllerResult::Ok);
    REQUIRE(controller_tank_set_enabled("tank", true, error) == ControllerResult::Ok);
    backup_test::input(5, false);
    for (unsigned n = 0; n < 4; ++n)
        step();
    REQUIRE(backup_test::relay(5) && backup_test::relay(6));
}

/** @brief Check restoration of tank levels, pump and valve assignments. */
void tank_clone()
{
    source();
    configure_tank();
    auto saved = document();
    const auto* tank = field(field(field(saved.get(), "controllers"), "tanks"), "items")->child;
    REQUIRE(cJSON_IsTrue(field(tank, "enabled")));
    REQUIRE(!field(tank, "levelPct") && !field(tank, "pumpActual") && !field(tank, "levelsWet"));
    boot(true, 0x445566);
    REQUIRE(restore(saved.get()) == BackupResult::Ok);
    const auto staged = snapshot();
    boot(false, 0x445566);
    REQUIRE(!backup_test::relay(5) && !backup_test::relay(6));  // No imported ON demand.
    REQUIRE(snapshot().sections == staged.sections);
    REQUIRE(backup_test::recovery_policy(5) == HardwareRelayRecovery::Controller);
    REQUIRE(backup_test::recovery_policy(6) == HardwareRelayRecovery::Controller);
    auto restored = document();
    REQUIRE(print(field(restored.get(), "controllers"))
            == print(field(saved.get(), "controllers")));
    backup_test::input(5, false);
    for (unsigned n = 0; n < 4; ++n)
        step();
    REQUIRE(backup_test::relay(5) && backup_test::relay(6));
    auto invalid = copy(saved.get());
    auto* row =
        mutable_field(mutable_field(mutable_field(invalid.get(), "controllers"), "tanks"), "items")
            ->child;
    cJSON_ReplaceItemInObject(row, "valveRelayId", cJSON_CreateString("rly-0/1"));
    unchanged_after(invalid.get(), BackupResult::Conflict);
}

/** @brief Check conversion of tank records stored by version 10. */
void legacy_v10_tank_storage()
{
    source();
    configure_tank();
    const auto saved = document();
    auto record = snapshot().sections[2];
    REQUIRE(record.size() > 40 && record[8] == 11);
    record.resize(record.size() - 10);  // Empty irrigation config (6 bytes) and CRC.
    record[7] = '0';
    record[8] = 10;
    append_record_crc(record);
    StateJournalKey key{};
    std::copy_n(record.begin() + 10, key.size(), key.begin());
    StateJournalPayload payload;
    REQUIRE(state_journal_load(key, payload) == ESP_OK && payload[0] == 0x84
            && payload.back() == 0);
    payload.pop_back();
    payload[0] = 0x83;
    REQUIRE(state_journal_save(key, payload) == ESP_OK);
    REQUIRE(settings_store_set(SettingsSection::Controllers, record) == ESP_OK);
    const auto before = snapshot();
    const auto writes = backup_test::nvs_commits();
    boot();
    require_controller_migration(before, writes);
    auto migrated = document();
    REQUIRE(print(field(saved.get(), "controllers"))
            == print(field(migrated.get(), "controllers")));

    set_legacy_version(migrated.get(), 9);
    boot(true, 0x445566);
    REQUIRE(restore(migrated.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    auto restored = document();
    REQUIRE(print(field(saved.get(), "controllers"))
            == print(field(restored.get(), "controllers")));
}

/** @brief Check preservation of irrigation schedules and tank bindings. */
void irrigation_clone()
{
    source();
    configure_tank();
    Json current(controller_status_json(ControllerKind::Irrigation), cJSON_Delete);
    auto request = parse(
        "{\"baseRevision\":" + std::to_string(field(current.get(), "revision")->valueint)
        + R"(,"enabled":true,"items":[{"id":"garden","name":"Сад","relayId":"rly-0/8","tankId":"tank","days":[1,3,7],"startTime":"07:30","durationMinutes":12},{"id":"lawn","name":"Газон","relayId":"rly-0/9","days":[2,6],"startTime":"07:45","durationMinutes":10}]})");
    std::string error;
    REQUIRE(controller_update(ControllerKind::Irrigation, request.get(), error)
            == ControllerResult::Ok);
    REQUIRE(controller_irrigation_set_enabled("garden", true, error) == ControllerResult::Ok);
    REQUIRE(controller_irrigation_set_enabled("lawn", true, error) == ControllerResult::Ok);
    const auto saved = document();
    const auto* modules = field(saved.get(), "controllers");
    const auto* rule = field(field(modules, "irrigation"), "items")->child;
    REQUIRE(cJSON_IsTrue(field(rule, "enabled")));
    REQUIRE(!field(rule, "actual") && !field(rule, "waterAvailable")
            && !field(rule, "remainingSeconds"));
    const auto* unbound = rule->next;
    REQUIRE(text(unbound, "tankId").empty() && cJSON_IsTrue(field(unbound, "enabled")));
    auto portable = copy(saved.get());
    auto* entries = mutable_field(
        mutable_field(mutable_field(portable.get(), "controllers"), "irrigation"), "items");
    cJSON_DeleteItemFromObject(cJSON_GetArrayItem(entries, 1), "tankId");
    boot(true, 0x445566);
    REQUIRE(restore(portable.get()) == BackupResult::Ok);
    boot(false, 0x445566);
    auto restored = document();
    REQUIRE(print(modules) == print(field(restored.get(), "controllers")));
    REQUIRE(!backup_test::relay(7) && !backup_test::relay(8));
    auto invalid = copy(saved.get());
    auto* row =
        mutable_field(mutable_field(mutable_field(invalid.get(), "controllers"), "irrigation"),
                      "items")
            ->child;
    cJSON_ReplaceItemInObject(row, "tankId", cJSON_CreateString("unknown"));
    REQUIRE(restore(invalid.get()) != BackupResult::Ok);
    REQUIRE(!settings_restore_pending());
}

}  // namespace

/**
 * @brief Run the requested backup, restore or migration case with a test storage fixture.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    const std::vector<std::pair<std::string, std::function<void()>>> cases = {
        {"factory_reset_storage", factory_reset_storage},
        {"startup_codec", startup_codec},
        {"startup_display_fallback", startup_display_fallback},
        {"startup_storage_policy", startup_storage_policy},
        {"startup_account_authority", startup_account_authority},
        {"startup_legacy_card_account", startup_legacy_card_account},
        {"startup_fram_fallback_states", startup_fram_fallback_states},
        {"startup_card_return", startup_card_return},
        {"startup_card_archive_failure", startup_card_archive_failure},
        {"startup_card_replace_failure", startup_card_replace_failure},
        {"startup_nvs_fallback_states", startup_nvs_fallback_states},
        {"legacy_v9_storage", legacy_v9_storage},
        {"legacy_v8_backup", legacy_v8_backup},
        {"tank_clone", tank_clone},
        {"legacy_v10_tank_storage", legacy_v10_tank_storage},
        {"irrigation_clone", irrigation_clone},
        {"leaks_clone", leaks_clone},
        {"leak_boot_memory_failure", leak_boot_memory_failure},
        {"leak_boot_memory_recovery", leak_boot_memory_recovery},
        {"leak_boot_during_outage", leak_boot_during_outage},
        {"leak_journal_outage", leak_journal_outage},
        {"alarm_journal_outage", alarm_journal_outage},
        {"simultaneous_journal_outage", simultaneous_journal_outage},
        {"guard_boot_switch",
         [] {
             guard_boot_memory_recovery(false);
         }},
        {"guard_boot_settings",
         [] {
             guard_boot_memory_recovery(true);
         }},
        {"guard_boot_extension_timeout", guard_boot_extension_timeout},
        {"guard_boot_during_outage", guard_boot_during_outage},
        {"leak_recovery_preserves_alarm", leak_recovery_preserves_alarm},
        {"alarm_card_first",
         [] {
             alarm_storage_switch(true);
         }},
        {"alarm_nvs_first",
         [] {
             alarm_storage_switch(false);
         }},
        {"guard_card_cut_old",
         [] {
             card_alarm_power_cut(CardCutCase::Guard, false);
         }},
        {"guard_card_cut_new",
         [] {
             card_alarm_power_cut(CardCutCase::Guard, true);
         }},
        {"leak_card_cut_old",
         [] {
             card_alarm_power_cut(CardCutCase::Leak, false);
         }},
        {"leak_card_cut_new",
         [] {
             card_alarm_power_cut(CardCutCase::Leak, true);
         }},
        {"leak_card_cut_reorder_old",
         [] {
             card_alarm_power_cut(CardCutCase::Reorder, false);
         }},
        {"leak_card_cut_reorder_new",
         [] {
             card_alarm_power_cut(CardCutCase::Reorder, true);
         }},
        {"slow_card_safety", slow_card_safety},
        {"defaults", defaults},
        {"clone", clone},
        {"rejection", rejection},
        {"failed_commit", failed_commit},
        {"cas", cas},
        {"pending", pending},
        {"migration", migration},
        {"migration_failure", migration_failure},
        {"corrupt_store", corrupt_store},
        {"maximum", maximum},
        {"gate", gate},
        {"allocation_failure", allocation_failure},
        {"legacy_profile", legacy_profile},
        {"legacy_backup", legacy_backup},
        {"lights_clone", lights_clone},
        {"resource_rejection", resource_rejection},
        {"legacy_v1", legacy_v1},
        {"legacy_conflict", legacy_conflict},
        {"meteo_clone", meteo_clone},
        {"modbus_meteo_clone", modbus_meteo_clone},
        {"modbus_server_clone", modbus_server_clone},
        {"modbus_controller_sources_clone", modbus_controller_sources_clone},
        {"ntc_meteo_clone", ntc_meteo_clone},
        {"waveshare_nvs_clone", waveshare_nvs_clone},
        {"standalone_buttons_clone", standalone_buttons_clone},
        {"modbus_control_clone", modbus_control_clone},
        {"meteo_rejection", meteo_rejection},
        {"legacy_v2_storage", legacy_v2_storage},
        {"legacy_v2_backup", legacy_v2_backup},
        {"maximum_meteo", maximum_meteo},
        {"thermostat_clone", thermostat_clone},
        {"thermostat_dwell_clone", thermostat_dwell_clone},
        {"heating_clone", heating_clone},
        {"power_clone", power_clone},
        {"thermostat_rejection", thermostat_rejection},
        {"thermostat_missing_source", thermostat_missing_source},
        {"legacy_v3_storage", legacy_v3_storage},
        {"legacy_v3_backup", legacy_v3_backup},
        {"maximum_thermostats", maximum_thermostats},
        {"thermostat_modes_clone", thermostat_modes_clone},
        {"legacy_v4_storage", legacy_v4_storage},
        {"legacy_v4_backup", legacy_v4_backup},
        {"legacy_v5_storage", legacy_v5_storage},
        {"legacy_v5_backup", legacy_v5_backup},
        {"legacy_v6_storage", legacy_v6_storage},
        {"legacy_v6_backup", legacy_v6_backup},
        {"thermostat_policy_import", thermostat_policy_import},
        {"legacy_v7_storage", legacy_v7_storage},
        {"legacy_v7_backup", legacy_v7_backup},
        {"legacy_v8_storage", legacy_v8_storage},
        {"legacy_v8_missing_fram", legacy_v8_missing_fram},
        {"legacy_v8_migration_failure", legacy_v8_migration_failure},
        {"security_clone", security_clone},
        {"security_card_pulse", security_pulse_during_card_save},
        {"security_rejection", security_rejection},
        {"security_atomic_failure", security_atomic_failure},
        {"security_entry_backup", security_entry_backup},
        {"fram_export_restore", fram_export_restore},
        {"fram_restore_failure", fram_restore_failure},
        {"fram_export_fault_recovery", fram_export_fault_recovery}};
    try {
        REQUIRE(argc == 2);
        for (auto& c : cases)
            if (c.first == argv[1]) {
                c.second();
                std::cout << "PASS FCPLCn full backup " << c.first << '\n';
                return 0;
            }
        throw std::runtime_error("Unknown case");
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
