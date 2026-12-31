/**
 * @file base64.h
 * @brief Host Base64 conversion for console backup and update tests.
 */
#pragma once

#include <cstddef>
#include <cstring>
#include <openssl/evp.h>
#include <vector>

// The device uses Mbed TLS. Host fixtures use the existing OpenSSL dependency.
/**
 * @brief Encode an upload or backup payload using the host test implementation.
 * @param dst Buffer receiving the converted bytes.
 * @param capacity Number of bytes available in the destination.
 * @param written Output length or required capacity.
 * @param src Source bytes to convert.
 * @param length Number of bytes in the transfer.
 * @return Zero on success or the Base64 encoder error code.
 */
inline int mbedtls_base64_encode(unsigned char* dst,
                                 std::size_t capacity,
                                 std::size_t* written,
                                 const unsigned char* src,
                                 std::size_t length)
{
    if (capacity < (length + 2) / 3 * 4 + 1)
        return -1;
    *written = EVP_EncodeBlock(dst, src, static_cast<int>(length));
    return 0;
}

/**
 * @brief Decode a transfer payload with bounded output storage.
 * @param dst Buffer receiving the converted bytes.
 * @param capacity Number of bytes available in the destination.
 * @param written Output length or required capacity.
 * @param src Source bytes to convert.
 * @param length Number of bytes in the transfer.
 * @return Zero on success or the Base64 decoder error code.
 */
inline int mbedtls_base64_decode(unsigned char* dst,
                                 std::size_t capacity,
                                 std::size_t* written,
                                 const unsigned char* src,
                                 std::size_t length)
{
    if (!length || length % 4)
        return -1;
    // OpenSSL includes up to two padding bytes in the decoded length.
    std::vector<unsigned char> decoded(length);
    const int size = EVP_DecodeBlock(decoded.data(), src, static_cast<int>(length));
    const int padding = (src[length - 1] == '=') + (src[length - 2] == '=');
    if (size < padding || static_cast<std::size_t>(size - padding) > capacity)
        return -1;
    *written = size - padding;
    std::memcpy(dst, decoded.data(), *written);
    return 0;
}
