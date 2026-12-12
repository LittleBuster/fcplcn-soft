cmake_minimum_required(VERSION 3.22)
project(fcplcn_modbus_rtu_tests LANGUAGES CXX)

add_executable(fcplcn_modbus_rtu_codec_tests
    modbus_rtu_codec_test.cpp
    ../../main/hardware/modbus_rtu_codec.cpp
)
add_executable(fcplcn_modbus_rtu_driver_tests
    modbus_rtu_driver_test.cpp
    ../../main/hardware/modbus_rtu.cpp
    ../../main/hardware/modbus_rtu_codec.cpp
)
target_include_directories(fcplcn_modbus_rtu_driver_tests PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/stubs")
foreach(target fcplcn_modbus_rtu_codec_tests fcplcn_modbus_rtu_driver_tests)
    set_target_properties(${target} PROPERTIES CXX_EXTENSIONS OFF)
    target_compile_features(${target} PRIVATE cxx_std_17)
    target_include_directories(${target} PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../main")
    target_compile_options(${target} PRIVATE -Wall -Wextra -Werror)
    if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
        target_link_options(${target} PRIVATE -fsanitize=address,undefined)
    endif()
endforeach()

enable_testing()
foreach(case crc operations replies malformed limits server server-coils)
    add_test(NAME fcplcn_modbus_rtu_codec_${case} COMMAND fcplcn_modbus_rtu_codec_tests ${case})
    set_tests_properties(fcplcn_modbus_rtu_codec_${case} PROPERTIES TIMEOUT 15)
endforeach()
foreach(case configure replies automatic-direction timeout server server-multidrop server-handoff server-late-frame coil-echo)
    add_test(NAME fcplcn_modbus_rtu_driver_${case} COMMAND fcplcn_modbus_rtu_driver_tests ${case})
    set_tests_properties(fcplcn_modbus_rtu_driver_${case} PROPERTIES TIMEOUT 15)
endforeach()
