/** @file clock_cli.h @brief Wall-clock commands for authenticated USB sessions. */
#pragma once

#include <string>
#include <vector>

namespace fcplcn::cli {

class Help;
class Output;

/** @brief Report the PLC clock, RTC, time zone and NTP settings. */
void show_clock(Output& out);

/** @brief Print the two supported time-setting forms. */
void clock_help(Help& out);

/** @brief Handle clock set with either a local date and time or a UTC epoch. */
bool clock_command(const std::vector<std::string>& args, Output& out);

}  // namespace fcplcn::cli
