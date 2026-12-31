/**
 * @file esp_system.h
 * @brief ESP system services replaced by test hooks.
 */
#pragma once
#include <cstdint>
/**
 * @brief Return the available heap size modeled by the fixture.
 * @return Simulated free heap size in bytes.
 */
std::uint32_t esp_get_free_heap_size();
