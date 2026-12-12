/**
 * @file qmi8658.cpp
 * @brief Bounded, serialized QMI8658 access over the shared I²C bus.
 */
#include "qmi8658.h"
#include "board_profile.h"
#include "hardware_io.h"

#include <mutex>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
constexpr std::uint8_t kWhoAmI = 0x00;
constexpr std::uint8_t kChipId = 0x05;
constexpr std::uint8_t kControl1 = 0x02;
constexpr std::uint8_t kControl2 = 0x03;
constexpr std::uint8_t kControl7 = 0x08;
constexpr std::uint8_t kControl8 = 0x09;
constexpr std::uint8_t kControl9 = 0x0a;
constexpr std::uint8_t kCal1 = 0x0b;
constexpr std::uint8_t kStatus = 0x2d;
constexpr std::uint8_t kTemperature = 0x33;
constexpr std::uint8_t kCommandDone = 0x80;
constexpr std::uint8_t kDataAvailable = 0x04;
constexpr std::uint8_t kDataLocked = 0x02;
constexpr std::uint8_t kEnableSixAxesAndLocking = 0x83;
constexpr std::uint8_t kPollCommandStatus = 0x80;
constexpr std::uint8_t kAutoIncrementLittleEndian = 0x40;
constexpr std::uint8_t kDisableClockGating = 0x12;
constexpr std::uint8_t kAccel4g = 0x10;
constexpr std::uint8_t kGyro512dps = 0x50;
constexpr std::uint8_t kOdr56Hz = 0x07;
std::mutex mutex;

/**
 * @brief Write one IMU register over the shared I²C bus.
 * @param[in] imu Active profile's IMU connection.
 * @param[in] reg Register address.
 * @param[in] value Byte to write.
 * @return Shared I²C write result.
 */
esp_err_t write(const BoardImu& imu, std::uint8_t reg, std::uint8_t value)
{
    return hardware_i2c_write(imu.i2cBusId, imu.address, reg, &value, 1);
}

/**
 * @brief Read one IMU register over the shared I²C bus.
 * @param[in] imu Active profile's IMU connection.
 * @param[in] reg Register address.
 * @param[out] value Register contents on success.
 * @return Shared I²C read result.
 */
esp_err_t read(const BoardImu& imu, std::uint8_t reg, std::uint8_t& value)
{
    return hardware_i2c_read(imu.i2cBusId, imu.address, reg, &value, 1);
}

/**
 * @brief Poll the CTRL9 handshake with a bounded number of I²C transactions.
 * @param[in] imu Active profile's IMU connection.
 * @param[in] done Expected value of the command-done bit.
 * @return ESP_OK when the bit matches, ESP_ERR_TIMEOUT otherwise, or an I²C error.
 */
esp_err_t wait_command_state(const BoardImu& imu, bool done)
{
    constexpr unsigned attempts = 8;
    for (unsigned attempt = 0; attempt < attempts; ++attempt) {
        std::uint8_t status = 0;
        const auto error = read(imu, kStatus, status);
        if (error != ESP_OK)
            return error;
        if (((status & kCommandDone) != 0) == done)
            return ESP_OK;
        if (attempt + 1U < attempts)
            vTaskDelay(1);
    }
    return ESP_ERR_TIMEOUT;
}

/**
 * @brief Disable AHB clock gating as required for coherent I²C sampling.
 * @param[in] imu Active profile's IMU connection.
 * @return ESP_OK after the command is acknowledged and cleared, or the first error.
 */
esp_err_t disable_clock_gating(const BoardImu& imu)
{
    auto error = write(imu, kControl9, 0);  // Clear a handshake left by an interrupted setup.
    if (error == ESP_OK)
        error = wait_command_state(imu, false);
    if (error == ESP_OK)
        error = write(imu, kCal1, 1);
    if (error == ESP_OK)
        error = write(imu, kControl9, kDisableClockGating);
    if (error == ESP_OK)
        error = wait_command_state(imu, true);
    if (error == ESP_OK)
        error = write(imu, kControl9, 0);
    return error == ESP_OK ? wait_command_state(imu, false) : error;
}

/**
 * @brief Decode a signed little-endian 16-bit measurement.
 * @param[in] bytes Readable buffer of at least two bytes.
 * @return Sign-extended measurement value.
 */
int signed_word(const std::uint8_t* bytes)
{
    const int bits = bytes[0] | (static_cast<int>(bytes[1]) << 8);
    return bits >= 0x8000 ? bits - 0x10000 : bits;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Identify the chip and configure its six axes and coherent sampling.
 * @param[in] imu Active profile's IMU connection.
 * @param[out] present Whether the expected chip ID was read.
 * @return ESP_OK after configuration and readback, or the first error.
 * @endcond
 */
esp_err_t qmi8658_configure(const BoardImu& imu, bool& present)
{
    const std::lock_guard<std::mutex> lock(mutex);
    std::uint8_t id = 0;
    auto error = read(imu, kWhoAmI, id);
    present = error == ESP_OK && id == kChipId;
    if (!present)
        return error == ESP_OK ? ESP_ERR_INVALID_RESPONSE : error;

    error = write(imu, kControl7, 0);
    if (error == ESP_OK)
        error = write(imu, kControl1, kAutoIncrementLittleEndian);
    const std::uint8_t scales[] = {kAccel4g | kOdr56Hz, kGyro512dps | kOdr56Hz};
    if (error == ESP_OK)
        error = hardware_i2c_write(imu.i2cBusId, imu.address, kControl2, scales, sizeof(scales));
    if (error == ESP_OK)
        error = write(imu, kControl8, kPollCommandStatus);
    if (error == ESP_OK)
        error = disable_clock_gating(imu);
    if (error == ESP_OK)
        error = write(imu, kControl7, kEnableSixAxesAndLocking);
    if (error != ESP_OK)
        return error;

    std::uint8_t control = 0;
    error = read(imu, kControl7, control);
    if (error != ESP_OK)
        return error;
    return control == kEnableSixAxesAndLocking ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read temperature, acceleration and angular rate from one locked sample.
 * @param[in] imu Active profile's IMU connection.
 * @param[out] reading Converted measurements, unchanged on error.
 * @return ESP_OK on success, ESP_ERR_NOT_FINISHED without a locked sample, or an I²C error.
 * @endcond
 */
esp_err_t qmi8658_read(const BoardImu& imu, Qmi8658Reading& reading)
{
    const std::lock_guard<std::mutex> lock(mutex);
    std::uint8_t status = 0;
    auto error = read(imu, kStatus, status);
    if (error != ESP_OK)
        return error;
    if ((status & (kDataAvailable | kDataLocked)) == 0)
        return ESP_ERR_NOT_FINISHED;
    if ((status & kDataLocked) == 0) {
        // A second transaction is longer than the 12 µs lock delay at this ODR.
        error = read(imu, kStatus, status);
        if (error != ESP_OK)
            return error;
        if ((status & kDataLocked) == 0)
            return ESP_ERR_NOT_FINISHED;
    }

    // Reading the final gyro byte releases the chip's snapshot lock.
    std::uint8_t bytes[14]{};
    error = hardware_i2c_read(imu.i2cBusId, imu.address, kTemperature, bytes, sizeof(bytes));
    if (error != ESP_OK)
        return error;
    reading.temperatureC = signed_word(bytes) / 256.0F;
    for (std::size_t axis = 0; axis < reading.accelerationG.size(); ++axis) {
        reading.accelerationG[axis] = signed_word(bytes + 2 + axis * 2) / 8192.0F;
        reading.angularRateDps[axis] = signed_word(bytes + 8 + axis * 2) / 64.0F;
    }
    return ESP_OK;
}
