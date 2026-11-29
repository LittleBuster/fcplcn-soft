/**
 * @file modbus_meteo.cpp
 * @brief Independent Modbus RTU acquisition and generation-checked sample cache.
 */
#include "sensors/modbus_meteo.h"

#include <algorithm>
#include <mutex>
#include <utility>

#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hardware/board_profile.h"

namespace {
namespace rtu = fcplcn::modbus_rtu;

constexpr std::size_t kMaxBindings = 16;
constexpr std::int64_t kPollMs = 5000;
constexpr std::int64_t kFreshMs = 15000;
constexpr std::int64_t kInitialRetryMs = 2000;
constexpr std::int64_t kMaxRetryMs = 30000;
constexpr std::uint32_t kResponseTimeoutMs = 250;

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

std::mutex cacheMutex;
std::vector<Sensor> sensors;
ModbusMeteoBusConfig serialConfig;
bool active = false;
std::uint64_t generation = 0;
std::size_t cursor = 0;
TaskHandle_t pollTask = nullptr;
bool initialized = false;
bool supported = false;
esp_err_t startupError = ESP_ERR_INVALID_STATE;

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

/** @brief Check whether the job still belongs to the active configuration.
 * @param job Job returned by next_job().
 * @return Whether the snapshot generation is still current.
 */
bool current_job(const Job& job)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    return job.generation == generation;
}

/** @brief Read exactly one register and validate the reply.
 * @param binding Modbus address and function. @param address Zero-based register.
 * @param[out] error Diagnostic when the value is unavailable.
 * @return Decoded unsigned wire word, or no value.
 */
std::optional<std::uint16_t>
read_register(const ModbusMeteoBinding& binding, std::uint16_t address, std::string& error)
{
    rtu::Frame wire;
    const rtu::Request request{
        binding.slaveAddress, static_cast<rtu::Function>(binding.function), address, 1};
    const auto result = rtu::exchange(request, wire, kResponseTimeoutMs);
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
    if (error != ESP_OK) {
        result.error = std::string("Настройка RS-485: ") + esp_err_to_name(error);
        return result;
    }
    if (!current_job(job))
        return result;
    const auto& binding = job.binding;
    const auto raw = read_register(binding, binding.temperatureRegister, result.error);
    if (!raw)
        return result;
    const std::int32_t signedRaw = *raw < 0x8000 ? *raw : std::int32_t{*raw} - 0x10000;
    result.temperatureC = signedRaw * binding.temperatureScale;
    // Meteo history and remote thermostat sources use the same supported range.
    if (result.temperatureC < -55 || result.temperatureC > 125) {
        result.error = "Некорректная температура Modbus";
        return result;
    }
    result.available = true;
    result.lastSuccessMs = now_ms();
    if (binding.humidityRegister < 0 || !current_job(job))
        return result;
    const auto humidityRaw =
        binding.humidityRegister == binding.temperatureRegister
            ? raw
            : read_register(
                  binding, static_cast<std::uint16_t>(binding.humidityRegister), result.error);
    if (humidityRaw) {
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

/** @brief Poll Modbus channels and sleep until the next due time or configuration update. */
void worker(void*)
{
    while (true) {
        std::int64_t waitMs = 0;
        if (poll_once(waitMs))
            continue;
        // Task notifications wake an inactive bus when bindings change.
        const auto ticks =
            waitMs == 0 ? portMAX_DELAY : std::max<TickType_t>(1, pdMS_TO_TICKS(waitMs));
        ulTaskNotifyTake(pdTRUE, ticks);
    }
}
}  // namespace

/** @brief Start the polling task for a board with a supported RS-485 port.
 * @return ESP_OK for a running task or unsupported board, or the task allocation error.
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
    if (supported && xTaskCreate(worker, "fcplcn_modbus", 4096, nullptr, 3, &pollTask) != pdPASS)
        startupError = ESP_ERR_NO_MEM;
    return startupError;
}

/** @brief Apply channel bindings without waiting for the running UART transaction.
 * @param enabled Meteo module permission.
 * @param bus Validated serial settings.
 * @param configurations Complete list of Modbus channel bindings.
 */
void modbus_meteo_configure(bool enabled,
                            const ModbusMeteoBusConfig& bus,
                            const std::vector<ModbusMeteoConfig>& configurations)
{
    std::lock_guard<std::mutex> lock(cacheMutex);
    const bool polling = enabled && modbus_meteo_valid_bus(bus);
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
    if (active == polling && sameBus && sensors.size() == next.size()
        && std::equal(
            sensors.begin(), sensors.end(), next.begin(), [](const auto& a, const auto& b) {
                return a.config.id == b.config.id && a.config.binding == b.config.binding;
            }))
        return;
    ++generation;
    cursor = 0;
    active = polling;
    serialConfig = bus;
    sensors = std::move(next);
    if (pollTask != nullptr)
        xTaskNotifyGive(pollTask);
}

/** @brief Snapshot a sensor reading without performing I/O.
 * @param id Stable Meteo item identifier.
 * @return Latest sample with stale or unavailable data explicitly marked.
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

#ifdef FCPLCN_MODBUS_METEO_TESTING
/** @brief Advance one poll in deterministic host tests.
 * @return Whether a due job was processed.
 */
bool modbus_meteo_test_step()
{
    std::int64_t waitMs = 0;
    return poll_once(waitMs);
}
#endif
