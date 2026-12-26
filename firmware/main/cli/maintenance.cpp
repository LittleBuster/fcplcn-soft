/** @file maintenance.cpp @brief USB transport for validated backups, application OTA and restart.
 */
#include "cli/maintenance.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <memory>
#include <string_view>

#include "cli/output.h"
#include "config/backup.h"
#include "config/config.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/base64.h"
#include "platform/checksum.h"
#include "system/firmware_update.h"
#include "util/json_parse.h"

namespace fcplcn::cli {
namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
// 768 Base64 characters. The first chunk must contain the complete ESP app descriptor.
constexpr std::size_t kChunk = 576;

/** @brief Parse an unsigned decimal command argument without truncation.
 * @param[in] text Exact input token.
 * @param[out] value Result on success.
 * @return True when the whole token is in range.
 */
template <class T> bool decimal(std::string_view text, T& value)
{
    const auto* end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, value);
    return parsed.ec == std::errc{} && parsed.ptr == end;
}

/** @brief Check the backup payload before parsing settings.
 * @param[in] data Exact bytes of the JSON document.
 * @return IEEE CRC-32 matching the host utility.
 */
std::uint32_t checksum(std::string_view data)
{
    return util::crc32(reinterpret_cast<const std::uint8_t*>(data.data()), data.size());
}

/** @brief Clear temporary secret bytes before releasing their buffers.
 * @param[out] bytes Writable region.
 * @param[in] size Number of bytes to clear.
 */
void clear_bytes(char* bytes, std::size_t size)
{
    volatile char* p = bytes;
    while (size--)
        *p++ = 0;
}

/** @brief Reserve a restart on the running CLI task.
 * @return Always true. No new task needs to be allocated after committing.
 */
bool restart_in_this_task()
{
    return true;
}

/** @brief Acknowledge the commit and restart even if the host disconnects.
 * @param[in,out] out Authenticated USB output.
 */
void restart(Output& out)
{
    out.line("OK reboot");
    vTaskDelay(pdMS_TO_TICKS(1000));
    esp_restart();
}

/** @brief Dispatch OTA operations without displaying private session tokens.
 * @param[in] path Exact firmware service path.
 * @param[in] body Borrowed request object for mutations.
 * @param[in,out] out USB output, or null during cancellation.
 * @return Owned service data on success, null on failure.
 */
Json firmware(std::string_view path, const cJSON* body, Output* out)
{
    const auto result = firmware_update_request(
        path == "/firmware" ? "GET" : "POST", path, body, restart_in_this_task);
    Json data(result.data, cJSON_Delete);
    if (result.reboot && out)
        restart(*out);
    if (result.status != 200 || !data) {
        if (out) {
            const char* message =
                cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(data.get(), "error"));
            out->line(std::string("ERR ") + (message ? message : "Ошибка обновления прошивки"));
        }
        data.reset();
    }
    return data;
}

/** @brief Stream the confirmed secret-bearing backup in printable frames.
 * @param[in,out] out Authenticated USB output.
 */
void export_backup(Output& out)
{
    std::string error;
    Json snapshot(backup_export_json(error), cJSON_Delete);
    std::unique_ptr<char, decltype(&cJSON_free)> text(
        snapshot ? cJSON_PrintUnformatted(snapshot.get()) : nullptr, cJSON_free);
    snapshot.reset();
    if (!text) {
        out.line("ERR Не удалось подготовить копию");
        return;
    }
    const std::string_view bytes(text.get());
    if (bytes.size() > kBackupMaxDocumentBytes) {
        out.line("ERR Резервная копия слишком велика");
    } else {
        out.line("BACKUP " + std::to_string(bytes.size()) + " " + std::to_string(checksum(bytes)));
        std::array<unsigned char, kChunk / 3 * 4 + 1> encoded{};
        for (std::size_t i = 0; i < bytes.size(); i += kChunk) {
            const auto part = bytes.substr(i, kChunk);
            std::size_t length = 0;
            if (mbedtls_base64_encode(encoded.data(),
                                      encoded.size(),
                                      &length,
                                      reinterpret_cast<const unsigned char*>(part.data()),
                                      part.size())
                != 0) {
                out.line("ERR Ошибка кодирования копии");
                break;
            }
            out.raw("DATA ");
            out.line({reinterpret_cast<const char*>(encoded.data()), length});
            clear_bytes(reinterpret_cast<char*>(encoded.data()), length);
            if (i + part.size() == bytes.size())
                out.line("OK backup");
        }
    }
    clear_bytes(text.get(), bytes.size());
}
}  // namespace

/** @brief Print privileged maintenance commands.
 * @param[in,out] out Authenticated USB output.
 */
void Maintenance::help(Help& out) const
{
    out.help("reboot", "Перезагрузить ПЛК");
    out.help("factory-reset", "Сбросить настройки и перезагрузить ПЛК");
    out.help("backup", "Копия с паролями сетей через usb-cli.py");
    out.help("restore <байт> <CRC32>", "Загрузить копию через usb-cli.py");
    out.help("ota <байт> <SHA256>", "Загрузить приложение .bin через usb-cli.py");
}

/** @brief Get the explicit confirmation for the pending action.
 * @return Required case-sensitive word or an empty string when idle.
 */
const char* Maintenance::confirmation() const
{
    switch (action_) {
        case Action::Backup:
            return "BACKUP";
        case Action::Restore:
            return "RESTORE";
        case Action::Ota:
            return "OTA";
        case Action::FactoryReset:
            return "FACTORY-RESET";
        case Action::Reboot:
            return "REBOOT";
        default:
            return "";
    }
}

/** @brief Start a privileged operation without committing changes.
 * @param[in] args Parsed input with the first token lowercased.
 * @param[in,out] out Authenticated USB output.
 * @return True when maintenance owns this command.
 */
bool Maintenance::command(const std::vector<std::string>& args, Output& out)
{
    if (args.empty())
        return false;
    const auto& verb = args.front();
    if (args.size() == 2 && verb == "show" && args[1] == "firmware") {
        if (auto status = firmware("/firmware", nullptr, &out))
            out.json(status.get());
        return true;
    }
    if (verb != "backup" && verb != "restore" && verb != "ota" && verb != "reboot"
        && verb != "factory-reset")
        return false;
    if (active()) {
        out.line("ERR Сначала отмените текущую команду через Ctrl+C");
        return true;
    }
    if (verb == "backup" && args.size() == 1) {
        action_ = Action::Backup;
        out.line("Копия содержит открытые пароли сетей и данные для проверки пароля ПЛК.");
    } else if (verb == "restore" && args.size() == 3 && decimal(args[1], size_) && size_
               && size_ <= kBackupMaxDocumentBytes && decimal(args[2], crc_)) {
        action_ = Action::Restore;
        revision_ = config_get().revision;
        out.line("Копия заменит настройки и может изменить учётную запись. ПЛК перезагрузится.");
    } else if (verb == "ota" && args.size() == 3 && decimal(args[1], size_) && size_
               && args[2].size() == 64
               && args[2].find_first_not_of("0123456789abcdefABCDEF") == std::string::npos) {
        action_ = Action::Ota;
        sha_ = args[2];
        out.line("ПЛК запишет приложение в резервный раздел и перезагрузится после проверки.");
    } else if (verb == "reboot" && args.size() == 1) {
        action_ = Action::Reboot;
        out.line("ПЛК перезагрузится. Выходы могут временно отключиться.");
    } else if (verb == "factory-reset" && args.size() == 1) {
        action_ = Action::FactoryReset;
        out.line(
            "Все настройки ПЛК, включая учётную запись и сеть, будут сброшены. ПЛК перезагрузится.");
    } else {
        out.line("ERR Неверные параметры. Справка — ?");
        return true;
    }
    out.line("Введите указанное слово для подтверждения. Ctrl+C отменяет операцию.");
    out.line(std::string("CONFIRM ") + confirmation());
    return true;
}

/** @brief Abort only the upload owned by this console and clear partial settings. */
void Maintenance::reset()
{
    if (!upload_id_.empty()) {
        Json body(cJSON_CreateObject(), cJSON_Delete);
        if (cJSON_AddStringToObject(body.get(), "uploadId", upload_id_.c_str()))
            firmware("/firmware/abort", body.get(), nullptr);
    }
    clear_bytes(upload_id_.data(), upload_id_.size());
    clear_bytes(document_.data(), document_.size());
    *this = Maintenance{};
}

/** @brief Allocate a bounded settings document or begin inactive-slot OTA.
 * @param[in,out] out Authenticated USB output.
 * @return True when ready for the first frame.
 */
bool Maintenance::start_upload(Output& out)
{
    if (action_ == Action::Restore) {
        document_.resize(size_);
        return true;
    }
    Json body(cJSON_CreateObject(), cJSON_Delete);
    if (!cJSON_AddNumberToObject(body.get(), "size", size_)
        || !cJSON_AddStringToObject(body.get(), "sha256", sha_.c_str())) {
        out.line("ERR Недостаточно памяти");
        return false;
    }
    auto data = firmware("/firmware/begin", body.get(), &out);
    if (!data)
        return false;
    const char* id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(data.get(), "uploadId"));
    if (!id || !*id) {
        out.line("ERR Не удалось начать обновление");
        return false;
    }
    upload_id_ = id;
    return true;
}

/** @brief Receive exactly one frame and verify the resulting byte offset.
 * @param[in] line Hidden Base64 input without a line terminator.
 * @param[in,out] out Authenticated USB output.
 * @return True on successful receipt or flash write.
 */
bool Maintenance::append(const std::string& line, Output& out)
{
    const auto length = std::min(kChunk, size_ - received_);
    if (line.size() != (length + 2) / 3 * 4) {
        out.line("ERR Неверный размер фрагмента");
        return false;
    }
    if (action_ == Action::Restore) {
        std::size_t decoded = 0;
        if (mbedtls_base64_decode(reinterpret_cast<unsigned char*>(document_.data() + received_),
                                  length,
                                  &decoded,
                                  reinterpret_cast<const unsigned char*>(line.data()),
                                  line.size())
                != 0
            || decoded != length) {
            out.line("ERR Неверный фрагмент копии");
            return false;
        }
    } else {
        Json body(cJSON_CreateObject(), cJSON_Delete);
        if (!cJSON_AddStringToObject(body.get(), "uploadId", upload_id_.c_str())
            || !cJSON_AddNumberToObject(body.get(), "offset", received_)
            || !cJSON_AddStringToObject(body.get(), "data", line.c_str())) {
            out.line("ERR Недостаточно памяти");
            return false;
        }
        auto data = firmware("/firmware/chunk", body.get(), &out);
        if (!data)
            return false;
        if (cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(data.get(), "received"))
            != received_ + length) {
            out.line("ERR Ошибка подтверждения записи");
            return false;
        }
    }
    received_ += length;
    return true;
}

/** @brief Commit a confirmed action and restart only on success.
 * @param[in,out] out Authenticated USB output.
 */
void Maintenance::finish(Output& out)
{
    Json body(cJSON_CreateObject(), cJSON_Delete);
    if (action_ == Action::Ota) {
        if (!cJSON_AddStringToObject(body.get(), "uploadId", upload_id_.c_str())) {
            out.line("ERR Недостаточно памяти");
            return;
        }
        if (firmware("/firmware/finish", body.get(), &out))
            upload_id_.clear();
        return;
    }
    if (action_ == Action::Restore) {
        if (checksum(document_) != crc_ || !supported_json_text(document_)) {
            out.line("ERR Копия повреждена или содержит неподдерживаемый JSON");
            return;
        }
        Json document(parse_json(document_.c_str(), size_ + 1, nullptr, true), cJSON_Delete);
        if (!cJSON_IsObject(document.get())
            || !cJSON_AddNumberToObject(body.get(), "baseRevision", revision_)
            || !cJSON_AddItemToObject(body.get(), "document", document.get())) {
            out.line("ERR Не удалось прочитать копию JSON");
            return;
        }
        document.release();
    } else if (action_ == Action::FactoryReset
               && !cJSON_AddBoolToObject(body.get(), "confirm", true)) {
        out.line("ERR Недостаточно памяти");
        return;
    }
    if (!firmware_update_prepare_restart(action_ == Action::Reboot)) {
        out.line("ERR Обновление или перезагрузка уже выполняется");
        return;
    }
    if (action_ != Action::Reboot) {
        std::string error;
        const auto result = action_ == Action::Restore
                                ? backup_stage_restore(body.get(), error)
                                : backup_stage_factory_reset(body.get(), error);
        if (result != BackupResult::Ok) {
            firmware_update_cancel_restart();
            out.line("ERR " + error);
            return;
        }
    }
    restart(out);
}

/** @brief Read an authenticated confirmation or a hidden transfer frame.
 * @param[in] line Current line with echo disabled.
 * @param[in,out] out Authenticated USB output.
 */
void Maintenance::consume(const std::string& line, Output& out)
{
    if (!active())
        return;
    if (!receiving_) {
        if (line != confirmation()) {
            out.line("ERR Отменено");
        } else if (action_ == Action::Backup) {
            export_backup(out);
        } else if (action_ == Action::Restore || action_ == Action::Ota) {
            if (start_upload(out)) {
                receiving_ = true;
                out.line("READY " + std::to_string(kChunk));
                return;
            }
        } else {
            finish(out);
        }
    } else if (append(line, out)) {
        if (received_ < size_) {
            out.line("ACK " + std::to_string(received_));
            return;
        }
        finish(out);
    }
    reset();
}
}  // namespace fcplcn::cli
