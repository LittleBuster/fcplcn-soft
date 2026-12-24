/** @file line_editor.cpp @brief USB CLI keyboard editing, command completion and session history.
 */
#include "cli/session.h"

#include <algorithm>
#include <string_view>
#include <vector>

namespace fcplcn::cli {
namespace {
using View = std::string_view;

/** @brief Take the next field, consuming its separator when present.
 * @param[in,out] text Remaining syntax or input.
 * @param separator Delimiter between fields.
 * @return First field, possibly empty.
 */
View take(View& text, View separator)
{
    const auto end = text.find(separator);
    const auto field = text.substr(0, end);
    text = end == View::npos ? View{} : text.substr(end + separator.size());
    return field;
}

/** @brief Visit the same syntax rows as '?', without reading device state or executing commands. */
class Completion final : public Help {
public:
    /** @brief Match complete words first, leaving the last one as a possibly empty prefix.
     * @param input Current command line up to the cursor.
     */
    explicit Completion(View input) : input_(input)
    {
        const auto start = input.find_last_of(' ');
        prefix = start == View::npos ? input : input.substr(start + 1);
    }

    /** @brief Spaced bars separate full phrases, unspaced bars separate choices for one word.
     * @param syntax Help command pattern.
     * @param description Unused explanation.
     */
    void help(View syntax, View description) override
    {
        (void)description;
        while (!syntax.empty())
            match(take(syntax, " | "));
    }

    View prefix;
    // The catalogue is in flash. Store views into its static literals, not copies.
    std::vector<View> choices;

private:
    View input_;

    /** @brief Match a phrase up to the cursor. Never suggest parameter labels or secret values.
     * @param syntax One phrase from the command catalogue.
     */
    void match(View syntax)
    {
        if (syntax.empty() || syntax.front() < 'a' || syntax.front() > 'z')
            return;
        auto input = input_;
        while (!syntax.empty()) {
            auto field = take(syntax, " ");
            if (field.size() > 2 && field.front() == '[' && field.back() == ']')
                field = field.substr(1, field.size() - 2);
            const auto start = input.find_first_not_of(' ');
            input = start == View::npos ? View{} : input.substr(start);
            const bool last = input.find(' ') == View::npos;
            const auto word = take(input, " ");
            bool accepted = false;
            while (!field.empty()) {
                const auto option = take(field, "|");
                if (option.empty())
                    continue;
                if (last) {
                    if (option.front() >= 'a' && option.front() <= 'z'
                        && option.substr(0, prefix.size()) == prefix
                        && std::find(choices.begin(), choices.end(), option) == choices.end())
                        choices.emplace_back(option);
                } else if (word == option || option == "N" || option == "ID") {
                    accepted = true;
                }
            }
            if (!accepted)
                break;
        }
    }
};
}  // namespace

/** @brief Complete the current word, or show alternatives and restore the typed line. */
void Session::complete()
{
    Completion matches(line_);
    help(matches);
    matches.help("help", {});
    auto& choices = matches.choices;
    if (choices.empty())
        return;

    std::sort(choices.begin(), choices.end());
    const auto& first = choices.front();
    const auto common =
        std::mismatch(first.begin(), first.end(), choices.back().begin(), choices.back().end())
            .first;
    const bool unique = choices.size() == 1 || first == matches.prefix;
    const auto prefix_size = matches.prefix.size();
    const auto suffix = first.substr(prefix_size, (common - first.begin()) - prefix_size);
    if (line_.size() + suffix.size() + (unique ? 1 : 0) > 1024)
        return;
    if (unique || !suffix.empty()) {
        line_ += suffix;
        out_.raw(suffix);
        if (unique) {
            line_ += ' ';
            out_.raw(" ");
        }
        return;
    }
    out_.line();
    out_.begin_response();
    std::size_t column = 0;
    for (const auto& choice : choices) {
        if (column + choice.size() + 2 > 80) {
            out_.line();
            column = 0;
        }
        out_.raw("  ");
        out_.print(choice);
        column += choice.size() + 2;
    }
    out_.line();
    out_.end_response();
    prompt();
    out_.print(line_);
}

/** @brief Keep at most ten short commands. Credentials and transfer frames bypass history.
 * @param args Parsed command words in an authenticated, echoing prompt.
 */
void Session::remember(const Args& args)
{
    constexpr std::size_t capacity = 10;
    if (line_.size() > 256 || (!history_.empty() && history_.back() == line_)
        || args[0] == "restore" || args[0] == "ota" || args[0] == "username")
        return;
    for (const auto& word : args) {
        if (word == "password" || word == "passwd" || word == "?")
            return;
    }
    if (history_.size() == capacity)
        history_.erase(history_.begin());
    history_.push_back(line_);
}

/** @brief Replace the editable text while preserving the original unfinished command.
 * @param older Up goes backwards. Down returns to the saved draft at offset zero.
 */
void Session::recall(bool older)
{
    if (older) {
        if (history_offset_ == history_.size())
            return;
        if (!history_offset_)
            draft_ = line_;
        ++history_offset_;
    } else {
        if (!history_offset_)
            return;
        --history_offset_;
    }
    for (unsigned char ch : line_) {
        if ((ch & 0xc0) != 0x80)
            out_.raw("\b \b");
    }
    line_ = history_offset_ ? history_[history_.size() - history_offset_] : draft_;
    out_.print(line_);
}

/** @brief End a browse operation and discard any partial keyboard escape sequence. */
void Session::reset_navigation()
{
    escape_ = Escape::None;
    history_offset_ = 0;
    draft_.clear();
}

/** @brief Consume ANSI arrow sequences, even across arbitrary USB packet boundaries.
 * @param ch Current byte.
 * @param editing Only command prompts can browse history.
 * @return Whether this byte was part of a terminal escape sequence.
 */
bool Session::escape_key(unsigned char ch, bool editing)
{
    if (ch == 0x1b) {
        escape_ = Escape::Start;
        return true;
    }
    if (escape_ == Escape::None)
        return false;
    if (escape_ == Escape::Start) {
        escape_ = ch == '[' || ch == 'O' ? Escape::Csi : Escape::None;
    } else if (ch >= 0x20 && ch <= 0x3f) {
        escape_ = Escape::Parameters;
    } else {
        if (editing && escape_ == Escape::Csi && (ch == 'A' || ch == 'B'))
            recall(ch == 'A');
        escape_ = Escape::None;
    }
    return true;
}
}  // namespace fcplcn::cli
