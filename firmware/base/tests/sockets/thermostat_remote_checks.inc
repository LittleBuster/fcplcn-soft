constexpr std::string_view remoteThermostatId = "fcplcn-heater";
constexpr std::string_view remoteThermostatBoot = "heater-boot";

unsigned request_temperature(std::string_view reference)
{
    Json request(thermostat_temperature_request(remoteThermostatBoot, esp_timer_get_time()),
                 cJSON_Delete);
    REQUIRE(request);
    const auto* sources = field(request.get(), "sources");
    REQUIRE(cJSON_GetArraySize(sources) == 1);
    REQUIRE(reference == cJSON_GetStringValue(cJSON_GetArrayItem(sources, 0)));
    return static_cast<unsigned>(field(request.get(), "sequence")->valuedouble);
}

bool temperature_reply(unsigned sequence,
                       const std::string& source,
                       const std::string& id,
                       std::string_view temperature,
                       unsigned validity = 3000,
                       bool retained = false,
                       std::string_view boot = remoteThermostatBoot)
{
    const auto payload = "{\"bootId\":\"" + std::string(boot)
                         + "\",\"sequence\":" + std::to_string(sequence) + ",\"source\":\"" + source
                         + "\",\"sourceName\":\"Котельная\",\"id\":\"" + id
                         + "\",\"name\":\"Бак\",\"temperatureC\":" + std::string(temperature)
                         + ",\"validForMs\":" + std::to_string(validity) + "}";
    return thermostat_temperature_receive(
        payload, retained, remoteThermostatId, remoteThermostatBoot, esp_timer_get_time());
}

void thermostat_remote_grant()
{
    thermostat_start();
    const std::string source = "fcplcn-thermometer";
    const std::string id = "room";  // A local sample at the same ID is not a fallback.
    const std::string reference = source + '/' + id;
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/1", reference) + "]")
            == SocketResult::Ok);
    raw_temperature(15);
    REQUIRE(!boolean(item(module(ControllerKind::Thermostats).get()), "sensorAvailable"));
    REQUIRE(!demand() && !socket_test::relay(0));

    thermostat_temperature_connection(true);
    const auto first = request_temperature(reference);
    REQUIRE(!temperature_reply(first, source, id, "19", 3000, true));
    REQUIRE(!temperature_reply(first, source, id, "19", 3000, false, "old-boot"));
    REQUIRE(!temperature_reply(first + 1, source, id, "19"));
    REQUIRE(!temperature_reply(first, std::string(remoteThermostatId), id, "19"));
    REQUIRE(!temperature_reply(first, source, id, "126"));
    REQUIRE(!temperature_reply(first, source, id, "19", 3001));
    REQUIRE(!temperature_reply(first, source, id, "null", 3));
    socket_test::advance(150'000);
    REQUIRE(!temperature_reply(first, source, id, "19", 100));  // Stale in transit.
    REQUIRE(temperature_reply(first, source, id, "19"));
    REQUIRE(!temperature_reply(first, source, id, "null", 0));  // Duplicate cannot change a row.
    REQUIRE(!demand());
    const auto preview = module(ControllerKind::Thermostats);
    const auto* remote = cJSON_GetArrayItem(field(preview.get(), "remoteMeteo"), 0);
    REQUIRE(remote && reference == cJSON_GetStringValue(field(remote, "id")));
    REQUIRE(cJSON_GetNumberValue(field(remote, "temperatureC")) == 19);
    REQUIRE(std::string_view(cJSON_GetStringValue(field(item(preview.get()), "sensorName")))
            == "Котельная · Бак");
    Json mqtt(controller_mqtt_status_json(ControllerKind::Thermostats), cJSON_Delete);
    REQUIRE(mqtt && field(mqtt.get(), "remoteMeteo") == nullptr);

    const auto refresh_while_heating = [&] {
        for (unsigned i = 0; i < 62; ++i) {
            REQUIRE(temperature_reply(request_temperature(reference), source, id, "19"));
            step(1'000'000);
        }
        REQUIRE(demand() && socket_test::relay(0));
    };
    refresh_while_heating();
    const auto missing = request_temperature(reference);
    REQUIRE(temperature_reply(missing, source, id, "null", 0));
    REQUIRE(!temperature_reply(first, source, id, "19"));
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));  // No minimum ON hold for invalid data.
    refresh_while_heating();
    socket_test::advance(3'000'000);  // No controller step intervened during the lost grant.
    REQUIRE(temperature_reply(request_temperature(reference), source, id, "19"));
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));  // New evidence must pass startup OFF dwell.
    refresh_while_heating();
    step(3'000'000);
    REQUIRE(!demand() && !socket_test::relay(0));
    refresh_while_heating();
    const auto retired = request_temperature(reference);
    thermostat_temperature_connection(false);
    thermostat_temperature_connection(true);
    REQUIRE(!temperature_reply(retired, source, id, "19"));
    step(20'000);
    REQUIRE(!demand() && !socket_test::relay(0));
}

void thermostat_remote_storage()
{
    thermostat_start();
    const auto source = "fcplcn-" + std::string(97, 'p');
    const std::string id(32, 's');
    const auto reference = source + '/' + id;
    REQUIRE(thermostat_update("[" + thermostat_row("heat", "rly-0/1", reference) + "]")
            == SocketResult::Ok);
    REQUIRE(thermostat_config("[" + thermostat_row("heat", "rly-0/1", source + "/a/b") + "]")
            == SocketResult::InvalidInput);
    std::string error;
    SettingsSnapshot settings;
    Json backup(controllers_backup_snapshot(settings, error), cJSON_Delete);
    REQUIRE(backup && error.empty());
    REQUIRE(reference
            == cJSON_GetStringValue(field(item(field(backup.get(), "thermostats")), "meteoId")));
    SettingsBytes record;
    REQUIRE(controllers_backup_record(backup.get(), 2, 2, 2, 2, record, error));
    Json restored(controllers_backup_json(record, error), cJSON_Delete);
    REQUIRE(restored && error.empty());
    REQUIRE(reference
            == cJSON_GetStringValue(field(item(field(restored.get(), "thermostats")), "meteoId")));
    reboot();
    auto snapshot = module(ControllerKind::Thermostats);
    REQUIRE(reference == cJSON_GetStringValue(field(item(snapshot.get()), "meteoId")));
    REQUIRE(boolean(item(snapshot.get()), "enabled"));
    REQUIRE(!demand() && !socket_test::relay(0));

    raw_temperature(21.5);
    Json physical(thermostat_temperature_source("test-physical-boot"), cJSON_Delete);
    REQUIRE(physical && cJSON_GetArraySize(field(physical.get(), "items")) == 1);
    REQUIRE(cJSON_GetNumberValue(field(item(physical.get()), "temperatureC")) == 21.5);
    REQUIRE(cJSON_GetNumberValue(field(item(physical.get()), "validForMs")) == 15000);
    step(500'000);
    physical.reset(thermostat_temperature_source("test-physical-boot"));
    REQUIRE(cJSON_GetNumberValue(field(item(physical.get()), "validForMs")) == 14500);
    raw_temperature(99, false);  // Do not grant remote use of the local cached fallback.
    physical.reset(thermostat_temperature_source("test-physical-boot"));
    REQUIRE(cJSON_IsNull(field(item(physical.get()), "temperatureC")));
    REQUIRE(cJSON_GetNumberValue(field(item(physical.get()), "validForMs")) == 0);
    REQUIRE(module_update(ControllerKind::Meteo, "[" + meteo_row("room") + "]", false)
            == SocketResult::Ok);
    physical.reset(thermostat_temperature_source("test-physical-boot"));
    REQUIRE(cJSON_IsNull(field(item(physical.get()), "temperatureC")));
    REQUIRE(cJSON_GetNumberValue(field(item(physical.get()), "validForMs")) == 0);
}
