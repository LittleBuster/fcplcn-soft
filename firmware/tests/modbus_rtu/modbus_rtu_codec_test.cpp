/**
 * @file modbus_rtu_codec_test.cpp
 * @brief Modbus RTU request encoding and reply validation.
 */
#include "hardware/modbus_rtu_codec.h"

#include <algorithm>
#include <array>
#include <initializer_list>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>

namespace {
using namespace fcplcn::modbus_rtu;

#define CHECK(condition)                                                                           \
    do {                                                                                           \
        if (!(condition))                                                                          \
            throw std::runtime_error(std::string(__func__) + ":" + std::to_string(__LINE__)        \
                                     + ": " #condition);                                           \
    } while (false)

/**
 * @brief Construct a Modbus test frame from bytes.
 * @param bytes Binary payload for this operation.
 * @return RTU frame assembled for the transaction.
 */
Frame frame(std::initializer_list<std::uint8_t> bytes)
{
    Frame result;
    CHECK(bytes.size() <= result.bytes.size());
    std::copy(bytes.begin(), bytes.end(), result.bytes.begin());
    result.size = bytes.size();
    return result;
}

/**
 * @brief Append a Modbus CRC in wire order.
 * @param frame RTU frame receiving the checksum.
 */
void append_crc(Frame& frame)
{
    CHECK(frame.size + 2 <= frame.bytes.size());
    const auto crc = crc16(frame.bytes.data(), frame.size);
    frame.bytes[frame.size++] = static_cast<std::uint8_t>(crc);
    frame.bytes[frame.size++] = static_cast<std::uint8_t>(crc >> 8);
}

/**
 * @brief Verify encoded request bytes and the decoded reply.
 * @param request Incoming request under test.
 * @param expectedRequest Expected transmitted request bytes.
 * @param reply Scripted reply returned by the device.
 * @param payload Data associated with the simulated request.
 */
void expect_exchange(const Request& request,
                     const Frame& expectedRequest,
                     const Frame& reply,
                     std::initializer_list<std::uint8_t> payload)
{
    Frame encoded;
    CHECK(encode_request(request, encoded));
    CHECK(encoded.size == expectedRequest.size);
    CHECK(std::equal(encoded.bytes.begin(),
                     encoded.bytes.begin() + encoded.size,
                     expectedRequest.bytes.begin()));

    const auto decoded = decode_response(request, reply);
    CHECK(decoded.status == ResponseStatus::Ok && decoded.exception == 0);
    CHECK(decoded.data != nullptr && decoded.size == payload.size());
    CHECK(std::equal(payload.begin(), payload.end(), decoded.data));
}

/** @brief Check Modbus CRC calculation against expected wire bytes. */
void crc()
{
    constexpr std::array<std::uint8_t, 9> reference{'1', '2', '3', '4', '5', '6', '7', '8', '9'};
    CHECK(crc16(reference.data(), reference.size()) == 0x4b37);
    constexpr std::array<std::uint8_t, 6> holding{0x01, 0x03, 0x00, 0x00, 0x00, 0x0a};
    CHECK(crc16(holding.data(), holding.size()) == 0xcdc5);
}

/** @brief Check encoding of supported Modbus function requests. */
void operations()
{
    expect_exchange({0x01, Function::ReadCoils, 0x0013, 10},
                    frame({0x01, 0x01, 0x00, 0x13, 0x00, 0x0a, 0x4d, 0xc8}),
                    frame({0x01, 0x01, 0x02, 0xcd, 0x01, 0x2c, 0xac}),
                    {0xcd, 0x01});
    expect_exchange({0x11, Function::ReadDiscreteInputs, 0x00c4, 9},
                    frame({0x11, 0x02, 0x00, 0xc4, 0x00, 0x09, 0xfb, 0x61}),
                    frame({0x11, 0x02, 0x02, 0xac, 0x01, 0xc4, 0xbb}),
                    {0xac, 0x01});
    expect_exchange({0x11, Function::ReadHoldingRegisters, 0x006b, 3},
                    frame({0x11, 0x03, 0x00, 0x6b, 0x00, 0x03, 0x76, 0x87}),
                    frame({0x11, 0x03, 0x06, 0xae, 0x41, 0x56, 0x52, 0x43, 0x40, 0x49, 0xad}),
                    {0xae, 0x41, 0x56, 0x52, 0x43, 0x40});
    expect_exchange({0x11, Function::ReadInputRegisters, 0x0008, 2},
                    frame({0x11, 0x04, 0x00, 0x08, 0x00, 0x02, 0xf2, 0x99}),
                    frame({0x11, 0x04, 0x04, 0x00, 0x0a, 0xff, 0xff, 0xcb, 0xf7}),
                    {0x00, 0x0a, 0xff, 0xff});

    const std::array<std::uint8_t, 2> coilOn{0xff, 0x00};
    const auto coilWrite = frame({0x11, 0x05, 0x00, 0xac, 0xff, 0x00, 0x4e, 0x8b});
    expect_exchange({0x11, Function::WriteSingleCoil, 0x00ac, 1, coilOn.data(), coilOn.size()},
                    coilWrite,
                    coilWrite,
                    {0x00, 0xac, 0xff, 0x00});
    const std::array<std::uint8_t, 2> registerValue{0x00, 0x03};
    const auto registerWrite = frame({0x11, 0x06, 0x00, 0x01, 0x00, 0x03, 0x9a, 0x9b});
    expect_exchange(
        {0x11, Function::WriteSingleRegister, 1, 1, registerValue.data(), registerValue.size()},
        registerWrite,
        registerWrite,
        {0x00, 0x01, 0x00, 0x03});
    const std::array<std::uint8_t, 2> coils{0xcd, 0x01};
    expect_exchange({0x11, Function::WriteMultipleCoils, 0x0013, 10, coils.data(), coils.size()},
                    frame({0x11, 0x0f, 0x00, 0x13, 0x00, 0x0a, 0x02, 0xcd, 0x01, 0xbf, 0x0b}),
                    frame({0x11, 0x0f, 0x00, 0x13, 0x00, 0x0a, 0x26, 0x99}),
                    {0x00, 0x13, 0x00, 0x0a});
    const std::array<std::uint8_t, 4> registers{0x00, 0x0a, 0x01, 0x02};
    expect_exchange(
        {0x11, Function::WriteMultipleRegisters, 1, 2, registers.data(), registers.size()},
        frame({0x11, 0x10, 0x00, 0x01, 0x00, 0x02, 0x04, 0x00, 0x0a, 0x01, 0x02, 0xc6, 0xf0}),
        frame({0x11, 0x10, 0x00, 0x01, 0x00, 0x02, 0x12, 0x98}),
        {0x00, 0x01, 0x00, 0x02});
}

/** @brief Check matching of RTU responses to outstanding transactions. */
void replies()
{
    const Request request{0x11, Function::ReadHoldingRegisters, 0x006b, 3};
    auto reply = frame({0x11, 0x83, 0x02, 0xc1, 0x34});
    const auto exception = decode_response(request, reply);
    CHECK(exception.status == ResponseStatus::Exception && exception.exception == 2);
    CHECK(exception.data == nullptr && exception.size == 0);
    reply.bytes[2] = 0;
    reply.size -= 2;
    append_crc(reply);
    CHECK(decode_response(request, reply).status == ResponseStatus::UnexpectedReply);

    const std::array<std::uint8_t, 2> badHeaders{0x12, 0x04};
    for (std::size_t idx = 0; idx < badHeaders.size(); ++idx) {
        reply = frame({0x11, 0x03, 0x06, 0xae, 0x41, 0x56, 0x52, 0x43, 0x40});
        reply.bytes[idx] = badHeaders[idx];
        append_crc(reply);
        CHECK(decode_response(request, reply).status == ResponseStatus::UnexpectedReply);
    }
    reply = frame({0x11, 0x03, 0x06, 0xae, 0x41, 0x56, 0x52, 0x43, 0x40, 0xad, 0x49});
    CHECK(decode_response(request, reply).status == ResponseStatus::CrcMismatch);
}

/** @brief Check rejection of malformed Modbus frames. */
void malformed()
{
    const Request read{0x11, Function::ReadInputRegisters, 8, 2};
    auto reply = frame({0x11, 0x04, 0x02, 0x00, 0x0a});
    append_crc(reply);
    CHECK(decode_response(read, reply).status == ResponseStatus::WrongSize);
    reply = frame({0x11, 0x04, 0x04, 0x00, 0x0a, 0xff, 0xff, 0xff});
    append_crc(reply);
    CHECK(decode_response(read, reply).status == ResponseStatus::WrongSize);
    reply = frame({0x11, 0x04, 0x03, 0x00, 0x0a, 0xff, 0xff});
    append_crc(reply);
    CHECK(decode_response(read, reply).status == ResponseStatus::UnexpectedReply);

    const Request readCoils{0x01, Function::ReadCoils, 0x0013, 10};
    reply = frame({0x01, 0x01, 0x02, 0xcd, 0x04});
    append_crc(reply);
    CHECK(decode_response(readCoils, reply).status == ResponseStatus::UnexpectedReply);

    const std::array<std::uint8_t, 2> value{0xff, 0x00};
    const Request write{0x11, Function::WriteSingleCoil, 0x00ac, 1, value.data(), value.size()};
    reply = frame({0x11, 0x05, 0x00, 0xad, 0xff, 0x00});
    append_crc(reply);
    CHECK(decode_response(write, reply).status == ResponseStatus::UnexpectedReply);
    reply = frame({0x11, 0x05, 0x00, 0xac, 0x00, 0x00});
    append_crc(reply);
    CHECK(decode_response(write, reply).status == ResponseStatus::UnexpectedReply);
    const Request writeMultiple{
        0x11, Function::WriteMultipleCoils, 0x00ac, 9, value.data(), value.size()};
    reply = frame({0x11, 0x0f, 0x00, 0xac, 0x00, 0x08});
    append_crc(reply);
    CHECK(decode_response(writeMultiple, reply).status == ResponseStatus::UnexpectedReply);

    reply.size = reply.bytes.size() + 1;
    CHECK(decode_response(read, reply).status == ResponseStatus::WrongSize);
    CHECK(decode_response(read, Frame{}).status == ResponseStatus::WrongSize);
}

/**
 * @brief Require the codec to reject a malformed request.
 * @param request Incoming request under test.
 */
void expect_invalid(const Request& request)
{
    auto output = frame({0xaa});
    CHECK(!encode_request(request, output));
    CHECK(output.size == 0);
    const auto reply = frame({0x01, 0x03, 0x02, 0x00, 0x0a, 0x38, 0x43});
    CHECK(decode_response(request, reply).status == ResponseStatus::InvalidRequest);
}

/** @brief Check maximum register counts and frame length bounds. */
void limits()
{
    constexpr std::uint16_t lastRegister = 0xffff;
    Frame wire;
    const Request last{247, Function::ReadInputRegisters, lastRegister, 1};
    CHECK(encode_request(last, wire));
    CHECK(wire.size == 8 && wire.bytes[0] == 247 && wire.bytes[2] == 0xff && wire.bytes[3] == 0xff);
    expect_invalid({0, Function::ReadInputRegisters, 0, 1});
    expect_invalid({248, Function::ReadInputRegisters, 0, 1});
    expect_invalid({255, Function::ReadInputRegisters, 0, 1});
    expect_invalid({1, static_cast<Function>(0), 0, 1});
    expect_invalid({1, Function::ReadInputRegisters, 0, 0});
    expect_invalid({1, Function::ReadInputRegisters, lastRegister, 2});

    for (const auto function : {Function::ReadCoils,
                                Function::ReadDiscreteInputs,
                                Function::ReadHoldingRegisters,
                                Function::ReadInputRegisters}) {
        const auto maximum = static_cast<std::uint16_t>(
            function == Function::ReadCoils || function == Function::ReadDiscreteInputs ? 2000
                                                                                        : 125);
        const Request request{1, function, static_cast<std::uint16_t>(65536 - maximum), maximum};
        CHECK(encode_request(request, wire));
        auto reply = frame({1, static_cast<std::uint8_t>(function), 250});
        reply.size += 250;
        append_crc(reply);
        CHECK(reply.size == 255);
        const auto decoded = decode_response(request, reply);
        CHECK(decoded.status == ResponseStatus::Ok && decoded.size == 250);
        expect_invalid({1, function, 0, static_cast<std::uint16_t>(maximum + 1)});
        expect_invalid({1, function, static_cast<std::uint16_t>(request.first + 1), maximum});
    }

    const std::array<std::uint8_t, 2> zeros{};
    CHECK(encode_request({1, Function::WriteSingleCoil, 0, 1, zeros.data(), zeros.size()}, wire));
    CHECK(wire.size == 8 && wire.bytes[4] == 0 && wire.bytes[5] == 0);
    expect_invalid({1, Function::ReadCoils, 0, 1, zeros.data(), zeros.size()});
    expect_invalid({1, Function::WriteSingleCoil, 0, 2, zeros.data(), zeros.size()});
    expect_invalid({1, Function::WriteSingleRegister, 0, 1, zeros.data(), 1});
    expect_invalid({1, Function::WriteSingleRegister, 0, 1, nullptr, 2});
    const std::array<std::uint8_t, 2> invalidCoilValue{0x01, 0x00};
    expect_invalid(
        {1, Function::WriteSingleCoil, 0, 1, invalidCoilValue.data(), invalidCoilValue.size()});
    expect_invalid({1, Function::WriteMultipleCoils, 0, 1, invalidCoilValue.data(), 2});
    const std::array<std::uint8_t, 1> invalidCoilPadding{0x02};
    expect_invalid({1, Function::WriteMultipleCoils, 0, 1, invalidCoilPadding.data(), 1});

    const std::array<std::uint8_t, 246> values{};
    CHECK(encode_request({1, Function::WriteMultipleCoils, 0, 1968, values.data(), values.size()},
                         wire));
    CHECK(wire.size == 255 && wire.bytes[6] == 246);
    CHECK(encode_request(
        {1, Function::WriteMultipleRegisters, 0, 123, values.data(), values.size()}, wire));
    CHECK(wire.size == 255 && wire.bytes[6] == 246);
    expect_invalid({1, Function::WriteMultipleCoils, 0, 1969, values.data(), values.size()});
    expect_invalid({1, Function::WriteMultipleRegisters, 0, 124, values.data(), values.size()});
    expect_invalid({1, Function::WriteMultipleRegisters, lastRegister, 2, values.data(), 4});
}

/**
 * @brief Populate a requested range of simulated holding registers.
 * @param first First address in the requested range.
 * @param values Register values transferred by the server.
 * @param count Number of entries to process.
 * @param context Callback state supplied by the caller.
 * @return True if the requested range was supplied.
 */
bool read_server_registers(std::uint16_t first,
                           std::uint16_t* values,
                           std::size_t count,
                           void* context)
{
    CHECK(first == 1 && count == 2);
    if (!context)
        return false;
    ++*static_cast<int*>(context);
    values[0] = 0xff9c;
    values[1] = 0x8000;
    return true;
}

/** @brief Verify RTU server replies and exception handling. */
void server()
{
    constexpr Request expected{17, Function::ReadInputRegisters, 1, 2};
    Frame request;
    Frame reply;
    int calls = 0;
    CHECK(encode_request(expected, request));
    CHECK(encode_server_reply(request, 17, 3, read_server_registers, &calls, reply));
    auto decoded = decode_response(expected, reply);
    CHECK(decoded.status == ResponseStatus::Ok && decoded.size == 4);
    const std::array<std::uint8_t, 4> expectedData{0xff, 0x9c, 0x80, 0x00};
    CHECK(std::equal(expectedData.begin(), expectedData.end(), decoded.data));
    CHECK(calls == 1);
    CHECK(!encode_server_reply(request, 17, 3, read_server_registers, nullptr, reply));
    CHECK(reply.size == 0);

    CHECK(encode_server_reply(request, 17, 2, read_server_registers, &calls, reply));
    decoded = decode_response(expected, reply);
    CHECK(decoded.status == ResponseStatus::Exception && decoded.exception == 2);

    const Request holding{17, Function::ReadHoldingRegisters, 1, 2};
    CHECK(encode_request(holding, request));
    CHECK(encode_server_reply(request, 17, 3, read_server_registers, &calls, reply));
    decoded = decode_response(holding, reply);
    CHECK(decoded.status == ResponseStatus::Exception && decoded.exception == 1);

    for (auto invalid :
         {frame({17, 4, 0, 1, 0, 0}), frame({17, 4, 0, 1, 0, 126}), frame({17, 4, 0, 1})}) {
        append_crc(invalid);
        CHECK(encode_server_reply(invalid, 17, 3, read_server_registers, &calls, reply));
        decoded = decode_response(expected, reply);
        CHECK(decoded.status == ResponseStatus::Exception && decoded.exception == 3);
    }

    auto corrupt = frame({17, 4, 0, 1, 0, 2});
    append_crc(corrupt);
    corrupt.bytes[corrupt.size - 1] ^= 1;
    auto broadcast = frame({0, 4, 0, 1, 0, 2});
    append_crc(broadcast);
    auto foreign = frame({18, 4, 0, 1, 0, 2});
    append_crc(foreign);
    auto exception = frame({17, 0x84, 3});
    append_crc(exception);
    for (const auto& discarded : {corrupt, broadcast, foreign, exception}) {
        CHECK(!encode_server_reply(discarded, 17, 3, read_server_registers, &calls, reply));
        CHECK(reply.size == 0);
    }
    CHECK(calls == 1);
}

/** @brief Check server handling of Modbus coil reads and writes. */
void server_coils()
{
    struct Outputs {
        unsigned writes = 0;
        std::uint8_t result = 0;
        std::uint8_t states = 0b010;
    } outputs;

    const ServerCoils coils{
        3,
        [](std::uint16_t first, std::uint8_t* bits, std::size_t count, void* context) {
            const auto& outputs = *static_cast<const Outputs*>(context);
            *bits = static_cast<std::uint8_t>((outputs.states >> first) & ((1U << count) - 1));
            return outputs.result;
        },
        [](std::uint16_t offset, bool value, void* context) {
            auto& outputs = *static_cast<Outputs*>(context);
            ++outputs.writes;
            if (!outputs.result) {
                if (value)
                    outputs.states |= 1U << offset;
                else
                    outputs.states &= ~(1U << offset);
            }
            return outputs.result;
        }};
    const std::uint8_t on[]{0xff, 0};
    const std::uint8_t off[]{0, 0};
    const Request read{17, Function::ReadCoils, 0, 3};
    const Request set{17, Function::WriteSingleCoil, 0, 1, on, 2};
    const Request clear{17, Function::WriteSingleCoil, 1, 1, off, 2};
    Frame request;
    Frame reply;
    const auto serve = [&](const Request& expected) {
        CHECK(encode_request(expected, request));
        CHECK(encode_server_reply(request, 17, 3, read_server_registers, &outputs, reply, coils));
        return decode_response(expected, reply);
    };
    auto answer = serve(read);
    CHECK(answer.status == ResponseStatus::Ok && answer.size == 1 && *answer.data == 0b010);
    CHECK(serve(set).status == ResponseStatus::Ok && outputs.writes == 1);
    CHECK(request.size == reply.size
          && std::equal(
              request.bytes.data(), request.bytes.data() + request.size, reply.bytes.data()));
    CHECK(serve(clear).status == ResponseStatus::Ok && outputs.writes == 2);
    CHECK(*serve(read).data == 0b001);
    CHECK(serve({17, Function::WriteSingleCoil, 3, 1, on, 2}).exception == 2);
    CHECK(serve({17, Function::ReadCoils, 0, 4}).exception == 2);

    auto badValue = frame({17, 5, 0, 1, 0xff, 1});
    append_crc(badValue);
    CHECK(encode_server_reply(badValue, 17, 3, read_server_registers, &outputs, reply, coils));
    CHECK(decode_response(set, reply).exception == 3 && outputs.writes == 2);
    auto broadcast = frame({0, 5, 0, 1, 0xff, 0});
    append_crc(broadcast);
    CHECK(!encode_server_reply(broadcast, 17, 3, read_server_registers, &outputs, reply, coils));
    outputs.result = 6;
    CHECK(serve(set).exception == 6);
    CHECK(serve(read).exception == 6);
    outputs.result = kCancelServerReply;
    CHECK(encode_request(set, request));
    CHECK(!encode_server_reply(request, 17, 3, read_server_registers, &outputs, reply, coils));
    CHECK(reply.size == 0 && outputs.writes == 4 && outputs.states == 0b001);
}
}  // namespace

/**
 * @brief Run the selected RTU encoding or reply validation case.
 * @param argc Number of command-line arguments.
 * @param argv Program name and selected test case.
 * @return Zero when all selected checks pass.
 */
int main(int argc, char** argv)
{
    try {
        CHECK(argc == 2);
        const std::string_view name = argv[1];
        if (name == "crc")
            crc();
        else if (name == "operations")
            operations();
        else if (name == "replies")
            replies();
        else if (name == "malformed")
            malformed();
        else if (name == "limits")
            limits();
        else if (name == "server")
            server();
        else if (name == "server-coils")
            server_coils();
        else
            throw std::runtime_error("Unknown test: " + std::string(name));
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
