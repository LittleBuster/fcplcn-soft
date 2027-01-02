cmake_minimum_required(VERSION 3.22)
project(fcplcn_socket_tests LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
get_filename_component(FCPLCN_BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../.." REALPATH)
set(FCPLCN_CJSON_DIR "${FCPLCN_BASE_DIR}/managed_components/espressif__cjson/cJSON" CACHE PATH "Managed cJSON directory")
find_package(Threads REQUIRED)
include("${FCPLCN_BASE_DIR}/main/controllers/sources.cmake")
add_library(fcplcn_socket_json STATIC "${FCPLCN_CJSON_DIR}/cJSON.c")
target_include_directories(fcplcn_socket_json PUBLIC "${FCPLCN_CJSON_DIR}")
add_executable(fcplcn_socket_tests socket_test.cpp stubs/platform.cpp ../stubs/settings_store.cpp ../stubs/analog_inputs.cpp ../stubs/meteo_sensors.cpp ../stubs/modbus_meteo.cpp ../stubs/ibutton.cpp
    ../stubs/chip_temperature.cpp
    ${FCPLCN_CONTROLLER_SOURCES} "${FCPLCN_BASE_DIR}/main/config/state_journal.cpp" "${FCPLCN_BASE_DIR}/main/hardware/board_profile.cpp"
    "${FCPLCN_BASE_DIR}/main/network/socket_mqtt.cpp" "${FCPLCN_BASE_DIR}/main/config/model.cpp")
target_include_directories(fcplcn_socket_tests PRIVATE stubs ../hardware_io/stubs ../stubs "${FCPLCN_BASE_DIR}/main")
target_compile_definitions(fcplcn_socket_tests PRIVATE FCPLCN_SOCKET_CONTROLLER_TESTING=1)
target_compile_options(fcplcn_socket_tests PRIVATE -Wall -Wextra -Werror)
target_link_libraries(fcplcn_socket_tests PRIVATE fcplcn_socket_json Threads::Threads)
option(FCPLCN_TEST_SANITIZERS "Enable ASan/UBSan" ON)
if(FCPLCN_TEST_SANITIZERS AND CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    foreach(target fcplcn_socket_json fcplcn_socket_tests)
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    endforeach()
    target_link_options(fcplcn_socket_tests PRIVATE -fsanitize=address,undefined)
endif()
enable_testing()
foreach(case leaks_storage_recheck leaks_between_steps heating_storage_recheck
        heating_boiler_reset heating_pump_valve_reset heating_boiler_pump_reset heating_radiator_reset
        heating_remote_pump_loss heating_remote_boiler_loss
        thermostat_local_relay_before_start thermostat_remote_relay_before_start)
    add_test(NAME fcplcn_sockets_${case} COMMAND fcplcn_socket_tests ${case})
    set_tests_properties(fcplcn_sockets_${case} PROPERTIES TIMEOUT 15)
endforeach()
add_test(NAME fcplcn_sockets_irrigation_during_save COMMAND fcplcn_socket_tests irrigation_during_save)
set_tests_properties(fcplcn_sockets_irrigation_during_save PROPERTIES TIMEOUT 30)
foreach(case irrigation_deferred_grant irrigation_deferred_relay irrigation_relay_before_open
        irrigation_bounce_before_open irrigation_between_steps irrigation_peer_interruption
        irrigation_peer_upper_level irrigation_peer_write_failure
        irrigation_peer_guard_top irrigation_peer_guard_bottom
        irrigation_peer_source_read irrigation_peer_source_continuity
        tank_between_steps)
    add_test(NAME fcplcn_sockets_${case} COMMAND fcplcn_socket_tests ${case})
    set_tests_properties(fcplcn_sockets_${case} PROPERTIES TIMEOUT 30)
endforeach()
add_test(NAME fcplcn_sockets_fcplc_cold_boot COMMAND fcplcn_socket_tests fcplc_cold_boot)
add_test(NAME fcplcn_sockets_fcplc_switch_timeout COMMAND fcplcn_socket_tests fcplc_switch_timeout)
set_tests_properties(fcplcn_sockets_fcplc_cold_boot fcplcn_sockets_fcplc_switch_timeout PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_controller_event_logs
    COMMAND fcplcn_socket_tests controller_event_logs)
set_tests_properties(fcplcn_sockets_controller_event_logs PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_heating_branches
    COMMAND fcplcn_socket_tests heating_branches)
set_tests_properties(fcplcn_sockets_heating_branches PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_heating_pump_delays COMMAND fcplcn_socket_tests heating_pump_delays)
set_tests_properties(fcplcn_sockets_heating_pump_delays PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_heating_monitoring_bindings
    COMMAND fcplcn_socket_tests heating_monitoring_bindings)
set_tests_properties(fcplcn_sockets_heating_monitoring_bindings PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_heating_boiler_protection
    COMMAND fcplcn_socket_tests heating_boiler_protection)
set_tests_properties(fcplcn_sockets_heating_boiler_protection PROPERTIES TIMEOUT 15)
add_test(NAME fcplcn_sockets_power_monitoring COMMAND fcplcn_socket_tests power_monitoring)
add_test(NAME fcplcn_sockets_automation_mqtt_revision_fence
    COMMAND fcplcn_socket_tests automation_mqtt_revision_fence)
set_tests_properties(fcplcn_sockets_power_monitoring PROPERTIES TIMEOUT 15)
foreach(case standalone_buttons_local standalone_buttons_remote standalone_buttons_mqtt_cas standalone_buttons_rs485 modbus_controller_server modbus_coil_server modbus_control_no_port mqtt_revision_fence)
    add_test(NAME fcplcn_sockets_${case} COMMAND fcplcn_socket_tests ${case})
    set_tests_properties(fcplcn_sockets_${case} PROPERTIES TIMEOUT 15)
endforeach()
add_test(NAME fcplcn_sockets_modbus_meteo_thermostat
    COMMAND fcplcn_socket_tests modbus_meteo_thermostat)
set_tests_properties(fcplcn_sockets_modbus_meteo_thermostat PROPERTIES TIMEOUT 15)
foreach(case irrigation_remote_grant irrigation_remote_reboot irrigation_no_tank irrigation_rebind irrigation_clock irrigation_clock_rollback irrigation_tank_off irrigation_dry_before_open irrigation_run irrigation_water irrigation_validation irrigation_eeprom tank_levels tank_three_levels tank_flags_faults tank_validation tank_legacy_profile tank_mqtt defaults persistence edges exclusive_inputs validation reconfigure disable storage_failure hardware_failure recovery concurrent corrupt_storage mqtt_set mqtt_replay startup_low input_failure mqtt_snapshot lights_basic analog_resources resource_exclusivity concurrent_claims lights_mqtt meteo_basic meteo_resources meteo_readings meteo_scan meteo_external_b8 ntc_meteo modbus_meteo_server thermostat_heating thermostat_remote_grant thermostat_remote_storage thermostat_cooling_shared thermostat_faults thermostat_source_binding thermostat_validation thermostat_safe_config thermostat_hardware_recovery thermostat_expiry thermostat_failed_update_expiry thermostat_item_switch thermostat_item_buttons thermostat_item_input_fault thermostat_item_claims_config thermostat_item_storage_inhibit thermostat_item_expiry thermostat_item_mqtt thermostat_recovery_policy thermostat_dwell thermostat_dwell_settings thermostat_cached_sample button_confirmation fram_states fram_safe_boot fram_config_transaction fram_thermostat_flags fram_diagnostics packed_fram_states packed_b8_states packed_b16_states security_module_enable security_optional_hardware security_zones security_keys security_delays security_persistence security_faults security_enrollment security_claims security_deadlines security_entry_reboot security_mqtt security_config_held_key security_hub_touch security_hub_freshness security_hub_fence security_hub_busy security_hub_failure_event security_hub_contact_before_lease)
    add_test(NAME fcplcn_sockets_${case} COMMAND fcplcn_socket_tests ${case})
    set_tests_properties(fcplcn_sockets_${case} PROPERTIES TIMEOUT 30)
endforeach()
foreach(case alarm_identity security_key_read_timing security_reed_card_types leaks_validation leaks_trip leaks_close_sequence leaks_nc leaks_staggered leaks_reboot leaks_faults leaks_storage leaks_claims leaks_confirmation leaks_wet_during_feedback leaks_input_wait leaks_wet_during_preflight leaks_automatic_deadline leaks_revision leaks_board_change legacy_buttons legacy_button_recovery legacy_thermostat_button legacy_security_zones legacy_security_recovery)
    add_test(NAME fcplcn_sockets_${case} COMMAND fcplcn_socket_tests ${case})
    set_tests_properties(fcplcn_sockets_${case} PROPERTIES TIMEOUT 30)
endforeach()
