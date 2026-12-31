/**
 * @file esp_http_server.h
 * @brief Request and response header interfaces for HTTP fixtures.
 */
#pragma once

#include <cstddef>
#include <map>
#include <string>
#include "esp_err.h"

struct httpd_req_t {
    std::map<std::string, std::string> headers;
    // Deliberately not copied: ESP-IDF requires the header owner to keep it alive.
    const char* response_cookie = nullptr;
    bool fail_header = false;
};

/**
 * @brief Report the size of a simulated request header.
 * @return Length of the simulated header value, or zero when absent.
 */
std::size_t httpd_req_get_hdr_value_len(httpd_req_t*, const char*);
/**
 * @brief Copy a simulated HTTP header into the caller buffer.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t httpd_req_get_hdr_value_str(httpd_req_t*, const char*, char*, std::size_t);
/**
 * @brief Record a response header on the mock HTTP exchange.
 * @return ESP_OK on success or the corresponding ESP-IDF error code.
 */
esp_err_t httpd_resp_set_hdr(httpd_req_t*, const char*, const char*);
