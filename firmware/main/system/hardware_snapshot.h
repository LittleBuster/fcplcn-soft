/**
 * @file hardware_snapshot.h
 * @brief Combine nonsecret service diagnostics from the active PLC hardware profile.
 */
#pragma once

#include "controllers/socket_controller.h"
#include "hardware/board_profile.h"
#include "hardware/hardware_io.h"
#include "system/system_metrics.h"
#include "time/rtc_clock.h"
#include <memory>
#include <string_view>

namespace fcplcn {

/** @brief Select the last state transaction or an explicit I2C journal check. */
enum class StorageCheck {
    Cached,  ///< Preserve the last transaction error for diagnostics.
    Probe,  ///< Read and verify state memory as requested by the hardware page.
};

/**
 * @brief Decode the optional relay assignment token without copying the JSON string.
 * @param[in] body Borrowed hardware command object.
 * @param[out] token View valid while the request lives, empty only for a legacy request.
 * @return False if a present token is empty, oversized or not a string.
 */
inline bool read_relay_config(const cJSON* body, std::string_view& token)
{
    const auto* field = cJSON_GetObjectItemCaseSensitive(body, "relayConfig");
    token = {};
    if (!field)
        return true;
    const auto* value = cJSON_GetStringValue(field);
    if (!value)
        return false;
    token = value;
    return !token.empty() && token.size() <= kRelayConfigMaxBytes;
}

/**
 * @brief Combine I/O readback, RTC, profile pins, state memory and flash usage.
 * @param[in] check Whether to verify the state journal over I2C.
 * @return Owned object for cJSON_Delete(), or nullptr on allocation failure.
 * @note No relay write, device scan or state restoration is requested.
 */
inline cJSON* hardware_snapshot(StorageCheck check)
{
    // An edit during readback must invalidate this snapshot, not bind old levels to a new owner.
    const auto relay_config = controllers_relay_config();
    std::unique_ptr<cJSON, decltype(&cJSON_Delete)> root(hardware_io_status_json(), cJSON_Delete);
    const auto add = [&](const char* key, cJSON* value) {
        if (cJSON_AddItemToObject(root.get(), key, value))
            return true;
        cJSON_Delete(value);
        return false;
    };
    if (!root || !cJSON_AddStringToObject(root.get(), "relayConfig", relay_config.c_str())
        || !add("rtc", rtc_clock_status_json())
        || !add("pinMap", board_profile_pin_map_json(board_profile_active()))
        || !add("stateStorage",
                check == StorageCheck::Probe ? controllers_probe_state_storage_json()
                                             : controllers_state_storage_json())
        || !system_metrics_add_flash(root.get()))
        return nullptr;
    return root.release();
}

}  // namespace fcplcn
