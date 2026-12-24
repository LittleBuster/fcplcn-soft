/** @file rs485_cli.cpp @brief USB console for the RS-485 port managed by Meteo. */
#include "cli/rs485_cli.h"

#include <algorithm>
#include <charconv>
#include <initializer_list>
#include <string_view>

#include "cli/output.h"
#include "controllers/socket_controller.h"
#include "network/management_routes.h"
#include "sensors/modbus_meteo.h"
#include "system/firmware_update.h"

namespace fcplcn::cli {
namespace {

using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
using Args = std::vector<std::string>;

/** @brief Look up a case-sensitive member of a configuration object.
 * @param object Borrowed JSON object.
 * @param name Exact property name.
 * @return Borrowed member or nullptr.
 */
cJSON* field(const cJSON* object, const char* name)
{
    return cJSON_GetObjectItemCaseSensitive(object, name);
}

/** @brief Match an exact command argument or property name.
 * @param value Candidate text.
 * @param options Allowed spellings.
 * @return True on a match.
 */
bool one_of(std::string_view value, std::initializer_list<std::string_view> options)
{
    return std::find(options.begin(), options.end(), value) != options.end();
}

/** @brief Keep writable settings, including nested calibration and register values.
 * @param[in,out] object Owned status snapshot or sensor row.
 * @param keys Writable properties to retain unchanged.
 */
void retain(cJSON* object, std::initializer_list<std::string_view> keys)
{
    for (auto* item = object->child; item;) {
        auto* next = item->next;
        if (!one_of(item->string, keys))
            cJSON_Delete(cJSON_DetachItemViaPointer(object, item));
        item = next;
    }
}

/** @brief Fetch one coherent Meteo snapshot without the large editor catalogues.
 * @param out Console for diagnostics.
 * @return Owned status or null if unavailable or unsupported.
 */
Json snapshot(Output& out)
{
    Json status(controller_status_json(ControllerKind::Meteo, false), cJSON_Delete);
    if (!status || !cJSON_IsNumber(field(status.get(), "revision"))
        || !cJSON_IsArray(field(status.get(), "items"))
        || !cJSON_IsBool(field(status.get(), "enabled"))) {
        out.line("Не удалось прочитать настройки Метео.");
        status.reset();
    } else if (!cJSON_IsObject(field(status.get(), "rs485"))
               || !cJSON_IsObject(field(status.get(), "rs485Server"))) {
        out.line("На этой плате RS-485 недоступен.");
        status.reset();
    }
    return status;
}

/** @brief Print the bus settings, server mappings and Modbus sensors.
 * @param data Borrowed live snapshot or draft.
 * @param out Authenticated console.
 */
void describe(const cJSON* data, Output& out)
{
    auto* server = field(data, "rs485Server");
    out.line(cJSON_IsTrue(field(server, "enabled")) ? "Режим SERVER" : "Режим CLIENT");
    out.line(cJSON_IsTrue(field(data, "enabled")) ? "Модуль Метео включён"
                                                  : "Модуль Метео выключен");
    out.line("Параметры шины");
    out.json(field(data, "rs485"));
    out.line("Настройки сервера");
    out.json(server);
    const cJSON* row;
    cJSON_ArrayForEach(row, field(data, "items"))
    {
        if (field(row, "modbus")) {
            out.line("Датчик Modbus RTU");
            out.json(row);
        }
    }
}

/** @brief Check one complete decimal argument against an inclusive range.
 * @param token Argument text.
 * @param minimum Lowest permitted value.
 * @param maximum Highest permitted value.
 * @param[out] value Parsed number on success.
 * @return True for a valid argument.
 */
bool integer(std::string_view token, int minimum, int maximum, int& value)
{
    const auto* end = token.data() + token.size();
    const auto result = std::from_chars(token.data(), end, value);
    return result.ec == std::errc{} && result.ptr == end && value >= minimum && value <= maximum;
}

/** @brief Stage a register or coil mapping without changing the independent other table.
 * @param[in,out] server Draft server configuration.
 * @param args Channel assignment or removal command.
 * @param out Console for diagnostics.
 * @note Allocate the new row completely before replacing a previous mapping.
 */
void edit_mapping(cJSON* server, const Args& args, Output& out)
{
    const bool remove = args[0] == "no";
    const bool control = args[remove ? 1 : 0] == "control";
    const auto index = remove ? 2u : 1u;
    int number = 0;
    if (args.size() <= index || !integer(args[index], 1, kModbusMeteoServerChannels, number)
        || (remove && args.size() != 3)) {
        out.line("Укажите канал от 1 до 32. Для справки нажмите ?");
        return;
    }
    const auto* key = control ? "controls" : "channels";
    auto* rows = field(server, key);
    cJSON* current;
    cJSON_ArrayForEach(current, rows)
    {
        if (cJSON_GetNumberValue(field(current, "channel")) == number)
            break;
    }
    if (remove) {
        if (current)
            cJSON_Delete(cJSON_DetachItemViaPointer(rows, current));
        else
            out.line("Этот канал не назначен.");
        return;
    }

    const bool cpu = !control && args.size() == 3 && args[2] == "cpu";
    if (control
        && (args.size() != 4 || args[3].empty()
            || !one_of(args[2], {"lights", "sockets", "thermostats", "tanks", "irrigation"}))) {
        out.line("Используйте control <канал> <контроллер> <ID>.");
        return;
    }
    if (!control && !cpu
        && (args.size() != 5 || args[2] == "cpu" || args[3].empty()
            || (args[2] == "meteo" && !one_of(args[4], {"temperature", "humidity"})))) {
        out.line("Используйте channel <канал> cpu или channel <канал> <источник> <ID> <метрика>.");
        return;
    }
    Json row(cJSON_CreateObject(), cJSON_Delete);
    bool ok = row && cJSON_AddNumberToObject(row.get(), "channel", number);
    if (control) {
        ok = ok && cJSON_AddStringToObject(row.get(), "controller", args[2].c_str())
             && cJSON_AddStringToObject(row.get(), "itemId", args[3].c_str());
    } else {
        ok = ok
             && cJSON_AddStringToObject(row.get(), "metric", cpu ? "temperature" : args[4].c_str());
        if (args[2] == "meteo")
            ok = ok && cJSON_AddStringToObject(row.get(), "meteoId", args[3].c_str());
        else
            ok = ok && cJSON_AddStringToObject(row.get(), "source", args[2].c_str())
                 && (cpu
                     || cJSON_AddStringToObject(
                         row.get(), "itemId", args[3] == "-" ? "" : args[3].c_str()));
    }
    if (ok && !rows)
        rows = cJSON_AddArrayToObject(server, key);
    if (ok && rows
        && (current ? cJSON_ReplaceItemViaPointer(rows, current, row.get())
                    : cJSON_AddItemToArray(rows, row.get())))
        row.release();
    else
        out.line("Недостаточно памяти для назначения канала.");
}

}  // namespace

/** @brief Include the passive diagnostics used by the web UI without probing the bus.
 * @param out Authenticated console.
 */
void show_rs485(Output& out)
{
    auto status = snapshot(out);
    if (!status)
        return;
    describe(status.get(), out);
    status.reset();
    ManagementRequest request;
    request.method = "GET";
    request.path = "/network/rs485/diagnostics";
    Json diagnostics(management_dispatch(request, {}).data, cJSON_Delete);
    out.line("Диагностика RS-485");
    if (diagnostics)
        out.json(diagnostics.get());
    else
        out.line("Диагностика недоступна.");
}

/** @brief Start a draft at the saved revision, preserving enabled state and every sensor.
 * @param out Console for diagnostics.
 * @return True when a complete draft is available.
 */
bool Rs485Config::begin(Output& out)
{
    reset();
    auto data = snapshot(out);
    if (!data)
        return false;
    if (!cJSON_AddNumberToObject(
            data.get(), "baseRevision", field(data.get(), "revision")->valuedouble)) {
        out.line("Недостаточно памяти для редактирования RS-485.");
        return false;
    }
    retain(data.get(), {"baseRevision", "items", "enabled", "rs485", "rs485Server"});
    cJSON* row;
    cJSON_ArrayForEach(row, field(data.get(), "items"))
    {
        retain(row, {"id", "name", "portId", "sensorType", "address", "modbus", "ntc"});
    }
    draft_ = std::move(data);
    return true;
}

/** @brief Stage bus parameters, mode, address or an individual server mapping.
 * @param args Configuration command with arguments.
 * @param out Console for diagnostics.
 * @return True for a recognized command in an active draft.
 */
bool Rs485Config::set(const Args& args, Output& out)
{
    if (!draft_ || args.empty())
        return false;
    auto* bus = field(draft_.get(), "rs485");
    auto* server = field(draft_.get(), "rs485Server");
    const auto& key = args[0];
    if (key == "show" && args.size() == 2 && args[1] == "sources") {
        // Request the editor catalogue only on demand. A full board can have many mappings.
        Json catalog(controller_status_json(ControllerKind::Meteo, true), cJSON_Delete);
        if (!field(catalog.get(), "rs485Objects")) {
            out.line("Не удалось прочитать список источников.");
            return true;
        }
        out.line("Местные датчики Метео");
        cJSON* row;
        cJSON_ArrayForEach(row, field(catalog.get(), "items"))
        {
            if (!field(row, "modbus")) {
                retain(row, {"id", "name", "sensorType"});
                out.json(row);
            }
        }
        out.line("Элементы контроллеров");
        out.json(field(catalog.get(), "rs485Objects"));
        return true;
    }
    if (one_of(key, {"channel", "control"})
        || (key == "no" && args.size() >= 2 && one_of(args[1], {"channel", "control"}))) {
        edit_mapping(server, args, out);
        return true;
    }
    int value = 0;
    if (key == "baud") {
        if (args.size() == 2 && integer(args[1], 1200, 115200, value))
            cJSON_SetNumberValue(field(bus, "baudRate"), value);
        else
            out.line("Используйте baud <1200..115200>.");
    } else if (key == "stop-bits") {
        if (args.size() == 2 && integer(args[1], 1, 2, value))
            cJSON_SetNumberValue(field(bus, "stopBits"), value);
        else
            out.line("Используйте stop-bits 1|2.");
    } else if (key == "address") {
        if (args.size() == 2 && integer(args[1], 1, 247, value))
            cJSON_SetNumberValue(field(server, "address"), value);
        else
            out.line("Используйте address <1..247>.");
    } else if (key == "mode") {
        if (args.size() == 2 && one_of(args[1], {"server", "client"}))
            cJSON_SetBoolValue(field(server, "enabled"), args[1] == "server");
        else
            out.line("Используйте mode client|server.");
    } else if (key == "parity") {
        if (args.size() != 2 || !one_of(args[1], {"none", "odd", "even"}))
            out.line("Используйте parity none|odd|even.");
        else if (!cJSON_SetValuestring(field(bus, "parity"), args[1].c_str()))
            out.line("Недостаточно памяти для изменения чётности.");
    } else {
        return false;
    }
    return true;
}

/** @brief Submit the pending settings to the revision-checked Meteo writer.
 * @param out Console for diagnostics.
 * @return True after a confirmed commit. An error keeps the draft intact.
 */
bool Rs485Config::apply(Output& out)
{
    if (!draft_)
        return false;
    if (firmware_update_busy()) {
        out.line("Дождитесь завершения обновления прошивки.");
        return false;
    }
    std::string error;
    if (controller_update(ControllerKind::Meteo, draft_.get(), error) != ControllerResult::Ok) {
        out.line(error.empty() ? "Не удалось сохранить настройки RS-485." : error);
        return false;
    }
    reset();
    return true;
}

/** @brief Release the session draft without writing to the device. */
void Rs485Config::reset()
{
    draft_.reset();
}

/** @brief Explain supported serial and server settings.
 * @param out Authenticated console.
 */
void Rs485Config::help(Help& out) const
{
    out.help("baud <1200..115200>", "Скорость, бод");
    out.help("parity none|even|odd", "Чётность");
    out.help("stop-bits 1|2", "Стоповые биты");
    out.help("mode client|server", "Опрос датчиков или сервер Modbus RTU");
    out.help("address <1..247>", "Адрес сервера");
    out.help("channel N cpu", "Температура процессора");
    out.help("channel N meteo ID temperature", "Температура местного датчика");
    out.help("channel N meteo ID humidity", "Влажность местного датчика");
    out.help("channel N SOURCE ID METRIC", "Метрика элемента, ID - для всего модуля");
    out.help("control N SOURCE ID", "Разрешить управление элементом по шине");
    out.help("SOURCE для control", "lights,sockets,thermostats,tanks,irrigation");
    out.help("no channel N | no control N", "Удалить назначение канала");
    out.help("N от 1 до 32", "Каналы чтения и управления независимы");
}

/** @brief Display pending changes without querying the active port.
 * @param out Authenticated console.
 */
void Rs485Config::show(Output& out) const
{
    if (draft_)
        describe(draft_.get(), out);
}

}  // namespace fcplcn::cli
