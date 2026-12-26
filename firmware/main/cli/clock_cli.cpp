/** @file clock_cli.cpp @brief Set and inspect the same clock used by the local web UI. */
#include "cli/clock_cli.h"

#include <charconv>
#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <memory>
#include <optional>
#include <string_view>
#ifdef ESP_PLATFORM
#include <sys/lock.h>
#endif

#include "cli/output.h"
#include "config/config.h"
#include "system/firmware_update.h"
#include "time/time_service.h"

namespace fcplcn::cli {
namespace {

using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/** @brief Read one unsigned decimal field without whitespace, signs or trailing data.
 * @tparam Number Destination integer type.
 * @param text Complete field.
 * @param[out] value Parsed number on success.
 * @return True for an exact, representable integer.
 */
template <typename Number> bool decimal(std::string_view text, Number& value)
{
    if (text.empty() || text.front() < '0' || text.front() > '9')
        return false;
    const auto* end = text.data() + text.size();
    const auto result = std::from_chars(text.data(), end, value);
    return result.ec == std::errc{} && result.ptr == end;
}

/** @brief Validate the fixed-width local clock syntax and field ranges.
 * @param date YYYY-MM-DD token.
 * @param time HH:MM:SS token.
 * @param[out] civil Broken-down time for subsequent calendar and zone checks.
 * @return True if the fields fit the expected ranges.
 */
bool parse_local(std::string_view date, std::string_view time, std::tm& civil)
{
    if (date.size() != 10 || date[4] != '-' || date[7] != '-' || time.size() != 8 || time[2] != ':'
        || time[5] != ':' || !decimal(date.substr(0, 4), civil.tm_year)
        || !decimal(date.substr(5, 2), civil.tm_mon) || !decimal(date.substr(8), civil.tm_mday)
        || !decimal(time.substr(0, 2), civil.tm_hour) || !decimal(time.substr(3, 2), civil.tm_min)
        || !decimal(time.substr(6), civil.tm_sec) || civil.tm_year < 2024 || civil.tm_year > 2099
        || civil.tm_mon < 1 || civil.tm_mon > 12 || civil.tm_mday < 1 || civil.tm_mday > 31
        || civil.tm_hour > 23 || civil.tm_min > 59 || civil.tm_sec > 59)
        return false;
    civil.tm_year -= 1900;
    --civil.tm_mon;
    return true;
}

/** @brief Reject dates normalized by mktime, missing hours and ambiguous repeated hours.
 * @param civil Parsed local date and time.
 * @return The unique instant that round-trips through the active zone, if present.
 */
std::optional<std::time_t> local_epoch(const std::tm& civil)
{
    std::optional<std::time_t> epoch;
    for (int dst : {-1, 0, 1}) {
        auto candidate = civil;
        candidate.tm_isdst = dst;
        const auto instant = std::mktime(&candidate);
        std::tm check{};
        if (instant == -1 || !localtime_r(&instant, &check) || check.tm_year != civil.tm_year
            || check.tm_mon != civil.tm_mon || check.tm_mday != civil.tm_mday
            || check.tm_hour != civil.tm_hour || check.tm_min != civil.tm_min
            || check.tm_sec != civil.tm_sec)
            continue;
        if (epoch && *epoch != instant)
            return std::nullopt;
        epoch = instant;
    }
    return epoch;
}

/** @brief Convert a local timestamp only when the saved and active time zones agree.
 * @param civil Parsed local date and time.
 * @param zone Saved POSIX time zone.
 * @param[out] seconds Unix timestamp on success.
 * @param out Console for diagnostics.
 * @return True on an unambiguous conversion.
 */
bool convert_local(const std::tm& civil, std::string_view zone, std::int64_t& seconds, Output& out)
{
    // The time worker applies TZ asynchronously. Use the same recursive Picolibc lock
    // as set_process_timezone() while comparing and consuming its shared TZ buffer.
#ifdef ESP_PLATFORM
    __LIBC_LOCK();
#endif
    const char* active = std::getenv("TZ");
    const bool ready = active && !zone.empty() && zone == active;
    const auto epoch = ready ? local_epoch(civil) : std::nullopt;
#ifdef ESP_PLATFORM
    __LIBC_UNLOCK();
#endif
    if (!ready) {
        out.line("Часовой пояс ещё не применён. Проверьте show clock и повторите команду.");
        return false;
    }
    if (!epoch) {
        out.line(
            "Дата или время не существуют либо неоднозначны. Уточните время через clock set unix.");
        return false;
    }
    seconds = *epoch;
    return true;
}

}  // namespace

/** @brief Print the system clock, RTC snapshot and public time settings.
 * @param out Authenticated console.
 */
void show_clock(Output& out)
{
    Json status(time_service_status_json(), cJSON_Delete);
    out.line("Время ПЛК и RTC");
    out.json(status.get());
    Json config(config_public_json(), cJSON_Delete);
    out.line("Настройки времени");
    out.json(cJSON_GetObjectItemCaseSensitive(config.get(), "time"));
}

/** @brief Display the clock command forms in the shared help columns.
 * @param out Authenticated console.
 */
void clock_help(Help& out)
{
    out.help("clock set YYYY-MM-DD HH:MM:SS", "Установить местное время");
    out.help("clock set unix <секунды>", "Установить время UTC");
}

/** @brief Validate and submit a manual UTC epoch or local timestamp to the time service.
 * @param args Complete command including the clock keyword.
 * @param out Console for status and the success acknowledgement.
 * @return True for all clock commands, including invalid arguments.
 */
bool clock_command(const std::vector<std::string>& args, Output& out)
{
    if (args.empty() || args[0] != "clock")
        return false;
    if (args.size() != 4 || args[1] != "set") {
        clock_help(out);
        return true;
    }
    std::int64_t seconds = 0;
    std::string zone;
    if (args[2] == "unix") {
        if (args[3].size() != 10 || !decimal(args[3], seconds)) {
            out.line("Укажите целое число секунд Unix в диапазоне 1704067200–4102444799.");
            return true;
        }
    } else {
        std::tm civil{};
        if (!parse_local(args[2], args[3], civil)) {
            out.line("Используйте clock set YYYY-MM-DD HH:MM:SS, годы 2024–2099.");
            return true;
        }
        Json config(config_public_json(), cJSON_Delete);
        const auto* settings = cJSON_GetObjectItemCaseSensitive(config.get(), "time");
        const auto* tz =
            cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(settings, "timezone"));
        if (!tz || !*tz) {
            out.line("Не удалось прочитать часовой пояс ПЛК.");
            return true;
        }
        zone = tz;
        if (!convert_local(civil, zone, seconds, out))
            return true;
    }
    if (seconds < 1704067200 || seconds > 4102444799LL) {
        out.line("Время UTC должно быть в диапазоне 2024–2099.");
        return true;
    }
    if (firmware_update_busy()) {
        out.line("Дождитесь завершения обновления прошивки.");
        return true;
    }
    const auto result = time_service_set_unix(
        seconds, zone.empty() ? std::nullopt : std::optional<std::string_view>(zone));
    if (result == ESP_OK) {
        out.line("OK clock");
        show_clock(out);
    } else if (result == ESP_ERR_INVALID_VERSION) {
        out.line("Часовой пояс изменился. Проверьте show clock и повторите команду.");
    } else {
        out.line("Не удалось установить время ПЛК.");
    }
    return true;
}

}  // namespace fcplcn::cli
