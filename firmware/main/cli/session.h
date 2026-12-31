/** @file session.h @brief Single-user USB terminal, independent of the USB transport. */
#pragma once
#include <cstdint>
#include <optional>
#include "cli/maintenance.h"
#include "cli/rs485_cli.h"
#include "cli/settings.h"

namespace fcplcn::cli {
/** @brief Track login, command editing and configuration drafts for one USB terminal. */
class Session {
public:
    /** @brief Bind a session to its terminal sink.
     * @param[out] out Borrowed output writer that must outlive the session.
     */
    explicit Session(Output& out) : out_(out)
    {
        line_.reserve(1024);
    }

    /** @brief Check whether the terminal owns the USB output.
     * @return True during login and command processing, false while idle.
     */
    bool active() const
    {
        return state_ != State::Idle;
    }

    /** @brief Process USB input and cancel pending maintenance after five minutes of inactivity.
     * @param input Bytes received since the last call.
     * @param now_ms Monotonic uptime in milliseconds.
     * @param connected Whether the USB host is still attached.
     */
    void poll(std::string_view input, std::int64_t now_ms, bool connected);

private:
    enum class State { Idle, Login, Password, Command, NewPassword, Repeat, Current };
    State state_ = State::Idle;
    Output& out_;
    std::string line_, username_, mode_;
    std::optional<std::string> new_password_;
    std::uint64_t generation_ = 0;
    std::int64_t last_input_ = 0;
    bool cr_ = false, invalid_ = false;
    bool help_shown_ = false;
    enum class Escape { None, Start, Csi, Parameters };
    Escape escape_ = Escape::None;
    std::vector<std::string> history_;
    std::size_t history_offset_ = 0;
    std::string draft_;
    Settings settings_;
    Rs485Config rs485_;
    Maintenance maintenance_;

    void complete();
    bool escape_key(unsigned char ch, bool editing);
    void remember(const Args& args);
    void recall(bool older);
    void reset_navigation();
    void leave();
    void logout();
    void prompt();
    void finish_line(bool command);
    void submit();
    bool dispatch(const Args& args);
    void configure(const std::string& mode);
    void help(Help& out) const;
    void show_help(Help& out) const;
    void config_help(Help& out) const;
    bool show(const Args& args);
};
}  // namespace fcplcn::cli
