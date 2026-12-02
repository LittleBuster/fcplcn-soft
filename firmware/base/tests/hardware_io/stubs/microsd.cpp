#include "hardware/microsd.h"
#include "test_driver.h"

namespace {
bool inserted = false;
bool mounted = false;
esp_err_t mount_error = ESP_OK;
unsigned mount_attempts = 0;
}  // namespace

namespace io_test {
void set_sd_card(bool present, esp_err_t mountError)
{
    inserted = present;
    mount_error = mountError;
}

unsigned sd_mount_attempts()
{
    return mount_attempts;
}
}  // namespace io_test

namespace fcplcn::microsd {
esp_err_t init_card_detect()
{
    return ESP_OK;
}

esp_err_t card_present(bool& present)
{
    present = inserted;
    return ESP_OK;
}

esp_err_t mount(bool* responded)
{
    ++mount_attempts;
    if (responded)
        *responded = inserted;
    if (!inserted)
        return ESP_ERR_TIMEOUT;
    if (mount_error == ESP_OK)
        mounted = true;
    return mount_error;
}

esp_err_t unmount()
{
    mounted = false;
    return ESP_OK;
}

esp_err_t probe_mounted_card()
{
    return mounted && inserted ? ESP_OK : ESP_ERR_TIMEOUT;
}

esp_err_t info(FileSystemInfo& result)
{
    if (!mounted || !inserted)
        return ESP_ERR_INVALID_STATE;
    result = {32'000'000'000, 30'000'000'000};
    return ESP_OK;
}
}  // namespace fcplcn::microsd
