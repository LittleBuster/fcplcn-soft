/**
 * @file esp_mac.h
 * @brief Minimal MAC address API for deterministic device identity.
 */
#pragma once

#include <cstdint>
#include "esp_err.h"

enum esp_mac_type_t { ESP_MAC_WIFI_STA = 0 };

/**
 * @brief Supply the simulated device address for identity checks.
 * @param mac Buffer receiving the simulated MAC address.
 * @param type Selected device or operation type.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t esp_read_mac(std::uint8_t* mac, esp_mac_type_t type);
