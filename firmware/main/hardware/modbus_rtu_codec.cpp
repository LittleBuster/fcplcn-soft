/**
 * @file modbus_rtu_codec.cpp
 * @brief Serialize and validate Modbus RTU protocol data units.
 */

#include "modbus_rtu_codec.h"

#include <algorithm>

namespace fcplcn::modbus_rtu {
namespace {

constexpr std::size_t kHeaderBytes = 2;
constexpr std::size_t kCrcBytes = 2;
constexpr std::size_t kExceptionBytes = 5;
constexpr std::size_t kWriteResponseBytes = 8;
constexpr std::uint8_t kExceptionFlag = 0x80;
constexpr std::uint16_t kMaxReadRegisters = 125;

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
            return {Mode::Read, kMaxReadRegisters, registers};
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

/**
 * @brief Read one Modbus 16-bit field with the high byte first.
 * @param[in] input Borrowed source with at least two readable bytes.
 * @return Value in native byte order.
 */
std::uint16_t read_be16(const std::uint8_t* input)
{
    return (std::uint16_t{input[0]} << 8U) | input[1];
}

/**
 * @brief Append the low and high CRC bytes and record the complete frame size.
 * @param[in,out] frame Borrowed source and destination with room after its body.
 * @param[in] bodyBytes Number of initialized bytes before the CRC.
 */
void append_crc(Frame& frame, std::size_t bodyBytes)
{
    const auto crc = crc16(frame.bytes.data(), bodyBytes);
    frame.bytes[bodyBytes] = static_cast<std::uint8_t>(crc & 0xffU);
    frame.bytes[bodyBytes + 1] = static_cast<std::uint8_t>(crc >> 8U);
    frame.size = bodyBytes + kCrcBytes;
}

/**
 * @brief Validate the transmitted CRC against the preceding bytes.
 * @param[in] frame Complete ADU whose size has already been checked.
 * @return True when the transmitted and computed checksums match.
 */
bool valid_crc(const Frame& frame)
{
    const auto bodyBytes = frame.size - kCrcBytes;
    const auto crc = frame.bytes[bodyBytes] | (std::uint16_t{frame.bytes[bodyBytes + 1]} << 8U);
    return crc16(frame.bytes.data(), bodyBytes) == crc;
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
    append_crc(frame, bodyBytes);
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
    if (!valid_crc(frame))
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
    const auto first = read_be16(bytes + 2);
    const bool matchesValue =
        form.mode == Mode::WriteSingle
            ? std::equal(request.writeData, request.writeData + 2, bytes + 4)
            : bytes[4] == (request.quantity >> 8U) && bytes[5] == (request.quantity & 0xffU);
    if (first != request.first || !matchesValue)
        return {ResponseStatus::UnexpectedReply};
    return {ResponseStatus::Ok, 0, bytes + 2, 4};
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Validate a server request and construct its read or exception response.
 * @param[in] request Complete, delimited ADU.
 * @param[in] address Server's unicast address.
 * @param[in] registerCount Number of consecutive input registers starting at zero.
 * @param[in] reader Non-owning provider of register values.
 * @param[in,out] context Borrowed opaque callback context.
 * @param[out] reply Separate ADU storage, with size cleared when no reply should be sent.
 * @param[in] coils Optional read and write handlers for assigned output channels.
 * @return True if the reply contains a complete response or exception frame.
 * @endcond
 */
bool encode_server_reply(const Frame& request,
                         std::uint8_t address,
                         std::uint16_t registerCount,
                         InputRegistersReader reader,
                         void* context,
                         Frame& reply,
                         const ServerCoils& coils)
{
    reply.size = 0;
    if (address < 1 || address > 247 || registerCount == 0 || reader == nullptr
        || request.size < kHeaderBytes + kCrcBytes || request.size > request.bytes.size()
        || request.bytes[0] != address || (request.bytes[1] & kExceptionFlag) != 0
        || !valid_crc(request))
        return false;

    constexpr std::size_t kRequestBytes = 8;
    const auto* requestBytes = request.bytes.data();
    const auto function = requestBytes[1];
    const bool readRegisters = function == static_cast<std::uint8_t>(Function::ReadInputRegisters);
    const bool readCoils = function == static_cast<std::uint8_t>(Function::ReadCoils)
                           && coils.count != 0 && coils.read != nullptr;
    const bool writeCoil = function == static_cast<std::uint8_t>(Function::WriteSingleCoil)
                           && coils.count != 0 && coils.write != nullptr;
    auto* response = reply.bytes.data();
    response[0] = address;
    response[1] = function;
    std::size_t bodyBytes = 0;
    std::uint8_t exception = 0;
    if (!readRegisters && !readCoils && !writeCoil) {
        exception = 1;  // Illegal function.
    } else if (request.size != kRequestBytes) {
        exception = 3;  // Illegal data value.
    } else {
        const auto first = read_be16(requestBytes + 2);
        const auto field = read_be16(requestBytes + 4);
        const auto limit = readRegisters ? registerCount : coils.count;
        if (writeCoil) {
            if (field != 0xff00 && field != 0x0000)
                exception = 3;
            else if (first >= limit)
                exception = 2;
            else {
                exception = coils.write(first, field == 0xff00, context);
                std::copy_n(requestBytes + 2, 4, response + 2);
                bodyBytes = 6;
            }
        } else if (field == 0 || field > (readRegisters ? kMaxReadRegisters : 2000)) {
            exception = 3;
        } else if (std::uint32_t{first} + field > limit) {
            exception = 2;
        } else if (readRegisters) {
            std::array<std::uint16_t, kMaxReadRegisters> values{};
            if (!reader(first, values.data(), field, context))
                return false;
            response[2] = static_cast<std::uint8_t>(field * 2U);
            for (std::size_t index = 0; index < field; ++index)
                write_be16(response + 3 + 2 * index, values[index]);
            bodyBytes = 3 + 2 * field;
        } else {
            const auto bytes = (field + 7U) / 8U;
            std::fill_n(response + 3, bytes, 0);
            exception = coils.read(first, response + 3, field, context);
            if (exception == 0 && !zero_padding(response[2 + bytes], field))
                exception = 4;
            response[2] = static_cast<std::uint8_t>(bytes);
            bodyBytes = 3 + bytes;
        }
    }

    if (exception == kCancelServerReply)
        return false;
    if (exception != 0) {
        response[1] = function | kExceptionFlag;
        response[2] = exception;
        bodyBytes = kHeaderBytes + 1;
    }
    append_crc(reply, bodyBytes);
    return true;
}

}  // namespace fcplcn::modbus_rtu
