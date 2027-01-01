/** @file log_test.cpp @brief Exercise the SD writer against a disposable directory with a
 * controlled local clock. */
#include "hardware/microsd_logs.h"

#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <string>
#include <unistd.h>

namespace fs = std::filesystem;
using namespace fcplcn::microsd;

#define CHECK(condition)                                                                           \
    do {                                                                                           \
        if (!(condition)) {                                                                        \
            std::fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #condition);                   \
            std::exit(1);                                                                          \
        }                                                                                          \
    } while (false)

/**
 * @brief Verify the SD log writer using temporary storage and a controlled clock.
 * @return Zero when all selected checks pass.
 */
int main()
{
    char root[] = "fcplcn-logs-XXXXXX";
    CHECK(mkdtemp(root));
    const auto logs = fs::path(root) / "logs";
    const auto* path = logs.c_str();
    CHECK(setenv("TZ", "UTC-3", 1) == 0);
    tzset();
    constexpr std::time_t march7 = 1709758800;  // 2024-03-06 21:00 UTC, midnight locally.
    LogFiles files;
    CHECK(files.maintain(path, 0, 0) == ESP_OK);
    CHECK(!fs::exists(logs));
    CHECK(files.append(path, "unsynced", "startup\n").error == ESP_OK);
    CHECK(files.append(path, "../other", "x").error == ESP_ERR_INVALID_ARG);
    CHECK(files.append(path, "2024-02-30", "x").error == ESP_ERR_INVALID_ARG);
    CHECK(files.append(path, "2024-02-29", "y\n").error == ESP_OK);
    for (const auto* name : {"2023-02-29.log",
                             "2024-02-00.log",
                             "2024-02-27.log.bak",
                             "2024-02-27.txt",
                             "2024-03-08.log",
                             "readme",
                             "2024-02-28.log",
                             "2024-03-01.log"})
        std::ofstream(logs / name) << "entry\n";
    fs::create_directory(logs / "2024-02-26.log");
    std::ofstream(logs / "2024-02-26.log" / "2024-02-22.log") << "nested\n";
    fs::create_symlink("readme", logs / "2024-02-25.log");

    // Neither an unset clock nor a bogus future year can retire dated files.
    CHECK(files.maintain(path, 4102444800LL, 1000) == ESP_OK);
    CHECK(files.maintain(path, 1704067199, 2000) == ESP_OK);
    CHECK(fs::exists(logs / "2024-02-28.log"));
    CHECK(files.maintain(path, march7 - 1, 3000) == ESP_OK);
    CHECK(!fs::exists(logs / "2024-02-28.log"));
    CHECK(fs::exists(logs / "2024-02-29.log"));
    CHECK(files.maintain(path, march7, 4000) == ESP_OK);
    CHECK(!fs::exists(logs / "2024-02-29.log"));
    const auto stale = files.append(path, "2024-02-29", "old\n");
    CHECK(stale.error == ESP_OK && !stale.mayHaveAppended);
    CHECK(!fs::exists(logs / "2024-02-29.log"));
    for (const auto* name : {"2023-02-29.log",
                             "2024-02-00.log",
                             "2024-02-27.log.bak",
                             "2024-02-27.txt",
                             "2024-03-08.log",
                             "readme",
                             "2024-03-01.log",
                             "2024-02-26.log/2024-02-22.log",
                             "2024-02-25.log",
                             "unsynced.log"})
        CHECK(fs::exists(logs / name));
    CHECK(files.append(path, "2024-03-01", "new\n").error == ESP_OK);
    CHECK(fs::file_size(logs / "2024-03-01.log") == 10);

    // Replacing a card on the same day forces a sweep before the first append.
    std::ofstream(logs / "2024-01-31.log") << "older\n";
    files = {};
    CHECK(files.append(path, "unsynced", "wait\n").error == ESP_ERR_INVALID_STATE);
    CHECK(files.maintain(path, march7, 5000) == ESP_OK);
    CHECK(!fs::exists(logs / "2024-01-31.log"));
    CHECK(!fs::exists(logs / "unsynced.log"));
    CHECK(files.append(path, "unsynced", std::string(kUnsyncedLogBytes, 'x')).error == ESP_OK);
    CHECK(files.append(path, "unsynced", "a\n").error == ESP_OK);
    CHECK(fs::file_size(logs / "unsynced.log") == 2);
    CHECK(files.maintain(path, 0, 4999 + kLogLifetimeMs) == ESP_OK);
    CHECK(fs::exists(logs / "unsynced.log"));
    CHECK(files.maintain(path, 0, 5000 + kLogLifetimeMs) == ESP_OK);
    CHECK(!fs::exists(logs / "unsynced.log"));
    CHECK(fs::exists(logs / "2024-03-01.log"));
    fs::remove_all(root);
}
