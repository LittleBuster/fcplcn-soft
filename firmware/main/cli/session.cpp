/** @file session.cpp @brief Authenticated command modes and bounded USB line editing. */
#include "cli/session.h"
#include "cli/clock_cli.h"
#include "cli/hardware_cli.h"
#include "product_identity.h"
#include "security/auth.h"
#include "system/firmware_update.h"

namespace fcplcn::cli {
namespace {
/** @brief Erase user input before returning the buffer to the allocator.
 * @param[in,out] text Session-owned text.
 */
void erase(std::string& text)
{
    volatile char* bytes = text.data();
    for (std::size_t i = 0; i < text.size(); ++i)
        bytes[i] = 0;
    text.clear();
}

/** @brief Parse command words, allowing quoted names with spaces. Never parse passwords.
 * @param[in] line Plain command input without its terminator.
 * @return Up to eight arguments or an empty list for malformed input.
 */
Args words(std::string_view line)
{
    Args args;
    while (true) {
        const auto start = line.find_first_not_of(" \t");
        if (start == line.npos)
            break;
        if (args.size() == 8)
            return {};
        line.remove_prefix(start);
        const bool quote = line.front() == '"';
        if (quote)
            line.remove_prefix(1);
        auto end = quote ? line.find('"') : line.find_first_of(" \t");
        if (quote
            && (end == line.npos
                || (end + 1 < line.size() && line[end + 1] != ' ' && line[end + 1] != '\t')))
            return {};
        args.emplace_back(line.substr(0, end));
        if (end == line.npos)
            break;
        line.remove_prefix(end + (quote ? 1 : 0));
    }
    if (!args.empty()) {
        for (auto& ch : args.front()) {
            if (ch >= 'A' && ch <= 'Z')
                ch += 'a' - 'A';
        }
    }
    return args;
}

/** @brief Report a login or account update rejection without exposing credentials.
 * @param result Authentication outcome.
 * @return Static terminal message.
 */
const char* reason(AuthResult result)
{
    switch (result) {
        case AuthResult::RateLimited:
            return "Слишком много попыток. Подождите перед повторным входом.";
        case AuthResult::StorageError:
            return "Не удалось записать учётную запись.";
        case AuthResult::InternalError:
            return "Служба входа недоступна.";
        case AuthResult::InvalidInput:
            return "Проверьте длину и формат логина и пароля.";
        default:
            return "Неверный логин или пароль.";
    }
}
}  // namespace

/** @brief Cancel every pending edit and return to the privileged prompt. */
void Session::leave()
{
    if (new_password_)
        erase(*new_password_);
    new_password_.reset();
    username_.clear();
    mode_.clear();
    settings_.reset();
    rs485_.reset();
    maintenance_.reset();
    state_ = State::Command;
}

/** @brief Discard credentials, pending work and partial input, and release USB to logging. */
void Session::logout()
{
    leave();
    generation_ = 0;
    state_ = State::Idle;
    erase(line_);
    history_.clear();
    reset_navigation();
    help_shown_ = false;
    invalid_ = false;
}

/** @brief Print the prompt for the next field, preserving the active submode. */
void Session::prompt()
{
    if (maintenance_.active())
        return;
    if (settings_.awaiting_password()) {
        out_.print("Password: ");
        return;
    }
    switch (state_) {
        case State::Idle:
            break;
        case State::Login:
            out_.print("login: ");
            break;
        case State::Password:
            out_.print("Password: ");
            break;
        case State::NewPassword:
            out_.print("New password: ");
            break;
        case State::Repeat:
            out_.print("Repeat password: ");
            break;
        case State::Current:
            out_.print("Current password: ");
            break;
        case State::Command:
            out_.print(FCPLCN_PRODUCT_NAME);
            if (mode_ == "conf")
                out_.print(" conf");
            else if (!mode_.empty()) {
                out_.print(" conf(");
                out_.print(mode_);
                out_.print(")");
            }
            out_.print("# ");
            break;
    }
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Handle physical disconnect, command editing and CR/LF normalization.
 * @param input Bytes received in one driver read.
 * @param now_ms Monotonic time in milliseconds.
 * @param connected Current USB host presence.
 * @endcond
 */
void Session::poll(std::string_view input, std::int64_t now_ms, bool connected)
{
    if (!connected)
        cr_ = false;
    if (!connected || (generation_ && !auth_console_valid(generation_))) {
        if (active()) {
            logout();
            if (connected)
                out_.raw("\nСеанс завершён. Для входа нажмите Enter.\n");
        }
        return;
    }
    // Expire only a pending confirmation or upload. Do not retain an OTA
    // reservation indefinitely, or interpret a late transfer frame as a command.
    if (maintenance_.active() && now_ms - last_input_ >= 300'000) {
        maintenance_.reset();
        erase(line_);
        reset_navigation();
        invalid_ = false;
        out_.raw("\nERR Операция отменена после 5 минут без ввода.\n");
        prompt();
        return;
    }
    for (unsigned char ch : input) {
        last_input_ = now_ms;
        const bool skip = cr_ && ch == '\n';
        cr_ = ch == '\r';
        if (skip)
            continue;
        const bool enter = ch == '\r' || ch == '\n';
        if (help_shown_) {
            help_shown_ = false;
            if (enter)
                continue;
        }
        if (!active()) {
            if (enter) {
                state_ = State::Login;
                out_.raw("\n" FCPLCN_PRODUCT_NAME " | " FCPLCN_PRODUCT_FULL_NAME "\n");
                prompt();
            }
            continue;
        }
        const bool editing =
            state_ == State::Command && !settings_.awaiting_password() && !maintenance_.active();
        const bool echo = state_ == State::Login || editing;
        if (enter || ch == 3 || ch == 4)
            reset_navigation();
        if (ch == 3 || ch == 4) {
            erase(line_);
            invalid_ = false;
            out_.line();
            if (!generation_ || ch == 4)
                logout();
            else
                leave();
            prompt();
            continue;
        }
        if (enter) {
            if (!maintenance_.active())
                out_.line();
            finish_line(editing);
            continue;
        }
        if (invalid_)
            continue;
        if (escape_key(ch, editing))
            continue;
        if (ch == '\t') {
            if (editing)
                complete();
        } else if (ch == 8 || ch == 127) {
            if (!line_.empty()) {
                auto i = line_.size() - 1;
                while (i && (line_[i] & 0xc0) == 0x80)
                    --i;
                while (line_.size() > i) {
                    line_.back() = 0;
                    line_.pop_back();
                }
                if (echo)
                    out_.raw("\b \b");
            }
        } else if (editing && ch == '?'
                   && (line_.empty() || line_ == "show " || line_ == "conf ")) {
            reset_navigation();
            help_shown_ = true;
            out_.line("?");
            line_ += '?';
            finish_line(true);
        } else if (ch < 32 || line_.size() >= 1024) {
            invalid_ = true;
        } else {
            line_.push_back(static_cast<char>(ch));
            if (echo)
                out_.raw(std::string_view(&line_.back(), 1));
        }
    }
}

/** @brief Finish Enter and immediate help with the same response layout.
 * @param command Whether this is an interactive command rather than a password or transfer frame.
 */
void Session::finish_line(bool command)
{
    if (command)
        out_.begin_response();
    if (invalid_) {
        out_.line("Строка слишком длинная или содержит управляющие символы. Ввод отменён.");
        if (generation_)
            leave();
        else
            state_ = State::Login;
    } else {
        submit();
    }
    if (command)
        out_.end_response(!maintenance_.active());
    invalid_ = false;
    erase(line_);
    prompt();
}

/** @brief Check authorization again for every line, including confirmations and file frames. */
void Session::submit()
{
    if (state_ == State::Login) {
        if (!line_.empty()) {
            username_ = line_;
            state_ = State::Password;
        }
        return;
    }
    if (state_ == State::Password) {
        const auto result = auth_console_login(username_, line_, generation_);
        username_.clear();
        if (result != AuthResult::Ok) {
            generation_ = 0;
            state_ = State::Login;
            out_.line(reason(result));
        } else {
            state_ = State::Command;
            out_.line("Справка — ? или help. Tab — дополнение, ↑/↓ — история. Выход — exit.");
        }
        return;
    }
    if (!auth_console_valid(generation_)) {
        logout();
        out_.line("Сеанс завершён.");
    } else if (maintenance_.active()) {
        maintenance_.consume(line_, out_);
    } else if (settings_.awaiting_password()) {
        settings_.password(line_, out_);
    } else if (state_ == State::NewPassword) {
        if (line_.empty() || line_.size() > 128) {
            out_.line("Нужно 1–128 байт. Для удаления пароля используйте no password.");
            state_ = State::Command;
        } else {
            new_password_.emplace(line_);
            state_ = State::Repeat;
        }
    } else if (state_ == State::Repeat) {
        if (line_ != *new_password_) {
            erase(*new_password_);
            new_password_.reset();
            out_.line("Пароли не совпадают. Новый пароль отменён.");
        } else {
            out_.line("Пароль подготовлен. Для сохранения выполните apply.");
        }
        state_ = State::Command;
    } else if (state_ == State::Current) {
        const auto result = auth_change_user(line_, username_, new_password_);
        if (result == AuthResult::Ok) {
            out_.line("Учётная запись изменена. Нажмите Enter для повторного входа.");
            logout();
        } else {
            out_.line(reason(result));
            state_ = State::Command;
        }
    } else if (!line_.empty()) {
        auto args = words(line_);
        if (args.empty())
            out_.line("Проверьте аргументы и кавычки.");
        else {
            if (dispatch(args) && state_ == State::Command && !maintenance_.active()
                && !settings_.awaiting_password())
                remember(args);
        }
    }
}

/** @brief List live diagnostics at the main prompt.
 * @param out Destination for formatted help or command completion.
 */
void Session::show_help(Help& out) const
{
    out.help("show user", "Логин администратора");
    out.help("show network", "Все сетевые подключения");
    out.help("show wifi", "Клиент Wi-Fi и точка доступа");
    out.help("show ethernet", "Параметры и состояние Ethernet");
    out.help("show hub", "Подключение к локальному MQTT-брокеру");
    out.help("show rs485", "Шина, каналы Modbus и диагностика");
    out.help("show system", "Состояние и настройки системы");
    out.help("show version", "Устройство и версия прошивки");
    out.help("show firmware", "Разделы и состояние обновления");
    out.help("show clock | show time", "Время ПЛК, RTC и синхронизация");
    out.help("show profiles", "Доступные модели плат");
    out.help("show display", "Датчики на экране ПЛК");
    out.help("show config-storage", "Источник и место записи настроек");
    out.help("show running-config", "Настройки устройства без паролей");
    hardware_help(out);
}

/** @brief List configuration commands with the prefix appropriate to the current mode.
 * @param out Destination for formatted help or command completion.
 */
void Session::config_help(Help& out) const
{
    const bool root = mode_.empty();
    out.help(root ? "conf wifi" : "wifi", "Клиент Wi-Fi и точка доступа");
    out.help(root ? "conf ethernet" : "ethernet", "Сеть Ethernet");
    out.help(root ? "conf hub" : "hub", "Локальный MQTT-брокер");
    out.help(root ? "conf rs485" : "rs485", "Шина RS-485 и Modbus RTU");
    out.help(root ? "conf user" : "user", "Логин и пароль администратора");
    out.help(root ? "conf system" : "system", "Устройство, экран, часовой пояс и NTP");
}

/** @brief Print commands valid in the current mode.
 * @param out Destination for formatted help or command completion.
 */
void Session::help(Help& out) const
{
    if (mode_.empty() || mode_ == "conf") {
        if (mode_.empty())
            out.help("conf | configure terminal", "Открыть меню настройки");
        config_help(out);
        if (mode_.empty()) {
            clock_help(out);
            out.help("storage auto|sd|nvs [save]", "Выбор хранилища, save записывает копию");
            maintenance_.help(out);
            show_help(out);
        }
    } else {
        if (mode_ == "rs485")
            rs485_.help(out);
        else if (mode_ == "user") {
            out.help("username <логин>", "Имя для веба и USB");
            out.help("password | passwd", "Ввести и повторить новый пароль");
            out.help("no password", "Удалить пароль после apply");
        } else
            settings_.help(out);
        out.help("apply | write", "Сохранить и завершить настройку");
    }
    out.help("exit",
             mode_.empty() ? "Завершить сеанс и перейти к login"
                           : "На уровень выше, отменить черновик");
    out.help("end | Ctrl+C", "Отменить ввод и вернуться в #");
    out.help("logout | Ctrl+D", "Завершить сеанс и открыть журнал");
}

/** @brief Open one editable snapshot or the configuration menu.
 * @param mode Requested section name.
 */
void Session::configure(const std::string& mode)
{
    if (mode == "?" || mode == "help") {
        config_help(out_);
        return;
    }
    if (mode == "user")
        username_ = auth_get_username();
    else if (mode == "rs485") {
        if (!rs485_.begin(out_))
            return;
    } else if (mode == "wifi" || mode == "ethernet" || mode == "hub" || mode == "system") {
        if (!settings_.begin(mode, out_))
            return;
    } else if (mode != "conf") {
        out_.line("Неизвестный раздел. Справка — conf ?");
        return;
    }
    mode_ = mode;
    if (mode != "conf")
        out_.line("Черновик. Сохранить — apply, отменить — end, команды — ?.");
}

/** @brief Show a draft or an authenticated diagnostic section.
 * @param args Parsed command words starting with show.
 * @return True when the command is recognized.
 */
bool Session::show(const Args& args)
{
    const bool list = (args.size() == 1 && (mode_.empty() || mode_ == "conf"))
                      || (args.size() == 2 && (args[1] == "?" || args[1] == "help"));
    if (list) {
        if (mode_.empty())
            show_help(out_);
        else
            out_.line("Для списка команд просмотра вернитесь в основной режим командой end.");
        return true;
    }
    if (args.size() == 1) {
        if (mode_ == "rs485")
            rs485_.show(out_);
        else if (mode_ == "user") {
            out_.print("login: ");
            out_.line(username_);
            out_.line(!new_password_           ? "Пароль без изменений"
                      : new_password_->empty() ? "Пароль будет удалён"
                                               : "Будет задан новый пароль");
        } else
            settings_.show(out_);
        return true;
    }
    if (args.size() != 2)
        return false;
    const auto& section = args[1];
    if (section == "user") {
        out_.print("login: ");
        out_.line(auth_get_username());
    } else if (section == "rs485")
        show_rs485(out_);
    else if (section == "clock" || section == "time")
        show_clock(out_);
    else if (section == "firmware")
        return maintenance_.command(args, out_);
    else
        return show_settings(section, out_) || show_hardware(section, out_);
    return true;
}

/** @brief Dispatch complete commands without ever treating secret input as a command.
 * @param args Nonempty argument list with a lowercase verb.
 * @return True when a command handler recognized the line.
 */
bool Session::dispatch(const Args& args)
{
    const auto& cmd = args[0];
    const bool single = args.size() == 1;
    const bool menu = mode_.empty() || mode_ == "conf";
    if (single && (cmd == "?" || cmd == "help"))
        help(out_);
    else if (single && (cmd == "logout" || (cmd == "exit" && mode_.empty()))) {
        out_.line("Сеанс завершён.");
        logout();
        if (cmd == "exit")
            state_ = State::Login;
    } else if (single && (cmd == "exit" || cmd == "end")) {
        const bool back = cmd == "exit" && !menu;
        leave();
        if (back)
            mode_ = "conf";
    } else if (cmd == "show" && show(args)) {
        return true;
    } else if (menu && (cmd == "conf" || cmd == "configure") && args.size() <= 2) {
        configure(single || args[1] == "terminal" ? "conf" : args[1]);
    } else if (mode_ == "conf" && single) {
        configure(cmd);
    } else if (mode_.empty() && cmd == "storage") {
        select_storage(args, out_);
    } else if (mode_.empty() && (clock_command(args, out_) || maintenance_.command(args, out_))) {
        return true;
    } else if (!menu && single && (cmd == "apply" || cmd == "write")) {
        if (mode_ == "user") {
            if (firmware_update_busy())
                out_.line("Дождитесь завершения обновления прошивки.");
            else
                state_ = State::Current;
        } else if (mode_ == "rs485" ? rs485_.apply(out_) : settings_.apply(out_)) {
            leave();
            out_.line("Настройки сохранены.");
        }
    } else if (mode_ == "user" && cmd == "username" && args.size() == 2) {
        username_ = args[1];
    } else if (mode_ == "user" && single && (cmd == "password" || cmd == "passwd")) {
        if (new_password_)
            erase(*new_password_);
        new_password_.reset();
        state_ = State::NewPassword;
    } else if (mode_ == "user" && args == Args{"no", "password"}) {
        if (new_password_)
            erase(*new_password_);
        new_password_.emplace();
        out_.line("После apply вход будет без пароля.");
    } else if (!menu && mode_ != "user"
               && (mode_ == "rs485" ? rs485_.set(args, out_) : settings_.set(args, out_))) {
        return true;
    } else {
        out_.line("Неизвестная команда или неверные аргументы. Справка — ?.");
        return false;
    }
    return true;
}
}  // namespace fcplcn::cli
