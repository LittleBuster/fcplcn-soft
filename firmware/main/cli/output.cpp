/** @file output.cpp @brief Escaped text and bounded JSON rendering for the USB console. */
#include "cli/output.h"
#include <cstdio>
#include <string>

namespace fcplcn::cli {
namespace {
constexpr std::string_view padding = "                                  ";
}

/** @brief Stream the reply with a leading blank line only on the first write.
 * @param bytes Trusted bytes for the terminal.
 */
void Output::raw(std::string_view bytes)
{
    if (bytes.empty())
        return;
    if (response_ == Response::Pending) {
        writer_(context_, "\n");
        response_ = Response::Started;
    }
    writer_(context_, bytes);
}

/** @brief Leave terminal controls, prompts and transfer frames outside reply formatting.
 * @param before_prompt Whether a blank line may follow the response.
 */
void Output::end_response(bool before_prompt)
{
    if (before_prompt && response_ == Response::Started)
        writer_(context_, "\n");
    response_ = Response::None;
}

/** @brief Replace ASCII controls and DEL with question marks while preserving UTF-8 bytes.
 * @param text Borrowed display text, possibly from a remote device.
 */
void Output::print(std::string_view text)
{
    // Do not let an SSID, device name or other remote value inject terminal escapes.
    std::size_t start = 0;
    for (std::size_t i = 0; i < text.size(); ++i) {
        const auto ch = static_cast<unsigned char>(text[i]);
        if (ch >= 32 && ch != 127)
            continue;
        raw(text.substr(start, i - start));
        raw("?");
        start = i + 1;
    }
    if (start < text.size())
        raw(text.substr(start));
}

/** @brief Write escaped text followed by a single newline.
 * @param text Borrowed line without the terminator.
 */
void Output::line(std::string_view text)
{
    print(text);
    raw("\n");
}

/** @brief Start every help description in column 37 of the terminal.
 * @param command Command syntax using single-column ASCII and Cyrillic characters.
 * @param description Short explanation of the command.
 */
void Output::help(std::string_view command, std::string_view description)
{
    // Our help labels use single-cell glyphs. Count UTF-8 lead bytes, not bytes of storage.
    std::size_t width = 0;
    for (unsigned char ch : command) {
        if ((ch & 0xc0) != 0x80)
            ++width;
    }
    raw("  ");
    print(command);
    raw(width < padding.size() ? padding.substr(width) : "  ");
    line(description);
}

/** @brief Format a diagnostics snapshot or report missing data.
 * @param value Borrowed JSON node, or nullptr if unavailable.
 */
void Output::json(const cJSON* value)
{
    if (!value)
        line("Нет данных");
    else
        tree(value, 0);
}

/** @brief Render a JSON subtree with indentation, depth limit and redaction of known secret keys.
 * @param value Borrowed non-null node. Callers must select appropriate public fields.
 * @param depth Current nesting level, zero at the root.
 */
void Output::tree(const cJSON* value, unsigned depth)
{
    if (cJSON_IsObject(value) || cJSON_IsArray(value)) {
        if (!value->child || depth >= 16) {
            line(value->child ? "..." : "—");
            return;
        }
        if (depth)
            line();
        unsigned index = 0;
        for (auto* field = value->child; field; field = field->next) {
            raw(padding.substr(0, depth * 2));
            const std::string_view key = field->string ? field->string : "";
            if (cJSON_IsArray(value))
                print("[" + std::to_string(++index) + "]");
            else
                print(key);
            raw(": ");
            if (key == "password" || key == "secret" || key == "token" || key == "verifier")
                line("***");
            else
                tree(field, depth + 1);
        }
    } else if (cJSON_IsNumber(value)) {
        char number[48];
        std::snprintf(number, sizeof(number), "%.14g", value->valuedouble);
        line(number);
    } else if (cJSON_IsString(value) && value->valuestring) {
        line(value->valuestring);
    } else {
        line(cJSON_IsTrue(value) ? "да" : cJSON_IsFalse(value) ? "нет" : "—");
    }
}
}  // namespace fcplcn::cli
