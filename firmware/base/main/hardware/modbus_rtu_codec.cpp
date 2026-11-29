/** @file Serialize and validate Modbus RTU protocol data units. */

#include "modbus_rtu_codec.h"

#include <algorithm>

namespace fcplcn::modbus_rtu {
namespace {

constexpr std::size_t kHeaderBytes = 2;
constexpr std::size_t kCrcBytes = 2;
constexpr std::size_t kExceptionBytes = 5;
constexpr std::size_t kWriteResponseBytes = 8;
constexpr std::uint8_t kExceptionFlag = 0x80;

enum class Mode {
    Read,
    WriteSingle,
    WriteMultiple,
};

struct Layout {
    Mode mode = Mode::Read;
    std::uint16_t maxQuantity = 0;
    std::size_t dataBytes = 0;
    bool packedBits = false;
};

/**
 * @brief Resolve the function's wire layout and protocol quantity limit.
 * @param[in] request Requested function and channel count, before validation.
 * @return Layout with a zero quantity limit for an unsupported function.
 */
Layout layout(const Request& request)
{
    const std::size_t bits = (request.quantity + 7U) / 8U;
    const std::size_t registers = request.quantity * 2U;
    switch (request.function) {
        case Function::ReadCoils:
        case Function::ReadDiscreteInputs:
            return {Mode::Read, 2000, bits, true};
        case Function::ReadHoldingRegisters:
        case Function::ReadInputRegisters:
            return {Mode::Read, 125, registers};
        case Function::WriteSingleCoil:
        case Function::WriteSingleRegister:
            return {Mode::WriteSingle, 1, 2};
        case Function::WriteMultipleCoils:
            return {Mode::WriteMultiple, 1968, bits, true};
        case Function::WriteMultipleRegisters:
            return {Mode::WriteMultiple, 123, registers};
    }
    return {};
}

/**
 * @brief Check the unused high bits of the final packed-coil byte.
 * @param[in] lastByte Last packed-coil byte.
 * @param[in] quantity Number of requested coils or discrete inputs.
 * @return True if all unused bits are zero.
 */
bool zero_padding(std::uint8_t lastByte, std::uint16_t quantity)
{
    const auto used = quantity % 8U;
    return used == 0 || (lastByte >> used) == 0;
}

/**
 * @brief Validate a complete unicast request and any raw write data.
 * @param[in] request Borrowed operation and payload view.
 * @param[in] form Function layout for the same request.
 * @return True for supported addressing, quantity, buffer length and data.
 */
bool valid(const Request& request, const Layout& form)
{
    const auto end = std::uint32_t{request.first} + request.quantity;
    if (request.address < 1 || request.address > 247 || request.quantity < 1
        || request.quantity > form.maxQuantity || end > 0x10000U)
        return false;
    if (form.mode == Mode::Read)
        return request.writeData == nullptr && request.writeSize == 0;
    if (request.writeData == nullptr || request.writeSize != form.dataBytes)
        return false;
    if (request.function == Function::WriteSingleCoil)
        return (request.writeData[0] == 0 || request.writeData[0] == 0xff)
               && request.writeData[1] == 0;
    return !form.packedBits
           || zero_padding(request.writeData[form.dataBytes - 1], request.quantity);
}

/**
 * @brief Compute the normal or exception reply bytes without trusting a remote byte count.
 * @param[in] request Validated unicast request.
 * @param[in] form Function layout for the same request.
 * @param[in] prefix Borrowed partially received ADU.
 * @return Reply size including CRC, or zero before the header matches.
 */
std::size_t response_size(const Request& request, const Layout& form, const Frame& prefix)
{
    if (prefix.size < kHeaderBytes || prefix.size > prefix.bytes.size()
        || prefix.bytes[0] != request.address)
        return 0;
    const auto function = static_cast<std::uint8_t>(request.function);
    if (prefix.bytes[1] == (function | kExceptionFlag))
        return kExceptionBytes;
    if (prefix.bytes[1] != function)
        return 0;
    return form.mode == Mode::Read ? kHeaderBytes + 1 + form.dataBytes + kCrcBytes
                                   : kWriteResponseBytes;
}

/**
 * @brief Write one Modbus 16-bit field with the high byte first.
 * @param[out] output Borrowed writable two-byte destination.
 * @param[in] value Unsigned protocol field.
 */
void write_be16(std::uint8_t* output, std::uint16_t value)
{
    output[0] = static_cast<std::uint8_t>(value >> 8U);
    output[1] = static_cast<std::uint8_t>(value & 0xffU);
}

}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Calculate Modbus CRC16 over the address and protocol data unit.
 * @param[in] bytes Borrowed array containing size readable bytes.
 * @param[in] size Number of bytes, excluding any transmitted CRC.
 * @return CRC to transmit with its low byte first.
 * @endcond
 */
std::uint16_t crc16(const std::uint8_t* bytes, std::size_t size)
{
    std::uint16_t result = 0xffff;
    for (std::size_t i = 0; i < size; ++i) {
        result ^= bytes[i];
        for (int bit = 0; bit < 8; ++bit) {
            const auto low = result & 1U;
            result >>= 1U;
            if (low != 0)
                result ^= 0xa001U;
        }
    }
    return result;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Serialize a bounded unicast request and append its checksum.
 * @param[in] request Borrowed request whose write data does not overlap the destination.
 * @param[out] frame Caller-owned storage, with size cleared when validation fails.
 * @return True when frame contains the complete ADU.
 * @endcond
 */
bool encode_request(const Request& request, Frame& frame)
{
    frame.size = 0;
    const auto form = layout(request);
    if (!valid(request, form))
        return false;
    auto* bytes = frame.bytes.data();
    bytes[0] = request.address;
    bytes[1] = static_cast<std::uint8_t>(request.function);
    write_be16(bytes + 2, request.first);
    if (form.mode == Mode::WriteSingle) {
        std::copy_n(request.writeData, 2, bytes + 4);
    } else {
        write_be16(bytes + 4, request.quantity);
    }
    std::size_t bodyBytes = 6;
    if (form.mode == Mode::WriteMultiple) {
        bytes[bodyBytes++] = static_cast<std::uint8_t>(form.dataBytes);
        std::copy_n(request.writeData, form.dataBytes, bytes + bodyBytes);
        bodyBytes += form.dataBytes;
    }
    const auto crc = crc16(bytes, bodyBytes);
    bytes[bodyBytes] = static_cast<std::uint8_t>(crc & 0xffU);
    bytes[bodyBytes + 1] = static_cast<std::uint8_t>(crc >> 8U);
    frame.size = bodyBytes + kCrcBytes;
    return true;
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Check a response against the original request and expose its data.
 * @param[in] request Borrowed request to which the response must correspond.
 * @param[in] frame Completed caller-owned response ADU.
 * @return Status, nonzero exception, or a valid data view borrowing from frame.
 * @endcond
 */
Response decode_response(const Request& request, const Frame& frame)
{
    const auto form = layout(request);
    if (!valid(request, form))
        return {ResponseStatus::InvalidRequest};
    if (frame.size < kExceptionBytes || frame.size > frame.bytes.size())
        return {ResponseStatus::WrongSize};
    const auto size = response_size(request, form, frame);
    if (size != 0 && size != frame.size)
        return {ResponseStatus::WrongSize};
    const auto* bytes = frame.bytes.data();
    const auto bodyBytes = frame.size - kCrcBytes;
    const auto crc = bytes[bodyBytes] | (std::uint16_t{bytes[bodyBytes + 1]} << 8U);
    if (crc16(bytes, bodyBytes) != crc)
        return {ResponseStatus::CrcMismatch};
    if (size == 0)
        return {ResponseStatus::UnexpectedReply};
    if (size == kExceptionBytes) {
        return bytes[2] != 0 ? Response{ResponseStatus::Exception, bytes[2]}
                             : Response{ResponseStatus::UnexpectedReply};
    }
    if (form.mode == Mode::Read) {
        if (bytes[2] != form.dataBytes
            || (form.packedBits && !zero_padding(bytes[bodyBytes - 1], request.quantity)))
            return {ResponseStatus::UnexpectedReply};
        return {ResponseStatus::Ok, 0, bytes + 3, form.dataBytes};
    }
    const auto first = (std::uint16_t{bytes[2]} << 8U) | bytes[3];
    const bool matchesValue =
        form.mode == Mode::WriteSingle
            ? std::equal(request.writeData, request.writeData + 2, bytes + 4)
            : bytes[4] == (request.quantity >> 8U) && bytes[5] == (request.quantity & 0xffU);
    if (first != request.first || !matchesValue)
        return {ResponseStatus::UnexpectedReply};
    return {ResponseStatus::Ok, 0, bytes + 2, 4};
}

}  // namespace fcplcn::modbus_rtu
