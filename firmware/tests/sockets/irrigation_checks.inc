/** Native weekly rule and tank-interlock checks using a deterministic wall and monotonic clock. */
const auto irrigation = ControllerKind::Irrigation;
const std::string morning =
    R"({"id":"morning","name":"Грядки","relayId":"rly-0/3","tankId":"tank","days":[1,3],"startTime":"07:00","durationMinutes":2})";
const std::string overlap =
    R"({"id":"second","name":"Второе правило","relayId":"rly-0/3","tankId":"tank","days":[1],"startTime":"07:01","durationMinutes":2})";
const std::string unboundMorning =
    R"({"id":"morning","name":"Газон","relayId":"rly-0/3","days":[1,3],"startTime":"07:00","durationMinutes":2})";
const std::string unboundOverlap =
    R"({"id":"second","name":"Второе правило","relayId":"rly-0/3","tankId":"","days":[1],"startTime":"07:01","durationMinutes":2})";
constexpr std::int64_t mondayStart = 1704092400;  // Monday 2024-01-01 07:00 UTC

void setup_irrigation(const char* profile = kDefaultBoardProfileId)
{
    setenv("TZ", "UTC0", 1);
    tzset();
    controller_irrigation_test_clock(mondayStart - 1);
    start(profile);
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    socket_test::input(0, board_profile_active().inputs[0].activeHigh);
    socket_test::input(1, !board_profile_active().inputs[1].activeHigh);
    tank_enable();
    tank_percent(50);
    REQUIRE(module_update(irrigation, "[" + morning + "," + overlap + "]") == ControllerResult::Ok);
    REQUIRE(!boolean(item(module(irrigation).get()), "enabled"));
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("morning", true, error) == ControllerResult::Ok);
    REQUIRE(controller_irrigation_set_enabled("second", true, error) == ControllerResult::Ok);
    step();
}

void irrigation_run()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    REQUIRE(boolean(item(module(irrigation).get()), "actual"));
    REQUIRE(!boolean(item(module(irrigation).get(), 1), "actual"));
    controller_irrigation_test_clock(mondayStart + 60);
    step(60'000'000);
    REQUIRE(boolean(item(module(irrigation).get(), 1), "actual"));
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("morning", false, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(2));  // Later rule still has its own running demand.
    step(119'000'000);
    REQUIRE(socket_test::relay(2));
    step(1'000'001);
    REQUIRE(!socket_test::relay(2));
    step();
    REQUIRE(!socket_test::relay(2));
}

void irrigation_water()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    socket_test::input(0, true);
    step();
    REQUIRE(!socket_test::relay(2));
    socket_test::input(0, false);
    tank_settle();
    REQUIRE(
        !socket_test::relay(2));  // Wet again in same minute does not resume the interrupted cycle.
    controller_irrigation_test_clock(mondayStart + 60);
    step();
    REQUIRE(socket_test::relay(2));
    step(400'000, false);
    REQUIRE(!socket_test::relay(2));  // Input data stale.
    reboot();
    REQUIRE(boolean(item(module(irrigation).get(), 1), "enabled"));
    REQUIRE(!socket_test::relay(2));  // No recovery of derived valve ON.
}

/** @brief A tank emptying between the tank tick and valve write cancels this watering cycle. */
void irrigation_dry_before_open()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    socket_test::on_relay_read("rly-0/3", [] {
        socket_test::input(0, !board_profile_active().inputs[0].activeHigh);
    });
    step();
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(2));
    socket_test::input(0, board_profile_active().inputs[0].activeHigh);
    tank_settle();
    REQUIRE(!socket_test::relay(2));
}

/** @brief Two verified changes on the bottom contact between controller observations. */
void tank_water_interruption()
{
    const bool wet = board_profile_active().inputs[0].activeHigh;
    socket_test::input(0, !wet);
    socket_test::advance(20'000);
    socket_test::input(0, wet);
}

/** @brief A returned wet contact cannot authorize an ON using the earlier tank sample. */
void irrigation_bounce_before_open()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    socket_test::on_relay_read("rly-0/3", tank_water_interruption);
    step();
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(0));
    REQUIRE(!boolean(item(module(ControllerKind::Tanks).get()), "available"));
    tank_settle();
    REQUIRE(socket_test::relay(0) && !socket_test::relay(2));
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());
}

/** @brief Report a known loss of water even before the next controller tick. */
void irrigation_peer_source_read()
{
    setup_irrigation();
    socket_test::input(0, !board_profile_active().inputs[0].activeHigh);
    Json report(irrigation_water_source("boot"), cJSON_Delete);
    REQUIRE(!cJSON_IsTrue(field(item(report.get()), "water")));
}

/** @brief Two wet reports must distinguish a bottom interruption from an upper-level change. */
void irrigation_peer_source_continuity()
{
    setup_irrigation();
    const auto since = [] {
        Json report(irrigation_water_source("boot"), cJSON_Delete);
        const auto* row = item(report.get());
        REQUIRE(boolean(row, "water"));
        const auto* stamp = field(row, "waterSinceMs");
        REQUIRE(cJSON_IsNumber(stamp) && stamp->valuedouble >= 0);
        REQUIRE(stamp->valuedouble <= field(report.get(), "uptimeMs")->valuedouble);
        return stamp->valuedouble;
    };
    const auto start = since();
    socket_test::input(1, board_profile_active().inputs[1].activeHigh);
    tank_settle();
    REQUIRE(since() == start);
    socket_test::input(1, !board_profile_active().inputs[1].activeHigh);
    tank_water_interruption();
    step(25'000);
    tank_settle();
    REQUIRE(since() > start);
}

/** @brief A dry observation interrupts both pending and active local watering. */
void irrigation_between_steps()
{
    setup_irrigation("fcplc-080806-3v1");
    using fcplcn::controllers::detail::controller_save_active;
    controller_save_active = true;
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(!socket_test::relay(2));
    tank_water_interruption();
    controller_save_active = false;
    step(25'000);
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(0));
    tank_settle();
    REQUIRE(socket_test::relay(0) && !socket_test::relay(2));
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());

    // The following rule starts normally. Filling is independent of the bottom contact.
    controller_irrigation_test_clock(mondayStart + 60);
    step();
    REQUIRE(socket_test::relay(2));
    tank_water_interruption();
    step(25'000);
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(0) && socket_test::relay(1));
    REQUIRE(!boolean(item(module(irrigation).get(), 1), "actual"));
    REQUIRE(!boolean(item(module(irrigation).get(), 1), "waterAvailable"));
    tank_settle();
    REQUIRE(socket_test::relay(0) && !socket_test::relay(2));
    const auto history = socket_test::events();
    REQUIRE(std::count(history.begin(), history.end(), "relay:rly-0/3:on") == 1);
}

/** @brief Change one contact between the tank tick and a second valve's physical start. */
void irrigation_peer_start(void (*change)())
{
    setup_irrigation();
    auto other = overlap;
    other.replace(other.find("rly-0/3"), 7, "rly-0/4");
    REQUIRE(module_update(irrigation, "[" + morning + "," + other + "]") == ControllerResult::Ok);
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("second", true, error) == ControllerResult::Ok);
    step();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2) && !socket_test::relay(3));
    controller_irrigation_test_clock(mondayStart + 60);
    socket_test::on_relay_read("rly-0/4", change);
    step();
}

/** @brief Water reaching the top leaves the confirmed bottom and both schedules valid. */
void irrigation_peer_upper_level()
{
    irrigation_peer_start([] {
        socket_test::input(1, board_profile_active().inputs[1].activeHigh);
    });
    REQUIRE(socket_test::relay(2) && socket_test::relay(3));
    tank_settle();
    tank_percent(100);
    REQUIRE(socket_test::relay(2) && socket_test::relay(3));
    const auto events = socket_test::events();
    const auto first = std::find(events.begin(), events.end(), "relay:rly-0/3:on");
    REQUIRE(first != events.end());
    REQUIRE(std::find(first, events.end(), "relay:rly-0/3:off") == events.end());
}

/** @brief A failed water recheck on one valve also revokes the active run on its peer. */
void irrigation_peer_interruption()
{
    irrigation_peer_start(tank_water_interruption);
    REQUIRE(!socket_test::relay(2) && !socket_test::relay(3));
    const auto status = module(irrigation);
    for (unsigned i = 0; i < 2; ++i) {
        REQUIRE(!boolean(item(status.get(), i), "actual"));
        REQUIRE(cJSON_IsNull(field(item(status.get(), i), "waterAvailable")));
    }
    tank_settle();
    const auto events = socket_test::events();
    REQUIRE(std::count(events.begin(), events.end(), "relay:rly-0/3:on") == 1);
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/4:on") == events.end());
}

/** @brief Change a contact at the last guarded read, after scheduling and valve aggregation.
 * @tparam Bottom Bounce the bottom contact instead of filling the top level.
 */
template <bool Bottom> void irrigation_peer_guard()
{
    irrigation_peer_start([] {
        socket_test::on_relay_read("rly-0/4", [] {
            socket_test::on_relay_read("rly-0/4", [] {
                if constexpr (Bottom)
                    tank_water_interruption();
                else
                    socket_test::input(1, board_profile_active().inputs[1].activeHigh);
            });
        });
    });
    REQUIRE(socket_test::relay(2) == !Bottom);
    REQUIRE(socket_test::relay(3) == !Bottom);
    tank_settle();
    tank_percent(Bottom ? 50 : 100);
    const auto history = socket_test::events();
    REQUIRE(std::count(history.begin(), history.end(), "relay:rly-0/4:on") == (Bottom ? 0 : 1));
    REQUIRE(socket_test::relay(2) == !Bottom && socket_test::relay(3) == !Bottom);
}

/** @brief A failed write to one valve does not mean the tank or its peer lost water. */
void irrigation_peer_write_failure()
{
    irrigation_peer_start(socket_test::fail_write);
    REQUIRE(socket_test::relay(0) && socket_test::relay(2) && !socket_test::relay(3));
    tank_settle();
    const auto status = module(irrigation);
    REQUIRE(boolean(item(status.get()), "actual"));
    REQUIRE(boolean(item(status.get()), "waterAvailable"));
    REQUIRE(!boolean(item(status.get(), 1), "actual"));
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/4:on") == events.end());
}

/** @brief A dry minute edge observed during a settings write consumes the day's opportunity. */
void irrigation_during_save()
{
    setup_irrigation("fcplc-080806-3v1");
    const bool wet = board_profile_active().inputs[0].activeHigh;
    REQUIRE(boolean(item(module(irrigation).get()), "waterAvailable"));

    // Model the worker ticks while the settings writer has released the controller lock.
    using fcplcn::controllers::detail::controller_save_active;
    controller_save_active = true;
    controller_irrigation_test_clock(mondayStart);
    socket_test::input(0, !wet);
    tank_settle();
    REQUIRE(!boolean(item(module(irrigation).get()), "waterAvailable"));
    REQUIRE(!socket_test::relay(0) && !socket_test::relay(2));
    socket_test::input(0, wet);
    tank_settle();
    REQUIRE(boolean(item(module(irrigation).get()), "waterAvailable"));
    controller_save_active = false;

    controller_irrigation_test_clock(mondayStart + 1);
    step();
    REQUIRE(!socket_test::relay(2));
    controller_irrigation_test_clock(mondayStart - 1);
    step();
    controller_irrigation_test_clock(mondayStart);
    step();
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());

    // The independent rule can still start inside its window if water stayed available.
    controller_save_active = true;
    controller_irrigation_test_clock(mondayStart + 60);
    step();
    REQUIRE(!socket_test::relay(2));
    controller_save_active = false;
    controller_irrigation_test_clock(mondayStart + 62);
    step();
    REQUIRE(socket_test::relay(2));
    controller_save_active = true;
    step();
    REQUIRE(socket_test::relay(2));
    socket_test::input(0, !wet);
    step();
    REQUIRE(!socket_test::relay(2));
    controller_save_active = false;

    // A long save misses Wednesday's window, including after a wall-clock correction.
    const auto wednesday = mondayStart + 2 * 86'400;
    controller_irrigation_test_clock(wednesday - 1);
    socket_test::input(0, wet);
    tank_settle();
    controller_save_active = true;
    controller_irrigation_test_clock(wednesday);
    step();
    controller_save_active = false;
    controller_irrigation_test_clock(wednesday + 3);
    step();
    REQUIRE(!socket_test::relay(2));
    controller_irrigation_test_clock(wednesday - 1);
    step();
    controller_irrigation_test_clock(wednesday);
    step();
    REQUIRE(!socket_test::relay(2));
}

void irrigation_validation()
{
    setup_irrigation();
    REQUIRE(module_update(ControllerKind::Tanks, "[]") == ControllerResult::Conflict);
    for (const auto& replacement : {std::pair{"tankId\":\"tank", "tankId\":\"missing"},
                                    {"rly-0/3", "rly-0/1"},
                                    {"durationMinutes\":2", "durationMinutes\":0"},
                                    {"durationMinutes\":2", "durationMinutes\":1441"},
                                    {"07:00", "24:00"},
                                    {"[1,3]", "[1,1]"}}) {
        auto invalid = morning;
        invalid.replace(
            invalid.find(replacement.first), std::strlen(replacement.first), replacement.second);
        REQUIRE(module_update(irrigation, "[" + invalid + "]") != ControllerResult::Ok);
    }
    std::string error;
    REQUIRE(controllers_set_relay("rly-0/3", true, error) == ControllerResult::Conflict);
    controller_irrigation_test_clock(mondayStart + 15);
    step();
    REQUIRE(!socket_test::relay(2));  // Missed minute edge: no catch-up.
    controller_irrigation_test_clock(mondayStart + 86400 - 1);
    step();
    controller_irrigation_test_clock(mondayStart + 86400);
    step();
    REQUIRE(!socket_test::relay(2));  // Tuesday is not selected.
}

void irrigation_eeprom()
{
    setup_irrigation("fcplc-080806-3v1");
    reboot();
    const auto rule = module(irrigation);
    REQUIRE(boolean(item(rule.get()), "enabled"));
    REQUIRE(std::string(cJSON_GetStringValue(field(item(rule.get()), "startTime"))) == "07:00");
    REQUIRE(!socket_test::relay(2));
}

void irrigation_clock()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    controller_irrigation_test_clock(mondayStart + 86'400);
    step(60'000'000);
    REQUIRE(socket_test::relay(2));  // Wall-time corrections cannot shorten a running timer.
    controller_irrigation_test_clock(mondayStart - 1);
    step(59'000'000);
    REQUIRE(socket_test::relay(2));
    controller_irrigation_test_clock(mondayStart);
    step(1'000'001);
    REQUIRE(!socket_test::relay(2));  // Repeating the minute does not extend the run.
    controller_irrigation_test_clock(mondayStart + 60);
    step();
    REQUIRE(socket_test::relay(2));  // Independent second schedule.
    controller_irrigation_test_clock(0);
    step();
    REQUIRE(!socket_test::relay(2));
}

/** @brief A corrected clock may cross earlier fresh edges without replaying consumed dates. */
void irrigation_clock_rollback()
{
    setup_irrigation();
    const auto at = [](int day, int offset, std::int64_t elapsed = 100'000) {
        controller_irrigation_test_clock(mondayStart + day * 86'400 + offset);
        step(elapsed);
    };
    at(7, -1);
    at(7, 0);  // Jan 8, before the clock was corrected.
    REQUIRE(socket_test::relay(2));
    at(7, 121, 121'000'000);
    REQUIRE(!socket_test::relay(2));
    at(0, 0);  // Landing directly on Jan 1 at 07:00 is not a minute edge.
    REQUIRE(!socket_test::relay(2));
    at(1, 0);
    at(2, -1);
    at(2, 0);  // Jan 3 is the next scheduled day.
    REQUIRE(socket_test::relay(2));
    at(2, 121, 121'000'000);
    REQUIRE(!socket_test::relay(2));
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("morning", false, error) == ControllerResult::Ok);
    REQUIRE(controller_irrigation_set_enabled("morning", true, error) == ControllerResult::Ok);
    for (int day : {2, 7}) {
        at(day, -1);
        at(day, 0);
        REQUIRE(!socket_test::relay(2));
    }
    at(9, -1);
    at(9, 0);
    REQUIRE(socket_test::relay(2));
    at(9, 121, 121'000'000);
    // Keep the morning rule, remove the overlapping rule and cross a year boundary.
    REQUIRE(module_update(irrigation, "[" + morning + "]") == ControllerResult::Ok);
    for (int day : {366, 0}) {  // Jan 1 of 2025 and 2024 are both scheduled days.
        at(day, -1);
        at(day, 0);
        REQUIRE(socket_test::relay(2));
        at(day, 121, 121'000'000);
        REQUIRE(!socket_test::relay(2));
    }
    for (int day : {2, 7, 9, 366}) {
        at(day, -1);
        at(day, 0);
        REQUIRE(!socket_test::relay(2));
    }
}

void irrigation_tank_off()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    std::string error;
    REQUIRE(controller_tank_set_enabled("tank", false, error) == ControllerResult::Ok);
    step();
    REQUIRE(!socket_test::relay(2));
    REQUIRE(cJSON_IsNull(field(item(module(irrigation).get()), "waterAvailable")));
    tank_enable();
    REQUIRE(!socket_test::relay(2));  // Re-enabling the tank does not replay the interrupted cycle.
}

void irrigation_no_tank()
{
    setenv("TZ", "UTC0", 1);
    tzset();
    controller_irrigation_test_clock(mondayStart - 1);
    start();
    REQUIRE(module_update(irrigation, "[" + unboundMorning + "," + unboundOverlap + "]")
            == ControllerResult::Ok);
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("morning", true, error) == ControllerResult::Ok);
    REQUIRE(controller_irrigation_set_enabled("second", true, error) == ControllerResult::Ok);
    step();
    controller_irrigation_test_clock(mondayStart);
    step();
    const auto status = module(irrigation);
    const auto* first = item(status.get());
    REQUIRE(boolean(first, "actual") && socket_test::relay(2));
    REQUIRE(cJSON_IsNull(field(first, "waterAvailable")));
    REQUIRE(cJSON_IsNull(field(first, "error")));
    REQUIRE(std::string(cJSON_GetStringValue(field(first, "tankId"))).empty());
    controller_irrigation_test_clock(mondayStart + 60);
    step(60'000'000);
    REQUIRE(boolean(item(module(irrigation).get(), 1), "actual"));
    REQUIRE(controller_irrigation_set_enabled("morning", false, error) == ControllerResult::Ok);
    REQUIRE(socket_test::relay(2));
    step(119'000'000);
    REQUIRE(socket_test::relay(2));
    step(1'000'001);
    REQUIRE(!socket_test::relay(2));
    reboot();
    REQUIRE(boolean(item(module(irrigation).get(), 1), "enabled"));
    REQUIRE(cJSON_IsNull(field(item(module(irrigation).get(), 1), "waterAvailable")));
}

void irrigation_rebind()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    REQUIRE(module_update(irrigation, "[" + morning + "," + unboundOverlap + "]")
            != ControllerResult::Ok);  // A shared valve has one interlock policy.
    REQUIRE(socket_test::relay(2));
    REQUIRE(module_update(irrigation, "[" + unboundMorning + "," + unboundOverlap + "]")
            == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(2));
    step();
    REQUIRE(!socket_test::relay(2));
    REQUIRE(module_update(ControllerKind::Tanks, "[]") == ControllerResult::Ok);
    controller_irrigation_test_clock(mondayStart + 60);
    step();
    REQUIRE(socket_test::relay(2));
    REQUIRE(module_update(ControllerKind::Tanks, tank_two) == ControllerResult::Ok);
    REQUIRE(module_update(irrigation, "[" + morning + "," + overlap + "]") == ControllerResult::Ok);
    REQUIRE(!socket_test::relay(2));
    step();
    const auto status = module(irrigation);
    REQUIRE(cJSON_IsNull(field(item(status.get(), 1), "waterAvailable")));
    REQUIRE(cJSON_IsString(field(item(status.get(), 1), "error")));
    REQUIRE(!socket_test::relay(2));
}

constexpr std::string_view ownIrrigationId = "fcplcn-valve";
constexpr std::string_view irrigationBoot = "valve-boot";
constexpr std::string_view waterControllerId = "fcplcn-water";

unsigned request_water(std::string_view prioritized = {})
{
    Json request(irrigation_water_request(irrigationBoot, esp_timer_get_time()), cJSON_Delete);
    REQUIRE(request);
    const auto* refs = field(request.get(), "sources");
    if (!prioritized.empty()) {
        REQUIRE(cJSON_GetArraySize(refs) == 1);
        REQUIRE(prioritized == cJSON_GetStringValue(cJSON_GetArrayItem(refs, 0)));
    }
    return static_cast<unsigned>(field(request.get(), "sequence")->valuedouble);
}

bool water_reply(unsigned sequence,
                 std::string_view water,
                 bool retained = false,
                 std::string_view boot = irrigationBoot,
                 std::string_view source = waterControllerId,
                 std::string_view id = "tank")
{
    const auto body =
        "{\"bootId\":\"" + std::string(boot) + "\",\"sequence\":" + std::to_string(sequence)
        + ",\"source\":\"" + std::string(source) + "\",\"sourceName\":\"Насосная\",\"id\":\""
        + std::string(id) + "\",\"name\":\"Запас воды\",\"water\":" + std::string(water) + "}";
    return irrigation_water_receive(
        body, retained, ownIrrigationId, irrigationBoot, esp_timer_get_time());
}

void irrigation_deferred_grant()
{
    setup_irrigation();
    const std::string reference = std::string(waterControllerId) + "/tank";
    auto rule = morning;
    rule.replace(rule.find("\"tankId\":\"tank\""), 15, "\"tankId\":\"" + reference + "\"");
    REQUIRE(module_update(irrigation, "[" + rule + "]") == ControllerResult::Ok);
    irrigation_water_connection(true);
    step();
    REQUIRE(water_reply(request_water(reference), "true"));
    using fcplcn::controllers::detail::controller_save_active;
    controller_save_active = true;
    controller_irrigation_test_clock(mondayStart);
    step(2'990'000);
    REQUIRE(!socket_test::relay(2));
    // The old grant expired before its replacement, between worker ticks.
    socket_test::advance(15'000);
    REQUIRE(water_reply(request_water(reference), "true"));
    controller_save_active = false;
    step();
    REQUIRE(boolean(item(module(irrigation).get()), "waterAvailable"));
    REQUIRE(!socket_test::relay(2));
    controller_irrigation_test_clock(mondayStart - 1);
    step();
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(!socket_test::relay(2));

    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());

    // A continuous renewal still permits a healthy deferred start.
    const auto wednesday = mondayStart + 2 * 86'400;
    controller_irrigation_test_clock(wednesday - 1);
    step();
    controller_save_active = true;
    controller_irrigation_test_clock(wednesday);
    step();
    REQUIRE(!socket_test::relay(2));
    REQUIRE(water_reply(request_water(reference), "true"));
    controller_save_active = false;
    step();
    REQUIRE(socket_test::relay(2));
}

void irrigation_deferred_relay()
{
    setup_irrigation();
    using fcplcn::controllers::detail::controller_save_active;
    controller_save_active = true;
    controller_irrigation_test_clock(mondayStart);
    step();
    socket_test::relay_valid(2, false);
    socket_test::relay_valid(2, true);
    step();
    controller_save_active = false;
    step();
    REQUIRE(!socket_test::relay(2));
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());
}

void irrigation_relay_before_open()
{
    setup_irrigation();
    controller_irrigation_test_clock(mondayStart);
    socket_test::on_relay_read("rly-0/3", [] {
        socket_test::relay_valid(2, false);
        socket_test::relay_valid(2, true);
    });
    step();
    step();
    const auto events = socket_test::events();
    REQUIRE(std::find(events.begin(), events.end(), "relay:rly-0/3:on") == events.end());
}

void irrigation_remote_grant()
{
    setup_irrigation();  // Includes a wet, local tank with the same short ID as the remote tank.
    const std::string reference = std::string(waterControllerId) + "/tank";
    auto rule = morning;
    rule.replace(rule.find("\"tankId\":\"tank\""), 15, "\"tankId\":\"" + reference + "\"");
    REQUIRE(module_update(irrigation, "[" + rule + "]") == ControllerResult::Ok);
    irrigation_water_connection(true);
    step();
    REQUIRE(cJSON_IsNull(field(item(module(irrigation).get()), "waterAvailable")));
    const auto first = request_water(reference);
    REQUIRE(!water_reply(first, "true", true));  // Retained messages are never water evidence.
    REQUIRE(!water_reply(first, "true", false, "previous-boot"));
    REQUIRE(!water_reply(first + 1, "true"));
    REQUIRE(!water_reply(first, "true", false, irrigationBoot, ownIrrigationId));
    REQUIRE(!water_reply(first, "true", false, irrigationBoot, waterControllerId, "tank\\u0000"));
    REQUIRE(water_reply(first, "true"));
    REQUIRE(!water_reply(first, "false"));  // Duplicate row can't alter the validated response.
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    auto status = module(irrigation);
    const auto* remote = cJSON_GetArrayItem(field(status.get(), "remoteTanks"), 0);
    REQUIRE(remote && boolean(remote, "waterAvailable"));
    REQUIRE(reference == cJSON_GetStringValue(field(remote, "id")));
    Json mqtt(controller_mqtt_status_json(irrigation), cJSON_Delete);
    REQUIRE(mqtt && field(mqtt.get(), "remoteTanks") == nullptr);

    const auto live = request_water(reference);
    REQUIRE(water_reply(live, "true"));
    step(900'000);
    REQUIRE(socket_test::relay(2));  // An uninterrupted grant never cuts a normal run short.
    const auto dry = request_water(reference);
    REQUIRE(water_reply(dry, "false"));
    REQUIRE(!water_reply(live, "true"));
    step();
    REQUIRE(!socket_test::relay(2));
    REQUIRE(!boolean(item(module(irrigation).get()), "waterAvailable"));
    REQUIRE(water_reply(request_water(reference), "true"));
    step();
    REQUIRE(!socket_test::relay(2));  // A refill does not restart the interrupted minute.

    controller_irrigation_test_clock(mondayStart + 2 * 86'400 - 1);
    step();
    controller_irrigation_test_clock(mondayStart + 2 * 86'400);
    socket_test::on_relay_read("rly-0/3", [] {
        // The worker has captured a wet grant and hasn't yet requested valve ON.
        irrigation_water_connection(false);
    });
    step();
    REQUIRE(!socket_test::relay(2));
    const auto interrupted = module(irrigation);
    const auto* error = cJSON_GetStringValue(field(item(interrupted.get()), "error"));
    REQUIRE(error && std::string_view(error) == "Полив прерван");
}

void irrigation_remote_reboot()
{
    setenv("TZ", "UTC0", 1);
    tzset();
    controller_irrigation_test_clock(mondayStart - 1);
    start("fcplc-080806-3v1");
    const std::string source = "fcplcn-" + std::string(97, 'p');
    const std::string id(32, 't');
    const auto ref = source + "/" + id;
    auto rule = unboundMorning;
    rule.insert(rule.find("\"days\""), "\"tankId\":\"" + ref + "\",");
    REQUIRE(module_update(irrigation, "[" + rule + "]") == ControllerResult::Ok);
    std::string error;
    REQUIRE(controller_irrigation_set_enabled("morning", true, error) == ControllerResult::Ok);
    irrigation_water_connection(true);
    step();
    const auto challenge = request_water(ref);
    step(2'700'000);
    REQUIRE(water_reply(challenge, "true", false, irrigationBoot, source, id));
    controller_irrigation_test_clock(mondayStart);
    step();
    REQUIRE(socket_test::relay(2));
    step(200'000);  // Exactly three seconds from the request, regardless of arrival time.
    REQUIRE(!socket_test::relay(2));
    REQUIRE(cJSON_IsNull(field(item(module(irrigation).get()), "waterAvailable")));
    REQUIRE(!water_reply(challenge, "true", false, irrigationBoot, source, id));
    const auto retired = request_water(ref);
    irrigation_water_connection(false);
    irrigation_water_connection(true);
    REQUIRE(!water_reply(retired, "true", false, irrigationBoot, source, id));
    reboot();
    const auto restored = module(irrigation);
    REQUIRE(ref == cJSON_GetStringValue(field(item(restored.get()), "tankId")));
    REQUIRE(boolean(item(restored.get()), "enabled"));
    REQUIRE(!socket_test::relay(2));
}
