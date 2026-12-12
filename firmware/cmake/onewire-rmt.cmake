# Rebuild the pinned OneWire RMT implementation with our timeout ownership fix.
# Leave the Component Manager's verified copy untouched.
idf_component_get_property(onewire_component espressif__onewire_bus COMPONENT_LIB)
idf_component_get_property(onewire_directory espressif__onewire_bus COMPONENT_DIR)
set(onewire_source "${onewire_directory}/src/onewire_bus_impl_rmt.c")
set(onewire_work "${CMAKE_CURRENT_BINARY_DIR}/generated/onewire")
set(onewire_patch "${CMAKE_CURRENT_LIST_DIR}/onewire-rmt-ownership.patch")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${onewire_patch}")
file(MAKE_DIRECTORY "${onewire_work}/patch")
configure_file("${onewire_source}" "${onewire_work}/patch/onewire_bus_impl_rmt.c" COPYONLY)
find_package(Git REQUIRED)
execute_process(COMMAND "${GIT_EXECUTABLE}" apply --no-index --whitespace=nowarn "${onewire_patch}"
    WORKING_DIRECTORY "${onewire_work}/patch"
    COMMAND_ERROR_IS_FATAL ANY)
configure_file("${onewire_work}/patch/onewire_bus_impl_rmt.c"
    "${onewire_work}/onewire_bus_impl_rmt.c" COPYONLY)
set_source_files_properties("${onewire_source}" TARGET_DIRECTORY "${onewire_component}"
    PROPERTIES HEADER_FILE_ONLY TRUE)
target_sources("${onewire_component}" PRIVATE "${onewire_work}/onewire_bus_impl_rmt.c")
