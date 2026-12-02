/**
 * @file profile_test.cpp
 * @brief Verify compile-time first boot without changing fixed identities or persisted activation.
 */
#include "config/model.h"
#include "hardware/board_profile.h"
#include "cJSON.h"

#include <cmath>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string_view>

#define CHECK(expression)                                                                          \
    do {                                                                                           \
        if (!(expression)) {                                                                       \
            std::cerr << "Check failed at line " << __LINE__ << ": " #expression "\n";             \
            std::exit(1);                                                                          \
        }                                                                                          \
    } while (false)

int main()
{
    const auto* current = board_profile_find(kCurrentBoardProfileId);
    const auto* eeprom = board_profile_find(kFcplc080806BoardProfileId);
    const auto* b8 = board_profile_find(kKinconyB8BoardProfileId);
    CHECK(current && eeprom && b8 && current != eeprom && current != b8 && eeprom != b8);
    CHECK(std::string_view(current->id) == "fcplcn-161608-1v0");
    CHECK(current->stateMemory->kind == BoardMemoryKind::Fram);
    CHECK(eeprom->stateMemory->kind == BoardMemoryKind::Eeprom24lc512);
    CHECK(current->rs485 && current->rs485->driverImplemented);
    CHECK(current->rs485->uart == 1 && current->rs485->txGpio == 8 && current->rs485->rxGpio == 47
          && current->rs485->directionGpio == 48);
    CHECK(!eeprom->rs485);
    CHECK(!current->ssd1306 && !eeprom->ssd1306);
    CHECK(!current->sdSpi);
    CHECK(eeprom->sdSpi && !eeprom->w5500.present);
    CHECK(eeprom->sdSpi->spiBus == BoardSpiBus::Spi2 && eeprom->sdSpi->csGpio == 14
          && eeprom->sdSpi->clockGpio == 13 && eeprom->sdSpi->mosiGpio == 11
          && eeprom->sdSpi->misoGpio == 12);
    CHECK(board_profile_find(kLegacyBoardProfileId) == current);
    CHECK(board_profile_canonical_id(kLegacyBoardProfileId) == kCurrentBoardProfileId);
    CHECK(board_profile_find("unknown-profile") == nullptr);

    CHECK(b8->i2cBusCount == 1 && b8->i2cBuses[0].sdaGpio == 8
          && b8->i2cBuses[0].sclGpio == 18 && !b8->i2cBuses[0].isolated);
    CHECK(b8->expanderCount == 1 && b8->expanders[0].kind == BoardIoExpanderKind::Pcf8575
          && b8->expanders[0].address == 0x22);
    CHECK(b8->relayCount == 8 && b8->inputCount == 8);
    for (std::size_t channel = 0; channel < b8->relayCount; ++channel) {
        CHECK(b8->relays[channel].pin == channel + 8 && !b8->relays[channel].activeHigh);
        CHECK(b8->inputs[channel].pin == channel && !b8->inputs[channel].activeHigh);
    }
    CHECK(b8->rtc && b8->rtc->address == 0x68 && b8->stateMemory
          && b8->stateMemory->kind == BoardMemoryKind::Eeprom24c02 && b8->stateMemory->capacityBytes == 256);
    CHECK(b8->onboardI2c && b8->onboardI2c->eeprom24c02Address == 0x50
          && b8->onboardI2c->ads1115Address == 0x48);
    CHECK(b8->ssd1306 && std::string_view(b8->ssd1306->i2cBusId) == "board-i2c"
          && b8->ssd1306->address == 0x3c && b8->ssd1306->width == 128
          && b8->ssd1306->height == 64 && !b8->ssd1306->externalVcc);
    CHECK(b8->onboardI2c->analogInputs[0].max == 5 && b8->onboardI2c->analogInputs[3].min == 4);
    const auto& analog_ports = b8->onboardI2c->analogInputs;
    for (int i = 0; i < 2; ++i) {
        const auto volts = board_analog_terminal_value(analog_ports[i], 3.311125F);
        CHECK(volts && std::abs(*volts - 5.0F) < 0.00001F);
    }
    for (int i = 2; i < 4; ++i) {
        const auto milliamps = board_analog_terminal_value(analog_ports[i], 1.8F);
        CHECK(milliamps && std::abs(*milliamps - 12.0F) < 0.00001F);
        CHECK(board_analog_terminal_value(analog_ports[i], 0) == 0.0F);
        const auto below_nominal = board_analog_terminal_value(analog_ports[i], 0.3F);
        CHECK(below_nominal && std::abs(*below_nominal - 2.0F) < 0.00001F);
    }
    CHECK(!board_analog_terminal_value(BoardAnalogInput{"uncalibrated", false, 0, 5}, 1.0F));
    CHECK(!board_analog_terminal_value(analog_ports[0], std::numeric_limits<float>::quiet_NaN()));
    CHECK(b8->sensorPortCount == 7 && b8->sensorPorts[0].gpio == 47 && b8->sensorPorts[1].gpio == 48
          && b8->sensorPorts[2].gpio == 7 && b8->sensorPorts[3].gpio == 40);
    constexpr int external_gpios[] = {13, 14, 21};
    constexpr std::string_view external_ids[] = {"sens-ext-0/1", "sens-ext-0/2", "sens-ext-0/3"};
    for (std::size_t i = 0; i < 3; ++i) {
        const auto& port = b8->sensorPorts[i + 4];
        CHECK(port.name == external_ids[i] && port.gpio == external_gpios[i]
              && !port.isolated && port.openDrainRequired && port.driverImplemented);
    }
    CHECK(b8->rs485 && b8->rs485->txGpio == 39 && b8->rs485->rxGpio == 38
          && b8->rs485->directionGpio == -1);
    CHECK(b8->w5500.present && b8->w5500.spiBus == BoardSpiBus::Spi2
          && b8->w5500.clockGpio == 1 && b8->w5500.mosiGpio == 2 && b8->w5500.misoGpio == 41
          && b8->w5500.csGpio == 42 && b8->w5500.interruptGpio == 43 && b8->w5500.resetGpio == 44);
    CHECK(b8->sdSpi && b8->sdSpi->spiBus == BoardSpiBus::Spi3 && b8->sdSpi->csGpio == 9
          && b8->sdSpi->clockGpio == 11 && b8->sdSpi->mosiGpio == 10 && b8->sdSpi->misoGpio == 12
          && b8->sdSpi->detectGpio == 5 && b8->sdSpi->detectActiveLow);

    const HardwareConfig blank_settings{};
    CHECK(blank_settings.boardId == kDefaultBoardProfileId);
    const auto* boot = board_profile_find(kDefaultBoardProfileId);
    CHECK(boot && &board_profile_active() == boot);
    auto* profiles = board_profiles_json();
    CHECK(profiles != nullptr && cJSON_GetArraySize(profiles) == 3);
    auto* current_json = cJSON_GetArrayItem(profiles, 0);
    auto* eeprom_json = cJSON_GetArrayItem(profiles, 1);
    CHECK(cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(current_json, "legacyIds")) == 1);
    CHECK(cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(eeprom_json, "legacyIds")) == 0);
    CHECK(cJSON_HasObjectItem(current_json, "fram"));
    CHECK(!cJSON_HasObjectItem(eeprom_json, "fram"));
    auto* b8_json = cJSON_GetArrayItem(profiles, 2);
    auto* memory = cJSON_GetObjectItemCaseSensitive(b8_json, "stateMemory");
    CHECK(memory && cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(memory, "address")) == 0x50);
    auto* peripherals = cJSON_GetObjectItemCaseSensitive(b8_json, "peripherals");
    CHECK(cJSON_HasObjectItem(peripherals, "eeprom") && cJSON_HasObjectItem(peripherals, "oled")
          && cJSON_HasObjectItem(peripherals, "adc") && cJSON_HasObjectItem(peripherals, "sdCard"));
    const auto* oled = cJSON_GetObjectItemCaseSensitive(peripherals, "oled");
    CHECK(cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(oled, "width")) == 128);
    CHECK(cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(oled, "height")) == 64);
    const auto analog_count = [](const cJSON* profile) {
        return cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(
            cJSON_GetObjectItemCaseSensitive(profile, "capabilities"), "analogInputs"));
    };
    CHECK(analog_count(b8_json) == 4 && analog_count(current_json) == 0
          && analog_count(eeprom_json) == 0);
    auto* analog = cJSON_GetObjectItemCaseSensitive(
        cJSON_GetObjectItemCaseSensitive(peripherals, "adc"), "inputs");
    CHECK(cJSON_GetArraySize(analog) == 4);
    const char* const analog_ids[] = {"sensA-0/1", "sensA-0/2", "sensA-0/3", "sensA-0/4"};
    for (int channel = 0; channel < 4; ++channel) {
        const auto* entry = cJSON_GetArrayItem(analog, channel);
        const auto* id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(entry, "id"));
        CHECK(id && std::string_view(id) == analog_ids[channel]);
        CHECK(cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(entry, "channel"))
              == channel + 1);
    }
    cJSON_Delete(profiles);

    // A saved registered profile takes precedence over the compiled first-boot choice.
    const auto* saved = boot == b8 ? current : b8;
    CHECK(board_profile_activate(saved->id));
    CHECK(&board_profile_active() == saved);
    CHECK(board_profile_activate(saved->id));
    CHECK(!board_profile_activate(boot->id));
    std::cout << "First-boot profile " << kDefaultBoardProfileId
              << ": fixed registry, old alias and persisted activation verified\n";
}
