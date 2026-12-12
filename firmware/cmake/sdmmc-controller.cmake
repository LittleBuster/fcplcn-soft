# ESP-IDF v6.1 (fff9895c82d7) leaves SDMMC resources allocated on startup failure.
# This ESP32-S3 fix also pairs the controller's single clock source acquisition
# with teardown. Keep the installed SDK pristine.
idf_build_get_property(sdmmc_idf_version IDF_VER)
if(NOT CONFIG_IDF_TARGET_ESP32S3 OR NOT sdmmc_idf_version MATCHES "^v6[.]1([.-]|$)")
    return()
endif()

idf_component_get_property(sdmmc_component esp_driver_sdmmc COMPONENT_LIB)
idf_component_get_property(sdmmc_directory esp_driver_sdmmc COMPONENT_DIR)
set(sdmmc_source "${sdmmc_directory}/src/sd_host_sdmmc.c")
set(sdmmc_work "${CMAKE_CURRENT_BINARY_DIR}/generated/sdmmc")
set(sdmmc_patch "${CMAKE_CURRENT_LIST_DIR}/sdmmc-controller-ownership.patch")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${sdmmc_patch}")
file(MAKE_DIRECTORY "${sdmmc_work}/patch")
configure_file("${sdmmc_source}" "${sdmmc_work}/patch/sd_host_sdmmc.c" COPYONLY)
find_package(Git REQUIRED)
execute_process(COMMAND "${GIT_EXECUTABLE}" apply --no-index --whitespace=nowarn "${sdmmc_patch}"
    WORKING_DIRECTORY "${sdmmc_work}/patch"
    COMMAND_ERROR_IS_FATAL ANY)
configure_file("${sdmmc_work}/patch/sd_host_sdmmc.c"
    "${sdmmc_work}/sd_host_sdmmc.c" COPYONLY)
set_source_files_properties("${sdmmc_source}" TARGET_DIRECTORY "${sdmmc_component}"
    PROPERTIES HEADER_FILE_ONLY TRUE)
target_sources("${sdmmc_component}" PRIVATE "${sdmmc_work}/sd_host_sdmmc.c")
