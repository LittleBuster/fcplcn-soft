/**
 * @file esp_rom_sys.h
 * @brief ROM delay interface backed by simulated time.
 */
#pragma once
#include <cstdint>
/**
 * @brief Model a ROM delay using the host fixture clock.
 * @param us Duration in microseconds.
 */
void esp_rom_delay_us(std::uint32_t us);
