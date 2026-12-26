/**
 * @file hardware_cli.h
 * @brief Read-only hardware diagnostics for the authenticated USB console.
 */
#pragma once

#include <string_view>

namespace fcplcn::cli {

class Help;
class Output;

/** @brief Print available hardware show commands and their descriptions.
 * @param[out] out Console receiving the help text.
 */
void hardware_help(Help& out);

/** @brief Show the selected hardware page section or a complete snapshot.
 * @param[in] section One lowercase token after show.
 * @param[out] out Console receiving diagnostics without device control.
 * @return False for an unknown section, with no output or device access.
 */
bool show_hardware(std::string_view section, Output& out);

}  // namespace fcplcn::cli
