/**
 * @file system_metrics.cpp
 * @brief Chip temperature plus reset, heap and task-supervision diagnostics.
 * @details The diagnostic sensor is serialized independently of control sensors; installation or
 * read failure does not prevent PLC startup and produces unknown JSON measurements.
 */
#include "system/system_metrics.h"

#include <cstdint>

#include "hardware/chip_temperature.h"
#include "esp_log.h"
#ifdef ESP_PLATFORM
#include "platform/runtime_supervisor.h"
#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_image_format.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#endif

namespace {
constexpr char kTag[] = "FCPLCn.metrics";

#ifdef ESP_PLATFORM
constexpr std::uint32_t kInternalRam = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
constexpr std::uint32_t kPsram = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;

struct FlashUsage {
    std::uint32_t totalBytes{};
    std::uint32_t imageBytes{};
    const esp_partition_t* partition{};
};

/** @brief Read measurements that stay constant for the lifetime of the running image.
 * @return Flash capacity and running image details. Missing measurements stay zero or null.
 */
FlashUsage read_flash_usage()
{
    FlashUsage usage{};
    if (esp_flash_get_physical_size(nullptr, &usage.totalBytes) != ESP_OK)
        usage.totalBytes = 0;
    usage.partition = esp_ota_get_running_partition();
    if (usage.partition) {
        const esp_partition_pos_t position{usage.partition->address, usage.partition->size};
        esp_image_metadata_t image{};
        if (esp_image_get_metadata(&position, &image) == ESP_OK && image.image_len <= position.size)
            usage.imageBytes = image.image_len;
    }
    return usage;
}

/**
 * @brief Describe the heap regions usable for byte allocations with these capabilities.
 * @param[out] memory Parent object for the diagnostic group.
 * @param[in] name Stable group identifier.
 * @param[in] caps Required heap capabilities.
 */
void add_heap_region(cJSON* memory, const char* name, std::uint32_t caps)
{
    if (heap_caps_get_total_size(caps) == 0) {
        cJSON_AddNullToObject(memory, name);
        return;
    }
    multi_heap_info_t info{};
    heap_caps_get_info(&info, caps);
    auto* region = cJSON_AddObjectToObject(memory, name);
    if (!region)
        return;
    cJSON_AddNumberToObject(region, "freeBytes", info.total_free_bytes);
    cJSON_AddNumberToObject(region, "minimumFreeBytes", info.minimum_free_bytes);
    cJSON_AddNumberToObject(region, "largestFreeBlockBytes", info.largest_free_block);
}

/**
 * @brief Translate the SDK reset reason to a stable diagnostic identifier.
 * @param[in] reason Reason captured by the ESP reset controller for this boot.
 * @return Process-lifetime technical name; unknown future codes use "unknown".
 */
const char* reset_name(esp_reset_reason_t reason)
{
    switch (reason) {
        case ESP_RST_POWERON:
            return "power_on";
        case ESP_RST_EXT:
            return "external";
        case ESP_RST_SW:
            return "software";
        case ESP_RST_PANIC:
            return "panic";
        case ESP_RST_INT_WDT:
            return "interrupt_watchdog";
        case ESP_RST_TASK_WDT:
            return "task_watchdog";
        case ESP_RST_WDT:
            return "watchdog";
        case ESP_RST_DEEPSLEEP:
            return "deep_sleep";
        case ESP_RST_BROWNOUT:
            return "brownout";
        case ESP_RST_SDIO:
            return "sdio";
        case ESP_RST_USB:
            return "usb";
        case ESP_RST_JTAG:
            return "jtag";
        case ESP_RST_EFUSE:
            return "efuse";
        case ESP_RST_PWR_GLITCH:
            return "power_glitch";
        case ESP_RST_CPU_LOCKUP:
            return "cpu_lockup";
        default:
            return "unknown";
    }
}
#endif
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Install and enable the internal temperature sensor if available.
 * @note Thread-safe and idempotent after success. Failure is nonfatal and leaves metrics unknown.
 * @endcond
 */
void system_metrics_init()
{
    const auto error = chip_temperature_init();
    if (error != ESP_OK)
        ESP_LOGW(kTag, "Chip temperature unavailable: %s", esp_err_to_name(error));
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Read chip temperature and target runtime/reset/heap diagnostics.
 * @param[in] include_memory Include detailed internal RAM and PSRAM statistics on ESP.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr if the root cannot be allocated.
 * @note Thread-safe. A failed/non-finite reading is JSON null and is never a control measurement.
 * @endcond
 */
cJSON* system_metrics_json([[maybe_unused]] bool include_memory)
{
    auto* json = cJSON_CreateObject();
    if (json == nullptr)
        return nullptr;
    if (const auto celsius = chip_temperature_read()) {
        cJSON_AddNumberToObject(json, "chipTemperatureC", *celsius);
    } else {
        cJSON_AddNullToObject(json, "chipTemperatureC");
    }
#ifdef ESP_PLATFORM
    cJSON_AddNumberToObject(json, "minimumFreeHeapBytes", esp_get_minimum_free_heap_size());
    cJSON_AddNumberToObject(
        json, "minimumFreeInternalHeapBytes", heap_caps_get_minimum_free_size(kInternalRam));
    if (include_memory) {
        if (auto* memory = cJSON_AddObjectToObject(json, "memory")) {
            add_heap_region(memory, "internal", kInternalRam);
            add_heap_region(memory, "psram", kPsram);
        }
    }
    const auto reason = esp_reset_reason();
    cJSON_AddStringToObject(json, "resetReason", reset_name(reason));
    cJSON_AddNumberToObject(json, "resetReasonCode", static_cast<int>(reason));
    auto* runtime = runtime_supervisor_json();
    if (!cJSON_AddItemToObject(json, "runtime", runtime))
        cJSON_Delete(runtime);
#endif
    return json;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Append flash capacity and running application size to a hardware snapshot.
 * @param[out] snapshot Hardware status object. Unavailable measurements are omitted.
 * @return True on success, false on JSON allocation failure.
 * @endcond
 */
bool system_metrics_add_flash([[maybe_unused]] cJSON* snapshot)
{
#ifdef ESP_PLATFORM
    static const auto usage = read_flash_usage();
    auto* flash = cJSON_AddObjectToObject(snapshot, "flash");
    return flash
           && (!usage.totalBytes || cJSON_AddNumberToObject(flash, "totalBytes", usage.totalBytes))
           && (!usage.imageBytes || cJSON_AddNumberToObject(flash, "imageBytes", usage.imageBytes))
           && (!usage.partition
               || (cJSON_AddNumberToObject(flash, "appPartitionBytes", usage.partition->size)
                   && cJSON_AddStringToObject(flash, "appPartitionLabel", usage.partition->label)));
#else
    return true;
#endif
}
