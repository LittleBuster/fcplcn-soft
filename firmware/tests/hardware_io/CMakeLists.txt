cmake_minimum_required(VERSION 3.22)
project(fcplcn_hardware_io_tests LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
get_filename_component(FCPLCN_BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../.." REALPATH)
set(FCPLCN_CJSON_DIR "${FCPLCN_BASE_DIR}/managed_components/espressif__cjson/cJSON" CACHE PATH "Managed cJSON source directory")
if(NOT EXISTS "${FCPLCN_CJSON_DIR}/cJSON.c")
    message(FATAL_ERROR "Configure firmware or set FCPLCN_CJSON_DIR to the managed cJSON directory")
endif()
find_package(Threads REQUIRED)
add_library(fcplcn_io_cjson STATIC "${FCPLCN_CJSON_DIR}/cJSON.c")
target_include_directories(fcplcn_io_cjson PUBLIC "${FCPLCN_CJSON_DIR}")
set(FCPLCN_IO_TEST_SOURCES io_test.cpp stubs/driver.cpp stubs/microsd.cpp
    "${FCPLCN_BASE_DIR}/main/hardware/hardware_io.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/ads1115.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/analog_inputs.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/board_gpio.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/board_profile.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/ch32v003.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/fram.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/microsd_monitor.cpp")
foreach(target fcplcn_io_tests fcplcn_io_tick_tests)
    add_executable(${target} ${FCPLCN_IO_TEST_SOURCES})
    target_include_directories(${target} PRIVATE stubs
        "${FCPLCN_BASE_DIR}/main" "${FCPLCN_BASE_DIR}/main/platform")
    target_compile_definitions(${target} PRIVATE FCPLCN_HARDWARE_IO_TESTING=1)
    target_compile_options(${target} PRIVATE -Wall -Wextra -Werror)
    target_link_libraries(${target} PRIVATE fcplcn_io_cjson Threads::Threads)
endforeach()
target_compile_definitions(fcplcn_io_tick_tests PRIVATE FCPLCN_TEST_TICK_MS=10)
add_executable(fcplcn_log_tests log_test.cpp "${FCPLCN_BASE_DIR}/main/hardware/microsd_logs.cpp")
target_include_directories(fcplcn_log_tests PRIVATE stubs "${FCPLCN_BASE_DIR}/main")
target_compile_options(fcplcn_log_tests PRIVATE -Wall -Wextra -Werror)
option(FCPLCN_TEST_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" ON)
if(FCPLCN_TEST_SANITIZERS AND CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    foreach(target fcplcn_io_cjson fcplcn_io_tests fcplcn_io_tick_tests fcplcn_log_tests)
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    endforeach()
    target_link_options(fcplcn_io_tests PRIVATE -fsanitize=address,undefined)
    target_link_options(fcplcn_io_tick_tests PRIVATE -fsanitize=address,undefined)
    target_link_options(fcplcn_log_tests PRIVATE -fsanitize=address,undefined)
endif()
enable_testing()
add_test(NAME fcplcn_log_retention COMMAND fcplcn_log_tests)
foreach(case fake_map boot_gpio legacy_boot_gpio recovery_button safe_init relay_rmw raw_inputs failures missing_recovery scans concurrent
             emi_reset emi_layout emi_fields emi_readback emi_repair_faults off_revocation
             failed_on recovery_visibility controller_policy json_stale
             guarded_relay guarded_relay_banks b8_guarded_relay b16_guarded_relay
             relay_interlock b8_relay_interlock b16_relay_interlock
             fram_transfer fram_bounds fram_failures fram_concurrent probe_adapter raw_adapter
             legacy_safe_init legacy_buzzer legacy_buzzer_alarm buzzer_absent legacy_raw_inputs
             legacy_repair legacy_missing_recovery reset_failure
             b8_relay_inputs b8_recovery b8_input_recovery b8_input_recovery_faults b8_initial_bus_recovery mcp_initial_bus_recovery
             b8_analog_inputs b16_relay_inputs b16_analog_inputs ntc10k_conversion
             b8_microsd_lifecycle b16_microsd_lifecycle legacy_microsd_lifecycle
             waveshare_ch32v003 waveshare_ch32v003_recovery waveshare_initial_bus_recovery waveshare_microsd_lifecycle)
    add_test(NAME "fcplcn_io_${case}" COMMAND fcplcn_io_tests "${case}")
    set_tests_properties("fcplcn_io_${case}" PROPERTIES TIMEOUT 20)
endforeach()
add_test(NAME fcplcn_io_sdk_tick_probe COMMAND fcplcn_io_tick_tests probe_adapter)
set_tests_properties(fcplcn_io_sdk_tick_probe PROPERTIES TIMEOUT 20)
