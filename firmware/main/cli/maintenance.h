/** @file maintenance.h @brief Confirmed maintenance commands for a single USB console session. */
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace fcplcn::cli {
class Help;
class Output;

/** @brief Keep the confirmation and transfer state of one privileged USB operation. */
class Maintenance {
public:
    /** @brief Handle a privileged command. Return false for commands owned by another handler. */
    bool command(const std::vector<std::string>& args, Output& out);

    /** @brief Check whether the session must route hidden input to consume().
     * @return True until the current confirmation or upload finishes or is cancelled.
     */
    bool active() const
    {
        return action_ != Action::None;
    }

    /** @brief Process a confirmation or a bounded Base64 frame after checking the session. */
    void consume(const std::string& line, Output& out);
    /** @brief Cancel the local upload and forget partially received settings and credentials. */
    void reset();
    /** @brief Print maintenance commands for the privileged menu. */
    void help(Help& out) const;

private:
    enum class Action { None, Backup, Restore, Ota, Reboot, FactoryReset };
    Action action_ = Action::None;
    bool receiving_ = false;
    std::size_t size_ = 0, received_ = 0;
    std::uint32_t revision_ = 0, crc_ = 0;
    std::string sha_, upload_id_, document_;

    const char* confirmation() const;
    bool start_upload(Output& out);
    bool append(const std::string& line, Output& out);
    void finish(Output& out);
};
}  // namespace fcplcn::cli
