idf_component_register(
    SRCS
        "ads1115.cpp"
        "analog_inputs.cpp"
        "board_gpio.cpp"
        "board_profile.cpp"
        "can_bus.cpp"
        "ch32v003.cpp"
        "chip_temperature.cpp"
        "ds3231.cpp"
        "eeprom.cpp"
        "eeprom_24c02.cpp"
        "ethernet_w5500.cpp"
        "fram.cpp"
        "gt911.cpp"
        "hardware_io.cpp"
        "imu.cpp"
        "meteo_codec.cpp"
        "microsd.cpp"
        "microsd_logs.cpp"
        "microsd_monitor.cpp"
        "modbus_rtu.cpp"
        "modbus_rtu_codec.cpp"
        "pcf85063a.cpp"
        "pcf8575.cpp"
        "qmi8658.cpp"
        "rtc_codec.cpp"
        "rtc_driver.cpp"
        "sensor_ports.cpp"
        "ssd1306.cpp"
        "st7701.cpp"
        "state_memory.cpp"
        "usb_console.cpp"
    INCLUDE_DIRS "."
    REQUIRES esp_eth
    PRIV_REQUIRES platform esp_driver_gpio esp_driver_i2c esp_driver_spi esp_driver_sdspi
                  fatfs esp_driver_sdmmc esp_driver_tsens esp_lcd
                  esp_driver_usb_serial_jtag esp_driver_uart esp_driver_twai esp_hal_uart
                  esp_timer espressif__cjson espressif__w5500 espressif__onewire_bus esp-idf-lib__dht
)

target_compile_features(${COMPONENT_LIB} PUBLIC cxx_std_17)
target_compile_definitions(${COMPONENT_LIB} PUBLIC FCPLCN_BOOT_BOARD_ID="${FCPLCN_BOOT_BOARD_ID}")
