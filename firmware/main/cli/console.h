/** @file console.h @brief USB command service startup. */
#pragma once
#include "esp_err.h"

namespace fcplcn::cli {
/** @brief Start the single USB command task after account and controller initialization. */
esp_err_t start();
}  // namespace fcplcn::cli
