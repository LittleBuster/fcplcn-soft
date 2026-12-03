/**
 * @file startup_config_codec.h
 * @brief Portable JSON encoding for an active board's startup settings.
 */
#pragma once

#include <cstddef>
#include <string>
#include <string_view>

#include "config/settings_store.h"

/// Upper bound for the complete JSON file, including its password-verifier section.
inline constexpr std::size_t kStartupConfigMaxBytes = 64 * 1024;

/** @brief Encode a coherent settings bundle without exporting a board selector or pin map. */
esp_err_t startup_config_encode(const SettingsSnapshot& snapshot, std::string& json);

/** @brief Validate a startup file for the active board and reconstruct its durable sections. */
esp_err_t
startup_config_decode(std::string_view json, const SettingsSnapshot& base, SettingsSnapshot& out);
