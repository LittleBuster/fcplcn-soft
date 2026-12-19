/**
 * @file recovery_mode.cpp
 * @brief Isolated Wi-Fi service for first-run board selection and early startup recovery.
 */
#include "system/recovery_mode.h"

#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include "config/config.h"
#include "hardware/board_profile.h"
#include "product_identity.h"
#include "platform/runtime_supervisor.h"
#include "security/factory_credentials.h"
#include "setup_assets.h"
#include "system/system_metrics.h"
#include "cJSON.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "esp_wifi_default.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {
namespace setup_assets = fcplcn::setup_assets;
constexpr char kTag[] = FCPLCN_PRODUCT_NAME ".recovery";
constexpr std::size_t kTokenLength = 32;
constexpr std::string_view kTokenField = "token=";
constexpr std::string_view kBoardField = "&boardId=";
constexpr std::size_t kMaxBoardIdLength = 63;
constexpr std::string_view kSetupCookie = "fcplcn_setup=";
constexpr std::int64_t kSetupSessionUs = 15 * 60 * 1'000'000LL;
constexpr char kRecoveryPolicy[] =
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
constexpr char kSetupPolicy[] =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
using FormToken = std::array<char, kTokenLength + 1>;
FormToken reboot_token{};
FormToken login_token{};
FormToken setup_session{};
FormToken setup_token{};
std::int64_t setup_session_expires_us = 0;
const char* failed_stage = "startup";
esp_err_t failed_error = ESP_FAIL;
RecoveryBootState boot_status{};

/**
 * @brief Apply cache and browser restrictions to an isolated service response.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @param[in] policy Static content security policy for the service.
 */
void headers(httpd_req_t* request, const char* policy = kRecoveryPolicy)
{
    httpd_resp_set_hdr(request, "Cache-Control", "no-store");
    httpd_resp_set_hdr(request, "X-Content-Type-Options", "nosniff");
    httpd_resp_set_hdr(request, "X-Frame-Options", "DENY");
    httpd_resp_set_hdr(request, "Content-Security-Policy", policy);
}

/**
 * @brief Send the shared PLC favicon after applying the service's response restrictions.
 * @param[in] request Borrowed ESP-IDF favicon request.
 * @return SDK response-send status.
 */
esp_err_t send_favicon(httpd_req_t* request)
{
    httpd_resp_set_type(request, "image/svg+xml");
    const auto svg = setup_assets::favicon_svg;
    return httpd_resp_send(request, svg.data(), svg.size());
}

/**
 * @brief Serve the public recovery favicon.
 * @param[in] request Borrowed ESP-IDF favicon request.
 * @return SDK response-send status.
 */
esp_err_t recovery_favicon(httpd_req_t* request)
{
    headers(request);
    return send_favicon(request);
}

/**
 * @brief Describe only the safe-start operations established before the failure.
 * @return Borrowed static explanatory text; physical outputs are never assumed OFF.
 */
const char* safety_note()
{
    if (boot_status.boardId == nullptr)
        return "Модель платы не подтверждена. GPIO оставлены без переназначения; состояние физических выходов не подтверждено.";
    if (!boot_status.safeGpiosConfigured)
        return "Модель платы известна, но безопасные уровни GPIO не подтверждены. Состояние физических выходов не подтверждено.";
    if (boot_status.expanderResetRequested)
        return "Установлены безопасные уровни GPIO выбранной платы и запрошен RESET расширителя. Физическое выключение нагрузок не проверено.";
    return "Установлены безопасные уровни GPIO выбранной платы. Аппаратный RESET расширителя недоступен; состояние физических выходов не подтверждено.";
}

/**
 * @brief Serve recovery instructions and a per-boot-token restart form without JavaScript.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @return SDK response-send status.
 */
esp_err_t index(httpd_req_t* request)
{
    headers(request);
    httpd_resp_set_type(request, "text/html; charset=utf-8");
    char page[3600];
    std::snprintf(
        page,
        sizeof(page),
        "<!doctype html><html lang=ru><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
        "<meta name=color-scheme content=dark><meta name=theme-color content='#101317'>"
        "<title>%s — восстановление</title><link rel=icon href='/favicon.svg' type='image/svg+xml'>"
        "<style>body{color:#e9edf4;background:#101317;font:18px system-ui;max-width:720px;margin:8vh auto;padding:24px}"
        "main{background:#191e24;padding:28px;border:1px solid #303640;border-radius:20px}a{color:#83e5c1}"
        "button{background:#242b33;color:#e0e4e8;padding:14px;border:1px solid #3a434c;border-radius:10px;font:inherit;cursor:pointer}"
        "button:hover,button:focus-visible{border-color:#83e5c1;background:#29323a}button:active{background:#1c2329}"
        ":focus-visible{outline:2px solid #83e5c1;outline-offset:2px}code{word-break:break-all}</style>"
        "<main><h1>%s</h1><h2>Аварийный режим</h2><p>Аппаратные драйверы и автономные контроллеры не запущены. Настройки и учётная запись сохранены.</p>"
        "<p>%s</p>"
        "<p>Этап: <code>%s</code><br>Ошибка: <code>%s</code></p>"
        "<p>Доступны только диагностика и перезапуск. Для исправления повреждённых настроек используйте сервисное подключение; автоматического стирания Flash нет.</p>"
        "<p><a href='/api/v1/status'>Открыть диагностику JSON</a></p>"
        "<form method=post action='/api/v1/reboot'><input type=hidden name=token value='%s'><button>Перезапустить PLC</button></form></main></html>",
        FCPLCN_PRODUCT_NAME,
        FCPLCN_PRODUCT_NAME,
        safety_note(),
        failed_stage,
        esp_err_to_name(failed_error),
        reboot_token.data());
    return httpd_resp_sendstr(request, page);
}

/**
 * @brief Return only nonsecret failure and runtime diagnostics in recovery mode.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @return SDK response-send status, including a bounded allocation-failure response.
 */
esp_err_t status(httpd_req_t* request)
{
    headers(request);
    httpd_resp_set_type(request, "application/json; charset=utf-8");
    auto* json = cJSON_CreateObject();
    if (json == nullptr)
        return httpd_resp_send_err(request, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
    cJSON_AddStringToObject(json, "product", FCPLCN_PRODUCT_NAME);
    cJSON_AddStringToObject(json, "mode", "recovery");
    cJSON_AddStringToObject(json, "stage", failed_stage);
    cJSON_AddStringToObject(json, "error", esp_err_to_name(failed_error));
    cJSON_AddBoolToObject(json, "storagePreserved", true);
    cJSON_AddBoolToObject(json, "boardProfileKnown", boot_status.boardId != nullptr);
    if (boot_status.boardId != nullptr)
        cJSON_AddStringToObject(json, "boardId", boot_status.boardId);
    else
        cJSON_AddNullToObject(json, "boardId");
    cJSON_AddBoolToObject(json, "hardwareDriversStarted", false);
    cJSON_AddBoolToObject(json, "safeGpiosAttempted", boot_status.safeGpiosAttempted);
    cJSON_AddBoolToObject(json, "safeGpiosConfigured", boot_status.safeGpiosConfigured);
    cJSON_AddBoolToObject(json, "expanderResetRequested", boot_status.expanderResetRequested);
    cJSON_AddBoolToObject(json, "physicalOutputsOffConfirmed", false);
    auto* metrics = system_metrics_json();
    if (!cJSON_AddItemToObject(json, "system", metrics))
        cJSON_Delete(metrics);
    char* body = cJSON_PrintUnformatted(json);
    cJSON_Delete(json);
    if (body == nullptr)
        return httpd_resp_send_err(request, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
    const auto result = httpd_resp_sendstr(request, body);
    cJSON_free(body);
    return result;
}

/**
 * @brief Require a present browser Origin to match the HTTP Host authority.
 * @param[in] request Borrowed service POST request.
 * @return True for a same-origin browser request or absent Origin; false for malformed headers.
 * @note Clients without Origin must still provide the per-boot form token.
 */
bool same_origin(httpd_req_t* request)
{
    const auto origin_length = httpd_req_get_hdr_value_len(request, "Origin");
    if (origin_length == 0)
        return true;
    const auto host_length = httpd_req_get_hdr_value_len(request, "Host");
    if (origin_length > 135 || host_length == 0 || host_length > 128)
        return false;
    std::array<char, 136> origin{};
    std::array<char, 129> host{};
    if (httpd_req_get_hdr_value_str(request, "Origin", origin.data(), origin.size()) != ESP_OK
        || httpd_req_get_hdr_value_str(request, "Host", host.data(), host.size()) != ESP_OK)
        return false;
    std::string_view url(origin.data());
    if (url.substr(0, 7) != "http://")
        return false;
    auto authority = url.substr(7);
    std::string_view expected(host.data());
    if (authority.find_first_of("/\\@?# \t\r\n") != std::string_view::npos)
        return false;
    if (authority.size() > 3 && authority.substr(authority.size() - 3) == ":80")
        authority.remove_suffix(3);
    if (expected.size() > 3 && expected.substr(expected.size() - 3) == ":80")
        expected.remove_suffix(3);
    return authority == expected;
}

/**
 * @brief Receive the full body into a caller-provided, already length-checked buffer.
 * @param[in] request Borrowed POST request.
 * @param[out] body Buffer of at least request->content_len bytes.
 * @return True when the body arrived before the deadline.
 */
bool receive_body(httpd_req_t* request, char* body)
{
    std::size_t received = 0;
    const auto deadline = esp_timer_get_time() + 5'000'000;
    while (received < request->content_len) {
        if (esp_timer_get_time() >= deadline)
            return false;
        const int count = httpd_req_recv(request, body + received, request->content_len - received);
        if (count <= 0 || esp_timer_get_time() >= deadline)
            return false;
        received += static_cast<std::size_t>(count);
    }
    return true;
}

/**
 * @brief Compare one token without returning at the first differing byte.
 * @param[in] value Borrowed candidate value.
 * @param[in] token Expected service token.
 * @return True for an exact match.
 */
bool same_token(std::string_view value, const FormToken& token)
{
    if (value.size() != kTokenLength)
        return false;
    unsigned mismatch = 0;
    for (std::size_t i = 0; i < kTokenLength; ++i)
        mismatch |= static_cast<unsigned char>(value[i]) ^ static_cast<unsigned char>(token[i]);
    return mismatch == 0;
}

/**
 * @brief Verify the leading token form field.
 * @param[in] body Borrowed form data.
 * @param[in] token Expected service token.
 * @return True when the leading field has the expected name and value.
 */
bool token_matches(std::string_view body, const FormToken& token)
{
    return body.substr(0, kTokenField.size()) == kTokenField
           && same_token(body.substr(kTokenField.size(), kTokenLength), token);
}

/**
 * @brief Generate a token after Wi-Fi has enabled the hardware entropy source.
 * @param[out] token Null-terminated hexadecimal form or session token.
 */
void generate_token(FormToken& token)
{
    for (std::size_t offset = 0; offset < kTokenLength; offset += 8)
        std::snprintf(token.data() + offset, 9, "%08lx", static_cast<unsigned long>(esp_random()));
}

/**
 * @brief Send the service confirmation before restarting the firmware.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @param[in] message Borrowed confirmation sent as plain text.
 * @return Response-send status if the SDK returns from the restart.
 */
esp_err_t restart(httpd_req_t* request, const char* message)
{
    httpd_resp_set_type(request, "text/plain; charset=utf-8");
    const auto result = httpd_resp_sendstr(request, message);
    vTaskDelay(pdMS_TO_TICKS(1000));
    esp_restart();
    return result;
}

/**
 * @brief Verify the bounded per-boot restart token before a deliberate recovery reboot.
 * @param[in] request Borrowed ESP-IDF POST request containing one token form field.
 * @return SDK error/send result; ESP restarts after an accepted response.
 */
esp_err_t reboot(httpd_req_t* request)
{
    headers(request);
    if (!same_origin(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Origin does not match Host");
    constexpr std::size_t kBodyBytes = kTokenField.size() + kTokenLength;
    if (request->content_len != kBodyBytes)
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Invalid restart token");
    std::array<char, kBodyBytes> body{};
    if (!receive_body(request, body.data()))
        return httpd_resp_send_err(request, HTTPD_408_REQ_TIMEOUT, "Request timed out");
    if (!token_matches(std::string_view(body.data(), body.size()), reboot_token))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Invalid restart token");
    return restart(request, FCPLCN_PRODUCT_NAME " перезапускается");
}

/**
 * @brief Escape literal HTML text and quoted attributes in the setup page.
 * @param[in,out] page HTML output buffer.
 * @param[in] value Borrowed literal text to append.
 */
void append_html(std::string& page, std::string_view value)
{
    for (const char c : value) {
        switch (c) {
            case '&':
                page += "&amp;";
                break;
            case '<':
                page += "&lt;";
                break;
            case '>':
                page += "&gt;";
                break;
            case '"':
                page += "&quot;";
                break;
            case '\'':
                page += "&#39;";
                break;
            default:
                page += c;
                break;
        }
    }
}

/**
 * @brief Restrict first-run pages to the fixed AP origin, including on GET.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @return True when the HTTP Host selects the configured first-run AP address.
 */
bool is_setup_host(httpd_req_t* request)
{
    std::array<char, sizeof("192.168.4.1:80")> host{};
    if (httpd_req_get_hdr_value_str(request, "Host", host.data(), host.size()) != ESP_OK)
        return false;
    const std::string_view value(host.data());
    return value == "192.168.4.1" || value == "192.168.4.1:80";
}

/**
 * @brief Apply first-run response restrictions and permit its bundled UI assets.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 */
void setup_headers(httpd_req_t* request)
{
    headers(request, kSetupPolicy);
    httpd_resp_set_hdr(request, "Referrer-Policy", "no-referrer");
}

/**
 * @brief Match an unexpired, unambiguous setup session cookie.
 * @param[in] request Borrowed ESP-IDF request.
 * @return True when the client has completed factory login for this boot.
 */
bool authenticated_setup(httpd_req_t* request)
{
    if (esp_timer_get_time() >= setup_session_expires_us)
        return false;
    std::array<char, 512> cookies{};
    const auto length = httpd_req_get_hdr_value_len(request, "Cookie");
    if (length == 0 || length >= cookies.size()
        || httpd_req_get_hdr_value_str(request, "Cookie", cookies.data(), cookies.size()) != ESP_OK)
        return false;
    std::string_view remaining(cookies.data(), length);
    bool found = false;
    while (!remaining.empty()) {
        const auto separator = remaining.find(';');
        auto item = remaining.substr(0, separator);
        const auto start = item.find_first_not_of(" \t");
        if (start != std::string_view::npos)
            item.remove_prefix(start);
        if (item.substr(0, kSetupCookie.size()) == kSetupCookie) {
            if (found || !same_token(item.substr(kSetupCookie.size()), setup_session))
                return false;
            found = true;
        }
        if (separator == std::string_view::npos)
            break;
        remaining.remove_prefix(separator + 1);
    }
    return found;
}

/**
 * @brief Generate picker options from the immutable firmware registry.
 * @param[out] options HTML output containing escaped profile names, IDs and asset paths.
 * @return False when the registry could not be allocated.
 */
bool board_options(std::string& options)
{
    std::unique_ptr<cJSON, decltype(&cJSON_Delete)> profiles(board_profiles_json(), cJSON_Delete);
    if (!profiles)
        return false;
    const cJSON* item = nullptr;
    cJSON_ArrayForEach(item, profiles.get())
    {
        const auto* id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(item, "boardId"));
        const auto* name =
            cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(item, "boardName"));
        if (id == nullptr || name == nullptr)
            continue;
        options += "<option value=\"";
        append_html(options, id);
        options += "\" data-image=\"/boards/";
        append_html(options, id);
        options += ".svg\">";
        append_html(options, name);
        options += "</option>";
    }
    return true;
}

/**
 * @brief Insert an already escaped value at a marker in a build-time template.
 * @param[in,out] page Template output.
 * @param[in] marker Build-time marker name.
 * @param[in] value Escaped replacement text or application-generated markup.
 */
void replace_marker(std::string& page, std::string_view marker, std::string_view value)
{
    const auto position = page.find(marker);
    if (position != std::string::npos)
        page.replace(position, marker.size(), value);
}

/**
 * @brief Render the login form or an authenticated board-selection page.
 * @param[in] request Borrowed ESP-IDF request.
 * @param[in] picker True only for a verified setup session.
 * @param[in] error Localized text to show after an invalid request.
 * @param[in] response_status Optional static HTTP status string for an error response.
 * @return SDK response-send status.
 * @pre The caller has checked the setup origin before entering.
 */
esp_err_t setup_page(httpd_req_t* request,
                     bool picker,
                     std::string_view error = {},
                     const char* response_status = nullptr)
{
    std::string page(picker ? setup_assets::board_html : setup_assets::login_html);
    std::string escaped_error;
    append_html(escaped_error, error);
    replace_marker(page, "__SETUP_ERROR__", escaped_error);
    replace_marker(page, "__SETUP_TOKEN__", picker ? setup_token.data() : login_token.data());
    if (picker) {
        std::string options;
        if (!board_options(options))
            return httpd_resp_send_err(request, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
        replace_marker(page, "__BOARD_OPTIONS__", options);
    }
    if (response_status != nullptr)
        httpd_resp_set_status(request, response_status);
    httpd_resp_set_type(request, "text/html; charset=utf-8");
    return httpd_resp_send(request, page.data(), page.size());
}

/**
 * @brief Open the appropriate first-run form for the browser's session.
 * @param[in] request Borrowed ESP-IDF HTTP request.
 * @return SDK response-send status.
 */
esp_err_t setup_index(httpd_req_t* request)
{
    setup_headers(request);
    if (!is_setup_host(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Open http://192.168.4.1");
    return setup_page(request, authenticated_setup(request));
}

/**
 * @brief Require the content type emitted by the native setup forms.
 * @param[in] request Borrowed ESP-IDF POST request.
 * @return True for URL-encoded form data.
 */
bool setup_form_type(httpd_req_t* request)
{
    constexpr char kFormType[] = "application/x-www-form-urlencoded";
    std::array<char, sizeof(kFormType)> content_type{};
    return httpd_req_get_hdr_value_str(
               request, "Content-Type", content_type.data(), content_type.size())
               == ESP_OK
           && std::string_view(content_type.data()) == kFormType;
}

/**
 * @brief Verify the factory login and issue a new setup-only session.
 * @param[in] request Borrowed URL-encoded login form request.
 * @return Response-send result.
 * @note Credentials and session state stay in RAM and do not touch the runtime account.
 */
esp_err_t login_setup(httpd_req_t* request)
{
    setup_headers(request);
    if (!is_setup_host(request) || !same_origin(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Open http://192.168.4.1");
    std::array<char, 512> body{};
    constexpr auto kFieldsOffset = kTokenField.size() + kTokenLength;
    if (!setup_form_type(request) || request->content_len <= kFieldsOffset
        || request->content_len > body.size())
        return httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid login form");
    if (!receive_body(request, body.data()))
        return httpd_resp_send_err(request, HTTPD_408_REQ_TIMEOUT, "Request timed out");
    const std::string_view form(body.data(), request->content_len);
    if (!token_matches(form, login_token))
        return setup_page(
            request, false, "Форма устарела. Введите данные ещё раз.", "403 Forbidden");
    const auto credentials = std::string("&username=") + fcplcn::factory_username
                             + "&password=" + fcplcn::factory_password;
    if (form.substr(kFieldsOffset) != credentials)
        return setup_page(request, false, "Неверный логин или пароль.", "401 Unauthorized");
    generate_token(setup_session);
    generate_token(setup_token);
    setup_session_expires_us = esp_timer_get_time() + kSetupSessionUs;
    std::string cookie(kSetupCookie);
    cookie += setup_session.data();
    cookie += "; Path=/; HttpOnly; SameSite=Strict";
    httpd_resp_set_hdr(request, "Set-Cookie", cookie.c_str());
    httpd_resp_set_hdr(request, "Location", "/");
    httpd_resp_set_status(request, "303 See Other");
    return httpd_resp_send(request, nullptr, 0);
}

/**
 * @brief Save one explicit board choice in NVS and restart only after the write succeeds.
 * @param[in] request Borrowed POST request with the exact native setup form fields.
 * @return SDK response-send status.
 */
esp_err_t select_board(httpd_req_t* request)
{
    setup_headers(request);
    if (!is_setup_host(request) || !same_origin(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Open http://192.168.4.1");
    if (!authenticated_setup(request))
        return setup_page(
            request, false, "Войдите, чтобы выбрать модель платы.", "401 Unauthorized");
    constexpr std::size_t kBoardOffset = kTokenField.size() + kTokenLength + kBoardField.size();
    std::array<char, kBoardOffset + kMaxBoardIdLength> body{};
    if (!setup_form_type(request) || request->content_len <= kBoardOffset
        || request->content_len > body.size())
        return httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid setup form");
    if (!receive_body(request, body.data()))
        return httpd_resp_send_err(request, HTTPD_408_REQ_TIMEOUT, "Request timed out");
    const std::string_view form(body.data(), request->content_len);
    if (!token_matches(form, setup_token))
        return setup_page(request,
                          true,
                          "Форма устарела. Выберите модель и повторите сохранение.",
                          "403 Forbidden");
    if (form.substr(kTokenField.size() + kTokenLength, kBoardField.size()) != kBoardField)
        return httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid setup form");
    const auto id = form.substr(kBoardOffset);
    if (id.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") != std::string_view::npos)
        return httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid board identifier");
    const auto result = config_select_first_board(id);
    if (result == ESP_ERR_INVALID_ARG)
        return setup_page(request, true, "Выберите модель из списка.", "400 Bad Request");
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "Board selection could not be saved: %s", esp_err_to_name(result));
        return setup_page(request,
                          true,
                          "Не удалось сохранить модель. Повторите сохранение.",
                          "500 Internal Server Error");
    }
    setup_session_expires_us = 0;
    setup_session.fill('\0');
    setup_token.fill('\0');
    httpd_resp_set_hdr(
        request, "Set-Cookie", "fcplcn_setup=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict");
    return restart(request, "Модель сохранена. " FCPLCN_PRODUCT_NAME " перезапускается.");
}

/**
 * @brief Serve only built-in setup assets and registered board illustrations.
 * @param[in] request Borrowed GET request for an exact or wildcard setup asset route.
 * @return Response-send result.
 */
esp_err_t setup_asset(httpd_req_t* request)
{
    setup_headers(request);
    if (!is_setup_host(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Open http://192.168.4.1");
    const std::string_view path(request->uri);
    if (path == "/favicon.svg")
        return send_favicon(request);
    if (path == "/setup.css") {
        httpd_resp_set_type(request, "text/css; charset=utf-8");
        return httpd_resp_send(
            request, setup_assets::setup_css.data(), setup_assets::setup_css.size());
    }
    if (!authenticated_setup(request))
        return httpd_resp_send_err(request, HTTPD_403_FORBIDDEN, "Login required");
    if (path == "/setup.js") {
        httpd_resp_set_type(request, "text/javascript; charset=utf-8");
        return httpd_resp_send(
            request, setup_assets::setup_js.data(), setup_assets::setup_js.size());
    }
    constexpr std::string_view kPrefix = "/boards/";
    constexpr std::string_view kSuffix = ".svg";
    if (path.size() > kPrefix.size() + kSuffix.size() && path.substr(0, kPrefix.size()) == kPrefix
        && path.substr(path.size() - kSuffix.size()) == kSuffix) {
        const auto id = path.substr(kPrefix.size(), path.size() - kPrefix.size() - kSuffix.size());
        const auto svg = setup_assets::board_svg(id);
        if (!svg.empty()) {
            httpd_resp_set_type(request, "image/svg+xml");
            return httpd_resp_send(request, svg.data(), svg.size());
        }
    }
    return httpd_resp_send_err(request, HTTPD_404_NOT_FOUND, "Asset not found");
}

struct ServiceAp {
    esp_netif_t* netif = nullptr;
    bool ownsEventLoop = false;
    bool wifiInitialized = false;
};

/**
 * @brief Release the resources acquired by a failed service startup.
 * @param[in] ap Ownership captured during AP initialization.
 */
void stop_ap(const ServiceAp& ap)
{
    if (ap.wifiInitialized) {
        esp_wifi_stop();
        const auto error = esp_wifi_deinit();
        if (error != ESP_OK && error != ESP_ERR_WIFI_NOT_INIT) {
            ESP_LOGE(kTag, "Service Wi-Fi cleanup failed: %s", esp_err_to_name(error));
            return;
        }
    }
    if (ap.netif != nullptr)
        esp_netif_destroy_default_wifi(ap.netif);
    if (ap.ownsEventLoop)
        esp_event_loop_delete_default();
}

/**
 * @brief Start a RAM-only AP that does not read saved Wi-Fi credentials.
 * @param[in] role Static SSID segment identifying the running service.
 * @param[out] ap Ownership acquired so far, including after a partial failure.
 * @return ESP_OK or the first network/WiFi initialization error.
 */
esp_err_t start_ap(const char* role, ServiceAp& ap)
{
    auto result = esp_netif_init();
    if (result != ESP_OK && result != ESP_ERR_INVALID_STATE)
        return result;
    result = esp_event_loop_create_default();
    if (result != ESP_OK && result != ESP_ERR_INVALID_STATE)
        return result;
    ap.ownsEventLoop = result == ESP_OK;

    esp_netif_config_t netif_config = ESP_NETIF_DEFAULT_WIFI_AP();
    ap.netif = esp_netif_new(&netif_config);
    if (ap.netif == nullptr)
        return ESP_ERR_NO_MEM;
    result = esp_netif_attach_wifi_ap(ap.netif);
    if (result == ESP_OK)
        result = esp_wifi_set_default_wifi_ap_handlers();
    if (result != ESP_OK)
        return result;

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    init.nvs_enable = 0;
    result = esp_wifi_init(&init);
    if (result != ESP_OK)
        return result;
    ap.wifiInitialized = true;

    result = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (result != ESP_OK)
        return result;
    result = esp_wifi_set_mode(WIFI_MODE_AP);
    if (result != ESP_OK)
        return result;
    wifi_config_t config{};
    std::array<std::uint8_t, 6> mac{};
    esp_read_mac(mac.data(), ESP_MAC_WIFI_SOFTAP);
    std::snprintf(reinterpret_cast<char*>(config.ap.ssid),
                  sizeof(config.ap.ssid),
                  "%s-%s-%02X%02X%02X",
                  FCPLCN_PRODUCT_NAME,
                  role,
                  mac[3],
                  mac[4],
                  mac[5]);
    config.ap.ssid_len = std::strlen(reinterpret_cast<const char*>(config.ap.ssid));
    config.ap.channel = 1;
    config.ap.max_connection = 2;
    config.ap.authmode = WIFI_AUTH_OPEN;
    result = esp_wifi_set_config(WIFI_IF_AP, &config);
    if (result != ESP_OK)
        return result;
    result = esp_wifi_start();
    if (result == ESP_OK)
        ESP_LOGW(kTag, "%s AP %s at http://192.168.4.1", role, config.ap.ssid);
    return result;
}

/**
 * @brief Start only the supplied service routes without regular control/configuration APIs.
 * @param[in] routes Borrowed service route table copied by the ESP-IDF server.
 * @param[in] wildcardPaths Enable wildcard matching for the setup illustration route.
 * @return ESP_OK or an HTTP server/route registration failure.
 */
template <std::size_t RouteCount>
esp_err_t start_server(const std::array<httpd_uri_t, RouteCount>& routes,
                       bool wildcardPaths = false)
{
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.stack_size = 6144;
    config.recv_wait_timeout = 3;
    config.send_wait_timeout = 3;
    config.max_uri_handlers = RouteCount;
    if (wildcardPaths)
        config.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t server = nullptr;
    auto result = httpd_start(&server, &config);
    if (result != ESP_OK)
        return result;
    for (const auto& route : routes) {
        result = httpd_register_uri_handler(server, &route);
        if (result != ESP_OK) {
            httpd_stop(server);
            return result;
        }
    }
    return ESP_OK;
}

}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Preserve known safe-level requests and serve an isolated recovery AP without saved
 * secrets.
 * @param[in] stage Static startup-stage label that failed before hardware/control task creation.
 * @param[in] error Failure code shown without exposing saved settings.
 * @param[in] boot Established boot facts; boardId must have static lifetime when nonnull.
 * @note Never returns. Only diagnostics and an explicit token-protected reboot are offered;
 * no NVS erase, configuration export, control API or authentication bypass is provided.
 * @pre Invoke before starting profile-bound I/O/control workers. Unknown profiles leave GPIOs
 * untouched.
 * @endcond
 */
[[noreturn]] void recovery_mode_run(const char* stage, esp_err_t error, RecoveryBootState boot)
{
    boot_status = boot;
    failed_stage = stage;
    failed_error = error;
    runtime_supervisor_record_error(stage, error);
    ESP_LOGE(kTag, "%s failed: %s; entering read-only recovery", stage, esp_err_to_name(error));
    ServiceAp ap;
    const auto network = start_ap("Recovery", ap);
    if (network != ESP_OK) {
        runtime_supervisor_record_error("recovery_ap", network);
        stop_ap(ap);
    } else {
        generate_token(reboot_token);
        const std::array<httpd_uri_t, 4> routes{{
            {.uri = "/", .method = HTTP_GET, .handler = index, .user_ctx = nullptr},
            {.uri = "/favicon.svg",
             .method = HTTP_GET,
             .handler = recovery_favicon,
             .user_ctx = nullptr},
            {.uri = "/api/v1/status", .method = HTTP_GET, .handler = status, .user_ctx = nullptr},
            {.uri = "/api/v1/reboot", .method = HTTP_POST, .handler = reboot, .user_ctx = nullptr},
        }};
        const auto http = start_server(routes);
        if (http != ESP_OK) {
            runtime_supervisor_record_error("recovery_http", http);
            stop_ap(ap);
        }
    }
    while (true)
        vTaskDelay(pdMS_TO_TICKS(1000));
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Require factory login before offering board selection over the setup AP.
 * @pre NVS is ready and the universal firmware has no saved board profile.
 * @note Never returns. Successful NVS selection results in a hard restart.
 * @endcond
 */
[[noreturn]] void board_setup_run()
{
    ServiceAp ap;
    const auto network = start_ap("Setup", ap);
    if (network != ESP_OK) {
        ESP_LOGE(kTag, "Setup AP failed: %s", esp_err_to_name(network));
        stop_ap(ap);
    } else {
        generate_token(login_token);
        const std::array<httpd_uri_t, 7> routes{{
            {.uri = "/", .method = HTTP_GET, .handler = setup_index, .user_ctx = nullptr},
            {.uri = "/login", .method = HTTP_POST, .handler = login_setup, .user_ctx = nullptr},
            {.uri = "/setup", .method = HTTP_POST, .handler = select_board, .user_ctx = nullptr},
            {.uri = "/setup.css", .method = HTTP_GET, .handler = setup_asset, .user_ctx = nullptr},
            {.uri = "/setup.js", .method = HTTP_GET, .handler = setup_asset, .user_ctx = nullptr},
            {.uri = "/favicon.svg",
             .method = HTTP_GET,
             .handler = setup_asset,
             .user_ctx = nullptr},
            {.uri = "/boards/*", .method = HTTP_GET, .handler = setup_asset, .user_ctx = nullptr},
        }};
        const auto http = start_server(routes, true);
        if (http != ESP_OK) {
            ESP_LOGE(kTag, "Setup HTTP failed: %s", esp_err_to_name(http));
            stop_ap(ap);
        }
    }
    while (true)
        vTaskDelay(pdMS_TO_TICKS(1000));
}
