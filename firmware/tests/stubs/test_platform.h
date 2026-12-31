/**
 * @file test_platform.h
 * @brief Host test controls for configuration storage and board identity fixture.
 */
#pragma once

#include <string>
#include "esp_err.h"

namespace test_platform {
/** @brief Restore the fixture to its initial state for an independent case. */
void reset();
/**
 * @brief Inject an error on the next NVS commit.
 * @param error Failure code returned or injected by the fixture.
 */
void fail_next_commit(esp_err_t error = ESP_FAIL);
/**
 * @brief Fail the next request for board identity.
 * @param error Failure code returned or injected by the fixture.
 */
void fail_next_mac_read(esp_err_t error = ESP_FAIL);
/**
 * @brief Read the committed configuration directly from the fixture.
 * @return Serialized configuration held by the test store.
 */
std::string stored_config();
/**
 * @brief Replace stored configuration without passing through validation.
 * @param value Sample or setting supplied to the fixture.
 */
void replace_stored_config(const std::string& value);
/**
 * @brief Count NVS commits since the fixture was reset.
 * @return Number of commits observed by the fixture.
 */
unsigned commit_count();
}  // namespace test_platform
