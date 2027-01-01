/**
 * @file modbus_meteo_test.cpp
 * @brief Modbus sensor scheduling, server operation and queued controls.
 */
#include "esp_timer.h"
#include "freertos/task.h"
#include "hardware/board_profile.h"
#include "platform/operation_context.h"
#include "sensors/modbus_meteo.h"

#include <algorithm>
#include <array>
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
std::map<RegisterKey, rtu::ResponseStatus> responseErrors;
std::vector<RegisterKey> requests;
std::map<RegisterKey, bool> coilStates;
std::vector<rtu::Function> coilOperations;
std::map<std::uint32_t, std::string> completedControls;
bool authorizeControl = true;
bool loseWriteReply = false;
std::function<void()> beforeExchange;
std::function<void()> duringExchange;
std::function<void()> beforeServerReply;
std::function<void()> beforeServerWrite;
std::array<std::uint16_t, 3> servedValues{};
std::uint8_t servedAddress = 0;
std::uint8_t servedWriteReply = rtu::kCancelServerReply;
unsigned appliedServerWrites = 0;
bool served = false;
std::int64_t uptimeMs = 0;
unsigned tasksCreated = 0;
bool equipped = true;

/**
 * @brief Build a Modbus sensor configuration for one slave.
 * @param id Identifier of the selected device or channel.
 * @param slave Modbus slave address.
 * @param temperature Temperature reading used by the sensor model.
 * @return Sensor configuration with the requested slave settings.
 */
ModbusMeteoConfig sensor(const char* id, std::uint8_t slave, std::uint16_t temperature)
{
    ModbusMeteoConfig config;
    config.id = id;
    config.binding.slaveAddress = slave;
    config.binding.temperatureRegister = temperature;
    return config;
}

/** @brief Check measurement scaling and interpretation of Modbus replies. */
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

    auto preset = sensor("outside", 8, 31);
    preset.binding.sensorModel = ModbusMeteoSensorModel::Fcplcn;
    preset.binding.channel = 32;
    preset.binding.humidityRegister = 4;
    auto generic = sensor("generic", 9, 0);
    generic.binding.temperatureScale = 0.001;
    registers[{8, 31}] = 218;
    registers[{8, 4}] = kModbusMeteoUnavailable;
    registers[{9, 0}] = kModbusMeteoUnavailable;
    modbus_meteo_configure(true, {}, {preset, generic});
    CHECK(modbus_meteo_test_step() && modbus_meteo_test_step());
    reading = modbus_meteo_read("outside");
    CHECK(reading.available && std::abs(reading.temperatureC - 21.8) < 0.001 && !reading.humidityPct
          && reading.error == "Влажность на сервере Modbus недоступна");
    reading = modbus_meteo_read("generic");
    CHECK(reading.available && std::abs(reading.temperatureC + 32.768) < 0.001);
    uptimeMs = 15000;
    registers[{8, 31}] = kModbusMeteoUnavailable;
    CHECK(modbus_meteo_test_step() && modbus_meteo_test_step());
    reading = modbus_meteo_read("outside");
    CHECK(!reading.available && reading.lastSuccessMs == 10000
          && reading.error == "Температура на сервере Modbus недоступна");
}

/** @brief Check the current generation used to reject superseded readings. */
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

    const auto sent = requests.size();
    beforeExchange = [&] {
        modbus_meteo_configure(false, bus, {first, second}, {true, 7, {}});
    };
    CHECK(modbus_meteo_test_step());
    CHECK(requests.size() == sent);
    CHECK(modbus_meteo_diagnostics().server);
}

/** @brief Check distribution of polling opportunities among sensors. */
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

/** @brief Check handling of unsupported Modbus configurations. */
void unsupported()
{
    equipped = false;
    CHECK(modbus_meteo_init() == ESP_OK && tasksCreated == 0);
    modbus_meteo_configure(true, {}, {sensor("absent", 1, 0)});
    CHECK(!modbus_meteo_test_step());
    CHECK(!modbus_meteo_read("absent").available);
    CHECK(requests.empty());
}

/** @brief Check the configured Modbus client and server roles. */
void roles()
{
    CHECK(modbus_meteo_init() == ESP_OK && tasksCreated == 1);
    const auto client = sensor("incoming", 8, 0);
    registers[{8, 0}] = 234;
    modbus_meteo_configure(true, {}, {client});
    CHECK(modbus_meteo_test_step() && requests.size() == 1);
    CHECK(modbus_meteo_read(client.id).available);

    const ModbusMeteoServerConfig server{
        true,
        7,
        {{1, "local", ModbusMeteoMetric::Temperature}, {2, "local", ModbusMeteoMetric::Humidity}}};
    modbus_meteo_configure(false, {}, {client}, server);
    CHECK(!modbus_meteo_read(client.id).available);
    CHECK(modbus_meteo_test_step() && served && servedAddress == 7 && requests.size() == 1);
    CHECK((servedValues == std::array<std::uint16_t, 3>{234, 478, kModbusMeteoUnavailable}));

    beforeServerReply = [&] {
        modbus_meteo_configure(true, {}, {client});
    };
    CHECK(modbus_meteo_test_step() && !served && requests.size() == 1);
    CHECK(modbus_meteo_test_step() && requests.size() == 2);
    CHECK(modbus_meteo_read(client.id).available);
}

/** @brief Check communication counters and reported bus status. */
void diagnostics()
{
    CHECK(modbus_meteo_init() == ESP_OK);
    auto snapshot = modbus_meteo_diagnostics();
    CHECK(snapshot.supported && !snapshot.server && snapshot.error.empty());
    CHECK(snapshot.addresses.empty() && !snapshot.probe);

    ModbusMeteoProbe accepted;
    CHECK(modbus_meteo_probe(0, 4, 0, accepted) == ESP_ERR_INVALID_ARG);
    CHECK(modbus_meteo_probe(248, 4, 0, accepted) == ESP_ERR_INVALID_ARG);
    CHECK(modbus_meteo_probe(8, 6, 0, accepted) == ESP_ERR_INVALID_ARG);
    uptimeMs = 1;
    {
        const OperationContext expired{1000};
        const ScopedOperationContext scope(expired);
        CHECK(modbus_meteo_probe(8, 4, 0, accepted) == ESP_ERR_INVALID_STATE);
    }

    const auto probe = [&accepted](std::uint16_t offset) {
        CHECK(modbus_meteo_probe(8, 4, offset, accepted) == ESP_OK);
        CHECK(accepted.pending && accepted.address == 8 && accepted.registerOffset == offset);
        CHECK(modbus_meteo_probe(8, 4, offset, accepted) == ESP_ERR_NOT_FINISHED);
        CHECK(modbus_meteo_diagnostics().probe->id == accepted.id);
        CHECK(modbus_meteo_test_step());
        const auto result = modbus_meteo_diagnostics().probe;
        CHECK(result && result->id == accepted.id && !result->pending);
        return *result;
    };

    registers[{8, 1}] = kModbusMeteoUnavailable;
    CHECK(probe(1).value == kModbusMeteoUnavailable);
    CHECK(requests.size() == 1);  // The probe runs while periodic polling is off.
    uptimeMs = 100;
    CHECK(!probe(2).value);
    responseErrors[{8, 3}] = rtu::ResponseStatus::CrcMismatch;
    CHECK(probe(3).error.find("CRC") != std::string::npos);
    responseErrors[{8, 4}] = rtu::ResponseStatus::WrongSize;
    CHECK(!probe(4).error.empty());
    CHECK(modbus_meteo_diagnostics().addresses.front().lastReplyAgeMs == 99);
    responseErrors[{8, 5}] = rtu::ResponseStatus::Exception;
    CHECK(probe(5).error.find(" 2") != std::string::npos);
    snapshot = modbus_meteo_diagnostics();
    CHECK(snapshot.addresses.size() == 1);
    const auto counts = snapshot.addresses[0];
    CHECK(counts.address == 8 && counts.replies == 1 && counts.timeouts == 1
          && counts.crcErrors == 1 && counts.exceptions == 1 && counts.otherErrors == 1
          && counts.lastReplyAgeMs == 0);

    const auto client = sensor("incoming", 8, 0);
    registers[{8, 0}] = 234;
    modbus_meteo_configure(true, {}, {client});
    CHECK(modbus_meteo_probe(8, 3, 0, accepted) == ESP_OK);
    CHECK(modbus_meteo_test_step());  // Waiting periodic poll gets a turn.
    CHECK(modbus_meteo_read(client.id).available);
    CHECK(modbus_meteo_diagnostics().addresses.front().replies == 2);

    const ModbusMeteoServerConfig server{
        true,
        7,
        {{1, "local", ModbusMeteoMetric::Temperature}, {3, "local", ModbusMeteoMetric::Humidity}}};
    duringExchange = [&] {
        modbus_meteo_configure(false, {}, {client}, server);
    };
    CHECK(modbus_meteo_test_step());  // An in-flight probe becomes obsolete on role change.
    snapshot = modbus_meteo_diagnostics();
    CHECK(snapshot.server && snapshot.addresses.empty());
    CHECK(snapshot.probe && !snapshot.probe->pending && !snapshot.probe->value
          && !snapshot.probe->error.empty());
    CHECK(snapshot.channels.size() == 2);
    CHECK(snapshot.channels[0].channel == 1 && snapshot.channels[0].value == 234);
    CHECK(snapshot.channels[1].channel == 3 && !snapshot.channels[1].value);
    CHECK(modbus_meteo_probe(8, 4, 0, accepted) == ESP_ERR_INVALID_STATE);

    modbus_meteo_configure(false, {}, {});
    CHECK(modbus_meteo_probe(8, 4, 0, accepted) == ESP_OK);
    const auto sent = requests.size();
    beforeExchange = [&] {
        modbus_meteo_configure(false, {}, {}, server);
    };
    CHECK(modbus_meteo_test_step());
    CHECK(requests.size() == sent);
    snapshot = modbus_meteo_diagnostics();
    CHECK(snapshot.server && snapshot.probe && !snapshot.probe->pending && !snapshot.probe->value);
}

/** @brief Check completion and invalidation of queued Modbus commands. */
void controls()
{
    using Action = ModbusMeteoControlAction;
    using Function = rtu::Function;
    CHECK(modbus_meteo_init() == ESP_OK);
    CHECK(!modbus_meteo_queue_control(0, 3, Action::On));
    CHECK(!modbus_meteo_queue_control(7, 33, Action::On));
    coilStates[{7, 2}] = false;
    const auto run = [](Action action, std::initializer_list<Function> expected) {
        coilOperations.clear();
        const auto ticket = modbus_meteo_queue_control(7, 3, action);
        CHECK(ticket && modbus_meteo_test_step() && !modbus_meteo_test_step());
        CHECK(coilOperations == std::vector<Function>(expected));
        return completedControls.at(ticket);
    };
    CHECK(run(Action::On, {Function::WriteSingleCoil, Function::ReadCoils}).empty());
    CHECK(coilStates.at({7, 2}));
    CHECK(run(Action::Toggle, {Function::ReadCoils, Function::WriteSingleCoil, Function::ReadCoils})
              .empty());
    CHECK(!coilStates.at({7, 2}));

    loseWriteReply = true;
    CHECK(run(Action::On, {Function::WriteSingleCoil, Function::ReadCoils}).empty());
    CHECK(coilStates.at({7, 2}));
    CHECK(run(Action::Off, {Function::WriteSingleCoil, Function::ReadCoils}).empty());
    CHECK(!coilStates.at({7, 2}));
    loseWriteReply = false;

    duringExchange = [] {
        authorizeControl = false;
    };
    CHECK(!run(Action::Toggle, {Function::ReadCoils}).empty());
    CHECK(!coilStates.at({7, 2}));
    authorizeControl = true;

    const auto expired = modbus_meteo_queue_control(7, 3, Action::On);
    CHECK(expired != 0);
    uptimeMs = 1001;
    coilOperations.clear();
    CHECK(modbus_meteo_test_step() && coilOperations.empty());
    CHECK(!completedControls.at(expired).empty());

    const auto stale = modbus_meteo_queue_control(7, 3, Action::On);
    CHECK(stale != 0);
    const ModbusMeteoServerConfig server{
        true,
        7,
        {{1, "local", ModbusMeteoMetric::Temperature}, {2, "local", ModbusMeteoMetric::Humidity}},
        {{1, ModbusMeteoControlKind::Sockets, "socket"}}};
    modbus_meteo_configure(false, {}, {}, server);
    CHECK(!modbus_meteo_queue_control(7, 3, Action::On));
    CHECK(modbus_meteo_test_step() && coilOperations.empty());
    CHECK(!completedControls.at(stale).empty());
    CHECK(modbus_meteo_test_step() && served);
    CHECK(servedWriteReply == 0 && appliedServerWrites == 1);

    // A settings change while the callback is acquiring the controller lock can
    // keep the same coil mappings, but must invalidate the old UART request.
    beforeServerWrite = [&] {
        ModbusMeteoBusConfig faster;
        faster.baudRate = 19200;
        modbus_meteo_configure(false, faster, {}, server);
    };
    CHECK(modbus_meteo_test_step());
    CHECK(servedWriteReply == rtu::kCancelServerReply && appliedServerWrites == 1);
    CHECK(modbus_meteo_test_step());
    CHECK(servedWriteReply == 0 && appliedServerWrites == 2);

    modbus_meteo_configure(false, {}, {});
    CHECK(!modbus_meteo_test_step() && !coilStates.at({7, 2}));
}
}  // namespace

/**
 * @brief Supply the board capabilities used by the test driver.
 * @return Board profile selected for the test.
 */
const BoardProfile& board_profile_active()
{
    static BoardProfile board{};
    if (equipped)
        board.rs485 = BoardRs485{1, 8, 47, 48, true, true};
    else
        board.rs485.reset();
    return board;
}

/**
 * @brief Read the simulated monotonic clock in microseconds.
 * @return Simulated monotonic time in microseconds.
 */
std::int64_t esp_timer_get_time()
{
    return uptimeMs * 1000;
}

/**
 * @brief Format an ESP error code for host diagnostics.
 * @return Printable name associated with the status code.
 */
const char* esp_err_to_name(esp_err_t)
{
    return "mock error";
}

/**
 * @brief Model worker creation without starting an ESP scheduler.
 * @return FreeRTOS status for creation of a simulated task.
 */
BaseType_t
xTaskCreate(TaskFunction_t, const char*, std::uint32_t, void*, UBaseType_t, TaskHandle_t*)
{
    ++tasksCreated;
    return pdPASS;
}

/**
 * @brief Simulate a worker waiting for a notification.
 * @return Simulated task notification count.
 */
std::uint32_t ulTaskNotifyTake(BaseType_t, TickType_t)
{
    return 0;
}

/** @brief Record a notification to the simulated worker. */
void xTaskNotifyGive(TaskHandle_t)
{
}

namespace fcplcn::modbus_rtu {
/**
 * @brief Accept the simulated bus configuration without accessing UART hardware.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t configure(const SerialConfig&)
{
    return ESP_OK;
}

/**
 * @brief Simulate a Modbus request and its optional response.
 * @param request Incoming request under test.
 * @param received Buffer for the simulated reply.
 * @param timeout Maximum wait permitted by the caller.
 * @param guard Validity callback and deadline for this Modbus exchange.
 * @return Scripted transaction result and Modbus response, if available.
 */
ExchangeResult
exchange(const Request& request, Frame& received, std::uint32_t timeout, const ExchangeGuard& guard)
{
    CHECK(request.quantity == 1 && timeout <= 250);
    if (beforeExchange) {
        auto callback = std::move(beforeExchange);
        beforeExchange = nullptr;
        callback();
    }
    if (guard.current && !guard.current(guard.context))
        return {ESP_ERR_INVALID_STATE};
    const auto key = RegisterKey{request.address, request.first};
    if (request.function == Function::ReadCoils || request.function == Function::WriteSingleCoil) {
        CHECK(guard.current && guard.deadlineUs > esp_timer_get_time());
        coilOperations.push_back(request.function);
        if (duringExchange) {
            auto callback = std::move(duringExchange);
            duringExchange = nullptr;
            callback();
        }
        const auto coil = coilStates.find(key);
        if (coil == coilStates.end())
            return {ESP_OK, Response{ResponseStatus::Exception, 2}};
        if (request.function == Function::WriteSingleCoil) {
            CHECK(request.writeData && request.writeSize == 2 && request.writeData[1] == 0);
            coil->second = request.writeData[0] == 0xff;
            if (loseWriteReply)
                return {ESP_ERR_TIMEOUT};
            return {ESP_OK, Response{ResponseStatus::Ok}};
        }
        CHECK(request.writeData == nullptr);
        received.bytes[0] = coil->second;
        return {ESP_OK, Response{ResponseStatus::Ok, 0, received.bytes.data(), 1}};
    }

    CHECK(timeout == 250 && request.writeData == nullptr && guard.current);
    CHECK(request.function == Function::ReadHoldingRegisters
          || request.function == Function::ReadInputRegisters);
    requests.push_back(key);
    if (duringExchange) {
        auto callback = std::move(duringExchange);
        duringExchange = nullptr;
        callback();
    }
    const auto forced = responseErrors.find(key);
    if (forced != responseErrors.end())
        return {ESP_OK, Response{forced->second, 2, nullptr, 0}};
    const auto reg = registers.find(key);
    if (reg == registers.end())
        return {ESP_ERR_TIMEOUT};
    received.bytes[0] = static_cast<std::uint8_t>(reg->second >> 8);
    received.bytes[1] = static_cast<std::uint8_t>(reg->second);
    return {ESP_OK, Response{ResponseStatus::Ok, 0, received.bytes.data(), 2}};
}

/**
 * @brief Process one pending request in the simulated Modbus server.
 * @param address Address of the simulated peripheral.
 * @param registerCount Number of exposed server registers.
 * @param reader Callback providing the holding registers.
 * @param context Callback state supplied by the caller.
 * @param listenTimeoutMs Maximum request wait in milliseconds.
 * @param coils Coil access callbacks for the server.
 * @param generation Active server generation used to reject queued frames after role changes.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t serve_once(std::uint8_t address,
                     std::uint16_t registerCount,
                     InputRegistersReader reader,
                     void* context,
                     std::uint32_t listenTimeoutMs,
                     const ServerCoils& coils,
                     std::uint64_t generation)
{
    CHECK(modbus_meteo_generation_current(generation));
    CHECK(registerCount == kModbusMeteoServerChannels && listenTimeoutMs == 100);
    servedAddress = address;
    if (beforeServerReply) {
        auto change = std::move(beforeServerReply);
        beforeServerReply = nullptr;
        change();
    }
    served = reader(0, servedValues.data(), servedValues.size(), context);
    if (coils.count) {
        CHECK(coils.count == kModbusMeteoServerChannels);
        std::uint8_t status = 0;
        CHECK(coils.read(0, &status, 1, context) == 0 && status == 1);
        servedWriteReply = coils.write(0, false, context);
    }
    return ESP_OK;
}
}  // namespace fcplcn::modbus_rtu

/**
 * @brief Supply the server register values for a requested range.
 * @param server Server configuration for this operation.
 * @param first First address in the requested range.
 * @param values Register values transferred by the server.
 * @param count Number of entries to process.
 */
void modbus_meteo_server_read_channels(const ModbusMeteoServerConfig& server,
                                       std::uint16_t first,
                                       std::uint16_t* values,
                                       std::size_t count)
{
    CHECK(server.enabled && server.address == 7 && server.channels.size() == 2);
    CHECK(first == 0 && (count == 3 || count == kModbusMeteoServerChannels));
    values[0] = 234;
    values[1] = 478;
    std::fill(values + 2, values + count, kModbusMeteoUnavailable);
}

/**
 * @brief Pack the requested simulated coil states for a server reply.
 * @param server Server configuration for this operation.
 * @param first First address in the requested range.
 * @param packed Destination for bit-packed coil values.
 * @param count Number of entries to process.
 * @return Modbus exception code or zero for a successful read.
 */
std::uint8_t modbus_meteo_server_read_coils(const ModbusMeteoServerConfig& server,
                                            std::uint16_t first,
                                            std::uint8_t* packed,
                                            std::size_t count)
{
    CHECK(server.enabled && server.controls.size() == 1 && first == 0 && count == 1);
    *packed = 1;
    return 0;
}

/**
 * @brief Validate and apply a simulated coil request.
 * @param server Server configuration for this operation.
 * @param offset Address of the coil to update.
 * @param value Requested state of the simulated coil.
 * @param deadlineUs Absolute deadline in microseconds.
 * @param generation Configuration generation to validate.
 * @return Modbus exception code or zero for a successful write.
 */
std::uint8_t modbus_meteo_server_write_coil(const ModbusMeteoServerConfig& server,
                                            std::uint16_t offset,
                                            bool value,
                                            std::int64_t deadlineUs,
                                            std::uint64_t generation)
{
    CHECK(server.enabled && server.controls.size() == 1 && offset == 0 && !value);
    CHECK(deadlineUs > esp_timer_get_time());
    CHECK(modbus_meteo_generation_current(generation));
    if (beforeServerWrite) {
        auto change = std::move(beforeServerWrite);
        beforeServerWrite = nullptr;
        change();
    }
    if (!modbus_meteo_generation_current(generation))
        return rtu::kCancelServerReply;
    ++appliedServerWrites;
    return 0;
}

/**
 * @brief Check whether a pending control ticket is still current.
 * @param ticket Identifier of the queued control request.
 * @return True if the queued command is still current.
 */
bool modbus_meteo_control_current(std::uint32_t ticket)
{
    return authorizeControl && ticket != 0;
}

/**
 * @brief Record the result reported for a control ticket.
 * @param ticket Identifier of the queued control request.
 * @param error Failure code returned or injected by the fixture.
 */
void modbus_meteo_control_completed(std::uint32_t ticket, std::string_view error)
{
    CHECK(completedControls.emplace(ticket, error).second);
}

/**
 * @brief Select the requested Modbus weather bus, server or control scenario.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    const std::map<std::string_view, void (*)()> tests{{"measurements", measurements},
                                                       {"generation", generation},
                                                       {"fairness", fairness},
                                                       {"unsupported", unsupported},
                                                       {"roles", roles},
                                                       {"diagnostics", diagnostics},
                                                       {"controls", controls}};
    try {
        CHECK(argc == 2);
        tests.at(argv[1])();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
