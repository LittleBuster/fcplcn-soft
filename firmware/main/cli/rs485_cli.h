/** @file rs485_cli.h @brief Session-local RS-485 settings for the authenticated USB console. */
#pragma once

#include <memory>
#include <string>
#include <vector>
#include "cJSON.h"

namespace fcplcn::cli {

class Help;
class Output;

/** @brief Report saved bus, server mappings, Modbus sensors and passive diagnostics. */
void show_rs485(Output& out);

/** @brief Edit one revision of the shared Meteo configuration without changing its sensors. */
class Rs485Config {
public:
    /** @brief Load a supported bus and preserve the complete writable Meteo snapshot. */
    bool begin(Output& out);
    /** @brief Stage an edit. Return false only for an unrecognized command. */
    bool set(const std::vector<std::string>& args, Output& out);
    /** @brief Validate and commit through the same revision check as the service web UI. */
    bool apply(Output& out);
    /** @brief Discard all edits without changing the PLC. */
    void reset();
    /** @brief Print settings accepted in this mode. */
    void help(Help& out) const;
    /** @brief Print the pending bus settings. */
    void show(Output& out) const;

private:
    std::unique_ptr<cJSON, decltype(&cJSON_Delete)> draft_{nullptr, cJSON_Delete};
};

}  // namespace fcplcn::cli
