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

void standalone_buttons_rs485()
{
    start();
    const auto kind = ControllerKind::Buttons;
    const auto rows = R"([
        {"id":"on","name":"On","inputId":"in-0/1","rs485":{"address":7,"channel":1,"action":"on"}},
        {"id":"off","name":"Off","inputId":"in-0/2","rs485":{"address":8,"channel":32,"action":"off"}},
        {"id":"toggle","name":"Toggle","inputId":"in-0/3","rs485":{"address":9,"channel":3,"action":"toggle"}}
    ])";
    REQUIRE(module_update(kind, rows) == SocketResult::Ok);
    REQUIRE(boolean(field(module(kind).get(), "ports"), "rs485Client"));
    for (unsigned input = 1; input <= 3; ++input)
        release_standalone_button(input);
    press_standalone_button(1, 2);
    REQUIRE(!modbus_meteo_fake::last_control());
    step(20'000);
    const auto on = modbus_meteo_fake::last_control();
    REQUIRE(on && on->address == 7 && on->channel == 1 && on->action == ModbusMeteoControlAction::On
            && modbus_meteo_control_current(on->ticket));
    REQUIRE(boolean(item(module(kind).get()), "rs485Pending"));
    REQUIRE(!controller_buttons_take_press("boot-rs485"));
    press_standalone_button(1, 20);
    REQUIRE(modbus_meteo_fake::last_control()->ticket == on->ticket);
    modbus_meteo_control_completed(on->ticket, "Нет подтверждения RS-485");
    const auto result = module(kind);
    REQUIRE(!boolean(item(result.get()), "rs485Pending"));
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(result.get()), "error")))
            == "Нет подтверждения RS-485");

    press_standalone_button(2);
    const auto off = modbus_meteo_fake::last_control();
    REQUIRE(off && off->address == 8 && off->channel == 32
            && off->action == ModbusMeteoControlAction::Off);
    modbus_meteo_control_completed(off->ticket, "");
    press_standalone_button(3);
    const auto toggle = modbus_meteo_fake::last_control();
    REQUIRE(toggle && toggle->address == 9 && toggle->channel == 3
            && toggle->action == ModbusMeteoControlAction::Toggle
            && modbus_meteo_control_current(toggle->ticket));
    REQUIRE(module_update(kind, rows, false) == SocketResult::Ok);
    REQUIRE(!modbus_meteo_control_current(toggle->ticket));
    modbus_meteo_control_completed(toggle->ticket, "Старый результат");
    REQUIRE(!boolean(item(module(kind).get(), 2), "rs485Pending"));
    REQUIRE(module_update(kind, rows, true) == SocketResult::Ok);
    REQUIRE(!modbus_meteo_control_current(toggle->ticket));
    reboot(true);
    REQUIRE(!modbus_meteo_control_current(toggle->ticket));
    REQUIRE(boolean(field(module(kind).get(), "ports"), "rs485Control"));
}

void modbus_control_no_port()
{
    start(kFcplc080806BoardProfileId);
    const auto kind = ControllerKind::Buttons;
    REQUIRE(module_update(kind,
                          R"([{"id":"on","name":"On","inputId":"in-0/1",)"
                          R"("rs485":{"address":7,"channel":1,"action":"on"}}])")
            == SocketResult::InvalidInput);
    REQUIRE(!field(field(module(kind).get(), "ports"), "rs485Control"));
}

void modbus_coil_server()
{
    thermostat_start();
    configure();
    const auto lamps = R"([{"id":"lamp","name":"Lamp","relayId":"rly-0/2","inputId":""}])";
    REQUIRE(module_update(ControllerKind::Lights, lamps) == SocketResult::Ok);
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/3") + "]") == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Tanks,
                          R"([{"id":"tank","name":"Tank","valveRelayId":"","pumpRelayId":"",)"
                          R"("levelInputs":["in-0/1"],"fillLevel":1}])")
            == SocketResult::Ok);
    REQUIRE(module_update(ControllerKind::Irrigation,
                          R"([{"id":"water","name":"Water","relayId":"rly-0/4",)"
                          R"("days":[1],"startTime":"04:30","durationMinutes":1}])")
            == SocketResult::Ok);
    const auto server_update =
        [&](const std::string& controls, bool enabled = true, unsigned baud = 9600) {
            std::string error;
            const auto request =
                parse("{\"baseRevision\":" + std::to_string(module_revision(ControllerKind::Meteo))
                      + ",\"enabled\":true,\"items\":[" + meteo_row("room")
                      + "],\"rs485\":{\"baudRate\":" + std::to_string(baud)
                      + ",\"parity\":\"even\",\"stopBits\":1},\"rs485Server\":{\"enabled\":"
                      + (enabled ? "true" : "false")
                      + ",\"address\":7,\"channels\":[],\"controls\":" + controls + "}}");
            return controller_update(ControllerKind::Meteo, request.get(), error);
        };
    REQUIRE(server_update(R"([{"channel":1,"controller":"lights","itemId":"lamp"},)"
                          R"({"channel":1,"controller":"sockets","itemId":"socket-1"}])")
            == SocketResult::InvalidInput);
    REQUIRE(server_update(R"([{"channel":1,"controller":"leaks","itemId":"zone"}])")
            == SocketResult::InvalidInput);
    const std::string controls = R"([
        {"channel":1,"controller":"lights","itemId":"lamp"},
        {"channel":2,"controller":"sockets","itemId":"socket-1"},
        {"channel":3,"controller":"thermostats","itemId":"heat"},
        {"channel":4,"controller":"tanks","itemId":"tank"},
        {"channel":5,"controller":"irrigation","itemId":"water"}
    ])";
    REQUIRE(server_update(controls) == SocketResult::Ok);
    const auto server = modbus_meteo_fake::server();
    const auto generation = modbus_meteo_fake::generation();
    REQUIRE(server.enabled && server.controls.size() == 5);
    REQUIRE(!boolean(field(module(ControllerKind::Buttons).get(), "ports"), "rs485Client"));
    step();
    REQUIRE(server_update(controls, true, 19200) == SocketResult::Ok);
    REQUIRE(modbus_meteo_fake::server() == server);
    REQUIRE(modbus_meteo_server_write_coil(server, 0, true, 0, generation) == 0xff);
    REQUIRE(!socket_test::relay(1));
    const auto write_coil = [&](std::uint16_t offset, bool value, std::int64_t deadline = 0) {
        return modbus_meteo_server_write_coil(
            server, offset, value, deadline, modbus_meteo_fake::generation());
    };
    std::uint8_t packed = 0xff;
    REQUIRE(modbus_meteo_server_read_coils(server, 0, &packed, 5) == 0 && packed == 0);
    REQUIRE(modbus_meteo_server_read_coils(server, 5, &packed, 1) == 2);
    REQUIRE(write_coil(5, true) == 2);
    REQUIRE(write_coil(0, true, esp_timer_get_time() - 1) == 0xff);
    socket_test::fail_fram_commit();
    REQUIRE(write_coil(0, true) == 4);
    REQUIRE(!module_state(ControllerKind::Lights) && !socket_test::relay(1));
    for (std::uint16_t offset = 0; offset < 5; ++offset)
        REQUIRE(write_coil(offset, true) == 0);
    REQUIRE(socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(3));
    REQUIRE(modbus_meteo_server_read_coils(server, 0, &packed, 5) == 0 && packed == 0x1f);
    reboot();
    REQUIRE(modbus_meteo_fake::server() == server);
    REQUIRE(modbus_meteo_server_read_coils(server, 0, &packed, 5) == 0 && packed == 0x1f);
    REQUIRE(module_update(ControllerKind::Lights, lamps, false) == SocketResult::Ok);
    REQUIRE(write_coil(0, true) == 4 && !socket_test::relay(1));
    REQUIRE(module_update(ControllerKind::Lights, "[]") == SocketResult::Ok);
    REQUIRE(write_coil(0, true) == 2);
    REQUIRE(server_update(controls, false) == SocketResult::Ok);
    REQUIRE(write_coil(1, false) == 0xff && socket_test::relay(0));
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
