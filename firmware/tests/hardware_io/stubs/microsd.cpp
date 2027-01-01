/**
 * @file microsd.cpp
 * @brief Removable card presence, mount and I/O failure simulation.
 */
#include "hardware/microsd.h"
#include "test_driver.h"

namespace {
bool inserted = false;
bool mounted = false;
bool busy = false;
esp_err_t mount_error = ESP_OK;
unsigned mount_attempts = 0;
}  // namespace

namespace io_test {
/**
 * @brief Set physical card presence and the next mount outcome.
 * @param present Whether the device should respond.
 * @param mountError Result to inject when mounting the card.
 */
void set_sd_card(bool present, esp_err_t mountError)
{
    inserted = present;
    mount_error = mountError;
}

/**
 * @brief Model an in-use card that cannot be remounted.
 * @param value Sample or setting supplied to the fixture.
 */
void set_sd_busy(bool value)
{
    busy = value;
}

/**
 * @brief Count attempts to mount the removable medium.
 * @return Number of card mount attempts.
 */
unsigned sd_mount_attempts()
{
    return mount_attempts;
}
}  // namespace io_test

namespace fcplcn::microsd {
/**
 * @brief Initialize the card-detection fixture.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t init_card_detect()
{
    return ESP_OK;
}

/**
 * @brief Sample the simulated card-detect input.
 * @param present Whether the device should respond.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t card_present(bool& present)
{
    present = inserted;
    return ESP_OK;
}

/**
 * @brief Attempt a card mount under the selected failure conditions.
 * @param responded Output indicating whether the card answered.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t mount(bool* responded)
{
    if (busy)
        return ESP_ERR_NOT_FINISHED;
    ++mount_attempts;
    if (responded)
        *responded = inserted;
    if (!inserted)
        return ESP_ERR_TIMEOUT;
    if (mount_error == ESP_OK)
        mounted = true;
    return mount_error;
}

/**
 * @brief Detach the simulated file system.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t unmount()
{
    if (busy)
        return ESP_ERR_NOT_FINISHED;
    mounted = false;
    return ESP_OK;
}

/**
 * @brief Check whether a mounted card continues to respond.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t probe_mounted_card()
{
    if (busy)
        return ESP_ERR_NOT_FINISHED;
    return mounted && inserted ? ESP_OK : ESP_ERR_TIMEOUT;
}

/**
 * @brief Read the current card and file-system diagnostics.
 * @param result Destination for the result of the operation.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t info(FileSystemInfo& result)
{
    if (busy)
        return ESP_ERR_NOT_FINISHED;
    if (!mounted || !inserted)
        return ESP_ERR_INVALID_STATE;
    result = {32'000'000'000, 30'000'000'000};
    return ESP_OK;
}
}  // namespace fcplcn::microsd
