/**
 * @file esp_system.h
 * @brief ESP system services replaced by test hooks.
 */
#pragma once

// Record restart requests without interrupting the host test process.
/** @brief Record a console restart request without exiting the host process. */
void esp_restart();
