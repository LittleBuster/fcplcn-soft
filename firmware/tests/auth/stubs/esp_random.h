/**
 * @file esp_random.h
 * @brief Random byte source for host-only fixtures.
 */
#pragma once
#include <cstddef>
/** @brief Populate a random-byte request for the test service. */
void esp_fill_random(void*, std::size_t);
