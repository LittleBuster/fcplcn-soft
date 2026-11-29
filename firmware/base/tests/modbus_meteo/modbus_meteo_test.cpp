#include "esp_timer.h"
#include "freertos/task.h"
#include "hardware/board_profile.h"
#include "sensors/modbus_meteo.h"

#include <cmath>
#include <functional>
#include <iostream>
#include <map>
#include <stdexcept>
#include <utility>

namespace {
namespace rtu = fcplcn::modbus_rtu;

#define CHECK(condition)                                                                           \
    do {                                                                                           \
        if (!(condition))                                                                          \
            throw std::runtime_error(std::to_string(__LINE__) + ": " #condition);                  \
    } while (false)

using RegisterKey = std::pair<std::uint8_t, std::uint16_t>;
std::map<RegisterKey, std::uint16_t> registers;
std::vector<RegisterKey> requests;
std::function<void()> duringExchange;
std::int64_t uptimeMs = 0;
unsigned tasksCreated = 0;
bool equipped = true;

ModbusMeteoConfig sensor(const char* id, std::uint8_t slave, std::uint16_t temperature)
{
    ModbusMeteoConfig config;
    config.id = id;
    config.binding.slaveAddress = slave;
    config.binding.temperatureRegister = temperature;
    return config;
}

void measurements()
{
    CHECK(modbus_meteo_init() == ESP_OK && tasksCreated == 1);
    auto installed = sensor("garage", 7, 12);
    installed.binding.function = 3;
    installed.binding.humidityRegister = 13;
    registers[{7, 12}] = 0xffb5;  // int16_t -75, scaled to -7.5 °C.
    registers[{7, 13}] = 455;
    modbus_meteo_configure(false, {}, {installed});
    CHECK(!modbus_meteo_test_step());
    CHECK(!modbus_meteo_read("garage").available);
    modbus_meteo_configure(true, {}, {installed});
    CHECK(modbus_meteo_test_step());
    auto reading = modbus_meteo_read("garage");
    CHECK(reading.available && reading.lastSuccessMs == 0 && reading.temperatureC == -7.5);
    CHECK(reading.humidityPct && *reading.humidityPct == 45.5 && reading.error.empty());
    CHECK(modbus_meteo_init() == ESP_OK && tasksCreated == 1);
    CHECK(requests.size() == 2);

    uptimeMs = 5000;
    registers.erase({7, 13});
    CHECK(modbus_meteo_test_step());
    reading = modbus_meteo_read("garage");
    CHECK(reading.available && reading.lastSuccessMs == 5000 && !reading.humidityPct);
    CHECK(reading.error.find("Влажность") != std::string::npos);
    uptimeMs = 10000;
    registers.erase({7, 12});
    CHECK(modbus_meteo_test_step());
    reading = modbus_meteo_read("garage");
    CHECK(!reading.available && reading.lastSuccessMs == 5000 && !reading.humidityPct);
}

void generation()
{
    CHECK(modbus_meteo_init() == ESP_OK);
    auto first = sensor("one", 4, 12);
    const auto second = sensor("two", 5, 15);
    registers[{4, 12}] = 88;
    registers[{4, 13}] = 150;
    registers[{5, 15}] = 200;
    modbus_meteo_configure(true, {}, {first, second});
    CHECK(modbus_meteo_test_step() && modbus_meteo_test_step());
    CHECK(modbus_meteo_read("two").available);
    uptimeMs = 5000;
    duringExchange = [&] {
        first.binding.temperatureRegister = 13;
        modbus_meteo_configure(true, {}, {first, second});
    };
    CHECK(modbus_meteo_test_step());
    CHECK(!modbus_meteo_read("one").available);
    CHECK(modbus_meteo_read("two").available);
    CHECK(modbus_meteo_test_step());
    CHECK(modbus_meteo_read("one").temperatureC == 15);

    auto bus = ModbusMeteoBusConfig{};
    bus.baudRate = 19200;
    modbus_meteo_configure(true, bus, {first, second});
    CHECK(!modbus_meteo_read("one").available && !modbus_meteo_read("two").available);
}

void fairness()
{
    CHECK(modbus_meteo_init() == ESP_OK);
    registers[{2, 0}] = 210;
    modbus_meteo_configure(true, {}, {sensor("offline", 1, 0), sensor("healthy", 2, 0)});
    CHECK(modbus_meteo_test_step() && modbus_meteo_test_step());
    CHECK(!modbus_meteo_read("offline").available && modbus_meteo_read("healthy").available);
    uptimeMs = 1999;
    CHECK(!modbus_meteo_test_step());
    uptimeMs = 2000;
    CHECK(modbus_meteo_test_step() && !modbus_meteo_test_step());
    uptimeMs = 5000;
    CHECK(modbus_meteo_test_step() && !modbus_meteo_test_step());
    CHECK(requests.size() == 4 && requests[0].first == 1 && requests[1].first == 2
          && requests[2].first == 1 && requests[3].first == 2);
    uptimeMs = 20001;
    const auto reading = modbus_meteo_read("healthy");
    CHECK(!reading.available && reading.lastSuccessMs == 5000);
}

void unsupported()
{
    equipped = false;
    CHECK(modbus_meteo_init() == ESP_OK && tasksCreated == 0);
    modbus_meteo_configure(true, {}, {sensor("absent", 1, 0)});
    CHECK(!modbus_meteo_test_step());
    CHECK(!modbus_meteo_read("absent").available);
    CHECK(requests.empty());
}
}  // namespace

const BoardProfile& board_profile_active()
{
    static BoardProfile board{};
    if (equipped)
        board.rs485 = BoardRs485{1, 8, 47, 48, true, true};
    else
        board.rs485.reset();
    return board;
}

std::int64_t esp_timer_get_time()
{
    return uptimeMs * 1000;
}

const char* esp_err_to_name(esp_err_t)
{
    return "mock error";
}

BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t*)
{
    ++tasksCreated;
    return pdPASS;
}

std::uint32_t ulTaskNotifyTake(BaseType_t, TickType_t)
{
    return 0;
}

void xTaskNotifyGive(TaskHandle_t)
{
}

namespace fcplcn::modbus_rtu {
esp_err_t configure(const SerialConfig&)
{
    return ESP_OK;
}

ExchangeResult exchange(const Request& request, Frame& received, std::uint32_t timeout)
{
    CHECK(request.quantity == 1 && timeout == 250 && request.writeData == nullptr);
    CHECK(request.function == Function::ReadHoldingRegisters
          || request.function == Function::ReadInputRegisters);
    const auto key = RegisterKey{request.address, request.first};
    requests.push_back(key);
    if (duringExchange) {
        auto callback = std::move(duringExchange);
        duringExchange = nullptr;
        callback();
    }
    const auto reg = registers.find(key);
    if (reg == registers.end())
        return {ESP_ERR_TIMEOUT};
    received.bytes[0] = static_cast<std::uint8_t>(reg->second >> 8);
    received.bytes[1] = static_cast<std::uint8_t>(reg->second);
    return {ESP_OK, Response{ResponseStatus::Ok, 0, received.bytes.data(), 2}};
}
}  // namespace fcplcn::modbus_rtu

int main(int argc, char** argv)
{
    const std::map<std::string_view, void (*)()> tests{{"measurements", measurements},
                                                       {"generation", generation},
                                                       {"fairness", fairness},
                                                       {"unsupported", unsupported}};
    try {
        CHECK(argc == 2);
        tests.at(argv[1])();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
