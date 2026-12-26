cmake_minimum_required(VERSION 3.22)
project(fcplcn_cli_tests LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
get_filename_component(FCPLCN_BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../.." REALPATH)
set(FCPLCN_CJSON_DIR "${FCPLCN_BASE_DIR}/managed_components/espressif__cjson/cJSON" CACHE PATH "Managed cJSON directory")
find_package(OpenSSL 3.0 REQUIRED COMPONENTS Crypto)
find_package(Threads REQUIRED)
include("${FCPLCN_BASE_DIR}/main/controllers/sources.cmake")

add_library(fcplcn_cli_json STATIC "${FCPLCN_CJSON_DIR}/cJSON.c")
target_include_directories(fcplcn_cli_json PUBLIC "${FCPLCN_CJSON_DIR}")
add_executable(fcplcn_cli_tests
    cli_test.cpp services.cpp
    ../backup/stubs/platform.cpp ../backup/stubs/crypto.cpp ../ota/stubs/platform.cpp
    ../stubs/analog_inputs.cpp ../stubs/meteo_sensors.cpp ../stubs/modbus_meteo.cpp
    ../stubs/ibutton.cpp ../stubs/chip_temperature.cpp
    "${FCPLCN_BASE_DIR}/main/cli/session.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/line_editor.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/output.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/settings.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/hardware_cli.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/rs485_cli.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/clock_cli.cpp"
    "${FCPLCN_BASE_DIR}/main/cli/maintenance.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/usb_console.cpp"
    "${FCPLCN_BASE_DIR}/main/config/backup.cpp"
    "${FCPLCN_BASE_DIR}/main/system/firmware_update.cpp"
    "${FCPLCN_BASE_DIR}/main/config/settings_store.cpp"
    "${FCPLCN_BASE_DIR}/main/config/startup_config_codec.cpp"
    "${FCPLCN_BASE_DIR}/main/config/config.cpp"
    "${FCPLCN_BASE_DIR}/main/config/model.cpp"
    "${FCPLCN_BASE_DIR}/main/config/state_journal.cpp"
    "${FCPLCN_BASE_DIR}/main/security/auth.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/board_profile.cpp"
    ${FCPLCN_CONTROLLER_SOURCES})
file(READ "${FCPLCN_BASE_DIR}/../config/product.json" FCPLCN_IDENTITY_JSON)
string(JSON FCPLCN_PRODUCT_NAME GET "${FCPLCN_IDENTITY_JSON}" name)
string(JSON FCPLCN_PRODUCT_FULL_NAME GET "${FCPLCN_IDENTITY_JSON}" fullName)
configure_file("${FCPLCN_BASE_DIR}/main/system/product_identity.h.in" generated/product_identity.h @ONLY)
target_include_directories(fcplcn_cli_tests PRIVATE stubs ../backup/stubs ../auth/stubs ../hardware_io/stubs
    ../stubs "${FCPLCN_BASE_DIR}/main" "${CMAKE_CURRENT_BINARY_DIR}/generated")
# Model the board's 100 Hz tick only in the USB driver. Other fixtures use their own clock.
set_source_files_properties("${FCPLCN_BASE_DIR}/main/hardware/usb_console.cpp" PROPERTIES
    COMPILE_DEFINITIONS "CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=1;FCPLCN_TEST_TICK_MS=10;vTaskDelay=usb_test_delay")
# Only the OTA translation units use the streaming SHA adapter. The backup fixture already
# supplies the clock, randomness, crypto initialization and real atomic restore gate.
set_source_files_properties(../ota/stubs/platform.cpp "${FCPLCN_BASE_DIR}/main/system/firmware_update.cpp"
    PROPERTIES INCLUDE_DIRECTORIES "${CMAKE_CURRENT_SOURCE_DIR}/../ota/stubs")
set_source_files_properties(../ota/stubs/platform.cpp PROPERTIES COMPILE_DEFINITIONS
    "esp_timer_get_time=ota_stub_clock;esp_fill_random=ota_stub_random;psa_crypto_init=ota_stub_crypto_init;settings_restore_pending=ota_stub_restore_pending")
target_compile_definitions(fcplcn_cli_tests PRIVATE FCPLCN_SETTINGS_TESTING=1
    FCPLCN_SOCKET_CONTROLLER_TESTING=1)
target_compile_options(fcplcn_cli_tests PRIVATE -Wall -Wextra -Werror)
target_link_libraries(fcplcn_cli_tests PRIVATE fcplcn_cli_json OpenSSL::Crypto Threads::Threads)
option(FCPLCN_TEST_SANITIZERS "Enable ASan/UBSan" ON)
if(FCPLCN_TEST_SANITIZERS AND CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    foreach(target fcplcn_cli_json fcplcn_cli_tests)
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    endforeach()
    target_link_options(fcplcn_cli_tests PRIVATE -fsanitize=address,undefined)
endif()
enable_testing()
foreach(case session usb user network system rs485 clock fcplc_080806 maintenance factory_reset backup_restore ota)
    add_test(NAME fcplcn_cli_${case} COMMAND fcplcn_cli_tests ${case})
    set_tests_properties(fcplcn_cli_${case} PROPERTIES TIMEOUT 20 ENVIRONMENT "TZ=UTC-7")
endforeach()
