cmake_minimum_required(VERSION 3.22)
project(fcplcn_ads_pcf_tests LANGUAGES CXX)

find_package(Threads REQUIRED)
add_executable(fcplcn_ads_pcf_tests
    ads_pcf_test.cpp
    ../../main/hardware/ads1115.cpp
    ../../main/hardware/pcf8575.cpp
)
set_target_properties(fcplcn_ads_pcf_tests PROPERTIES CXX_EXTENSIONS OFF)
target_compile_features(fcplcn_ads_pcf_tests PRIVATE cxx_std_17)
target_include_directories(fcplcn_ads_pcf_tests PRIVATE ../../main ../hardware_io/stubs)
target_compile_options(fcplcn_ads_pcf_tests PRIVATE -Wall -Wextra -Werror)
target_link_libraries(fcplcn_ads_pcf_tests PRIVATE Threads::Threads)
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
    target_compile_options(fcplcn_ads_pcf_tests PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    target_link_options(fcplcn_ads_pcf_tests PRIVATE -fsanitize=address,undefined)
endif()

enable_testing()
foreach(case ads_signed ads_busy ads_faults ads_named pcf_latch pcf_faults)
    add_test(NAME "fcplcn_${case}" COMMAND fcplcn_ads_pcf_tests ${case})
    set_tests_properties("fcplcn_${case}" PROPERTIES TIMEOUT 15)
endforeach()
