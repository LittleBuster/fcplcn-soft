/**
 * @file modbus_meteo.cpp
 * @brief Exclusive RS-485 polling and server roles, with generation-checked observations.
 */
#include "sensors/modbus_meteo.h"

#include <algorithm>
#include <array>
#include <deque>
#include <mutex>
#include <utility>

#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hardware/board_profile.h"
#include "platform/operation_context.h"

namespace {
namespace rtu = fcplcn::modbus_rtu;

constexpr std::size_t kMaxBindings = 16;
constexpr std::int64_t kPollMs = 5000;
constexpr std::int64_t kFreshMs = 15000;
constexpr std::int64_t kInitialRetryMs = 2000;
constexpr std::int64_t kMaxRetryMs = 30000;
constexpr std::uint32_t kResponseTimeoutMs = 250;
constexpr std::int64_t kServerRetryMs = 1000;
constexpr std::size_t kMaxControls = 16;
constexpr std::int64_t kControlLifetimeUs = 1'000'000;
constexpr std::int64_t kServerApplyBudgetUs = 200'000;
// SERVER writes enter the same confirmed persistence path as the controller task,
// with RTU frame buffers also live on this worker's stack.
constexpr std::uint32_t kWorkerStackBytes = 9216;

struct Sensor {
    ModbusMeteoConfig config;
    ModbusMeteoReading reading;
    std::int64_t dueMs = 0;
    std::int64_t retryMs = kInitialRetryMs;
};

struct Job {
    std::size_t index;
    std::uint64_t generation;
    ModbusMeteoBusConfig bus;
    ModbusMeteoBinding binding;
};

struct ServerJob {
    std::uint64_t generation;
    ModbusMeteoBusConfig bus;
    ModbusMeteoServerConfig config;
};

struct ProbeJob {
    std::uint64_t generation;
    ModbusMeteoBusConfig bus;
    ModbusMeteoProbe request;
};

struct ControlJob {
    std::uint64_t generation;
    std::uint32_t ticket;
    std::int64_t deadlineUs;
    std::uint8_t address, channel;
    ModbusMeteoControlAction action;
};

struct AddressObservation {
    ModbusMeteoAddressDiagnostics counters;
    std::int64_t lastReplyMs = -1;
};

std::mutex cacheMutex;
std::vector<Sensor> sensors;
std::vector<AddressObservation> addressObservations;
std::optional<ModbusMeteoProbe> probe;
std::uint32_t probeId = 0;
std::deque<ControlJob> controlQueue;
std::uint32_t controlTicket = 0;
ModbusMeteoBusConfig serialConfig;
ModbusMeteoServerConfig serverConfig;
bool active = false;
std::uint64_t generation = 0;
std::size_t cursor = 0;
TaskHandle_t pollTask = nullptr;
bool initialized = false;
bool supported = false;
esp_err_t startupError = ESP_ERR_INVALID_STATE;
esp_err_t busError = ESP_OK;

/** @brief Read the acquisition clock. @return Monotonic uptime in milliseconds. */
std::int64_t now_ms()
{
    return esp_timer_get_time() / 1000;
}

/** @brief Look up one configured Meteo channel.
 * @param id Stable Meteo item identifier.
 * @return Matching sensor iterator or sensors.end().
 * @pre Hold cacheMutex.
 */
auto find_sensor(std::string_view id)
{
    return std::find_if(sensors.begin(), sensors.end(), [&](const Sensor& sensor) {
        return sensor.config.id == id;
    });
}

/**
 * @brief Reserve the next polling job and report the delay when no job is due.
 * @param[out] waitMs Zero means wait until a configuration notification.
 * @return An owned job, if a sensor is due.
 */
std::optional<Job> next_job(std::int64_t& waitMs)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    waitMs = 0;
    if (!active || !initialized || !supported || startupError != ESP_OK)
        return std::nullopt;
    const auto now = now_ms();
    for (std::size_t offset = 0; offset < sensors.size(); ++offset) {
        const auto index = (cursor + offset) % sensors.size();
        const auto& sensor = sensors[index];
        if (sensor.dueMs <= now) {
            cursor = (index + 1) % sensors.size();
            return Job{index, generation, serialConfig, sensor.config.binding};
        }
        const auto remaining = sensor.dueMs - now;
        waitMs = waitMs == 0 ? remaining : std::min(waitMs, remaining);
    }
    return std::nullopt;
}

/** @brief Track UART initialization or server failures for the active bus generation.
 * @param version Generation associated with the UART work.
 * @param error UART or configuration result.
 */
void record_bus_error(std::uint64_t version, esp_err_t error)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (version == generation)
        busError = error;
}

/** @brief Count one register exchange and record the time of the last intact reply.
 * @param version Generation associated with the exchange.
 * @param address Address targeted by the request.
 * @param result UART result and any decoded response.
 */
void record_exchange(std::uint64_t version, std::uint8_t address, const rtu::ExchangeResult& result)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (version != generation)
        return;
    auto observation = std::find_if(
        addressObservations.begin(), addressObservations.end(), [&](const auto& entry) {
            return entry.counters.address == address;
        });
    if (observation == addressObservations.end()) {
        addressObservations.emplace_back();
        observation = addressObservations.end() - 1;
        observation->counters.address = address;
    }
    auto& counters = observation->counters;
    if (result.transportError == ESP_ERR_TIMEOUT)
        ++counters.timeouts;
    else if (result.transportError != ESP_OK || !result.reply)
        ++counters.otherErrors;
    else if (result.reply->status == rtu::ResponseStatus::CrcMismatch)
        ++counters.crcErrors;
    else if (result.reply->status == rtu::ResponseStatus::Exception) {
        ++counters.exceptions;
        observation->lastReplyMs = now_ms();
    } else if (result.reply->status == rtu::ResponseStatus::Ok) {
        ++counters.replies;
        observation->lastReplyMs = now_ms();
    } else
        ++counters.otherErrors;
}

/** @brief Read exactly one register and validate the reply.
 * @param version Generation associated with the exchange.
 * @param address Modbus slave address.
 * @param function Read function, 3 or 4.
 * @param offset Zero-based register.
 * @param[out] error Diagnostic when the value is unavailable.
 * @return Decoded unsigned wire word, or no value.
 */
std::optional<std::uint16_t> read_register(std::uint64_t version,
                                           std::uint8_t address,
                                           std::uint8_t function,
                                           std::uint16_t offset,
                                           std::string& error)
{
    rtu::Frame wire;
    const rtu::Request request{address, static_cast<rtu::Function>(function), offset, 1};
    // The configuration can change while the UART waits for an idle bus. Recheck
    // at the same transmission boundary used for queued button commands.
    const rtu::ExchangeGuard guard{0,
                                   [](void* context) {
                                       return modbus_meteo_generation_current(
                                           *static_cast<const std::uint64_t*>(context));
                                   },
                                   &version};
    const auto result = rtu::exchange(request, wire, kResponseTimeoutMs, guard);
    record_exchange(version, address, result);
    if (result.transportError != ESP_OK) {
        error = result.transportError == ESP_ERR_TIMEOUT
                    ? "Датчик Modbus не ответил вовремя"
                    : std::string("Связь Modbus: ") + esp_err_to_name(result.transportError);
        return std::nullopt;
    }
    if (result.reply && result.reply->status == rtu::ResponseStatus::Exception) {
        error = "Исключение Modbus " + std::to_string(result.reply->exception);
        return std::nullopt;
    }
    if (result.reply && result.reply->status == rtu::ResponseStatus::CrcMismatch) {
        error = "Ошибка CRC ответа Modbus";
        return std::nullopt;
    }
    if (!result.reply || result.reply->status != rtu::ResponseStatus::Ok || result.reply->size != 2
        || result.reply->data == nullptr) {
        error = "Некорректный ответ Modbus";
        return std::nullopt;
    }
    const auto* data = result.reply->data;
    return static_cast<std::uint16_t>((std::uint16_t{data[0]} << 8) | data[1]);
}

/**
 * @brief Measure a configured sensor. Temperature and optional humidity fail independently.
 * @param job Owned bus parameters and register mapping.
 * @return Measurements and any diagnostic.
 * @pre Called by the single poll task with no cache or controller lock held.
 */
ModbusMeteoReading collect(const Job& job)
{
    ModbusMeteoReading result;
    const auto error = rtu::configure(job.bus);
    record_bus_error(job.generation, error);
    if (error != ESP_OK) {
        result.error = std::string("Настройка RS-485: ") + esp_err_to_name(error);
        return result;
    }
    if (!modbus_meteo_generation_current(job.generation))
        return result;
    const auto& binding = job.binding;
    const auto read = [&](std::uint16_t offset) {
        return read_register(
            job.generation, binding.slaveAddress, binding.function, offset, result.error);
    };
    const auto raw = read(binding.temperatureRegister);
    if (!raw)
        return result;
    const bool fcplcn = binding.sensorModel == ModbusMeteoSensorModel::Fcplcn;
    if (fcplcn && *raw == kModbusMeteoUnavailable) {
        result.error = "Температура на сервере Modbus недоступна";
        return result;
    }
    const std::int32_t signedRaw = *raw < 0x8000 ? *raw : std::int32_t{*raw} - 0x10000;
    result.temperatureC = signedRaw * binding.temperatureScale;
    // Meteo history and remote thermostat sources use the same supported range.
    if (result.temperatureC < -55 || result.temperatureC > 125) {
        result.error = "Некорректная температура Modbus";
        return result;
    }
    result.available = true;
    result.lastSuccessMs = now_ms();
    if (binding.humidityRegister < 0 || !modbus_meteo_generation_current(job.generation))
        return result;
    const auto humidityRaw = binding.humidityRegister == binding.temperatureRegister
                                 ? raw
                                 : read(static_cast<std::uint16_t>(binding.humidityRegister));
    if (humidityRaw) {
        if (fcplcn && *humidityRaw == kModbusMeteoUnavailable) {
            result.error = "Влажность на сервере Modbus недоступна";
            return result;
        }
        const auto humidity = *humidityRaw * binding.humidityScale;
        if (humidity <= 100) {
            result.humidityPct = humidity;
            return result;
        }
        result.error = "показание вне диапазона 0–100 %";
    }
    result.error = "Влажность Modbus: " + result.error;
    return result;
}

/** @brief Advance one scheduled sensor and publish only a current result.
 * @param[out] waitMs Sleep budget when no job is due.
 * @return Whether a job was processed.
 */
bool poll_once(std::int64_t& waitMs)
{
    const auto job = next_job(waitMs);
    if (!job)
        return false;
    auto result = collect(*job);
    const auto completed = now_ms();
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (job->generation != generation)
        return true;
    auto& sensor = sensors[job->index];
    if (result.available) {
        sensor.dueMs = completed + kPollMs;
        sensor.retryMs = kInitialRetryMs;
    } else {
        result.lastSuccessMs = sensor.reading.lastSuccessMs;
        sensor.dueMs = completed + sensor.retryMs;
        sensor.retryMs = std::min(sensor.retryMs * 2, kMaxRetryMs);
    }
    sensor.reading = std::move(result);
    return true;
}

/** @brief Capture a pending probe with the applied serial settings.
 * @return The worker's probe job, if one is pending in client mode.
 */
std::optional<ProbeJob> next_probe()
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (!probe || !probe->pending || serverConfig.enabled)
        return std::nullopt;
    return ProbeJob{generation, serialConfig, *probe};
}

/** @brief Execute one diagnostic read using the worker's exclusive UART access.
 * @return True when a pending probe was processed.
 */
bool probe_once()
{
    auto job = next_probe();
    if (!job)
        return false;
    auto& result = job->request;
    const auto error = rtu::configure(job->bus);
    record_bus_error(job->generation, error);
    if (error != ESP_OK)
        result.error = std::string("Настройка RS-485: ") + esp_err_to_name(error);
    else if (modbus_meteo_generation_current(job->generation))
        result.value = read_register(
            job->generation, result.address, result.function, result.registerOffset, result.error);
    result.pending = false;
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (generation == job->generation && probe && probe->id == result.id)
        probe = std::move(result);
    return true;
}

/** @brief Validate a queued action at the point where it may cause an addressed transfer.
 * @param context Borrowed worker job.
 * @return True while the press, button binding and bus generation are all current.
 */
bool control_is_current(void* context)
{
    const auto& job = *static_cast<const ControlJob*>(context);
    return esp_timer_get_time() < job.deadlineUs && modbus_meteo_generation_current(job.generation)
           && modbus_meteo_control_current(job.ticket)
           && modbus_meteo_generation_current(job.generation);
}

/** @brief Execute one guarded and counted coil exchange.
 * @param job Borrowed active job and deadline.
 * @param request Addressed FC01 or FC05 request.
 * @param[out] wire Buffer retaining the decoded response's data bytes.
 * @return Transport result and its decoded reply, if received.
 */
rtu::ExchangeResult control_exchange(ControlJob& job, const rtu::Request& request, rtu::Frame& wire)
{
    const auto budgetMs = (job.deadlineUs - esp_timer_get_time()) / 1000;
    if (budgetMs < 1)
        return {ESP_ERR_TIMEOUT};
    const auto timeout =
        static_cast<std::uint32_t>(std::min<std::int64_t>(kResponseTimeoutMs, budgetMs));
    const auto result =
        rtu::exchange(request, wire, timeout, {job.deadlineUs, control_is_current, &job});
    record_exchange(job.generation, job.address, result);
    return result;
}

/** @brief Decode the current confirmed state of one mapped coil from a fresh FC01 reply.
 * @param job Active job with the target address and one-based channel.
 * @return A confirmed state, or no result if the command cannot safely proceed.
 */
std::optional<bool> control_read(ControlJob& job)
{
    if (!control_is_current(&job))
        return std::nullopt;
    rtu::Frame wire;
    const rtu::Request request{
        job.address, rtu::Function::ReadCoils, static_cast<std::uint16_t>(job.channel - 1), 1};
    const auto result = control_exchange(job, request, wire);
    if (result.transportError != ESP_OK || !result.reply
        || result.reply->status != rtu::ResponseStatus::Ok || result.reply->size != 1
        || result.reply->data == nullptr)
        return std::nullopt;
    return (result.reply->data[0] & 1U) != 0;
}

/** @brief Run a fresh toggle or explicit SET, issuing at most one FC05.
 * @param job Active job borrowed for its guarded transactions.
 * @param bus Captured serial configuration for its bus generation.
 * @return Empty on confirmed state, or a terminal Russian-language diagnostic.
 */
std::string run_control(ControlJob& job, const ModbusMeteoBusConfig& bus)
{
    if (!control_is_current(&job))
        return "Команда RS-485 устарела";
    const auto configured = rtu::configure(bus);
    record_bus_error(job.generation, configured);
    if (configured != ESP_OK)
        return std::string("Настройка RS-485: ") + esp_err_to_name(configured);

    bool desired = job.action == ModbusMeteoControlAction::On;
    if (job.action == ModbusMeteoControlAction::Toggle) {
        const auto initial = control_read(job);
        if (!initial)
            return "ПЛК не подтвердил исходное состояние по RS-485";
        desired = !*initial;
    }
    if (!control_is_current(&job))
        return "Команда RS-485 устарела";

    const std::uint8_t value[]{static_cast<std::uint8_t>(desired ? 0xff : 0), 0};
    const rtu::Request request{job.address,
                               rtu::Function::WriteSingleCoil,
                               static_cast<std::uint16_t>(job.channel - 1),
                               1,
                               value,
                               sizeof(value)};
    rtu::Frame wire;
    const auto written = control_exchange(job, request, wire);
    if (written.transportError == ESP_OK && written.reply
        && written.reply->status == rtu::ResponseStatus::Exception)
        return "Команда RS-485 отклонена, код Modbus " + std::to_string(written.reply->exception);

    // The FC05 echo alone cannot prove the output state. Verify with a single
    // fresh FC01 even if the write reply was lost. Never send the SET again.
    const auto actual = control_read(job);
    return actual && *actual == desired ? "" : "ПЛК не подтвердил команду по RS-485";
}

/** @brief Dequeue one physical button action and complete it outside the bus/cache locks.
 * @return True when a ticket was consumed, including canceled commands.
 */
bool control_once()
{
    std::optional<ControlJob> job;
    ModbusMeteoBusConfig bus;
    {
        std::lock_guard<std::mutex> lock(cacheMutex);
        if (controlQueue.empty())
            return false;
        job = controlQueue.front();
        controlQueue.pop_front();
        bus = serialConfig;
    }
    const auto error = run_control(*job, bus);
    modbus_meteo_control_completed(job->ticket, error);
    return true;
}

/** @brief Copy one range from Meteo and discard the response if the bus role changed.
 * @param first Zero-based register offset.
 * @param[out] values Buffer for the requested registers.
 * @param count Number of registers to copy.
 * @param context Borrowed server job for the current transaction.
 * @return True when the transaction still belongs to the active configuration.
 */
bool read_server_registers(std::uint16_t first,
                           std::uint16_t* values,
                           std::size_t count,
                           void* context)
{
    const auto& job = *static_cast<const ServerJob*>(context);
    if (!modbus_meteo_generation_current(job.generation))
        return false;
    modbus_meteo_server_read_channels(job.config, first, values, count);
    return modbus_meteo_generation_current(job.generation);
}

/** @brief Read assigned coil states for the active SERVER configuration.
 * @param first Zero-based coil offset.
 * @param[out] packed Buffer for LSB-first coil states.
 * @param count Number of coils to read.
 * @param context Borrowed server job.
 * @return Zero for success, a Modbus exception, or cancellation for a stale server job.
 */
std::uint8_t
read_server_coils(std::uint16_t first, std::uint8_t* packed, std::size_t count, void* context)
{
    const auto& job = *static_cast<const ServerJob*>(context);
    if (!modbus_meteo_generation_current(job.generation))
        return rtu::kCancelServerReply;
    const auto result = modbus_meteo_server_read_coils(job.config, first, packed, count);
    return modbus_meteo_generation_current(job.generation) ? result : rtu::kCancelServerReply;
}

/** @brief Apply one addressed coil write within a bounded local controller operation.
 * @param offset Zero-based coil offset.
 * @param value Requested output state.
 * @param context Borrowed server job.
 * @return Zero for success, a Modbus exception, or cancellation for a stale server job.
 */
std::uint8_t write_server_coil(std::uint16_t offset, bool value, void* context)
{
    const auto& job = *static_cast<const ServerJob*>(context);
    if (!modbus_meteo_generation_current(job.generation))
        return rtu::kCancelServerReply;
    const auto result = modbus_meteo_server_write_coil(
        job.config, offset, value, esp_timer_get_time() + kServerApplyBudgetUs, job.generation);
    return modbus_meteo_generation_current(job.generation) ? result : rtu::kCancelServerReply;
}

/** @brief Share the single port between client polling and bounded server receives.
 * @param[out] waitMs Delay before retrying or checking for another job.
 * @param[in,out] server Server job reused while the configuration remains current.
 * @param[in,out] preferPoll Give periodic sensors one turn after a probe or button action.
 * @return True to continue serving the port immediately.
 */
bool work_once(std::int64_t& waitMs, std::optional<ServerJob>& server, bool& preferPoll)
{
    {
        std::lock_guard<std::mutex> lock(cacheMutex);
        if (initialized && supported && startupError == ESP_OK && serverConfig.enabled) {
            if (!server || server->generation != generation)
                server = ServerJob{generation, serialConfig, serverConfig};
        } else {
            server.reset();
        }
    }
    if (!server) {
        const bool pollFirst = std::exchange(preferPoll, false);
        if (pollFirst && poll_once(waitMs))
            return true;
        if (control_once() || probe_once()) {
            preferPoll = true;
            return true;
        }
        return !pollFirst && poll_once(waitMs);
    }

    // Tickets retained from the previous CLIENT generation are consumed as
    // cancellations so an old press cannot be replayed after switching back.
    if (control_once())
        return true;

    auto error = rtu::configure(server->bus);
    if (error == ESP_OK && modbus_meteo_generation_current(server->generation)) {
        const auto coils = server->config.controls.empty()
                               ? rtu::ServerCoils{}
                               : rtu::ServerCoils{kModbusMeteoServerChannels,
                                                  read_server_coils,
                                                  write_server_coil};
        error = rtu::serve_once(server->config.address,
                                kModbusMeteoServerChannels,
                                read_server_registers,
                                &*server,
                                100,
                                coils,
                                server->generation);
    }
    record_bus_error(server->generation, error == ESP_ERR_TIMEOUT ? ESP_OK : error);
    if (error == ESP_OK || error == ESP_ERR_TIMEOUT)
        return true;
    waitMs = kServerRetryMs;
    return false;
}

/** @brief Service the selected role; idle clients and server failures wait for a wakeup. */
void worker(void*)
{
    std::optional<ServerJob> server;
    bool preferPoll = false;
    while (true) {
        std::int64_t waitMs = 0;
        if (work_once(waitMs, server, preferPoll))
            continue;
        // Task notifications wake an inactive bus when bindings change.
        const auto ticks =
            waitMs == 0 ? portMAX_DELAY : std::max<TickType_t>(1, pdMS_TO_TICKS(waitMs));
        ulTaskNotifyTake(pdTRUE, ticks);
    }
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Check whether a client or server job still belongs to the active configuration.
 * @param version Generation captured when the job started.
 * @return Whether the snapshot generation is still current.
 * @endcond
 */
bool modbus_meteo_generation_current(std::uint64_t version)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    return version == generation;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Start the polling task for a board with a supported RS-485 port.
 * @return ESP_OK for a running task or unsupported board, or the task allocation error.
 * @endcond
 */
esp_err_t modbus_meteo_init()
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (initialized)
        return startupError;
    initialized = true;
    const auto& wiring = board_profile_active().rs485;
    supported = wiring && wiring->driverImplemented;
    startupError = ESP_OK;
    if (supported
        && xTaskCreate(worker, "fcplcn_modbus", kWorkerStackBytes, nullptr, 3, &pollTask) != pdPASS)
        startupError = ESP_ERR_NO_MEM;
    return startupError;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply the role and channel bindings without waiting for the UART transaction.
 * @param enabled Meteo module permission.
 * @param bus Validated serial settings.
 * @param configurations Complete list of Modbus channel bindings.
 * @param server Server role and exported register mappings.
 * @endcond
 */
void modbus_meteo_configure(bool enabled,
                            const ModbusMeteoBusConfig& bus,
                            const std::vector<ModbusMeteoConfig>& configurations,
                            const ModbusMeteoServerConfig& server)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    const bool polling = enabled && !server.enabled && modbus_meteo_valid_bus(bus);
    const bool sameBus = modbus_meteo_same_bus(bus, serialConfig);
    const bool preserve = polling && active && sameBus;
    std::vector<Sensor> next;
    next.reserve(std::min(configurations.size(), kMaxBindings));
    for (const auto& config : configurations) {
        if (next.size() == kMaxBindings)
            break;
        if (config.id.empty() || !modbus_meteo_valid_binding(config.binding))
            continue;
        const auto old = find_sensor(config.id);
        if (preserve && old != sensors.end() && old->config.binding == config.binding) {
            next.push_back(*old);
        } else {
            Sensor sensor;
            sensor.config = config;
            sensor.reading.error = "Ожидание измерения Modbus";
            next.push_back(std::move(sensor));
        }
    }
    if (active == polling && sameBus && serverConfig == server && sensors.size() == next.size()
        && std::equal(
            sensors.begin(), sensors.end(), next.begin(), [](const auto& a, const auto& b) {
                return a.config.id == b.config.id && a.config.binding == b.config.binding;
            }))
        return;
    if (!sameBus || serverConfig.enabled != server.enabled) {
        addressObservations.clear();
        busError = ESP_OK;
    }
    if (probe && probe->pending) {
        probe->pending = false;
        probe->error = "Настройки RS-485 изменились во время проверки";
    }
    ++generation;
    cursor = 0;
    active = polling;
    serialConfig = bus;
    serverConfig = server;
    sensors = std::move(next);
    if (pollTask != nullptr)
        xTaskNotifyGive(pollTask);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Snapshot a sensor reading without performing I/O.
 * @param id Stable Meteo item identifier.
 * @return Latest sample with stale or unavailable data explicitly marked.
 * @endcond
 */
ModbusMeteoReading modbus_meteo_read(std::string_view id)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    const auto sensor = find_sensor(id);
    auto result = sensor != sensors.end() ? sensor->reading : ModbusMeteoReading{};
    if (startupError != ESP_OK) {
        result.available = false;
        result.error = std::string("Задача Modbus: ") + esp_err_to_name(startupError);
    } else if (!supported) {
        result.available = false;
        result.error = "На плате нет интерфейса RS-485";
    } else if (serverConfig.enabled) {
        result.available = false;
        result.error = "Порт RS-485 работает в режиме SERVER";
    } else if (!active || sensor == sensors.end()) {
        result.available = false;
        result.error = "Метео выключен или датчик Modbus не назначен";
    } else if (result.available && now_ms() - result.lastSuccessMs > kFreshMs) {
        result.available = false;
        result.error = "Измерение Modbus устарело";
    }
    if (!result.available)
        result.humidityPct.reset();
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy passive statistics and snapshot available server register values without UART I/O.
 * @return Owned diagnostics for the currently applied bus role.
 * @endcond
 */
ModbusMeteoDiagnostics modbus_meteo_diagnostics()
{
    ModbusMeteoDiagnostics result;
    std::optional<ModbusMeteoServerConfig> server;
    std::uint64_t version;
    {
        std::lock_guard<std::mutex> lock(cacheMutex);
        version = generation;
        result.supported = supported;
        result.server = serverConfig.enabled;
        result.bus = serialConfig;
        result.probe = probe;
        if (startupError != ESP_OK)
            result.error = std::string("Задача Modbus: ") + esp_err_to_name(startupError);
        else if (busError != ESP_OK)
            result.error = std::string("Шина RS-485: ") + esp_err_to_name(busError);
        const auto now = now_ms();
        result.addresses.reserve(addressObservations.size());
        for (const auto& observation : addressObservations) {
            auto counters = observation.counters;
            if (observation.lastReplyMs >= 0)
                counters.lastReplyAgeMs = now - observation.lastReplyMs;
            result.addresses.push_back(counters);
        }
        if (result.server && supported && startupError == ESP_OK)
            server = serverConfig;
    }
    std::sort(result.addresses.begin(), result.addresses.end(), [](const auto& a, const auto& b) {
        return a.address < b.address;
    });
    if (server && !server->channels.empty()) {
        std::array<std::uint16_t, kModbusMeteoServerChannels> words;
        words.fill(kModbusMeteoUnavailable);
        // The register reader acquires the controller lock. Never call it under cacheMutex.
        modbus_meteo_server_read_channels(*server, 0, words.data(), words.size());
        if (modbus_meteo_generation_current(version)) {
            result.channels.reserve(server->channels.size());
            for (const auto& channel : server->channels) {
                if (channel.channel == 0 || channel.channel > words.size())
                    continue;
                const auto raw = words[channel.channel - 1];
                result.channels.push_back(
                    {channel.channel,
                     raw == kModbusMeteoUnavailable ? std::nullopt : std::optional{raw}});
            }
        }
    }
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Accept one explicit diagnostic read without performing UART I/O on the calling task.
 * @param address Target Modbus address.
 * @param function Read function 03 or 04.
 * @param registerOffset Zero-based register offset.
 * @param[out] accepted Accepted probe, including its identifier, on success.
 * @return ESP_OK or a validation/state error.
 * @endcond
 */
esp_err_t modbus_meteo_probe(std::uint8_t address,
                             std::uint8_t function,
                             std::uint16_t registerOffset,
                             ModbusMeteoProbe& accepted)
{
    if (address < 1 || address > 247 || (function != 3 && function != 4))
        return ESP_ERR_INVALID_ARG;
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (!supported || startupError != ESP_OK || serverConfig.enabled
        || !modbus_meteo_valid_bus(serialConfig) || !operation_permitted())
        return ESP_ERR_INVALID_STATE;
    if (probe && probe->pending)
        return ESP_ERR_NOT_FINISHED;
    if (++probeId == 0)
        ++probeId;
    probe = ModbusMeteoProbe{probeId, address, function, registerOffset, true, {}, {}};
    accepted = *probe;
    if (pollTask != nullptr)
        xTaskNotifyGive(pollTask);
    return ESP_OK;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Accept a physical button action for the exclusive UART worker.
 * @param address Target Modbus address.
 * @param channel One-based coil number.
 * @param action Explicit on/off or read-then-toggle.
 * @return A nonzero request ticket, or zero when invalid, unavailable or busy.
 * @endcond
 */
std::uint32_t modbus_meteo_queue_control(std::uint8_t address,
                                         std::uint8_t channel,
                                         ModbusMeteoControlAction action)
{
    using Action = ModbusMeteoControlAction;
    if (address < 1 || address > 247 || channel < 1 || channel > kModbusMeteoServerChannels
        || (action != Action::On && action != Action::Off && action != Action::Toggle))
        return 0;
    std::lock_guard<std::mutex> lock(cacheMutex);
    if (!supported || startupError != ESP_OK || serverConfig.enabled
        || !modbus_meteo_valid_bus(serialConfig) || controlQueue.size() >= kMaxControls)
        return 0;
    if (++controlTicket == 0)
        ++controlTicket;
    controlQueue.push_back({generation,
                            controlTicket,
                            esp_timer_get_time() + kControlLifetimeUs,
                            address,
                            channel,
                            action});
    if (pollTask != nullptr)
        xTaskNotifyGive(pollTask);
    return controlTicket;
}

#ifdef FCPLCN_MODBUS_METEO_TESTING
/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Advance one poll in deterministic host tests.
 * @return Whether a due job was processed.
 * @endcond
 */
bool modbus_meteo_test_step()
{
    std::int64_t waitMs = 0;
    std::optional<ServerJob> server;
    static bool preferPoll = false;
    return work_once(waitMs, server, preferPoll);
}
#endif
