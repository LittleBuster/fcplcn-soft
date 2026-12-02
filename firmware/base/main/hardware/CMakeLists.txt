idf_component_register(
    SRCS
        "ads1115.cpp"
        "analog_inputs.cpp"
        "board_gpio.cpp"
        "board_profile.cpp"
        "chip_temperature.cpp"
        "ds3231.cpp"
        "eeprom.cpp"
        "eeprom_24c02.cpp"
        "ethernet_w5500.cpp"
        "fram.cpp"
        "hardware_io.cpp"
        "meteo_codec.cpp"
        "microsd.cpp"
        "microsd_monitor.cpp"
        "modbus_rtu.cpp"
        "modbus_rtu_codec.cpp"
        "pcf8575.cpp"
        "rtc_codec.cpp"
        "sensor_ports.cpp"
        "ssd1306.cpp"
        "state_memory.cpp"
    INCLUDE_DIRS "."
    REQUIRES esp_eth
    PRIV_REQUIRES platform esp_driver_gpio esp_driver_i2c esp_driver_spi esp_driver_sdspi
                  fatfs esp_driver_tsens
                  esp_driver_uart esp_hal_uart
                  esp_timer espressif__cjson espressif__w5500 espressif__onewire_bus esp-idf-lib__dht
)

target_compile_features(${COMPONENT_LIB} PUBLIC cxx_std_17)
target_compile_definitions(${COMPONENT_LIB} PUBLIC FCPLCN_BOOT_BOARD_ID="${FCPLCN_BOOT_BOARD_ID}")
