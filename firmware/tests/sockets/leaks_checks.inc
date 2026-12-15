/** @file leaks_checks.inc @brief Production leak safety loop under deterministic hardware faults.
 */
const std::string leak_one =
    R"([{"id":"water","name":"Вода","relayId":"rly-0/1","sensors":[{"id":"floor","name":"Пол","inputId":"in-0/1","contact":"no"}]}])";
const std::string leak_two =
    R"([{"id":"water","name":"Вода","relayId":"rly-0/1","sensors":[{"id":"no","name":"NO","inputId":"in-0/1","contact":"no"},{"id":"nc","name":"NC","inputId":"in-0/2","contact":"nc"}]}])";

/** @brief Supply separate dry samples; polling one cached sample is insufficient. */
void leak_settle()
{
    for (unsigned n = 0; n < 4; ++n)
        step(25'000);
}

/** @brief Read the current leak snapshot. */
Json leak_status()
{
    return module(ControllerKind::Leaks);
}

/** @brief Keep a different profile's settings away from this profile's contacts and relays. */
void leaks_board_change()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    const auto original_revision = module_revision(ControllerKind::Leaks);
    const auto original_commits = socket_test::nvs_commits();

    const auto boot = [](const char* boardId, esp_err_t expectedConfigResult) {
        board_profile_test_reset();
        REQUIRE(board_profile_activate(boardId));
        socket_controller_test_reset();
        socket_test::reboot_hardware();
        esp_err_t loaded = ESP_FAIL;
        REQUIRE(controllers_init(&loaded) == ESP_OK && loaded == expectedConfigResult);
    };
    boot(kFcplc080806BoardProfileId, ESP_ERR_INVALID_STATE);
    const auto service_state = leak_status();
    REQUIRE(!boolean(service_state.get(), "enabled"));
    REQUIRE(cJSON_GetArraySize(field(service_state.get(), "items")) == 0);
    REQUIRE(module_revision(ControllerKind::Leaks) != original_revision);
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Buffered);

    socket_test::physical_relay(0, true);
    socket_test::input(0, false);
    leak_settle();
    REQUIRE(socket_test::relay(0));
    REQUIRE(socket_test::nvs_commits() == original_commits);

    boot(kDefaultBoardProfileId, ESP_OK);
    const auto restored = leak_status();
    REQUIRE(boolean(restored.get(), "enabled"));
    REQUIRE(!boolean(item(restored.get()), "latched"));
    REQUIRE(module_revision(ControllerKind::Leaks) == original_revision);

    boot(kFcplc080806BoardProfileId, ESP_ERR_INVALID_STATE);
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    boot(kFcplc080806BoardProfileId, ESP_OK);
    REQUIRE(boolean(leak_status().get(), "enabled"));
}

/** @brief Make an explicit valve request using the current revision for opening. */
ControllerResult leak_valve(bool open, std::string& error)
{
    const auto request = open
                             ? parse("{\"id\":\"water\",\"open\":true,\"baseRevision\":"
                                     + std::to_string(module_revision(ControllerKind::Leaks)) + "}")
                             : parse(R"({"id":"water","open":false})");
    return controller_leak_set_valve(request.get(), error);
}

/** @brief Confirm explicit opening, immediate wet trip and human-only recovery. */
void leaks_trip()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    REQUIRE(socket_test::recovery_policy(0) == HardwareRelayRecovery::Controller);
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0));
    const auto commits = socket_test::nvs_commits();
    socket_test::input(0, false);
    step(1'000);
    REQUIRE(!socket_test::relay(0));
    auto s = leak_status();
    REQUIRE(boolean(item(s.get()), "latched"));
    REQUIRE(boolean(cJSON_GetArrayItem(field(item(s.get()), "sensors"), 0), "latched"));
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    socket_test::input(0, true);
    leak_settle();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(!boolean(item(leak_status().get()), "latched"));
    REQUIRE(socket_test::nvs_commits() == commits);
}

/** @brief Check NC inversion and several sensors feeding one valve. */
void leaks_nc()
{
    start();
    socket_test::input(1, false);  // Closed NC contact is dry.
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::input(1, true);
    step(1'000);
    REQUIRE(!socket_test::relay(0));
    const auto s = leak_status();
    const auto* sensors = field(item(s.get()), "sensors");
    REQUIRE(!boolean(cJSON_GetArrayItem(sensors, 0), "latched"));
    REQUIRE(boolean(cJSON_GetArrayItem(sensors, 1), "latched"));
}

/** @brief Two banks may refresh in different worker cycles and must still confirm dry. */
void leaks_staggered()
{
    start();
    socket_test::input(1, false);
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    socket_controller_test_step();
    std::string error;
    for (unsigned sample = 0; sample < 3; ++sample) {
        socket_test::advance(20'000, false);
        socket_test::input(0, true);
        socket_controller_test_step();
        if (sample < 2)
            REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
        socket_test::advance(20'000, false);
        socket_test::input(1, false);
        socket_controller_test_step();
    }
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0));
}

/** @brief Startup and input recovery require new samples and never restore open intent. */
void leaks_reboot()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_controller_test_reset();
    // Even a warm restart with cached ON must actively close it.
    REQUIRE(socket_controller_init() == ESP_OK);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::input(0, false);
    step();
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    REQUIRE(socket_controller_init() == ESP_OK);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    leak_settle();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
}

/** @brief Invalid or stale inputs, relay recovery and disabled protection remain fail-closed. */
void leaks_faults()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::input(0, true, false);
    step();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(cJSON_IsNull(
        field(cJSON_GetArrayItem(field(item(leak_status().get()), "sensors"), 0), "wet")));
    socket_test::input(0, true);
    leak_settle();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    step(350'000, false);
    REQUIRE(!socket_test::relay(0));
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::relay_valid(0, false);
    step();
    socket_test::relay_valid(0, true);
    leak_settle();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(module_update(ControllerKind::Leaks, leak_one, false) == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);
}

/** @brief Latch persistence failure holds closed, retries, and never rewrites flash. */
void leaks_storage()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    const auto commits = socket_test::nvs_commits();
    socket_test::fail_fram_commit();
    socket_test::input(0, false);
    step();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    socket_test::input(0, true);
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    step(1'000'000);
    leak_settle();
    socket_test::fail_fram_commit();
    REQUIRE(leak_valve(true, error) == ControllerResult::StorageError);
    REQUIRE(error.find("Реле клапана отключено") != std::string::npos);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    REQUIRE(socket_test::nvs_commits() == commits);
    // Recover the journal, then expire the dry observations while clearing a latch.
    step(1'000'000);
    leak_settle();
    REQUIRE(boolean(item(leak_status().get()), "available"));
    const auto confirmed = socket_test::fram_commits();
    socket_test::advance_on_commit(350'000);
    socket_test::fail_off_write();
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(error.find("Закрытие клапана не подтверждено") != std::string::npos);
    REQUIRE(socket_test::fram_commits() >= confirmed + 2);
    REQUIRE(socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    step();
    REQUIRE(!socket_test::relay(0));
}

/** @brief Claims apply across modules, and all implicit/manual generic command paths reject ON. */
void leaks_claims()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    REQUIRE(update(one) == ControllerResult::Conflict);
    const auto socket_input =
        R"([{"id":"plug","name":"Plug","relayId":"rly-0/2","inputId":"in-0/1"}])";
    REQUIRE(update(socket_input) == ControllerResult::Conflict);
    std::string error;
    REQUIRE(controllers_set_relay("rly-0/1", true, error) == ControllerResult::Conflict);
    REQUIRE(controller_set_state(ControllerKind::Leaks, "water", true, error)
            == ControllerResult::InvalidInput);
    REQUIRE(controller_set_state_until(ControllerKind::Leaks, "water", true, 10'000, error)
            == ControllerResult::InvalidInput);
    Json ack(
        controller_mqtt_command(
            ControllerKind::Leaks,
            R"({"bootId":"test-boot","sequence":1,"id":"water","value":true,"expiresAtUptimeMs":10000})",
            false,
            "test-boot",
            1000),
        cJSON_Delete);
    REQUIRE(!ack || !boolean(ack.get(), "ok"));
    REQUIRE(!socket_test::relay(0));
    auto resources = Json(controllers_status_json(), cJSON_Delete);
    bool found = false;
    const cJSON* resource;
    cJSON_ArrayForEach(resource, field(resources.get(), "resources"))
    {
        if (std::string(cJSON_GetStringValue(field(resource, "id"))) == "in-0/1") {
            REQUIRE(std::string(cJSON_GetStringValue(field(resource, "ownerController")))
                    == "leaks");
            found = true;
        }
    }
    REQUIRE(found);
}

/** @brief Dry confirmation requires distinct fresh observations, and close needs readback. */
void leaks_confirmation()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    step(25'000);
    for (unsigned n = 0; n < 5; ++n)
        step(20'000, false);
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    leak_settle();
    socket_test::advance_on_relay_write(350'000);
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(!socket_test::relay(0));
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::fail_write();
    REQUIRE(leak_valve(false, error) == ControllerResult::Unavailable);
    REQUIRE(error == "Закрытие клапана не подтверждено" && socket_test::relay(0));
    auto snapshot = leak_status();
    REQUIRE(boolean(item(snapshot.get()), "valveOpen"));
    REQUIRE(std::string(cJSON_GetStringValue(field(item(snapshot.get()), "error"))) == error);
    step();
    REQUIRE(!socket_test::relay(0));
    const auto timed_open = parse("{\"id\":\"water\",\"open\":true,\"baseRevision\":"
                                  + std::to_string(module_revision(ControllerKind::Leaks)) + "}");
    REQUIRE(controller_leak_set_valve_until(timed_open.get(), esp_timer_get_time() / 1000, error)
            == ControllerResult::Conflict);
}

/** @brief A stale opening must leave both old and newly assigned relays untouched. */
void leaks_revision()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    const auto old_revision = std::to_string(module_revision(ControllerKind::Leaks));
    auto changed = leak_one;
    changed.replace(changed.find("rly-0/1"), 7, "rly-0/2");
    REQUIRE(module_update(ControllerKind::Leaks, changed) == ControllerResult::Ok);
    leak_settle();

    std::string error;
    const auto events = socket_test::events();
    const auto stale =
        parse("{\"id\":\"water\",\"open\":true,\"baseRevision\":" + old_revision + "}");
    REQUIRE(controller_leak_set_valve(stale.get(), error) == ControllerResult::Conflict);
    REQUIRE(error.find("Настройки зоны изменились") != std::string::npos);
    REQUIRE(socket_test::events() == events && !socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok && socket_test::relay(1));
    const auto close =
        parse("{\"id\":\"water\",\"open\":false,\"baseRevision\":" + old_revision + "}");
    REQUIRE(controller_leak_set_valve(close.get(), error) == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(1));
}

/** @brief Reject ambiguous wiring, unsupported contacts and writable runtime fields. */
void leaks_validation()
{
    start();
    const auto row =
        R"({"id":"water","name":"Water","relayId":"rly-0/1","sensors":[{"id":"floor","name":"Floor","inputId":"in-0/1","contact":"no"}]})";
    auto unknown = std::string(row);
    unknown.replace(unknown.find("\"no\""), 4, "\"bad\"");
    REQUIRE(module_update(ControllerKind::Leaks, "[" + unknown + "]")
            == ControllerResult::InvalidInput);
    auto injected = parse("[" + std::string(row) + "]");
    cJSON_AddBoolToObject(cJSON_GetArrayItem(injected.get(), 0), "valveOpen", true);
    char* encoded = cJSON_PrintUnformatted(injected.get());
    REQUIRE(encoded);
    const std::string payload(encoded);
    cJSON_free(encoded);
    REQUIRE(module_update(ControllerKind::Leaks, payload) == ControllerResult::InvalidInput);
    const auto duplicated =
        R"([{"id":"water","name":"Water","relayId":"rly-0/1","sensors":[{"id":"a","name":"A","inputId":"in-0/1","contact":"no"},{"id":"b","name":"B","inputId":"in-0/1","contact":"nc"}]}])";
    REQUIRE(module_update(ControllerKind::Leaks, duplicated) == ControllerResult::InvalidInput);
    std::string rows =
        "[{\"id\":\"water\",\"name\":\"Water\",\"relayId\":\"rly-0/1\",\"sensors\":[";
    for (unsigned n = 1; n <= 16; ++n) {
        if (n > 1)
            rows += ",";
        rows += "{\"id\":\"s" + std::to_string(n) + "\",\"name\":\"Sensor\",\"inputId\":\"in-0/"
                + std::to_string(n) + "\",\"contact\":\"no\"}";
    }
    rows += "]}]";
    REQUIRE(module_update(ControllerKind::Leaks, rows) == ControllerResult::Ok);
    socket_test::input(15, false);
    step();
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    REQUIRE(socket_controller_init() == ESP_OK);
    const auto snapshot = leak_status();
    const auto* sensors = field(item(snapshot.get()), "sensors");
    REQUIRE(cJSON_GetArraySize(sensors) == 16);
    REQUIRE(boolean(cJSON_GetArrayItem(sensors, 15), "latched"));
    REQUIRE(!boolean(cJSON_GetArrayItem(sensors, 0), "latched"));
}
