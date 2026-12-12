cmake_minimum_required(VERSION 3.22)
project(fcplcn_modbus_meteo_tests LANGUAGES CXX)

add_executable(fcplcn_modbus_meteo_tests
    modbus_meteo_test.cpp
    ../../main/sensors/modbus_meteo.cpp
)
set_target_properties(fcplcn_modbus_meteo_tests PROPERTIES CXX_EXTENSIONS OFF)
target_compile_features(fcplcn_modbus_meteo_tests PRIVATE cxx_std_17)
target_compile_definitions(fcplcn_modbus_meteo_tests PRIVATE FCPLCN_MODBUS_METEO_TESTING=1)
target_compile_options(fcplcn_modbus_meteo_tests PRIVATE -Wall -Wextra -Werror)
target_include_directories(fcplcn_modbus_meteo_tests PRIVATE stubs ../meteo/stubs ../rtc/stubs ../../main)
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    target_compile_options(fcplcn_modbus_meteo_tests PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    target_link_options(fcplcn_modbus_meteo_tests PRIVATE -fsanitize=address,undefined)
endif()

enable_testing()
foreach(case measurements generation fairness unsupported roles diagnostics controls)
    add_test(NAME fcplcn_modbus_meteo_${case} COMMAND fcplcn_modbus_meteo_tests ${case})
    set_tests_properties(fcplcn_modbus_meteo_${case} PROPERTIES TIMEOUT 10)
endforeach()
