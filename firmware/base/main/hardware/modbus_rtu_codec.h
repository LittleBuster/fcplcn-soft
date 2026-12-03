/**
 * @file modbus_rtu_codec.h
 * @brief Bounded Modbus RTU framing independent of the serial transport.
 */

#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace fcplcn::modbus_rtu {

inline constexpr std::size_t kMaxFrameBytes = 256;  ///< RTU ADU limit including address and CRC.

/** @brief Standard coils, discrete inputs and register operations supported by the codec. */
enum class Function : std::uint8_t {
    ReadCoils = 0x01,  ///< Read bits in the coil address space.
    ReadDiscreteInputs = 0x02,  ///< Read bits in the discrete-input address space.
    ReadHoldingRegisters = 0x03,  ///< Read holding registers.
    ReadInputRegisters = 0x04,  ///< Read input registers.
    WriteSingleCoil = 0x05,  ///< Write one coil.
    WriteSingleRegister = 0x06,  ///< Write one holding register.
    WriteMultipleCoils = 0x0f,  ///< Write consecutive coils.
    WriteMultipleRegisters = 0x10,  ///< Write consecutive holding registers.
};

/** @brief One unicast operation with a borrowed payload when writing. */
struct Request {
    std::uint8_t address = 0;  ///< Unicast server address, 1 through 247.
    Function function = Function::ReadHoldingRegisters;  ///< Operation and address space.
    std::uint16_t first = 0;  ///< Zero-based address in the function's address space.
    std::uint16_t quantity = 0;  ///< Number of consecutive coils or registers.
    /**
     * @brief Borrowed wire data for writes only, with LSB-first coils and big-endian registers.
     * @details A single write has quantity 1 and two bytes, including 0xff00/0x0000 for a coil.
     */
    const std::uint8_t* writeData = nullptr;
    std::size_t writeSize = 0;  ///< Exact number of readable bytes in writeData.
};

/** @brief Fixed-capacity rolling receive buffer or complete RTU frame. */
struct Frame {
    std::array<std::uint8_t, kMaxFrameBytes> bytes{};  ///< Raw bytes in RTU wire order.
    std::size_t size = 0;  ///< Number of populated bytes starting at offset zero.
};

/** @brief Result of validating one complete response against a request. */
enum class ResponseStatus {
    Ok,  ///< Response from the requested server with the expected data or echo.
    Exception,  ///< Server returned a nonzero Modbus exception code.
    InvalidRequest,  ///< Original operation is unsupported or has invalid arguments.
    WrongSize,  ///< Received length is inconsistent with the expected ADU.
    CrcMismatch,  ///< The transmitted checksum did not match the received bytes.
    UnexpectedReply,  ///< Address, function, byte count, packed bits or echo failed validation.
};

/** @brief Decode result with a data view for successful replies. */
struct Response {
    ResponseStatus status = ResponseStatus::InvalidRequest;  ///< Outcome of validation.
    std::uint8_t exception = 0;  ///< Server exception code, zero for any other outcome.
    /**
     * @brief Borrowed from the caller's frame and invalidated by changes to it.
     * @details Reads point to packed coils or registers, writes to the four echoed bytes.
     */
    const std::uint8_t* data = nullptr;
    std::size_t size = 0;  ///< Exact number of bytes at data, zero for errors.
};

/**
 * @brief Return the RTU CRC16 (sent with its low byte first).
 * @param[in] bytes Buffer of readable wire bytes, or nullptr only for size zero.
 * @param[in] size Number of bytes preceding the CRC.
 * @return Computed CRC in native byte order.
 */
std::uint16_t crc16(const std::uint8_t* bytes, std::size_t size);

/**
 * @brief Build a unicast request.
 * @param[in] request Borrowed request with any write data outside the output frame.
 * @param[out] frame Serialized ADU, with size cleared for an invalid request.
 * @return True when the frame contains a complete request.
 */
bool encode_request(const Request& request, Frame& frame);

/**
 * @brief Validate one complete frame, including checksum, identity and payload.
 * @param[in] request Original operation.
 * @param[in] frame Borrowed completed reply.
 * @return Decode result with exception code or valid data view when applicable.
 */
Response decode_response(const Request& request, const Frame& frame);

/** @brief Fill a range of input registers, or return false to cancel the reply. */
using InputRegistersReader = bool (*)(std::uint16_t first,
                                      std::uint16_t* values,
                                      std::size_t count,
                                      void* context);

/** @brief Callback result that suppresses the response frame. */
inline constexpr std::uint8_t kCancelServerReply = 0xff;

/** @brief Optional FC01/FC05 handlers using LSB-first coil bytes and Modbus exception codes. */
struct ServerCoils {
    std::uint16_t count = 0;  ///< Addressable offsets start at zero and end before count.
    /**
     * @brief Fill count consecutive coil bits starting at first, least significant bit first.
     * @details Return zero for success, a Modbus exception code, or kCancelServerReply.
     */
    std::uint8_t (*read)(std::uint16_t first,
                         std::uint8_t* packed,
                         std::size_t count,
                         void* context) = nullptr;
    /**
     * @brief Apply an explicit coil value at the zero-based offset.
     * @details Return zero for success, a Modbus exception code, or kCancelServerReply.
     */
    std::uint8_t (*write)(std::uint16_t offset, bool value, void* context) = nullptr;
};

/**
 * @brief Respond to an addressed FC04 request, or FC01/FC05 when coils are configured.
 * @param[in] request Borrowed complete RTU request.
 * @param[in] address Local unicast address.
 * @param[in] registerCount Number of input registers starting at offset zero.
 * @param[in] reader Required handler for input register reads.
 * @param[in] context Borrowed context passed to the register and coil handlers.
 * @param[out] reply Separate storage for the generated response.
 * @param[in] coils Coil address range and optional read and write handlers.
 * @return True for a normal or exception reply. False clears reply.size for an
 * unaddressed, corrupt or canceled request.
 * @pre The request and reply frames do not overlap.
 */
bool encode_server_reply(const Frame& request,
                         std::uint8_t address,
                         std::uint16_t registerCount,
                         InputRegistersReader reader,
                         void* context,
                         Frame& reply,
                         const ServerCoils& coils = {});

}  // namespace fcplcn::modbus_rtu
