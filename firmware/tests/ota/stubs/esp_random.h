/** @file esp_random.h @brief Host-only random-token adapter. */
#pragma once
#include <cstddef>
/** @brief Populate a random-byte request for the test service. */
void esp_fill_random(void*, std::size_t);
