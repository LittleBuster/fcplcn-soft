/**
 * @file board_profile.cpp
 * @brief Immutable board wiring tables and canonical/legacy identity lookup.
 * @details Registry pointers have process lifetime. Atomic single-assignment activation prevents
 * a live driver from observing another pin map; UI selection only persists a future boot ID.
 */
#include "board_profile.h"

#include <atomic>
#include <cmath>
#include <memory>

#include "cJSON.h"

namespace {
// Wiring sources in the sibling fcplcn-boards repository:
// FCPLCN-161608-1v0/{FCPLCN-CPU-08-1v0,FCPLCN-RLY-1616-1v0}/*.xml netlists.
// Startup levels/delays and isolated sensor constraints: ASSEMBLY.md.
constexpr BoardSafeBootGpio kSafeBootGpios[] = {
    {9, true, "ETH_CS_N"},
    {14, false, "ETH_RST_N"},
    {6, false, "MCP_RESET_N"},
    {7, true, "NET_LED"},
    {15, true, "STATUS_LED"},
    {16, true, "ALARM_LED"},
    {8, true, "RS485_TX_CPU"},
    {48, false, "RS485_DIR_CPU"},
};

constexpr BoardI2cBus kI2cBuses[] = {
    {"io-expanders", 4, 5, false, 100000, true},
    {"isolated-sensors", 41, 42, true, 100000, true},
};

// U5 A2/A1/A0 = 000; U6 = 001. GPA1..7 and GPB7 drive relays;
// GPB0..6 and GPA0 receive optocoupler inputs. INTA/INTB are unconnected.
constexpr BoardIoExpander kExpanders[] = {
    {"U5", "io-expanders", 0x20, 0x80fe, 0x7f01},
    {"U6", "io-expanders", 0x21, 0x80fe, 0x7f01},
};

constexpr BoardExpanderChannel kRelays[] = {
    {0, 1, true, "rly-0/1"},
    {0, 2, true, "rly-0/2"},
    {0, 3, true, "rly-0/3"},
    {0, 4, true, "rly-0/4"},
    {0, 5, true, "rly-0/5"},
    {0, 6, true, "rly-0/6"},
    {0, 7, true, "rly-0/7"},
    {0, 15, true, "rly-0/8"},
    {1, 1, true, "rly-0/9"},
    {1, 2, true, "rly-0/10"},
    {1, 3, true, "rly-0/11"},
    {1, 4, true, "rly-0/12"},
    {1, 5, true, "rly-0/13"},
    {1, 6, true, "rly-0/14"},
    {1, 7, true, "rly-0/15"},
    {1, 15, true, "rly-0/16"},
};

constexpr BoardExpanderChannel kInputs[] = {
    {0, 8, false, "in-0/1"},
    {0, 9, false, "in-0/2"},
    {0, 10, false, "in-0/3"},
    {0, 11, false, "in-0/4"},
    {0, 12, false, "in-0/5"},
    {0, 13, false, "in-0/6"},
    {0, 14, false, "in-0/7"},
    {0, 0, false, "in-0/8"},
    {1, 8, false, "in-0/9"},
    {1, 9, false, "in-0/10"},
    {1, 10, false, "in-0/11"},
    {1, 11, false, "in-0/12"},
    {1, 12, false, "in-0/13"},
    {1, 13, false, "in-0/14"},
    {1, 14, false, "in-0/15"},
    {1, 0, false, "in-0/16"},
};

constexpr BoardLed kLeds[] = {
    {"led-net", 7, true},
    {"led-status", 15, true},
    {"led-alarm", 16, true},
};

constexpr BoardSensorPort kSensorPorts[] = {
    {"sens-0/1", 39, true, true, true},
    {"sens-0/2", 40, true, true, true},
    {"sens-0/3", 17, true, true, true},
    {"sens-0/4", 18, true, true, true},
    {"sens-0/5", 1, true, true, true},
    {"sens-0/6", 2, true, true, true},
    {"sens-0/7", 38, true, true, true},
    {"sens-0/8", 44, true, true, true},
};

// All connected ESP GPIOs, with shared-bus aliases for the on-board RTC.
// Relay and input names live in the expander channel tables above.
constexpr BoardNamedGpio kNamedGpios[] = {
    {"boot", 0, "input"},           {"i2c-sda", 4, "i2c"},          {"i2c-scl", 5, "i2c"},
    {"i2c-ext-sda", 41, "i2c"},     {"i2c-ext-scl", 42, "i2c"},     {"rtc-sda", 4, "i2c"},
    {"rtc-scl", 5, "i2c"},          {"mcp-reset", 6, "output"},     {"rs485-tx", 8, "uart"},
    {"rs485-rx", 47, "input"},      {"rs485-dir", 48, "output"},    {"eth-cs", 9, "output"},
    {"eth-sck", 10, "spi"},         {"eth-mosi", 11, "spi"},        {"eth-miso", 12, "spi"},
    {"eth-int", 13, "input"},       {"eth-reset", 14, "output"},    {"led-net", 7, "output"},
    {"led-status", 15, "output"},   {"led-alarm", 16, "output"},    {"sens-0/1", 39, "open-drain"},
    {"sens-0/2", 40, "open-drain"}, {"sens-0/3", 17, "open-drain"}, {"sens-0/4", 18, "open-drain"},
    {"sens-0/5", 1, "open-drain"},  {"sens-0/6", 2, "open-drain"},  {"sens-0/7", 38, "open-drain"},
    {"sens-0/8", 44, "open-drain"}, {"usb-dm", 19, "usb"},          {"usb-dp", 20, "usb"},
    {"usb-vbus", 21, "input"},
};

/**
 * @brief Obtain a wiring-table extent without decaying its array type.
 * @tparam T Element type of the immutable board table.
 * @tparam N Number of array elements deduced by the compiler.
 * @return Compile-time element count; the unnamed array argument is not read.
 */
template <typename T, std::size_t N> constexpr std::size_t count(const T (&)[N])
{
    return N;
}

const BoardProfile kCurrentBoard = [] {
    BoardProfile board{};
    board.id = kCurrentBoardProfileId;
    board.name = "FCPLCN-161608-1v0";
    board.mcu = "esp32s3";
    board.flashBytes = 16U * 1024U * 1024U;
    board.psramBytes = 8U * 1024U * 1024U;
    // SPI2 is the existing firmware's bus selection, not a PCB pin constraint.
    // Keep the already-used 2/3 ms reset margins above the documented 1/2 ms minima.
    board.w5500 = {true, BoardSpiBus::Spi2, 9, 10, 11, 12, 13, 14, 10000000, 0, 2, 3};
    // BOOT input and five-second recovery gesture preserve existing behavior.
    board.recoveryButton = {0, true, true, 5000};
    board.safeBootGpios = kSafeBootGpios;
    board.safeBootGpioCount = count(kSafeBootGpios);
    board.i2cBuses = kI2cBuses;
    board.i2cBusCount = count(kI2cBuses);
    board.expanders = kExpanders;
    board.expanderCount = count(kExpanders);
    board.expanderResetGpio = 6;
    board.expanderResetMinUs = 100;
    board.expanderDriverImplemented = true;
    board.relays = kRelays;
    board.relayCount = count(kRelays);
    board.inputs = kInputs;
    board.inputCount = count(kInputs);
    board.leds = kLeds;
    board.ledCount = count(kLeds);
    board.ledDriverImplemented = true;
    board.sensorPorts = kSensorPorts;
    board.sensorPortCount = count(kSensorPorts);
    // ADM2687E half duplex; buffered logic, DE and /RE share direction GPIO.
    board.rs485 = BoardRs485{1, 8, 47, 48, true, true};
    board.usbVbusSenseGpio = 21;
    board.namedGpios = kNamedGpios;
    board.namedGpioCount = count(kNamedGpios);
    board.rtc = BoardRtc{"DS3231MZ+", "io-expanders", 0x68, -1, -1};
    // Lower U9: A0/A1/A2 and WP are grounded; SDA/SCL share the internal bus.
    board.stateMemory =
        BoardStateMemory{BoardMemoryKind::Fram, "FM24CL64B-GTR", "io-expanders", 0x50, 8192, 0, 0};
    return board;
}();

// Previous-generation hardware: Schematic_FCPLC-3v1_2026-11-21.pdf, sheets 1..5.
// MCP RESET# is tied HIGH. Preload auxiliary outputs OFF and deselect the shared SPI SD card.
constexpr int kFcplc080806BuzzerGpio = 38;
constexpr BoardSafeBootGpio kFcplc080806SafeBootGpios[] = {
    {14, true, "SD_SS"},
    {39, false, "STATUS"},
    {kFcplc080806BuzzerGpio, false, "BUZZER"},
    {5, true, "UART1_TX"},
};
constexpr BoardI2cBus kFcplc080806I2cBuses[] = {
    {"io-expanders", 2, 1, false, 100000, true},
    {"isolated-sensors", 6, 7, true, 100000, true},
};
// U1 A2/A1/A0 = 000. The relay order is GPA7..GPA1, then GPB7.
// TLP281 collectors have no external pull-ups: enable GPPU only on input pins.
constexpr BoardIoExpander kFcplc080806Expanders[] = {
    {"U1", "io-expanders", 0x20, 0x80fe, 0x7f01, 0x7f01},
};
constexpr BoardExpanderChannel kFcplc080806Relays[] = {
    {0, 7, true, "rly-0/1"},
    {0, 6, true, "rly-0/2"},
    {0, 5, true, "rly-0/3"},
    {0, 4, true, "rly-0/4"},
    {0, 3, true, "rly-0/5"},
    {0, 2, true, "rly-0/6"},
    {0, 1, true, "rly-0/7"},
    {0, 15, true, "rly-0/8"},
};
// Closing DI to GND shunts the optocoupler LED: collector HIGH means contact closed.
constexpr BoardExpanderChannel kFcplc080806Inputs[] = {
    {0, 8, true, "in-0/1"},
    {0, 9, true, "in-0/2"},
    {0, 10, true, "in-0/3"},
    {0, 11, true, "in-0/4"},
    {0, 12, true, "in-0/5"},
    {0, 13, true, "in-0/6"},
    {0, 14, true, "in-0/7"},
    {0, 0, true, "in-0/8"},
};
constexpr BoardLed kFcplc080806Leds[] = {{"led-status", 39, false}};
constexpr BoardSensorPort kFcplc080806SensorPorts[] = {
    {"sens-0/1", 15, true, true, true},
    {"sens-0/2", 16, true, true, true},
    {"sens-0/3", 17, true, true, true},
    {"sens-0/4", 18, true, true, true},
    {"sens-0/5", 8, true, true, true},
    {"sens-0/6", 9, true, true, true},
    {"sens-0/7", 47, true, true, true},  // Dedicated OW_SEC connector U30.
    {"sens-0/8", 48, true, true, true},  // Dedicated OW_TEMP connector U30.
};
constexpr BoardNamedGpio kFcplc080806NamedGpios[] = {
    {"boot", 0, "input"},
    {"i2c-sda", 2, "i2c"},
    {"i2c-scl", 1, "i2c"},
    {"rtc-sda", 2, "i2c"},
    {"rtc-scl", 1, "i2c"},
    {"eeprom-sda", 2, "i2c"},
    {"eeprom-scl", 1, "i2c"},
    {"i2c-ext-sda", 6, "i2c"},
    {"i2c-ext-scl", 7, "i2c"},
    {"uart1-rx", 4, "input"},
    {"uart1-tx", 5, "uart"},
    {"sd-cs", 14, "output"},
    {"spi-mosi", 11, "spi"},
    {"spi-miso", 12, "spi"},
    {"spi-sck", 13, "spi"},
    {"led-status", 39, "output"},
    {"buzzer", kFcplc080806BuzzerGpio, "output"},
    {"sens-0/1", 15, "open-drain"},
    {"sens-0/2", 16, "open-drain"},
    {"sens-0/3", 17, "open-drain"},
    {"sens-0/4", 18, "open-drain"},
    {"sens-0/5", 8, "open-drain"},
    {"sens-0/6", 9, "open-drain"},
    {"sens-0/7", 47, "open-drain"},
    {"sens-0/8", 48, "open-drain"},
    {"onewire-security", 47, "open-drain"},
    {"onewire-temperature", 48, "open-drain"},
    {"usb-dm", 19, "usb"},
    {"usb-dp", 20, "usb"},
};

const BoardProfile kFcplc080806Board = [] {
    BoardProfile board{};
    board.id = kFcplc080806BoardProfileId;
    board.name = "FCPLC-080806-3v1";
    board.mcu = "esp32s3";
    board.flashBytes = 16U * 1024U * 1024U;
    board.psramBytes = 8U * 1024U * 1024U;
    board.w5500 = {false, BoardSpiBus::Spi2, -1, -1, -1, -1, -1, -1, 0, 0, 0, 0};
    board.recoveryButton = {0, true, true, 5000};
    board.safeBootGpios = kFcplc080806SafeBootGpios;
    board.safeBootGpioCount = count(kFcplc080806SafeBootGpios);
    board.i2cBuses = kFcplc080806I2cBuses;
    board.i2cBusCount = count(kFcplc080806I2cBuses);
    board.expanders = kFcplc080806Expanders;
    board.expanderCount = count(kFcplc080806Expanders);
    board.expanderResetGpio = -1;
    board.expanderResetMinUs = 0;
    board.expanderDriverImplemented = true;
    board.relays = kFcplc080806Relays;
    board.relayCount = count(kFcplc080806Relays);
    board.inputs = kFcplc080806Inputs;
    board.inputCount = count(kFcplc080806Inputs);
    board.leds = kFcplc080806Leds;
    board.ledCount = count(kFcplc080806Leds);
    board.ledDriverImplemented = true;
    board.buzzerGpio = kFcplc080806BuzzerGpio;
    board.sensorPorts = kFcplc080806SensorPorts;
    board.sensorPortCount = count(kFcplc080806SensorPorts);
    board.rs485 = std::nullopt;
    board.usbVbusSenseGpio = -1;
    board.namedGpios = kFcplc080806NamedGpios;
    board.namedGpioCount = count(kFcplc080806NamedGpios);
    board.rtc = BoardRtc{"DS3231MZ+", "io-expanders", 0x68, -1, -1};
    // U42 A0/A1/A2 are grounded. The schematic swaps the U42 SDA/SCL net labels;
    // this profile requires the EEPROM wired to the same SDA/SCL as MCP and RTC.
    // ACK polling includes the shared I/O lock. Allow for a 20 ms scan on the
    // isolated bus, the 5 ms program cycle and scheduler/expander traffic.
    board.stateMemory = BoardStateMemory{
        BoardMemoryKind::Eeprom24lc512, "24LC512-I/SM", "io-expanders", 0x50, 65536, 128, 40};
    board.sdSpi = BoardSdSpi{BoardSpiBus::Spi2, 14, 13, 11, 12};
    return board;
}();

// KinCony B8 and B16 share these peripheral connections.
constexpr BoardSafeBootGpio kKinconySafeBootGpios[] = {
    {42, true, "ETH_CS_N"},
    {44, false, "ETH_RST_N"},
    {9, true, "SD_CS_N"},
    {39, true, "RS485_TX"},
};

constexpr BoardI2cBus kKinconyI2cBuses[] = {{"board-i2c", 8, 18, false, 100000, true}};

// KinCony B8 (the B8M uses a different PCF8575 port assignment).
constexpr BoardIoExpander kKinconyB8Expanders[] = {
    {"PCF8575", "board-i2c", 0x22, 0xff00, 0x00ff, 0, BoardIoExpanderKind::Pcf8575},
};

constexpr BoardExpanderChannel kKinconyB8Relays[] = {
    {0, 8, false, "rly-0/1"},
    {0, 9, false, "rly-0/2"},
    {0, 10, false, "rly-0/3"},
    {0, 11, false, "rly-0/4"},
    {0, 12, false, "rly-0/5"},
    {0, 13, false, "rly-0/6"},
    {0, 14, false, "rly-0/7"},
    {0, 15, false, "rly-0/8"},
};

constexpr BoardExpanderChannel kKinconyB8Inputs[] = {
    {0, 0, false, "in-0/1"},
    {0, 1, false, "in-0/2"},
    {0, 2, false, "in-0/3"},
    {0, 3, false, "in-0/4"},
    {0, 4, false, "in-0/5"},
    {0, 5, false, "in-0/6"},
    {0, 6, false, "in-0/7"},
    {0, 7, false, "in-0/8"},
};

constexpr BoardSensorPort kKinconySensorPorts[] = {
    {"sens-0/1", 47, false, true, true},
    {"sens-0/2", 48, false, true, true},
    {"sens-0/3", 7, false, true, true},
    {"sens-0/4", 40, false, true, true},
    // The free GPIO header requires a pull-up to 3.3 V on each occupied bus.
    {"sens-ext-0/1", 13, false, true, true},
    {"sens-ext-0/2", 14, false, true, true},
    {"sens-ext-0/3", 21, false, true, true},
};

// KinCony KCS_B8_V3.27.4 uses 26489 codes at 125 µV/code for 5 V and a 150 Ω shunt.
// The B16 uses these nominal gains for the matching terminal ranges pending board calibration.
constexpr float kKinconyVoltageGain = 5.0F / (26489 * 0.000125F);
constexpr float kKinconyCurrentGain = 1000.0F / 150.0F;

constexpr BoardNamedGpio kKinconyNamedGpios[] = {
    {"boot", 0, "input"},
    {"i2c-sda", 8, "i2c"},
    {"i2c-scl", 18, "i2c"},
    {"eth-cs", 42, "output"},
    {"eth-sck", 1, "spi"},
    {"eth-mosi", 2, "spi"},
    {"eth-miso", 41, "spi"},
    {"eth-int", 43, "input"},
    {"eth-reset", 44, "output"},
    {"rs485-tx", 39, "uart"},
    {"rs485-rx", 38, "input"},
    {"sd-cs", 9, "output"},
    {"sd-sck", 11, "spi"},
    {"sd-mosi", 10, "spi"},
    {"sd-miso", 12, "spi"},
    {"sens-0/1", 47, "open-drain"},
    {"sens-0/2", 48, "open-drain"},
    {"sens-0/3", 7, "open-drain"},
    {"sens-0/4", 40, "open-drain"},
    {"sens-ext-0/1", 13, "open-drain"},
    {"sens-ext-0/2", 14, "open-drain"},
    {"sens-ext-0/3", 21, "open-drain"},
    {"usb-dm", 19, "usb"},
    {"usb-dp", 20, "usb"},
};

/**
 * @brief Build the wiring and local OLED interface shared by the KinCony profiles.
 * @return Common profile fields before relay, input and board-specific SD wiring are assigned.
 */
BoardProfile kincony_profile()
{
    BoardProfile board{};
    board.mcu = "esp32s3";
    board.flashBytes = 16U * 1024U * 1024U;
    board.psramBytes = 8U * 1024U * 1024U;
    board.w5500 = {true, BoardSpiBus::Spi2, 42, 1, 2, 41, 43, 44, 10000000, 0, 2, 3};
    board.recoveryButton = {0, true, true, 5000};
    board.safeBootGpios = kKinconySafeBootGpios;
    board.safeBootGpioCount = count(kKinconySafeBootGpios);
    board.i2cBuses = kKinconyI2cBuses;
    board.i2cBusCount = count(kKinconyI2cBuses);
    board.peripheralI2cBusId = kKinconyI2cBuses[0].id;
    board.expanderResetGpio = -1;
    board.expanderDriverImplemented = true;
    board.sensorPorts = kKinconySensorPorts;
    board.sensorPortCount = count(kKinconySensorPorts);
    board.rs485 = BoardRs485{1, 39, 38, -1, false, true};
    board.usbVbusSenseGpio = -1;
    board.namedGpios = kKinconyNamedGpios;
    board.namedGpioCount = count(kKinconyNamedGpios);
    board.rtc = BoardRtc{"DS3231", board.peripheralI2cBusId, 0x68, -1, -1};
    board.sdSpi = BoardSdSpi{BoardSpiBus::Spi3, 9, 11, 10, 12};
    board.ssd1306 = BoardSsd1306{board.peripheralI2cBusId, 0x3c, 128, 64};
    board.displayUi = BoardDisplayUi::OledBoot;
    board.onboardI2c = BoardOnboardI2c{0x50,
                                       0x48,
                                       {{"sensA-0/1", false, 0, 5, kKinconyVoltageGain},
                                        {"sensA-0/2", false, 0, 5, kKinconyVoltageGain},
                                        {"sensA-0/3", true, 4, 20, kKinconyCurrentGain},
                                        {"sensA-0/4", true, 4, 20, kKinconyCurrentGain}}};
    board.stateMemory = BoardStateMemory{BoardMemoryKind::Eeprom24c02,
                                         "24C02",
                                         board.peripheralI2cBusId,
                                         board.onboardI2c->eeprom24c02Address,
                                         256,
                                         8,
                                         10};
    return board;
}

const BoardProfile kKinconyB8Board = [] {
    auto board = kincony_profile();
    board.id = kKinconyB8BoardProfileId;
    board.name = "KINCONY-B8";
    board.expanders = kKinconyB8Expanders;
    board.expanderCount = count(kKinconyB8Expanders);
    board.relays = kKinconyB8Relays;
    board.relayCount = count(kKinconyB8Relays);
    board.inputs = kKinconyB8Inputs;
    board.inputCount = count(kKinconyB8Inputs);
    board.sdSpi->detectGpio = 5;
    return board;
}();

// B16 uses every pin of one PCF8575 for outputs and every pin of the other for inputs.
constexpr BoardIoExpander kKinconyB16Expanders[] = {
    {"PCF8575", "board-i2c", 0x22, 0xffff, 0x0000, 0, BoardIoExpanderKind::Pcf8575},
    {"PCF8575", "board-i2c", 0x24, 0x0000, 0xffff, 0, BoardIoExpanderKind::Pcf8575},
};

constexpr BoardExpanderChannel kKinconyB16Relays[] = {
    {0, 0, false, "rly-0/1"},
    {0, 1, false, "rly-0/2"},
    {0, 2, false, "rly-0/3"},
    {0, 3, false, "rly-0/4"},
    {0, 4, false, "rly-0/5"},
    {0, 5, false, "rly-0/6"},
    {0, 6, false, "rly-0/7"},
    {0, 7, false, "rly-0/8"},
    {0, 8, false, "rly-0/9"},
    {0, 9, false, "rly-0/10"},
    {0, 10, false, "rly-0/11"},
    {0, 11, false, "rly-0/12"},
    {0, 12, false, "rly-0/13"},
    {0, 13, false, "rly-0/14"},
    {0, 14, false, "rly-0/15"},
    {0, 15, false, "rly-0/16"},
};

constexpr BoardExpanderChannel kKinconyB16Inputs[] = {
    {1, 0, false, "in-0/1"},
    {1, 1, false, "in-0/2"},
    {1, 2, false, "in-0/3"},
    {1, 3, false, "in-0/4"},
    {1, 4, false, "in-0/5"},
    {1, 5, false, "in-0/6"},
    {1, 6, false, "in-0/7"},
    {1, 7, false, "in-0/8"},
    {1, 8, false, "in-0/9"},
    {1, 9, false, "in-0/10"},
    {1, 10, false, "in-0/11"},
    {1, 11, false, "in-0/12"},
    {1, 12, false, "in-0/13"},
    {1, 13, false, "in-0/14"},
    {1, 14, false, "in-0/15"},
    {1, 15, false, "in-0/16"},
};

const BoardProfile kKinconyB16Board = [] {
    auto board = kincony_profile();
    board.id = kKinconyB16BoardProfileId;
    board.name = "KINCONY-B16";
    board.expanders = kKinconyB16Expanders;
    board.expanderCount = count(kKinconyB16Expanders);
    board.relays = kKinconyB16Relays;
    board.relayCount = count(kKinconyB16Relays);
    board.inputs = kKinconyB16Inputs;
    board.inputCount = count(kKinconyB16Inputs);
    return board;
}();

constexpr BoardI2cBus kWaveshareI2cBuses[] = {{"board-i2c", 15, 7, false, 100000, true}};
constexpr BoardSafeBootGpio kWaveshareSafeBootGpios[] = {
    {42, true, "LCD_CS_N"},
    {44, true, "RS485_TX"},
    {6, true, "CAN_TX"},
};
constexpr BoardNamedGpio kWaveshareNamedGpios[] = {
    {"can-rx / boot", 0, "input"},
    {"lcd-sda / sd-cmd", 1, "shared"},
    {"lcd-scl / sd-clk", 2, "shared"},
    {"sd-d0", 4, "sdmmc"},
    {"can-tx", 6, "output"},
    {"i2c-scl", 7, "i2c"},
    {"i2c-sda", 15, "i2c"},
    {"power-key-status", 16, "input"},
    {"usb-dm", 19, "usb"},
    {"usb-dp", 20, "usb"},
    {"lcd-hsync", 38, "rgb"},
    {"lcd-vsync", 39, "rgb"},
    {"lcd-de", 40, "rgb"},
    {"lcd-pclk", 41, "rgb"},
    {"lcd-cs", 42, "output"},
    {"rs485-rx", 43, "input"},
    {"rs485-tx", 44, "output"},
};

const BoardProfile kWaveshareLcd4Board = [] {
    BoardProfile board{};
    board.id = kWaveshareLcd4BoardProfileId;
    board.name = "WAVESHARE-LCD-4";
    board.mcu = "esp32s3";
    board.flashBytes = 16U * 1024U * 1024U;
    board.psramBytes = 8U * 1024U * 1024U;
    board.recoveryButton = {-1, true, false, 0};  // GPIO0 is shared with the CAN receiver.
    board.safeBootGpios = kWaveshareSafeBootGpios;
    board.safeBootGpioCount = count(kWaveshareSafeBootGpios);
    board.i2cBuses = kWaveshareI2cBuses;
    board.i2cBusCount = count(kWaveshareI2cBuses);
    board.peripheralI2cBusId = kWaveshareI2cBuses[0].id;
    board.expanderResetGpio = -1;
    board.rs485 = BoardRs485{1, 44, 43, -1, false, true};
    board.usbVbusSenseGpio = -1;
    board.namedGpios = kWaveshareNamedGpios;
    board.namedGpioCount = count(kWaveshareNamedGpios);
    board.rtc =
        BoardRtc{"PCF85063ATL", board.peripheralI2cBusId, 0x51, -1, -1, BoardRtcKind::Pcf85063a};
    board.sdMmc = BoardSdMmc{2, 1, 4};
    board.rgbLcd = BoardRgbLcd{
        {5, 45, 48, 47, 21, 14, 13, 12, 11, 10, 9, 46, 3, 8, 18, 17}, 38, 39, 40, 41, 42, 2, 1};
    board.touch = BoardTouch{board.peripheralI2cBusId, 0x5d};
    board.displayUi = BoardDisplayUi::MeteoDashboard;
    board.ch32v003 = BoardCh32v003{board.peripheralI2cBusId, 0x24};
    board.imu = BoardImu{board.peripheralI2cBusId, 0x6b};
    board.can = BoardCan{6, 0};
    return board;
}();

const BoardProfile* const kProfiles[] = {
    &kCurrentBoard,
    &kFcplc080806Board,
    &kKinconyB8Board,
    &kKinconyB16Board,
    &kWaveshareLcd4Board,
};
std::atomic<const BoardProfile*> selected{nullptr};
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;

/**
 * @brief Encode the board's display interface for the service web UI.
 * @param[in] ui Interface selected by the hardware profile.
 * @return Stable capability name with static lifetime.
 */
const char* display_ui_name(BoardDisplayUi ui)
{
    switch (ui) {
        case BoardDisplayUi::OledBoot:
            return "oled-boot";
        case BoardDisplayUi::MeteoDashboard:
            return "meteo-dashboard";
        case BoardDisplayUi::None:
            return "none";
    }
    return "none";
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Resolve a registered canonical board ID or explicitly listed legacy alias.
 * @param[in] id Borrowed requested identity.
 * @return Canonical process-lifetime view, or an empty view for an unknown identity.
 * @note Thread-safe, allocation-free and independent of activation.
 * @endcond
 */
std::string_view board_profile_canonical_id(std::string_view id)
{
    if (id == kLegacyBoardProfileId)
        id = kCurrentBoardProfileId;
    for (const auto* profile : kProfiles) {
        if (id == profile->id)
            return profile->id;
    }
    return {};
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Find immutable registry data for a canonical ID or known alias.
 * @param[in] id Borrowed requested identity.
 * @return Borrowed process-lifetime profile pointer, or nullptr. Thread-safe.
 * @endcond
 */
const BoardProfile* board_profile_find(std::string_view id)
{
    id = board_profile_canonical_id(id);
    if (id.empty())
        return nullptr;
    for (const auto* profile : kProfiles) {
        if (id == profile->id)
            return profile;
    }
    return nullptr;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Obtain the boot-active board, falling back to the default before activation.
 * @return Borrowed immutable process-lifetime profile reference. Thread-safe.
 * @endcond
 */
const BoardProfile& board_profile_active()
{
    const auto* profile = selected.load(std::memory_order_acquire);
    return profile != nullptr ? *profile : *board_profile_find(kDefaultBoardProfileId);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Select a board once before initializing profile-bound hardware.
 * @param[in] id Registered canonical ID or known legacy alias.
 * @return True for the first valid activation or the already-active profile; false otherwise.
 * @pre Startup call precedes all profile-bound drivers. Persisted changes take effect at reboot.
 * @note Atomic single assignment; a concurrent caller cannot switch the winning profile.
 * @endcond
 */
bool board_profile_activate(std::string_view id)
{
    const auto* profile = board_profile_find(id);
    if (profile == nullptr
        || (!kFixedBoardProfileId.empty() && profile->id != kFixedBoardProfileId))
        return false;
    const BoardProfile* expected = nullptr;
    if (selected.compare_exchange_strong(expected, profile, std::memory_order_acq_rel))
        return true;
    return expected == profile;
}

#ifdef FCPLCN_SOCKET_CONTROLLER_TESTING
/** @brief Clear the active profile to simulate a cold boot in native controller tests. */
void board_profile_test_reset()
{
    selected.store(nullptr, std::memory_order_release);
}
#endif

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Build read-only identity, capability, driver and pin-map metadata.
 * @param[in] profile Borrowed immutable registered board descriptor.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr on allocation failure.
 * @note Thread-safe; the profile and its referenced arrays must remain alive.
 * @endcond
 */
cJSON* board_profile_json(const BoardProfile& profile)
{
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root || !cJSON_AddStringToObject(root.get(), "boardId", profile.id)
        || !cJSON_AddStringToObject(root.get(), "boardName", profile.name)
        || !cJSON_AddStringToObject(root.get(), "displayUi", display_ui_name(profile.displayUi))
        || !cJSON_AddStringToObject(root.get(), "mcu", profile.mcu)
        || !cJSON_AddNumberToObject(root.get(), "flashBytes", profile.flashBytes)
        || !cJSON_AddNumberToObject(root.get(), "psramBytes", profile.psramBytes))
        return nullptr;

    auto* legacy_ids = cJSON_AddArrayToObject(root.get(), "legacyIds");
    if (legacy_ids == nullptr)
        return nullptr;
    if (std::string_view(profile.id) == kCurrentBoardProfileId) {
        Json legacy_id(cJSON_CreateString(kLegacyBoardProfileId), cJSON_Delete);
        if (!legacy_id || !cJSON_AddItemToArray(legacy_ids, legacy_id.get()))
            return nullptr;
        legacy_id.release();
    }

    auto* capabilities = cJSON_AddObjectToObject(root.get(), "capabilities");
    if (capabilities == nullptr
        || !cJSON_AddBoolToObject(capabilities, "ethernet", profile.w5500.present)
        || !cJSON_AddNumberToObject(capabilities, "relays", profile.relayCount)
        || !cJSON_AddNumberToObject(capabilities, "inputs", profile.inputCount)
        || !cJSON_AddNumberToObject(capabilities, "i2cBuses", profile.i2cBusCount)
        || !cJSON_AddNumberToObject(capabilities, "sensorPorts", profile.sensorPortCount)
        || !cJSON_AddNumberToObject(capabilities,
                                    "analogInputs",
                                    profile.onboardI2c ? count(profile.onboardI2c->analogInputs)
                                                       : 0)
        || !cJSON_AddBoolToObject(capabilities, "rs485", profile.rs485.has_value()))
        return nullptr;
    cJSON_AddBoolToObject(capabilities, "rtc", profile.rtc.has_value());
    const auto& memory = profile.stateMemory;
    const bool is_fram = memory && memory->kind == BoardMemoryKind::Fram;
    const bool is_eeprom = memory
                           && (memory->kind == BoardMemoryKind::Eeprom24lc512
                               || memory->kind == BoardMemoryKind::Eeprom24c02);
    if (!cJSON_AddBoolToObject(capabilities, "stateMemory", memory.has_value())
        || !cJSON_AddBoolToObject(capabilities, "fram", is_fram)
        || !cJSON_AddBoolToObject(capabilities, "eeprom", is_eeprom))
        return nullptr;
    if (memory) {
        auto* descriptor = cJSON_AddObjectToObject(root.get(), "stateMemory");
        if (descriptor == nullptr
            || !cJSON_AddStringToObject(descriptor, "type", is_fram ? "fram" : "eeprom")
            || !cJSON_AddStringToObject(descriptor, "model", memory->model)
            || !cJSON_AddStringToObject(descriptor, "bus", memory->i2cBusId)
            || !cJSON_AddStringToObject(descriptor, "i2cBus", memory->i2cBusId)
            || !cJSON_AddNumberToObject(descriptor, "address", memory->address)
            || !cJSON_AddNumberToObject(descriptor, "capacityBytes", memory->capacityBytes)
            || !cJSON_AddNumberToObject(descriptor, "pageSizeBytes", memory->pageSizeBytes)
            || !cJSON_AddNumberToObject(
                descriptor, "writeCycleTimeoutMs", memory->writeCycleTimeoutMs))
            return nullptr;
    }
    // Keep the original F-RAM metadata for clients predating stateMemory.
    if (is_fram) {
        auto* fram = cJSON_AddObjectToObject(root.get(), "fram");
        if (fram == nullptr || !cJSON_AddStringToObject(fram, "model", memory->model)
            || !cJSON_AddStringToObject(fram, "i2cBus", memory->i2cBusId)
            || !cJSON_AddNumberToObject(fram, "address", memory->address)
            || !cJSON_AddNumberToObject(fram, "capacityBytes", memory->capacityBytes))
            return nullptr;
    }
    Json pin_map(board_profile_pin_map_json(profile), cJSON_Delete);
    if (!pin_map || !cJSON_AddItemToObject(root.get(), "pinMap", pin_map.get()))
        return nullptr;
    pin_map.release();
    if (profile.onboardI2c || profile.sdSpi || profile.ssd1306 || profile.rgbLcd) {
        Json peripherals(board_profile_peripherals_json(profile), cJSON_Delete);
        if (!peripherals || !cJSON_AddItemToObject(root.get(), "peripherals", peripherals.get()))
            return nullptr;
        peripherals.release();
    }

    bool sensors_implemented = profile.sensorPortCount != 0;
    for (std::size_t i = 0; i < profile.sensorPortCount; ++i) {
        sensors_implemented = sensors_implemented && profile.sensorPorts[i].driverImplemented;
    }
    auto* drivers = cJSON_AddObjectToObject(root.get(), "driversImplemented");
    if (drivers == nullptr || !cJSON_AddBoolToObject(drivers, "ethernet", profile.w5500.present)
        || !cJSON_AddBoolToObject(drivers, "relays", profile.expanderDriverImplemented)
        || !cJSON_AddBoolToObject(drivers, "inputs", profile.expanderDriverImplemented)
        || !cJSON_AddBoolToObject(drivers, "leds", profile.ledDriverImplemented)
        || !cJSON_AddBoolToObject(drivers, "sensorPorts", sensors_implemented)
        || !cJSON_AddBoolToObject(drivers, "stateMemory", memory.has_value())
        || !cJSON_AddBoolToObject(drivers, "fram", is_fram)
        || !cJSON_AddBoolToObject(drivers, "eeprom", is_eeprom)
        || !cJSON_AddBoolToObject(
            drivers, "rs485", profile.rs485.has_value() && profile.rs485->driverImplemented))
        return nullptr;
    return root.release();
}

/**
 * @brief Describe the fitted auxiliary I2C and SPI peripherals.
 * @param profile Active or registered board wiring.
 * @return Owned object, or nullptr on allocation failure.
 */
cJSON* board_profile_peripherals_json(const BoardProfile& profile)
{
    Json root(cJSON_CreateObject(), cJSON_Delete);
    if (!root)
        return nullptr;
    if (const auto& fitted = profile.onboardI2c) {
        auto add_i2c = [&](const char* key, const char* model, std::uint8_t address) -> cJSON* {
            auto* item = cJSON_AddObjectToObject(root.get(), key);
            return item && cJSON_AddStringToObject(item, "model", model)
                           && cJSON_AddStringToObject(item, "i2cBus", profile.peripheralI2cBusId)
                           && cJSON_AddNumberToObject(item, "address", address)
                       ? item
                       : nullptr;
        };
        auto* eeprom = add_i2c("eeprom", "24C02", fitted->eeprom24c02Address);
        auto* adc = add_i2c("adc", "ADS1115", fitted->ads1115Address);
        if (!eeprom || !cJSON_AddNumberToObject(eeprom, "capacityBytes", 256) || !adc)
            return nullptr;
        auto* inputs = cJSON_AddArrayToObject(adc, "inputs");
        if (!inputs)
            return nullptr;
        int channel = 1;
        for (const auto& input : fitted->analogInputs) {
            Json item(cJSON_CreateObject(), cJSON_Delete);
            if (!item || !cJSON_AddStringToObject(item.get(), "id", input.id)
                || !cJSON_AddNumberToObject(item.get(), "channel", channel++)
                || !cJSON_AddStringToObject(
                    item.get(), "type", input.current ? "current" : "voltage")
                || !cJSON_AddNumberToObject(item.get(), "min", input.min)
                || !cJSON_AddNumberToObject(item.get(), "max", input.max)
                || !cJSON_AddStringToObject(item.get(), "unit", input.current ? "mA" : "V")
                || !cJSON_AddItemToArray(inputs, item.get()))
                return nullptr;
            item.release();
        }
    }
    if (const auto& display = profile.ssd1306) {
        auto* oled = cJSON_AddObjectToObject(root.get(), "oled");
        if (!oled || !cJSON_AddStringToObject(oled, "model", "SSD1306")
            || !cJSON_AddStringToObject(oled, "i2cBus", display->i2cBusId)
            || !cJSON_AddNumberToObject(oled, "address", display->address)
            || !cJSON_AddNumberToObject(oled, "width", display->width)
            || !cJSON_AddNumberToObject(oled, "height", display->height))
            return nullptr;
    }
    if (const auto& wiring = profile.sdSpi) {
        auto* sd = cJSON_AddObjectToObject(root.get(), "sdCard");
        if (!sd
            || !cJSON_AddNumberToObject(sd, "spiBus", wiring->spiBus == BoardSpiBus::Spi2 ? 2 : 3)
            || !cJSON_AddNumberToObject(sd, "csGpio", wiring->csGpio)
            || !cJSON_AddNumberToObject(sd, "clockGpio", wiring->clockGpio)
            || !cJSON_AddNumberToObject(sd, "mosiGpio", wiring->mosiGpio)
            || !cJSON_AddNumberToObject(sd, "misoGpio", wiring->misoGpio)
            || (wiring->detectGpio >= 0
                && !cJSON_AddNumberToObject(sd, "detectGpio", wiring->detectGpio)))
            return nullptr;
    }
    if (const auto& wiring = profile.sdMmc) {
        auto* sd = cJSON_AddObjectToObject(root.get(), "sdCard");
        if (!sd || !cJSON_AddStringToObject(sd, "interface", "sdmmc")
            || !cJSON_AddNumberToObject(sd, "busWidth", 1)
            || !cJSON_AddNumberToObject(sd, "clockGpio", wiring->clockGpio)
            || !cJSON_AddNumberToObject(sd, "commandGpio", wiring->commandGpio)
            || !cJSON_AddNumberToObject(sd, "dataGpio", wiring->dataGpio))
            return nullptr;
    }
    if (const auto& wiring = profile.rgbLcd) {
        auto* lcd = cJSON_AddObjectToObject(root.get(), "lcd");
        if (!lcd || !cJSON_AddStringToObject(lcd, "model", "ST7701")
            || !cJSON_AddNumberToObject(lcd, "width", 480)
            || !cJSON_AddNumberToObject(lcd, "height", 480)
            || !cJSON_AddNumberToObject(lcd, "pclkGpio", wiring->pclkGpio))
            return nullptr;
    }
    const auto i2c_device = [&](const char* key, const char* model, const auto& wiring) {
        if (!wiring)
            return true;
        auto* device = cJSON_AddObjectToObject(root.get(), key);
        return device && cJSON_AddStringToObject(device, "model", model)
               && cJSON_AddNumberToObject(device, "address", wiring->address)
               && cJSON_AddStringToObject(device, "busId", wiring->i2cBusId);
    };
    if (!i2c_device("touch", "GT911", profile.touch)
        || !i2c_device("ioHelper", "CH32V003", profile.ch32v003)
        || !i2c_device("imu", "QMI8658", profile.imu))
        return nullptr;
    if (const auto& wiring = profile.can) {
        auto* can = cJSON_AddObjectToObject(root.get(), "can");
        if (!can || !cJSON_AddStringToObject(can, "model", "TJA1051T/3")
            || !cJSON_AddNumberToObject(can, "txGpio", wiring->txGpio)
            || !cJSON_AddNumberToObject(can, "rxGpio", wiring->rxGpio))
            return nullptr;
    }
    return root.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Apply the board's unipolar analog front-end conversion.
 * @param input Terminal descriptor containing the conversion gain.
 * @param adcVolts ADC pin voltage, including any negative error around zero.
 * @return Terminal value in V or mA, or no value when conversion is unavailable or invalid.
 * @endcond
 */
std::optional<float> board_analog_terminal_value(const BoardAnalogInput& input, float adcVolts)
{
    const auto gain = input.terminalUnitsPerAdcVolt;
    if (!std::isfinite(gain) || gain <= 0.0F)
        return std::nullopt;
    const auto value = adcVolts * gain;
    if (!std::isfinite(value))
        return std::nullopt;
    return value > 0.0F ? value : 0.0F;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Build metadata for the active boot profile.
 * @return Caller-owned JSON for cJSON_Delete(), or nullptr. Thread-safe.
 * @endcond
 */
cJSON* board_profile_status_json()
{
    Json status(board_profile_json(board_profile_active()), cJSON_Delete);
    if (!status
        || !cJSON_AddBoolToObject(status.get(), "profileLocked", !kFixedBoardProfileId.empty()))
        return nullptr;
    return status.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Build the diagnostic semantic GPIO table.
 * @param[in] profile Borrowed immutable board descriptor.
 * @return Caller-owned JSON array for cJSON_Delete(), or nullptr. Thread-safe.
 * @endcond
 */
cJSON* board_profile_pin_map_json(const BoardProfile& profile)
{
    Json array(cJSON_CreateArray(), cJSON_Delete);
    if (!array)
        return nullptr;
    const auto append = [&](const BoardNamedGpio& pin) {
        Json item(cJSON_CreateObject(), cJSON_Delete);
        if (!item || !cJSON_AddStringToObject(item.get(), "name", pin.name)
            || !cJSON_AddNumberToObject(item.get(), "gpio", pin.gpio)
            || !cJSON_AddStringToObject(item.get(), "direction", pin.direction)
            || !cJSON_AddItemToArray(array.get(), item.get()))
            return false;
        item.release();
        return true;
    };
    for (std::size_t i = 0; i < profile.namedGpioCount; ++i) {
        if (!append(profile.namedGpios[i]))
            return nullptr;
    }
    if (profile.sdSpi && profile.sdSpi->detectGpio >= 0
        && !append({"sd-detect", profile.sdSpi->detectGpio, "input"}))
        return nullptr;
    return array.release();
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief List registered board metadata, including known legacy IDs.
 * @return Caller-owned JSON array for cJSON_Delete(), or nullptr. Thread-safe.
 * @endcond
 */
cJSON* board_profiles_json()
{
    Json profiles(cJSON_CreateArray(), cJSON_Delete);
    if (!profiles)
        return nullptr;
    for (const auto* profile : kProfiles) {
        Json item(board_profile_json(*profile), cJSON_Delete);
        if (!item || !cJSON_AddItemToArray(profiles.get(), item.get()))
            return nullptr;
        item.release();
    }
    return profiles.release();
}
