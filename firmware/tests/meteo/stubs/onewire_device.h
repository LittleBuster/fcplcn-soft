/**
 * @file onewire_device.h
 * @brief Discovery iterator for simulated 1-Wire devices.
 */
#pragma once
#include "onewire_bus.h"
struct FakeIterator;
using onewire_device_iter_handle_t = FakeIterator*;

struct onewire_device_t {
    onewire_bus_handle_t bus;
    std::uint64_t address;
};

/**
 * @brief Start an enumeration of devices on the test bus.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t onewire_new_device_iter(onewire_bus_handle_t, onewire_device_iter_handle_t*);
/**
 * @brief Release the device discovery iterator.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t onewire_del_device_iter(onewire_device_iter_handle_t);
/**
 * @brief Advance to the next simulated device.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t onewire_device_iter_get_next(onewire_device_iter_handle_t, onewire_device_t*);
