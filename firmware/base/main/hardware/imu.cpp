/**
 * @file imu.cpp
 * @brief Poll the active board IMU outside I/O and network tasks.
 */
#include "imu.h"
#include "board_profile.h"
#include "qmi8658.h"

#include <memory>
#include <mutex>
#include "cJSON.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
constexpr int kPollMs = 200;
constexpr int kRetryMs = 2000;
constexpr std::int64_t kFreshUs = 1'000'000;

struct Observation {
    Qmi8658Reading sample;
    std::int64_t sampledUs = -1;
    esp_err_t error = ESP_ERR_NOT_FINISHED;
    bool present = false;
};

std::mutex mutex;
Observation cached;
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Replace the observation available to status readers.
 * @param[in] observation Latest worker sample or diagnostic error.
 */
void publish(const Observation& observation)
{
    const std::lock_guard<std::mutex> lock(mutex);
    cached = observation;
}

/**
 * @brief Configure and poll the profile's IMU in a dedicated FreeRTOS task.
 * @note A missing chip is retried at a slower interval than an active sensor.
 */
void worker(void*)
{
    const auto& imu = *board_profile_active().imu;
    Observation observation;
    std::int64_t last_progress_us = 0;
    bool configured = false;
    while (true) {
        if (!configured) {
            observation.sampledUs = -1;
            observation.error = qmi8658_configure(imu, observation.present);
            configured = observation.error == ESP_OK;
            if (configured)
                observation.error = ESP_ERR_NOT_FINISHED;
            last_progress_us = esp_timer_get_time();
            publish(observation);
        } else {
            const auto error = qmi8658_read(imu, observation.sample);
            const auto now = esp_timer_get_time();
            if (error == ESP_OK) {
                observation.sampledUs = now;
                observation.error = ESP_OK;
                last_progress_us = now;
                publish(observation);
            } else if (error != ESP_ERR_NOT_FINISHED || now - last_progress_us >= kFreshUs) {
                observation.error = error == ESP_ERR_NOT_FINISHED ? ESP_ERR_TIMEOUT : error;
                observation.sampledUs = -1;
                observation.present = error == ESP_ERR_NOT_FINISHED;
                publish(observation);
                configured = false;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(configured ? kPollMs : kRetryMs));
    }
}

/**
 * @brief Add a three-axis measurement or a null when it is unavailable.
 * @param[in,out] object Parent JSON object.
 * @param[in] name Field name.
 * @param[in] axes Measurements in x, y, z order.
 * @param[in] valid Whether the measurements are valid and fresh.
 * @return True when the field was added successfully.
 */
bool add_axes(cJSON* object, const char* name, const std::array<float, 3>& axes, bool valid)
{
    if (!valid)
        return cJSON_AddNullToObject(object, name) != nullptr;
    auto* values = cJSON_AddObjectToObject(object, name);
    return values && cJSON_AddNumberToObject(values, "x", axes[0])
           && cJSON_AddNumberToObject(values, "y", axes[1])
           && cJSON_AddNumberToObject(values, "z", axes[2]);
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Start the IMU task when the active profile has an IMU connection.
 * @return ESP_OK on successful startup or if the profile has no IMU, ESP_ERR_NO_MEM on failure.
 * @endcond
 */
esp_err_t imu_init()
{
    if (!board_profile_active().imu)
        return ESP_OK;
    if (xTaskCreate(worker, "fcplcn_imu", 4096, nullptr, 2, nullptr) == pdPASS)
        return ESP_OK;
    Observation failure;
    failure.error = ESP_ERR_NO_MEM;
    publish(failure);
    return failure.error;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Serialize the cached IMU observation with null values for expired samples.
 * @return Caller-owned status object, or nullptr without an IMU profile or on allocation failure.
 * @endcond
 */
cJSON* imu_status_json()
{
    const auto& imu = board_profile_active().imu;
    if (!imu)
        return nullptr;
    Observation observation;
    {
        const std::lock_guard<std::mutex> lock(mutex);
        observation = cached;
    }
    const bool valid =
        observation.sampledUs >= 0 && esp_timer_get_time() - observation.sampledUs < kFreshUs;
    const auto error = observation.sampledUs >= 0 && !valid ? ESP_ERR_TIMEOUT : observation.error;
    Json result(cJSON_CreateObject(), cJSON_Delete);
    if (!result || !cJSON_AddStringToObject(result.get(), "model", "QMI8658")
        || !cJSON_AddStringToObject(result.get(), "busId", imu->i2cBusId)
        || !cJSON_AddNumberToObject(result.get(), "address", imu->address)
        || !cJSON_AddBoolToObject(result.get(), "present", observation.present)
        || !cJSON_AddBoolToObject(result.get(), "valid", valid)
        || !cJSON_AddNumberToObject(result.get(), "error", error)
        || !add_axes(result.get(), "accelerationG", observation.sample.accelerationG, valid)
        || !add_axes(result.get(), "angularRateDps", observation.sample.angularRateDps, valid)
        || !(valid ? cJSON_AddNumberToObject(
                         result.get(), "temperatureC", observation.sample.temperatureC)
                   : cJSON_AddNullToObject(result.get(), "temperatureC"))
        || !(valid ? cJSON_AddNumberToObject(
                         result.get(), "updatedAtMs", observation.sampledUs / 1000)
                   : cJSON_AddNullToObject(result.get(), "updatedAtMs")))
        return nullptr;
    return result.release();
}
