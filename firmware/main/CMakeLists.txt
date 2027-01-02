include("${CMAKE_CURRENT_LIST_DIR}/controllers/sources.cmake")

idf_component_register(
    SRCS
        "main.cpp"
        "cli/console.cpp"
        "cli/maintenance.cpp"
        "cli/session.cpp"
        "cli/line_editor.cpp"
        "cli/clock_cli.cpp"
        "cli/hardware_cli.cpp"
        "cli/output.cpp"
        "cli/rs485_cli.cpp"
        "cli/settings.cpp"
        "config/model.cpp"
        "config/config.cpp"
        "config/settings_store.cpp"
        "config/startup_config_codec.cpp"
        "config/state_journal.cpp"
        "config/backup.cpp"
        "security/auth.cpp"
        ${FCPLCN_CONTROLLER_SOURCES}
        "network/network.cpp"
        "network/socket_mqtt.cpp"
        "network/mqtt_telemetry.cpp"
        "network/management_mqtt.cpp"
        "network/management_routes.cpp"
        "sensors/meteo_sensors.cpp"
        "sensors/modbus_meteo.cpp"
        "sensors/ibutton.cpp"
        "sensors/sensor_worker.cpp"
        "time/rtc_clock.cpp"
        "time/process_timezone.cpp"
        "time/time_service.cpp"
        "system/system_metrics.cpp"
        "system/plc_logger.cpp"
        "system/lcd_boot.cpp"
        "system/lcd_dashboard_frame.cpp"
        "system/oled_boot.cpp"
        "system/oled_boot_frame.cpp"
        "system/firmware_update.cpp"
        "system/recovery_mode.cpp"
        "web/web_server.cpp"
        "web/static_cache.cpp"
    INCLUDE_DIRS "."
    PRIV_REQUIRES hardware platform esp_wifi esp_netif esp_event esp_eth
             esp_system esp_timer esp_psram spi_flash nvs_flash mbedtls esp_http_server app_update
             bootloader_support espressif__cjson espressif__mqtt
)

get_filename_component(FCPLCN_ROOT "${CMAKE_CURRENT_LIST_DIR}/../.." REALPATH)
target_include_directories(${COMPONENT_LIB} PRIVATE
    "${FCPLCN_GENERATED_INCLUDE_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/generated")

# CI precompiles the browser assets outside the ESP-IDF container. Flasher
# packages ship JavaScript directly. Source builds run the same compiler from Python.
set(FCPLCN_ASSET_ROOT "${CMAKE_CURRENT_LIST_DIR}/..")
if(NOT "$ENV{FCPLCN_WEB_ROOT}" STREQUAL "")
    set(FCPLCN_ASSET_ROOT "$ENV{FCPLCN_WEB_ROOT}")
endif()
set(FCPLCN_WEB_DIR "${FCPLCN_ASSET_ROOT}/web")
set(FCPLCN_SETUP_DIR "${FCPLCN_ASSET_ROOT}/setup_web")
set(FCPLCN_SCRIPT_EXT js)
set(FCPLCN_WEB_TOOLS "${CMAKE_CURRENT_LIST_DIR}/../tools/web_sources.py")
if(EXISTS "${FCPLCN_WEB_DIR}/app.ts")
    set(FCPLCN_SCRIPT_EXT ts)
    list(APPEND FCPLCN_WEB_TOOLS
         "${FCPLCN_WEB_DIR}/build.mts"
         "${FCPLCN_WEB_DIR}/modules/select.ts"
         "${FCPLCN_WEB_DIR}/modules/select.css")
endif()
set(FCPLCN_WEB_MANIFEST "${FCPLCN_WEB_DIR}/assets.json")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${FCPLCN_WEB_MANIFEST}")
file(READ "${FCPLCN_WEB_MANIFEST}" FCPLCN_WEB_MANIFEST_JSON)
string(JSON FCPLCN_WEB_FILE_COUNT LENGTH "${FCPLCN_WEB_MANIFEST_JSON}")
if(FCPLCN_WEB_FILE_COUNT LESS 1)
    message(FATAL_ERROR "FCPLCn web asset manifest must not be empty")
endif()
math(EXPR FCPLCN_WEB_LAST_FILE "${FCPLCN_WEB_FILE_COUNT} - 1")
set(FCPLCN_WEB_INPUTS "${FCPLCN_WEB_MANIFEST}")
foreach(FCPLCN_WEB_INDEX RANGE 0 ${FCPLCN_WEB_LAST_FILE})
    string(JSON FCPLCN_WEB_FILE GET "${FCPLCN_WEB_MANIFEST_JSON}" ${FCPLCN_WEB_INDEX})
    string(REGEX REPLACE "[.]js$" ".${FCPLCN_SCRIPT_EXT}" FCPLCN_WEB_FILE "${FCPLCN_WEB_FILE}")
    list(APPEND FCPLCN_WEB_INPUTS "${FCPLCN_WEB_DIR}/${FCPLCN_WEB_FILE}")
endforeach()
set(FCPLCN_ASSET_HEADER "${CMAKE_CURRENT_BINARY_DIR}/generated/web_assets.h")
add_custom_command(
    OUTPUT "${FCPLCN_ASSET_HEADER}"
    COMMAND "${PYTHON}" "${CMAKE_CURRENT_LIST_DIR}/../tools/embed_web.py"
            "${FCPLCN_WEB_DIR}" "${FCPLCN_ROOT}/config/product.json" "${FCPLCN_ASSET_HEADER}"
    DEPENDS ${FCPLCN_WEB_INPUTS} ${FCPLCN_WEB_TOOLS}
            "${FCPLCN_ROOT}/config/product.json" "${CMAKE_CURRENT_LIST_DIR}/../tools/embed_web.py"
    VERBATIM
)
set(FCPLCN_BOARD_ART_DIR "${CMAKE_CURRENT_LIST_DIR}/../web/board-art")
set(FCPLCN_FAVICON "${FCPLCN_WEB_DIR}/favicon.svg")
set(FCPLCN_SETUP_INPUTS
    "${FCPLCN_SETUP_DIR}/login.html" "${FCPLCN_SETUP_DIR}/board.html"
    "${FCPLCN_SETUP_DIR}/setup.css" "${FCPLCN_SETUP_DIR}/setup.${FCPLCN_SCRIPT_EXT}" "${FCPLCN_FAVICON}")
foreach(FCPLCN_PROFILE IN LISTS FCPLCN_REGISTERED_BOOT_BOARDS)
    list(APPEND FCPLCN_SETUP_INPUTS "${FCPLCN_BOARD_ART_DIR}/${FCPLCN_PROFILE}.svg")
endforeach()
set(FCPLCN_SETUP_HEADER "${CMAKE_CURRENT_BINARY_DIR}/generated/setup_assets.h")
add_custom_command(
    OUTPUT "${FCPLCN_SETUP_HEADER}"
    COMMAND "${PYTHON}" "${CMAKE_CURRENT_LIST_DIR}/../tools/embed_setup.py"
            "${FCPLCN_SETUP_DIR}" "${FCPLCN_BOARD_ART_DIR}"
            "${FCPLCN_FAVICON}" "${FCPLCN_ROOT}/config/product.json" "${FCPLCN_SETUP_HEADER}"
            ${FCPLCN_REGISTERED_BOOT_BOARDS}
    DEPENDS ${FCPLCN_SETUP_INPUTS} ${FCPLCN_WEB_TOOLS}
            "${FCPLCN_ROOT}/config/product.json" "${CMAKE_CURRENT_LIST_DIR}/../tools/embed_setup.py"
    VERBATIM
)
add_custom_target(fcplcn_web_assets DEPENDS "${FCPLCN_ASSET_HEADER}" "${FCPLCN_SETUP_HEADER}")
add_dependencies(${COMPONENT_LIB} fcplcn_web_assets)
target_compile_features(${COMPONENT_LIB} PUBLIC cxx_std_17)
