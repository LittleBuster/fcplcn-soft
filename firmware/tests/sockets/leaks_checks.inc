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

/** @brief Capture the configuration revision and closing sequence from one valve snapshot. */
Json leak_open_request()
{
    const auto status = leak_status();
    const auto* revision = field(status.get(), "revision");
    const auto* sequence = field(item(status.get()), "closeSequence");
    REQUIRE(cJSON_IsNumber(revision) && cJSON_IsNumber(sequence));
    auto request = parse(R"({"id":"water","open":true})");
    REQUIRE(cJSON_AddNumberToObject(request.get(), "baseRevision", revision->valuedouble));
    REQUIRE(cJSON_AddNumberToObject(request.get(), "closeSequence", sequence->valuedouble));
    return request;
}

/** @brief Make an explicit valve request based on the latest PLC state. */
ControllerResult leak_valve(bool open, std::string& error)
{
    const auto request = open ? leak_open_request() : parse(R"({"id":"water","open":false})");
    return controller_leak_set_valve(request.get(), error);
}

/** @brief Count distinct wet edges and reject acknowledgements predating any later close. */
void leaks_close_sequence()
{
    start();
    socket_test::input(1, false);
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    leak_settle();
    const auto sequence = [] {
        return field(leak_open_request().get(), "closeSequence")->valuedouble;
    };
    std::string error;
    const auto before_close = leak_open_request();
    REQUIRE(sequence() == 0);
    const auto legacy = leak_open_request();
    cJSON_DeleteItemFromObjectCaseSensitive(legacy.get(), "closeSequence");
    REQUIRE(controller_leak_set_valve(legacy.get(), error) == ControllerResult::Ok);
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);
    REQUIRE(sequence() == 1);
    REQUIRE(controller_leak_set_valve(before_close.get(), error) == ControllerResult::Conflict);
    REQUIRE(controller_leak_set_valve(legacy.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);
    REQUIRE(sequence() == 2);
    socket_test::input(0, false);
    socket_test::input(1, true);
    step();
    REQUIRE(sequence() == 4);
    leak_settle();
    REQUIRE(sequence() == 4);
    socket_test::input(0, true);
    socket_test::input(1, false);
    leak_settle();
    const auto acknowledgement = leak_open_request();
    socket_test::input(0, false);
    step();
    socket_test::input(0, true);
    leak_settle();
    REQUIRE(sequence() == 5);
    const auto events = socket_test::events();
    REQUIRE(controller_leak_set_valve(acknowledgement.get(), error) == ControllerResult::Conflict);
    REQUIRE(socket_test::events() == events && !socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0) && !boolean(item(leak_status().get()), "latched"));
    REQUIRE(sequence() == 5);
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    REQUIRE(sequence() == 0 && !socket_test::relay(0));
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
    // Feedback can change between the last worker sample and a manual acknowledgement.
    socket_test::physical_relay(0, true);
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(!boolean(item(leak_status().get()), "latched"));
    REQUIRE(socket_test::nvs_commits() == commits);
}

/** @brief Keep short pulses between control steps, with or without a status reader. */
void leaks_between_steps()
{
    start();
    socket_test::input(1, false);
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    const auto stale = leak_open_request();
    socket_test::input(0, false);
    const auto observed = leak_status();
    REQUIRE(boolean(cJSON_GetArrayItem(field(item(observed.get()), "sensors"), 0), "wet"));
    socket_test::input(0, true);
    step();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    leak_settle();
    REQUIRE(controller_leak_set_valve(stale.get(), error) == ControllerResult::Conflict);
    REQUIRE(field(leak_open_request().get(), "closeSequence")->valuedouble == 1);
    reboot();
    REQUIRE(boolean(item(leak_status().get()), "latched"));

    socket_controller_test_reset();
    start();
    socket_test::input(1, false);
    REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
    leak_settle();
    const auto old = leak_open_request();
    socket_test::input(1, true);
    socket_test::input(1, false);
    REQUIRE(controller_leak_set_valve(old.get(), error) != ControllerResult::Ok);
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/1:on") == events.end());
    const auto captured = leak_status();
    REQUIRE(boolean(cJSON_GetArrayItem(field(item(captured.get()), "sensors"), 1), "latched"));
    leak_settle();
    REQUIRE(controller_leak_set_valve(old.get(), error) == ControllerResult::Conflict);
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::input(2, false);
    socket_test::input(2, true);
    step();
    REQUIRE(socket_test::relay(0));

    // Keep pulses on either side of a rename, even when the input changes position.
    auto renamed = leak_two;
    renamed.replace(renamed.find("Вода"), std::string("Вода").size(), "Кран");
    const std::string reordered =
        R"([{"id":"water","name":"Кран","relayId":"rly-0/1","sensors":[{"id":"nc","name":"NC","inputId":"in-0/2","contact":"nc"},{"id":"no","name":"NO","inputId":"in-0/1","contact":"no"}]}])";
    for (bool reverse : {false, true}) {
        const auto& edit = reverse ? reordered : renamed;
        const auto checkLatch = [reverse] {
            const auto snapshot = leak_status();
            const auto* sensors = field(item(snapshot.get()), "sensors");
            REQUIRE(boolean(cJSON_GetArrayItem(sensors, reverse ? 1 : 0), "latched"));
            REQUIRE(!boolean(cJSON_GetArrayItem(sensors, reverse ? 0 : 1), "latched"));
        };
        for (bool renameFirst : {false, true}) {
            socket_controller_test_reset();
            start();
            socket_test::input(1, false);
            REQUIRE(module_update(ControllerKind::Leaks, leak_two) == ControllerResult::Ok);
            leak_settle();
            REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
            if (renameFirst)
                REQUIRE(module_update(ControllerKind::Leaks, edit) == ControllerResult::Ok);
            REQUIRE(!boolean(item(leak_status().get()), "latched"));
            const auto approval = leak_open_request();
            socket_test::input(0, false);
            if (!renameFirst) {
                const auto wet = leak_status();
                REQUIRE(boolean(cJSON_GetArrayItem(field(item(wet.get()), "sensors"), 0), "wet"));
            }
            socket_test::advance(20'000);
            socket_test::input(0, true);
            if (renameFirst)
                step();
            else
                REQUIRE(module_update(ControllerKind::Leaks, edit) == ControllerResult::Ok);
            REQUIRE(!socket_test::relay(0));
            checkLatch();
            leak_settle();
            REQUIRE(controller_leak_set_valve(approval.get(), error) == ControllerResult::Conflict);
            REQUIRE(!socket_test::relay(0));
            socket_controller_test_reset();
            socket_test::reboot_hardware();
            socket_test::input(1, false);  // Keep NC dry through reboot.
            REQUIRE(socket_controller_init() == ESP_OK);
            step();
            checkLatch();
        }
    }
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
    const auto legacy = leak_open_request();
    REQUIRE(field(legacy.get(), "closeSequence")->valuedouble == 0);
    cJSON_DeleteItemFromObjectCaseSensitive(legacy.get(), "closeSequence");
    REQUIRE(controller_leak_set_valve(legacy.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
}

/** @brief Invalid or stale inputs, relay recovery and disabled protection remain fail-closed. */
void leaks_faults()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    const auto rejected = [&](const Json& old) {
        const auto events = socket_test::events();
        REQUIRE(controller_leak_set_valve(old.get(), error) == ControllerResult::Conflict);
        REQUIRE(socket_test::events() == events && !socket_test::relay(0));
        REQUIRE(field(leak_open_request().get(), "closeSequence")->valuedouble
                == field(old.get(), "closeSequence")->valuedouble + 1);
    };
    // A prompt can outlive a whole sensor outage, even with the valve still closed.
    const auto closed = leak_open_request();
    REQUIRE(field(closed.get(), "closeSequence")->valuedouble == 0);
    socket_test::input(0, true, false);
    step();
    step();
    socket_test::input(0, true);
    leak_settle();
    rejected(closed);
    const auto opened = leak_open_request();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::input(0, true, false);
    step();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(cJSON_IsNull(
        field(cJSON_GetArrayItem(field(item(leak_status().get()), "sensors"), 0), "wet")));
    socket_test::input(0, true);
    leak_settle();
    rejected(opened);
    const auto beforeStale = leak_open_request();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    step(350'000, false);
    REQUIRE(!socket_test::relay(0));
    leak_settle();
    rejected(beforeStale);
    const auto beforeRelay = leak_open_request();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::relay_valid(0, false);
    step();
    step();
    socket_test::relay_valid(0, true);
    leak_settle();
    rejected(beforeRelay);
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
    REQUIRE(module_update(ControllerKind::Lights, light) == ControllerResult::Ok);
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    // No hardware page involved. The third pressed sample saves the light switch
    // in the same worker tick, before leak protection checks its inputs.
    socket_test::input(1, false);
    step();
    step(20'000);
    const auto beforeWrite = leak_open_request();
    socket_test::fail_fram_commit();
    REQUIRE(module_command(ControllerKind::Lights, true) == ControllerResult::StorageError);
    step(20'000);
    REQUIRE(socket_test::relay(1) && module_state(ControllerKind::Lights));
    REQUIRE(!socket_test::relay(0));
    REQUIRE(controller_leak_set_valve(beforeWrite.get(), error) == ControllerResult::Conflict);
    leak_settle();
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

/** @brief Recover a dry valve after transient journal errors without replaying an old opening. */
void leaks_storage_recheck()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    // Saving a different controller can be the first operation to detect a missing journal.
    // A cached status read must not be required for protection or recovery.
    const auto beforeSettings = leak_open_request();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    socket_test::set_fram_present(false);
    REQUIRE(module_update(ControllerKind::Lights, light) == ControllerResult::StorageError);
    step();
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::StorageError);
    socket_test::set_fram_present(true);
    step(1'100'000);
    leak_settle();
    REQUIRE(controller_leak_set_valve(beforeSettings.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(module_update(ControllerKind::Lights, light) == ControllerResult::Ok);
    const auto oldOpening = leak_open_request();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    const auto commits = socket_test::fram_commits();
    socket_test::set_fram_present(false);
    Json missing(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(missing.get(), "valid"));
    step();
    REQUIRE(!socket_test::relay(0) && !boolean(item(leak_status().get()), "latched"));
    REQUIRE(leak_valve(true, error) == ControllerResult::StorageError);
    socket_test::set_fram_present(true);
    // No further GET /hardware. Only a fresh manual request may reopen the valve.
    const auto automatic = leak_open_request();
    cJSON_AddTrueToObject(automatic.get(), "automatic");
    REQUIRE(
        controller_leak_set_valve_until(automatic.get(), esp_timer_get_time() / 1000 + 5000, error)
        != ControllerResult::Ok);
    REQUIRE(controller_leak_set_valve(oldOpening.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0) && socket_test::fram_commits() == commits);

    socket_test::fail_fram_commit();
    REQUIRE(module_command(ControllerKind::Lights, true) == ControllerResult::StorageError);
    step();
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(1));
    const auto rollback = socket_test::fram_commits();
    socket_test::advance(350'000, false);
    REQUIRE(leak_valve(true, error) != ControllerResult::Ok);
    REQUIRE(!socket_test::relay(0));
    leak_settle();
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(socket_test::fram_commits() == rollback);

    // A successful unrelated command between the failed probe and the next tick
    // must not let an older opening survive the memory outage.
    const auto beforeProbe = leak_open_request();
    socket_test::set_fram_present(false);
    Json outage(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(outage.get(), "valid"));
    socket_test::set_fram_present(true);
    REQUIRE(module_command(ControllerKind::Lights, true) == ControllerResult::Ok);
    step();
    REQUIRE(!socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(controller_leak_set_valve(beforeProbe.get(), error) == ControllerResult::Conflict);
    // A second probe can restore journal health with the valve already closed.
    // Reject the old request even before the worker advances the sequence.
    const auto beforeRecovery = leak_open_request();
    socket_test::set_fram_present(false);
    Json invalid(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(invalid.get(), "valid"));
    socket_test::set_fram_present(true);
    Json valid(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(boolean(valid.get(), "valid"));
    REQUIRE(controller_leak_set_valve(beforeRecovery.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0));
    leak_settle();
    REQUIRE(controller_leak_set_valve(beforeRecovery.get(), error) == ControllerResult::Conflict);
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok);

    // A readable record with the correct configuration key can still carry a different alarm.
    // Simulate a commit whose readback was lost before the caller published the RAM snapshot.
    {
        namespace details = fcplcn::controllers::detail;
        SettingsWriteGuard writer;
        REQUIRE(writer);
        std::lock_guard lock(details::controller_mutex);
        auto different = details::configurations;
        different[details::index(ControllerKind::Leaks)].items[0].leakSensors[0].latched = true;
        REQUIRE(details::save_states(different) == ESP_OK);
    }
    const auto divergent = socket_test::fram_commits();
    Json mismatch(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(boolean(mismatch.get(), "available") && !boolean(mismatch.get(), "valid"));
    step(1'100'000);
    REQUIRE(leak_valve(true, error) != ControllerResult::Ok);
    REQUIRE(!socket_test::relay(0) && socket_test::fram_commits() == divergent);

    socket_test::erase_fram();
    Json blank(controllers_probe_state_storage_json(), cJSON_Delete);
    REQUIRE(!boolean(blank.get(), "valid"));
    step(1'100'000);
    REQUIRE(leak_valve(true, error) != ControllerResult::Ok);
    REQUIRE(!socket_test::relay(0) && socket_test::fram_commits() == divergent);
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
    const auto beforeDelay = socket_test::events();
    socket_test::advance_on_relay_write(350'000);
    REQUIRE(leak_valve(true, error) == ControllerResult::Unavailable);
    REQUIRE(socket_test::events() == beforeDelay);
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
    const auto timed_open = leak_open_request();
    REQUIRE(field(timed_open.get(), "closeSequence")->valuedouble == 1);
    REQUIRE(controller_leak_set_valve_until(timed_open.get(), esp_timer_get_time() / 1000, error)
            == ControllerResult::Conflict);
}

/** @brief A wet edge during relay feedback must prevent even a momentary ON. */
void leaks_wet_during_feedback()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    const auto request = leak_open_request();
    socket_test::on_relay_read("rly-0/1", [] {
        socket_test::input(0, false);
    });
    std::string error;
    REQUIRE(controller_leak_set_valve(request.get(), error) == ControllerResult::Unavailable);
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/1:on") == events.end());
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
}

/** @brief A sample published while waiting for I/O counts from its observation, not lock entry. */
void leaks_input_wait()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    std::string error;
    const auto request = leak_open_request();
    REQUIRE(controller_leak_set_valve(request.get(), error) == ControllerResult::Ok);
    socket_test::sample_on_input_read(2'000, false);
    step();
    REQUIRE(!socket_test::relay(0));
    socket_test::sample_on_input_read(12'000, true);
    step();
    REQUIRE(boolean(item(leak_status().get()), "latched"));
    step(20'000);
    step(20'000);
    // The dry interval is 40 ms. The 12 ms lock wait cannot count towards the required 50 ms.
    const auto acknowledge = leak_open_request();
    REQUIRE(controller_leak_set_valve(acknowledge.get(), error) == ControllerResult::Unavailable);
    step(10'000);
    REQUIRE(controller_leak_set_valve(request.get(), error) == ControllerResult::Conflict);
    REQUIRE(controller_leak_set_valve(acknowledge.get(), error) == ControllerResult::Ok);
    REQUIRE(leak_valve(false, error) == ControllerResult::Ok);

    // Only the opening command sees this second wet sample.
    const auto reopen = leak_open_request();
    socket_test::sample_on_input_read(2'000, false);
    REQUIRE(controller_leak_set_valve(reopen.get(), error) == ControllerResult::Unavailable);
    socket_test::input(0, true);
    leak_settle();
    REQUIRE(controller_leak_set_valve(reopen.get(), error) == ControllerResult::Conflict);
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
    socket_controller_test_reset();
    socket_test::reboot_hardware();
    REQUIRE(socket_controller_init() == ESP_OK);
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
}

/** @brief Keep the wet observation even when the next relay read finds a dry floor. */
void leaks_wet_during_preflight()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    leak_settle();
    const auto request = leak_open_request();
    socket_test::on_relay_read("rly-0/1", [] {
        socket_test::on_relay_read("rly-0/1", [] {
            socket_test::input(0, false);
            socket_test::on_relay_read("rly-0/1", [] {
                socket_test::input(0, true);
            });
        });
    });
    std::string error;
    REQUIRE(controller_leak_set_valve(request.get(), error) == ControllerResult::Unavailable);
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/1:on") == events.end());
    leak_settle();
    REQUIRE(!socket_test::relay(0) && boolean(item(leak_status().get()), "latched"));
    REQUIRE(controller_leak_set_valve(request.get(), error) == ControllerResult::Conflict);
}

/** @brief Automatic opening is bounded by the oldest required input, even in another zone. */
void leaks_automatic_deadline()
{
    start();
    const auto zones =
        leak_one.substr(0, leak_one.size() - 1)
        + R"(,{"id":"other","name":"Душ","relayId":"rly-0/2","sensors":[{"id":"bath","name":"Душ","inputId":"in-0/2","contact":"no"}]}])";
    REQUIRE(module_update(ControllerKind::Leaks, zones) == ControllerResult::Ok);
    leak_settle();
    const auto request = leak_open_request();
    REQUIRE(cJSON_AddBoolToObject(request.get(), "automatic", true));
    socket_test::advance(100'000, false);
    socket_test::input(0, true);
    const auto beforeDelay = socket_test::events();
    socket_test::advance_on_relay_write(200'000);
    std::string error;
    const auto deadline = esp_timer_get_time() / 1000 + 1'000;
    REQUIRE(controller_leak_set_valve_until(request.get(), deadline, error)
            != ControllerResult::Ok);
    REQUIRE(socket_test::events() == beforeDelay && !socket_test::relay(0));
    leak_settle();
    REQUIRE(controller_leak_set_valve_until(request.get(), deadline, error)
            == ControllerResult::Ok);
    REQUIRE(socket_test::relay(0));
}

/** @brief Reject stale scene intents without restricting an emergency manual close. */
void leaks_revision()
{
    start();
    REQUIRE(module_update(ControllerKind::Leaks, leak_one) == ControllerResult::Ok);
    const auto old_revision = module_revision(ControllerKind::Leaks);
    const auto stale = leak_open_request();
    auto changed = leak_one;
    changed.replace(changed.find("rly-0/1"), 7, "rly-0/2");
    REQUIRE(module_update(ControllerKind::Leaks, changed) == ControllerResult::Ok);
    leak_settle();

    std::string error;
    const auto events = socket_test::events();
    REQUIRE(controller_leak_set_valve(stale.get(), error) == ControllerResult::Conflict);
    REQUIRE(error.find("Настройки зоны изменились") != std::string::npos);
    REQUIRE(socket_test::events() == events && !socket_test::relay(0) && !socket_test::relay(1));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok && socket_test::relay(1));
    const auto scene = parse(R"({"id":"water","open":false,"automatic":true})");
    const auto deadline = esp_timer_get_time() / 1000 + 5000;
    REQUIRE(controller_leak_set_valve_until(scene.get(), deadline, error)
            == ControllerResult::InvalidInput);
    auto* revision = cJSON_AddNumberToObject(scene.get(), "baseRevision", old_revision);
    REQUIRE(revision);
    REQUIRE(controller_leak_set_valve(scene.get(), error) == ControllerResult::InvalidInput);
    REQUIRE(controller_leak_set_valve_until(scene.get(), deadline, error)
            == ControllerResult::Conflict);
    REQUIRE(socket_test::relay(1));
    cJSON_SetNumberValue(revision, module_revision(ControllerKind::Leaks));
    REQUIRE(controller_leak_set_valve_until(scene.get(), deadline, error) == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(1));
    REQUIRE(leak_valve(true, error) == ControllerResult::Ok && socket_test::relay(1));
    const auto close = parse(
        "{\"id\":\"water\",\"open\":false,\"baseRevision\":" + std::to_string(old_revision) + "}");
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
