/** @file settings.h @brief Revision-checked edits of the PLC's public device settings. */
#pragma once

#include <memory>
#include <string>
#include <vector>
#include "cli/output.h"

namespace fcplcn::cli {
/** @brief Parsed command and arguments, excluding the line terminator. */
using Args = std::vector<std::string>;
/** @brief Single-owner cJSON node released with cJSON_Delete. */
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/** @brief Show saved settings and live service status. Return false for another show handler. */
bool show_settings(const std::string& section, Output& out);
/** @brief Apply storage auto, sd or nvs with optional save and report backend status. */
void select_storage(const Args& args, Output& out);

/** @brief Session-local configuration draft. Only apply persists settings.
 * @note Reset the draft on logout, cancellation or successful commit.
 */
class Settings {
public:
    /** @brief Replace the draft with the selected public section and its current revision. */
    bool begin(const std::string& section, Output& out);
    /** @brief List commands available in this mode. */
    void help(Help& out) const;
    /** @brief Show unsaved values with passwords masked. */
    void show(Output& out) const;
    /** @brief Handle a nonempty edit command, possibly requesting hidden password input. */
    bool set(const Args& args, Output& out);

    /** @brief Check whether a setting is waiting for secret input.
     * @return True when the next line must be passed to password() without echo.
     */
    bool awaiting_password() const
    {
        return password_target_ != nullptr;
    }

    /** @brief Consume the pending secret line. Its buffer remains owned by the caller. */
    void password(const std::string& value, Output& out);
    /** @brief Commit against the original revision and schedule service changes on success. */
    bool apply(Output& out);
    /** @brief Forget staged credentials, pending prompts and edits. */
    void reset();

    /** @brief Wipe draft credentials when the session is destroyed. */
    ~Settings()
    {
        reset();
    }

private:
    std::string mode_;
    Json patch_{nullptr, cJSON_Delete};
    cJSON* password_target_ = nullptr;
};
}  // namespace fcplcn::cli
