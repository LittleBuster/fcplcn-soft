// Checks the native standalone input controller against profile-aware I/O and durable state fakes.

std::string button_rule(const std::string& id,
                        unsigned input,
                        const std::string& kind,
                        const std::string& target,
                        const std::string& device = "")
{
    return "{\"id\":\"" + id + "\",\"name\":\"" + id + "\",\"inputId\":\"in-0/"
           + std::to_string(input) + "\",\"targetDeviceId\":\"" + device + "\",\"targetKind\":\""
           + kind + "\",\"targetItemId\":\"" + target + "\"}";
}

void release_standalone_button(unsigned input)
{
    socket_test::input(input - 1, true);
    for (unsigned i = 0; i < 4; ++i)
        step();
}

void press_standalone_button(unsigned input, unsigned samples = 3)
{
    socket_test::input(input - 1, false);
    for (unsigned i = 0; i < samples; ++i)
        step(20'000);
}

void standalone_buttons_local()
{
    thermostat_start();
    configure();
    REQUIRE(module_update(ControllerKind::Lights,
                          R"([{"id":"lamp","name":"Лампа","relayId":"rly-0/2","inputId":""}])")
            == SocketResult::Ok);
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/3") + "]") == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Tanks,
                          R"([{"id":"tank","name":"Бак","valveRelayId":"","pumpRelayId":"",)"
                          R"("levelInputs":["in-0/1"],"fillLevel":1}])")
            == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Irrigation,
                          R"([{"id":"water","name":"Полив","relayId":"rly-0/4",)"
                          R"("days":[1],"startTime":"04:30","durationMinutes":1}])")
            == SocketResult::Ok);
    const auto local = "[" + button_rule("power", 2, "sockets", "socket-1") + ","
                       + button_rule("light", 3, "lights", "lamp") + ","
                       + button_rule("thermal", 4, "thermostats", "heat") + ","
                       + button_rule("tank", 5, "tanks", "tank") + ","
                       + button_rule("irrigation", 6, "irrigation", "water") + "]";
    REQUIRE(module_update(ControllerKind::Buttons,
                          "[" + button_rule("claimed", 1, "lights", "lamp") + "]")
            == SocketResult::Conflict);
    REQUIRE(module_update(ControllerKind::Buttons, local) == SocketResult::Ok);
    const auto buttons = module(ControllerKind::Buttons);
    REQUIRE(cJSON_GetArraySize(field(buttons.get(), "targets")) == 5);
    REQUIRE(cJSON_GetArraySize(field(field(buttons.get(), "ports"), "inputs")) == 16);
    REQUIRE(
        module_update(ControllerKind::Lights,
                      R"([{"id":"lamp","name":"Лампа","relayId":"rly-0/2","inputId":"in-0/2"}])")
        == SocketResult::Conflict);

    // First contact held while the worker establishes its baseline is not a command.
    press_standalone_button(2, 6);
    REQUIRE(!state());
    for (unsigned i = 2; i <= 6; ++i)
        release_standalone_button(i);
    const auto flashWrites = socket_test::nvs_commits();
    press_standalone_button(2, 2);
    REQUIRE(!state());
    step(20'000);
    REQUIRE(state() && socket_test::relay(0));
    press_standalone_button(2, 20);
    REQUIRE(state());
    for (unsigned i = 3; i <= 6; ++i)
        press_standalone_button(i);
    REQUIRE(module_state(ControllerKind::Lights) && socket_test::relay(1));
    for (const auto kind :
         {ControllerKind::Thermostats, ControllerKind::Tanks, ControllerKind::Irrigation})
        REQUIRE(boolean(item(module(kind).get()), "enabled"));
    REQUIRE(!controller_buttons_take_press("boot-local"));
    REQUIRE(socket_test::nvs_commits() == flashWrites);

    reboot();
    REQUIRE(cJSON_GetArraySize(field(module(ControllerKind::Buttons).get(), "items")) == 5);
    REQUIRE(state() && module_state(ControllerKind::Lights));
    for (const auto kind :
         {ControllerKind::Thermostats, ControllerKind::Tanks, ControllerKind::Irrigation})
        REQUIRE(boolean(item(module(kind).get()), "enabled"));
    for (unsigned i = 2; i <= 6; ++i) {
        release_standalone_button(i);
        press_standalone_button(i);
    }
    REQUIRE(!state() && !module_state(ControllerKind::Lights) && !socket_test::relay(0)
            && !socket_test::relay(1));
    for (const auto kind :
         {ControllerKind::Thermostats, ControllerKind::Tanks, ControllerKind::Irrigation})
        REQUIRE(!boolean(item(module(kind).get()), "enabled"));
}

void standalone_buttons_remote()
{
    start();
    configure();
    REQUIRE(module_update(ControllerKind::Buttons,
                          "[" + button_rule("remote", 1, "lights", "lobby", "fcplcn-other") + "]")
            == SocketResult::Ok);
    release_standalone_button(1);
    press_standalone_button(1);
    REQUIRE(!controller_buttons_take_press("boot-one"));
    controller_buttons_mqtt_connection(true);
    REQUIRE(!controller_buttons_take_press("boot-one"));
    const std::string catalogue =
        R"({"bootId":"boot-one","sequence":4,"targets":[{"deviceId":"fcplcn-other","name":"Другой",)"
        R"("kind":"lights","itemId":"lobby","itemName":"Холл"}]})";
    REQUIRE(!controller_buttons_receive_catalogue(catalogue, true, "boot-one", 4));
    REQUIRE(!controller_buttons_receive_catalogue(catalogue, false, "boot-two", 4));
    REQUIRE(!controller_buttons_receive_catalogue(catalogue, false, "boot-one", 5));
    REQUIRE(!controller_buttons_receive_catalogue(catalogue + "x", false, "boot-one", 4));
    auto truncatedTarget = catalogue;
    truncatedTarget.replace(catalogue.find("lobby"), 5, R"(lobby\u0000discard)");
    REQUIRE(!controller_buttons_receive_catalogue(truncatedTarget, false, "boot-one", 4));
    REQUIRE(controller_buttons_receive_catalogue(catalogue, false, "boot-one", 4));
    REQUIRE(!controller_buttons_receive_catalogue(catalogue, false, "boot-one", 4));
    REQUIRE(cJSON_GetArraySize(field(module(ControllerKind::Buttons).get(), "targets")) == 2);
    Json bundle(controllers_status_json(), cJSON_Delete);
    REQUIRE(field(field(bundle.get(), "buttons"), "targets") == nullptr);

    release_standalone_button(1);
    press_standalone_button(1);
    Json event(controller_buttons_take_press("boot-one"), cJSON_Delete);
    REQUIRE(event && field(event.get(), "sequence")->valueint == 1);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(event.get(), "targetKind"))) == "lights");
    REQUIRE(std::string_view(cJSON_GetStringValue(field(event.get(), "targetDeviceId")))
            == "fcplcn-other");
    REQUIRE(!controller_buttons_take_press("boot-one"));
    release_standalone_button(1);
    press_standalone_button(1);
    controller_buttons_mqtt_connection(false);
    controller_buttons_mqtt_connection(true);
    REQUIRE(!controller_buttons_take_press("boot-one"));
    REQUIRE(cJSON_GetArraySize(field(module(ControllerKind::Buttons).get(), "targets")) == 1);
    release_standalone_button(1);
    press_standalone_button(1);
    step(1'000'000);
    REQUIRE(!controller_buttons_take_press("boot-one"));

    std::string error;
    const auto deadline = esp_timer_get_time() / 1000 + 1000;
    REQUIRE(controller_button_set_target_until(
                ControllerKind::Sockets, "socket-1", true, false, deadline, error)
            == SocketResult::Conflict);
    REQUIRE(controller_button_set_target_until(
                ControllerKind::Sockets, "socket-1", false, true, deadline, error)
            == SocketResult::Ok);
    REQUIRE(state() && socket_test::relay(0));
    REQUIRE(controller_button_set_target_until(
                ControllerKind::Sockets, "socket-1", false, true, deadline, error)
            == SocketResult::Conflict);
    REQUIRE(state());
    step(1'000'000);
    REQUIRE(controller_button_set_target_until(
                ControllerKind::Sockets, "socket-1", true, false, deadline, error)
            == SocketResult::Conflict);
    REQUIRE(state());
}

void standalone_buttons_mqtt_cas()
{
    start();
    configure();
    socket_mqtt_test_reset();
    const auto guarded = [](unsigned sequence, bool on, std::string_view expected) {
        auto payload = mqtt_payload(sequence, on);
        payload.pop_back();
        payload += ",\"expected\":";
        payload += expected;
        payload += '}';
        return payload;
    };
    auto ack = mqtt(guarded(1, true, R"("false")"));
    REQUIRE(!boolean(ack.get(), "ok") && !state() && socket_mqtt_sequence() == 0);

    const auto first = guarded(1, true, "false");
    ack = mqtt(first);
    REQUIRE(boolean(ack.get(), "ok") && state());
    REQUIRE(command(false) == SocketResult::Ok);
    ack = mqtt(first);
    REQUIRE(boolean(ack.get(), "ok") && boolean(ack.get(), "duplicate") && !state());
    ack = mqtt(guarded(1, true, "true"));
    REQUIRE(!boolean(ack.get(), "ok") && !state());
    REQUIRE(std::string_view(cJSON_GetStringValue(field(ack.get(), "error")))
            == "sequence_conflict");

    REQUIRE(command(true) == SocketResult::Ok);
    const auto conflicted = guarded(2, true, "false");
    ack = mqtt(conflicted);
    REQUIRE(!boolean(ack.get(), "ok") && state());
    REQUIRE(command(false) == SocketResult::Ok);
    ack = mqtt(conflicted);
    REQUIRE(!boolean(ack.get(), "ok") && boolean(ack.get(), "duplicate") && !state());
}
