/** @file crypto.h @brief OpenSSL-backed host adapter for the SDK streaming hash API. */
#pragma once
#include <cstddef>
using psa_status_t = int;
inline constexpr psa_status_t PSA_SUCCESS = 0;
inline constexpr int PSA_ALG_SHA_256 = 1;

struct psa_hash_operation_t {
    void* context;
};

#define PSA_HASH_OPERATION_INIT {nullptr}
/**
 * @brief Initialize the host adapter for the PSA test interface.
 * @return PSA_SUCCESS on success or the adapter error code.
 */
psa_status_t psa_crypto_init();
/**
 * @brief Initialize the hash operation used by the host OTA fixture.
 * @return PSA_SUCCESS on success or the adapter error code.
 */
psa_status_t psa_hash_setup(psa_hash_operation_t*, int);
/**
 * @brief Append one image chunk to the host digest.
 * @return PSA_SUCCESS on success or the adapter error code.
 */
psa_status_t psa_hash_update(psa_hash_operation_t*, const unsigned char*, std::size_t);
/**
 * @brief Finalize the image digest into the caller buffer.
 * @return PSA_SUCCESS on success or the adapter error code.
 */
psa_status_t psa_hash_finish(psa_hash_operation_t*, unsigned char*, std::size_t, std::size_t*);
/**
 * @brief Release the fixture digest state.
 * @return PSA_SUCCESS on success or the adapter error code.
 */
psa_status_t psa_hash_abort(psa_hash_operation_t*);
