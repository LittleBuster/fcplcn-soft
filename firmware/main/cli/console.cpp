/** @file console.cpp @brief Low-priority USB terminal worker, independent of control loops. */
#include "cli/console.h"
#include "cli/session.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hardware/usb_console.h"
#include "system/plc_logger.h"

namespace fcplcn::cli {
namespace {
/** @brief Buffer fragments and translate LF once when bypassing VFS. */
struct Terminal {
    char bytes[256]{};
    std::size_t used = 0;
    usb::SendResult result = usb::SendResult::Sent;

    /** @brief Stop sending the current response on the first write failure. */
    void flush()
    {
        if (used && result == usb::SendResult::Sent)
            result = usb::send({bytes, used});
        used = 0;
    }

    /** @brief Write one terminal byte, draining a full buffer.
     * @param ch Raw byte.
     */
    void append(char ch)
    {
        bytes[used++] = ch;
        if (used == sizeof(bytes) || ch == '\n')
            flush();
    }

    /** @brief Output callback shared by prompts, diagnostics and file transfers.
     * @param context Borrowed terminal instance.
     * @param text UTF-8 bytes with LF line endings.
     */
    static void send(void* context, std::string_view text)
    {
        auto& sink = *static_cast<Terminal*>(context);
        for (char ch : text) {
            if (ch == '\n')
                sink.append('\r');
            sink.append(ch);
        }
    }
};

/** @brief Suppress SDK console noise only while interactive commands own the port.
 * @param format Unused log format.
 * @param args Unused variadic arguments.
 * @return No bytes written.
 */
int quiet(const char* format, va_list args)
{
    (void)format;
    (void)args;
    return 0;
}

/** @brief Handle USB traffic independently of network availability and the SD log writer.
 * @param context Unused FreeRTOS task argument.
 */
void worker(void* context)
{
    (void)context;
    Terminal terminal;
    Output out(Terminal::send, &terminal);
    Session session(out);
    vprintf_like_t previous = nullptr;
    char data[256];
    while (true) {
        const auto count = usb::receive(data, sizeof(data));
        const auto now = esp_timer_get_time() / 1000;
        const std::string_view input(data, count);
        if (!session.active() && input.find_first_of("\r\n") != input.npos) {
            plc_logger_pause_usb(true);
            previous = esp_log_set_vprintf(quiet);
        }
        session.poll(input, now, usb::connected());
        terminal.flush();
        if (terminal.result == usb::SendResult::Disconnected)
            session.poll({}, now, false);
        terminal.result = usb::SendResult::Sent;
        if (!session.active() && previous) {
            esp_log_set_vprintf(previous);
            previous = nullptr;
            plc_logger_pause_usb(false);
        }
    }
}
}  // namespace

/** @brief Start the terminal only once in the normal authenticated boot path.
 * @return Driver status or task allocation failure.
 */
esp_err_t start()
{
    const auto result = usb::init();
    if (result != ESP_OK)
        return result;
    return xTaskCreate(worker, "fcplcn_cli", 16 * 1024, nullptr, 2, nullptr) == pdPASS
               ? ESP_OK
               : ESP_ERR_NO_MEM;
}
}  // namespace fcplcn::cli
