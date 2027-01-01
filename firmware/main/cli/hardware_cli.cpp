/**
 * @file hardware_cli.cpp
 * @brief Read-only PLC diagnostics using the web hardware schema and cached port ownership.
 */
#include "cli/hardware_cli.h"
#include "cli/output.h"
#include "hardware/usb_console.h"
#include "system/hardware_snapshot.h"

#include <cstdio>
#include <memory>
#include <string>

namespace fcplcn::cli {
namespace {

using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

constexpr struct {
    std::string_view syntax;
    std::string_view description;
} sections[] = {
    {"show hardware", "Все разделы оборудования"},
    {"show board", "Модель платы и возможности"},
    {"show usb", "Связь USB-консоли с момента запуска"},
    {"show ports", "Порты и занявшие их контроллеры"},
    {"show relays", "Релейные выходы"},
    {"show inputs", "Дискретные входы"},
    {"show sensors", "Порты датчиков"},
    {"show leds", "Светодиоды"},
    {"show i2c", "Шины I2C и последнее сканирование"},
    {"show rtc", "Часы реального времени"},
    {"show storage", "Память FRAM / EEPROM и последняя операция"},
    {"show memory", "Внутренняя RAM и PSRAM"},
    {"show flash", "Flash и раздел прошивки"},
    {"show peripherals", "Периферия, аналоговые входы и microSD"},
    {"show pins", "Назначение GPIO"},
};

/** @brief Look up a technical key without case folding.
 * @param parent Borrowed snapshot or null for missing data.
 * @param key Field name.
 * @return Borrowed field or nullptr.
 */
const cJSON* field(const cJSON* parent, const char* key)
{
    return cJSON_GetObjectItemCaseSensitive(parent, key);
}

/** @brief Read a string from a diagnostic object.
 * @param object Borrowed row.
 * @param key Field name.
 * @return Borrowed text or an empty string for a null/missing value.
 */
const char* text(const cJSON* object, const char* key)
{
    const char* value = cJSON_GetStringValue(field(object, key));
    return value ? value : "";
}

/** @brief Append controller ownership and diagnostics without printing saved configuration.
 * @param out Console receiving the end of a port line.
 * @param item Port or bus observation.
 * @param resources Borrowed owner catalog, null for unclaimed bus/LED rows.
 */
void finish_row(Output& out, const cJSON* item, const cJSON* resources = nullptr)
{
    const std::string_view id = text(item, "id");
    const cJSON* resource;
    cJSON_ArrayForEach(resource, resources)
    {
        if (id != text(resource, "id"))
            continue;
        if (*text(resource, "ownerController")) {
            out.print("  ");
            out.print(text(resource, "ownerController"));
            if (*text(resource, "sensorType")) {
                out.print("/");
                out.print(text(resource, "sensorType"));
            }
            out.print("  ");
            out.print(text(resource, "ownerName"));
        }
        if (cJSON_IsTrue(field(resource, "conflict")))
            out.print("  [конфликт]");
        break;
    }
    if (*text(item, "error")) {
        out.print("  ");
        out.print(text(item, "error"));
    }
    out.line();
}

/** @brief Render channel levels only when the hardware confirmed their validity.
 * @param out Console receiving one row per port.
 * @param key Hardware array key.
 * @param io Single coherent I/O snapshot.
 * @param resources Resource assignments, independent of the electrical readback.
 */
void ports(Output& out, const char* key, const cJSON* io, const cJSON* resources)
{
    const auto* list = field(io, key);
    if (!cJSON_GetArraySize(list))
        return out.line("Нет данных");
    const cJSON* item;
    cJSON_ArrayForEach(item, list)
    {
        const auto* value = field(item, "value");
        const bool valid = cJSON_IsTrue(field(item, "valid")) && cJSON_IsBool(value);
        const bool high = cJSON_IsTrue(value);
        const auto* gpio = field(item, "gpio");
        char row[128];
        if (cJSON_IsNumber(gpio)) {
            const bool sensor = std::string_view(key) == "sensors";
            const char* state = sensor   ? (cJSON_IsTrue(field(item, "ready")) ? "OK" : "?")
                                : !valid ? "?"
                                : high   ? "ON"
                                         : "OFF";
            std::snprintf(row,
                          sizeof(row),
                          "  %-12s %-4s GPIO %-2d  %s",
                          text(item, "id"),
                          state,
                          gpio->valueint,
                          text(item, "mode"));
        } else {
            const bool relay = std::string_view(key) == "relays";
            const char* state = !valid  ? "?"
                                : relay ? (high ? "ON" : "OFF")
                                        : (high ? "HIGH" : "LOW");
            const auto* expander = text(item, "expander");
            char pin[16] = "?";
            const auto* index = field(item, "pin");
            const auto* address = field(item, "address");
            if (cJSON_IsNumber(index) && index->valueint >= 0 && index->valueint < 16) {
                const int n = index->valueint;
                if (std::string_view(expander) == "PCF8575")
                    std::snprintf(pin, sizeof(pin), "P%d", n);
                else
                    std::snprintf(pin, sizeof(pin), "GP%c%d", n < 8 ? 'A' : 'B', n % 8);
            }
            std::snprintf(row,
                          sizeof(row),
                          "  %-12s %-4s %-7s 0x%02X %-4s",
                          text(item, "id"),
                          state,
                          expander,
                          address ? unsigned(address->valueint) : 0U,
                          pin);
        }
        out.print(row);
        finish_row(out, item, resources);
    }
}

/** @brief Show cached scan addresses in the same hexadecimal notation as the hardware tab.
 * @param out Console receiving bus readiness and addresses.
 * @param list I2C bus array. Never schedules a scan.
 */
void buses(Output& out, const cJSON* list)
{
    if (!cJSON_GetArraySize(list))
        return out.line("Нет данных");
    const cJSON* bus;
    cJSON_ArrayForEach(bus, list)
    {
        const auto* addresses = field(bus, "addresses");
        const auto* sda = field(bus, "sdaGpio");
        const auto* scl = field(bus, "sclGpio");
        const bool ready = cJSON_IsTrue(field(bus, "ready"));
        const bool scanning = cJSON_IsTrue(field(bus, "scanning"));
        char row[112];
        std::snprintf(row,
                      sizeof(row),
                      "  %s  SDA %d  SCL %d  %s",
                      text(bus, "id"),
                      sda ? sda->valueint : -1,
                      scl ? scl->valueint : -1,
                      !ready     ? "недоступна"
                      : scanning ? "сканирование"
                                 : "готова");
        out.print(row);
        if (ready && !scanning && !cJSON_GetArraySize(addresses))
            out.print(cJSON_IsNumber(field(bus, "updatedAtMs")) ? "  устройств нет"
                                                                : "  сканирования не было");
        if (ready) {
            const cJSON* address;
            cJSON_ArrayForEach(address, addresses)
            {
                std::snprintf(row, sizeof(row), " 0x%02X", unsigned(address->valueint));
                out.print(row);
            }
        }
        finish_row(out, bus);
    }
}

/** @brief Display flash usage relative to the running application slot.
 * @param out Console receiving partition and capacity details.
 * @param flash Borrowed flash diagnostics. Missing measurements stay unknown.
 */
void flash_usage(Output& out, const cJSON* flash)
{
    out.json(flash);
    const auto* image = field(flash, "imageBytes");
    const auto* partition = field(flash, "appPartitionBytes");
    const auto* total = field(flash, "totalBytes");
    if (!cJSON_IsNumber(image) || !cJSON_IsNumber(partition) || image->valueint <= 0
        || image->valueint > partition->valueint
        || (cJSON_IsNumber(total) && partition->valueint > total->valueint))
        return;
    char usage[96];
    std::snprintf(usage,
                  sizeof(usage),
                  "Свободно %d Б, занято %.1f %% раздела",
                  partition->valueint - image->valueint,
                  100.0 * image->valuedouble / partition->valuedouble);
    out.line(usage);
}

}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Print hardware commands from the same list used for dispatch.
 * @param out Authenticated console receiving the command list.
 * @endcond
 */
void hardware_help(Help& out)
{
    for (const auto& entry : sections)
        out.help(entry.syntax, entry.description);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Select the narrowest status source available, sharing a snapshot across sections.
 * @param section Lowercase show command argument.
 * @param out Console receiving complete or selected diagnostics.
 * @return False when another show handler should process the argument.
 * @endcond
 */
bool show_hardware(std::string_view section, Output& out)
{
    const bool all = section == "hardware";
    const bool all_ports = section == "ports";
    const auto is_port = [](std::string_view key) {
        return key == "relays" || key == "inputs" || key == "sensors" || key == "leds";
    };
    const bool read_ports = all || all_ports || is_port(section);
    Json io(nullptr, cJSON_Delete);
    Json resources(nullptr, cJSON_Delete);
    if (read_ports || section == "i2c" || section == "peripherals") {
        io.reset(all ? hardware_snapshot(StorageCheck::Cached) : hardware_io_status_json());
        if (!io) {
            out.line("Не удалось прочитать состояние оборудования");
            return true;
        }
        if (!cJSON_IsTrue(field(io.get(), "initialized")))
            out.line("Ввод и вывод не инициализированы");
        if (*text(io.get(), "error"))
            out.line(text(io.get(), "error"));
        if (read_ports && section != "leds") {
            resources.reset(controllers_resources_json());
            if (!resources)
                out.line("Нет данных о привязке портов");
        }
    }
    for (const auto& entry : sections) {
        const auto key = entry.syntax.substr(sizeof("show ") - 1);
        const bool port = is_port(key);
        if (key == "hardware" || key == "ports" || !(all || key == section || (all_ports && port)))
            continue;
        out.line(entry.description);
        if (key == "board") {
            const auto& board = board_profile_active();
            char summary[144];
            std::snprintf(summary,
                          sizeof(summary),
                          "%s (%s)  %s  Flash %u Б  PSRAM %u Б",
                          board.name,
                          board.id,
                          board.mcu,
                          unsigned(board.flashBytes),
                          unsigned(board.psramBytes));
            out.line(summary);
            std::snprintf(summary,
                          sizeof(summary),
                          "Реле %zu  Входы %zu  Датчики %zu  I2C %zu  RS-485 %s  Ethernet %s",
                          board.relayCount,
                          board.inputCount,
                          board.sensorPortCount,
                          board.i2cBusCount,
                          board.rs485 ? "да" : "нет",
                          board.w5500.present ? "да" : "нет");
            out.line(summary);
        } else if (key == "usb") {
            const auto stats = usb::diagnostics();
            out.line("Краткие потери сигнала: " + std::to_string(stats.recovered));
            out.line("Подтверждённые отключения: " + std::to_string(stats.disconnects));
            out.line("Повторные отправки: " + std::to_string(stats.retries));
            out.line("Ошибки отправки: " + std::to_string(stats.failures));
        } else if (key == "memory") {
            Json metrics(system_metrics_json(true), cJSON_Delete);
            out.json(field(metrics.get(), "memory"));
        } else if (key == "rtc" || key == "storage") {
            if (all) {
                out.json(field(io.get(), key == "rtc" ? "rtc" : "stateStorage"));
            } else {
                Json info(key == "rtc" ? rtc_clock_status_json() : controllers_state_storage_json(),
                          cJSON_Delete);
                out.json(info.get());
            }
        } else if (key == "flash") {
            if (!all) {
                io.reset(cJSON_CreateObject());
                if (io && !system_metrics_add_flash(io.get()))
                    io.reset();
            }
            flash_usage(out, field(io.get(), "flash"));
        } else if (key == "pins") {
            if (!all)
                io.reset(board_profile_pin_map_json(board_profile_active()));
            const auto* list = all ? field(io.get(), "pinMap") : io.get();
            if (!cJSON_GetArraySize(list))
                out.line("Нет данных");
            const cJSON* pin;
            cJSON_ArrayForEach(pin, list)
            {
                char row[112];
                const auto* gpio = field(pin, "gpio");
                std::snprintf(row,
                              sizeof(row),
                              "  GPIO %-2d  %-22s  %s",
                              gpio ? gpio->valueint : -1,
                              text(pin, "name"),
                              text(pin, "direction"));
                out.line(row);
            }
        } else if (port) {
            ports(out, key.data(), io.get(), resources.get());
        } else if (key == "i2c") {
            buses(out, field(io.get(), "i2c"));
        } else if (key == "peripherals") {
            bool found = false;
            for (const auto* name : {"peripherals",
                                     "analogInputs",
                                     "sdCard",
                                     "lcdReady",
                                     "touchReady",
                                     "ioHelper",
                                     "imu",
                                     "can"}) {
                if (const auto* value = field(io.get(), name)) {
                    out.line(name);
                    out.json(value);
                    found = true;
                }
            }
            if (!found)
                out.line("Нет данных");
        }
        if (!all && !all_ports)
            return true;
    }
    if (all_ports && field(io.get(), "analogInputs")) {
        out.line("Аналоговые входы");
        out.json(field(io.get(), "analogInputs"));
    }
    return all || all_ports;
}

}  // namespace fcplcn::cli
