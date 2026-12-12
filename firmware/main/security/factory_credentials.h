/**
 * @file factory_credentials.h
 * @brief Factory account shared by initial setup and normal startup.
 */
#pragma once

namespace fcplcn {
/** @brief Username used by a new PLC before the operator configures its account. */
inline constexpr char factory_username[] = "admin";
/** @brief Initial password shared by setup and the default account. */
inline constexpr char factory_password[] = "";
}  // namespace fcplcn
