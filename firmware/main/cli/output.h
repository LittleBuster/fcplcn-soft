/** @file output.h @brief Terminal output with a replaceable byte sink for host tests. */
#pragma once
#include <string_view>
#include "cJSON.h"

namespace fcplcn::cli {
/** @brief Shared command catalogue for terminal help and context-sensitive completion. */
class Help {
public:
    /** @brief Visit one entry in the command catalogue.
     * @param[in] command Syntax in static storage, also used for Tab completion.
     * @param[in] description Explanation shown beside the syntax in the help listing.
     */
    virtual void help(std::string_view command, std::string_view description) = 0;

protected:
    /** @brief Leave destruction to the concrete catalogue consumer. */
    ~Help() = default;
};

/** @brief Synchronous terminal writer. Use print or line for device-provided text. */
class Output : public Help {
public:
    /** @brief Byte sink. The supplied view is valid only for the duration of the callback. */
    using Writer = void (*)(void*, std::string_view);

    /** @brief Bind the synchronous byte sink used for terminal output.
     * @param[in] writer Non-null callback that consumes each view before returning.
     * @param[in] context Caller-managed pointer forwarded to every invocation.
     */
    Output(Writer writer, void* context) : writer_(writer), context_(context)
    {
    }

    /** @brief Write text with terminal control bytes escaped. */
    void print(std::string_view text);
    /** @brief Write escaped text followed by a newline. */
    void line(std::string_view text = {});
    /** @brief Align a command and its description on the common help grid. */
    void help(std::string_view command, std::string_view description) override;
    /** @brief Print a borrowed diagnostic tree with known password and token fields masked. */
    void json(const cJSON* value);

    /** @brief Defer the blank line until the command actually produces output. */
    void begin_response()
    {
        response_ = Response::Pending;
    }

    /** @brief Separate command output from the prompt, except during framed transfers. */
    void end_response(bool before_prompt = true);
    /** @brief Send trusted terminal editing sequences or transfer frames without escaping. */
    void raw(std::string_view bytes);

private:
    enum class Response { None, Pending, Started };
    Response response_ = Response::None;
    Writer writer_;
    void* context_;
    void tree(const cJSON* value, unsigned depth);
};
}  // namespace fcplcn::cli
