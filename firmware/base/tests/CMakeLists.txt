cmake_minimum_required(VERSION 3.22)
project(fcplcn_base_config_tests LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

get_filename_component(FCPLCN_BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/.." REALPATH)
get_filename_component(FCPLCN_REPO_DIR "${FCPLCN_BASE_DIR}/../.." REALPATH)
set(FCPLCN_CJSON_DIR "" CACHE PATH "Directory containing the actual managed cJSON.c and cJSON.h")
if(NOT FCPLCN_CJSON_DIR)
    foreach(candidate
            "${FCPLCN_BASE_DIR}/managed_components/espressif__cjson/cJSON"
            "${FCPLCN_BASE_DIR}/managed_components/espressif__cjson"
            "${FCPLCN_REPO_DIR}/tools/firmware/esp32s3-smoke/managed_components/espressif__cjson/cJSON"
            "${FCPLCN_REPO_DIR}/tools/firmware/esp32s3-smoke/managed_components/espressif__cjson")
        if(EXISTS "${candidate}/cJSON.c" AND EXISTS "${candidate}/cJSON.h")
            set(FCPLCN_CJSON_DIR "${candidate}")
            break()
        endif()
    endforeach()
endif()
if(NOT EXISTS "${FCPLCN_CJSON_DIR}/cJSON.c" OR NOT EXISTS "${FCPLCN_CJSON_DIR}/cJSON.h")
    message(FATAL_ERROR "Managed cJSON source is unavailable. Configure/build firmware/base once or set -DFCPLCN_CJSON_DIR=/absolute/path/to/component")
endif()

find_package(Threads REQUIRED)
add_library(fcplcn_cjson STATIC "${FCPLCN_CJSON_DIR}/cJSON.c")
target_include_directories(fcplcn_cjson PUBLIC "${FCPLCN_CJSON_DIR}")

file(READ "${FCPLCN_REPO_DIR}/config/product.json" FCPLCN_IDENTITY_JSON)
string(JSON FCPLCN_PRODUCT_NAME GET "${FCPLCN_IDENTITY_JSON}" name)
string(JSON FCPLCN_PRODUCT_FULL_NAME GET "${FCPLCN_IDENTITY_JSON}" fullName)
configure_file("${FCPLCN_BASE_DIR}/main/system/product_identity.h.in" generated/product_identity.h @ONLY)

set(FCPLCN_CONFIG_TEST_SOURCES
    config_test.cpp
    stubs/platform.cpp
    stubs/settings_store.cpp
    "${FCPLCN_BASE_DIR}/main/config/model.cpp"
    "${FCPLCN_BASE_DIR}/main/hardware/board_profile.cpp"
    "${FCPLCN_BASE_DIR}/main/config/config.cpp"
)
enable_testing()
foreach(target fcplcn_config_tests fcplcn_config_fixed_tests)
    add_executable(${target} ${FCPLCN_CONFIG_TEST_SOURCES})
    target_include_directories(${target} PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/config/stubs"
        "${CMAKE_CURRENT_SOURCE_DIR}/stubs"
        "${CMAKE_CURRENT_BINARY_DIR}/generated"
        "${FCPLCN_BASE_DIR}/main"
    )
    target_link_libraries(${target} PRIVATE fcplcn_cjson Threads::Threads)
    target_compile_options(${target} PRIVATE -Wall -Wextra -Werror)
    add_test(NAME ${target} COMMAND ${target})
    set_tests_properties(${target} PROPERTIES TIMEOUT 15)
endforeach()
target_compile_definitions(fcplcn_config_fixed_tests PRIVATE FCPLCN_BOOT_BOARD_ID="waveshare-lcd-4")
