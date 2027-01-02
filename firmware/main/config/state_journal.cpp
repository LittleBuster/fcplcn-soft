/**
 * @file state_journal.cpp
 * @brief Bounded two-slot state transactions with configuration keys and CRC validation.
 */
#include "config/state_journal.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <mutex>

#include "hardware/state_memory.h"
#include "platform/checksum.h"

namespace {
constexpr std::size_t kMaxSlotBytes = kStateJournalReservedBytes / 2;
constexpr std::size_t kHeaderBytes = 40;
constexpr std::size_t kChecksumBytes = 4;
constexpr std::size_t kExtensionFlagsBytes = 2;
// Preserve the original record format across the supported slot layouts.
constexpr std::array<std::uint8_t, 8> kMagic{{'F', 'C', 'F', 'R', 'A', 'M', '0', '1'}};
constexpr std::array<std::uint8_t, 8> kCommit{{'F', 'C', 'C', 'M', 'T', '0', '1', 0xa5}};
constexpr std::array<std::uint8_t, 8> kInvalidCommit{};
constexpr std::size_t kMaxRecordBytes =
    kHeaderBytes + kStateJournalMaxPayloadBytes + kChecksumBytes;
constexpr std::size_t kExtensionBytes = kExtensionFlagsBytes + kChecksumBytes;
constexpr std::size_t kExtensionCheckedBytes = kChecksumBytes + kExtensionFlagsBytes;

/**
 * @brief Check the journal allocation before calculating any slot addresses or touching storage.
 * @param[in] reservedBytes Total bytes allocated to the two slots.
 * @return True for the fixed standard or compact layout.
 */
constexpr bool valid_layout(std::size_t reservedBytes)
{
    return reservedBytes == kStateJournalReservedBytes
           || reservedBytes == kStateJournalCompactReservedBytes;
}

/**
 * @brief Calculate the state payload budget, leaving room for the extension and commit marker.
 * @param[in] slotBytes Physical length of one slot in a validated layout.
 * @return Maximum opaque payload size for the selected layout and record format.
 */
constexpr std::size_t max_payload_bytes(std::size_t slotBytes)
{
    return std::min(kStateJournalMaxPayloadBytes,
                    slotBytes - kCommit.size() - kHeaderBytes - kChecksumBytes - kExtensionBytes);
}

static_assert(max_payload_bytes(kMaxSlotBytes) == kStateJournalMaxPayloadBytes);
static_assert(max_payload_bytes(kStateJournalCompactReservedBytes / 2) == 70);

/** @brief Independently validated metadata and bytes from one physical state memory slot. */
struct Slot {
    bool blank = false;
    bool valid = false;
    std::uint64_t generation = 0;
    StateJournalKey key{};
    std::size_t payloadBytes = 0;
    std::array<std::uint8_t, kMaxRecordBytes> bytes{};
};

std::mutex journal_mutex;
StateJournalStatus journal_status;

/**
 * @brief Decode an unsigned little-endian field without host alignment assumptions.
 * @param[in] data Borrowed field storage containing size bytes.
 * @param[in] size Field width, bounded by eight bytes by all internal callers.
 * @return Decoded unsigned field value.
 */
std::uint64_t read_number(const std::uint8_t* data, std::size_t size)
{
    std::uint64_t value = 0;
    for (std::size_t i = 0; i < size; ++i)
        value |= static_cast<std::uint64_t>(data[i]) << (8 * i);
    return value;
}

/**
 * @brief Encode an unsigned little-endian field without depending on the native ABI.
 * @param[out] data Writable field storage containing size bytes.
 * @param[in] size Field width, bounded by eight bytes by all internal callers.
 * @param[in] value Value whose low size bytes are written.
 */
void write_number(std::uint8_t* data, std::size_t size, std::uint64_t value)
{
    for (std::size_t i = 0; i < size; ++i)
        data[i] = static_cast<std::uint8_t>(value >> (8 * i));
}

/**
 * @brief Record the outcome of a serialized journal operation.
 * @param[in] result Operation result to expose to diagnostics.
 * @param[in] generation Confirmed record generation, or zero when none was confirmed.
 * @param[in] payloadBytes Confirmed payload size, or zero when none was confirmed.
 * @return The supplied operation result.
 * @pre The caller holds journal_mutex.
 */
esp_err_t finish(esp_err_t result, std::uint64_t generation = 0, std::size_t payloadBytes = 0)
{
    journal_status.lastError = result;
    journal_status.generation = generation;
    journal_status.valid = result == ESP_OK;
    journal_status.payloadBytes = payloadBytes;
    return result;
}

/**
 * @brief Distinguish entirely erased/zeroed storage from an interrupted or unknown record.
 * @param[in] slot Physical slot index, zero or one.
 * @param[in] slotBytes Physical length of one slot in the selected layout.
 * @param[out] blank True only when every slot byte is uniformly zero or 0xff.
 * @return ESP_OK or the state memory read error.
 */
esp_err_t is_blank(unsigned slot, std::size_t slotBytes, bool& blank)
{
    std::array<std::uint8_t, kMaxSlotBytes> bytes{};
    const auto result =
        state_memory_read(static_cast<std::uint16_t>(slot * slotBytes), bytes.data(), slotBytes);
    if (result != ESP_OK)
        return result;
    const auto first = bytes.front();
    blank = (first == 0 || first == 0xff)
            && std::all_of(bytes.begin(), bytes.begin() + slotBytes, [first](auto byte) {
                   return byte == first;
               });
    return ESP_OK;
}

/**
 * @brief Read and validate one independently committed record without exposing partial data.
 * @param[in] slot Physical slot index, zero or one.
 * @param[in] slotBytes Physical length of one slot in the selected layout.
 * @param[out] parsed Metadata and complete body; invalid bodies remain marked invalid.
 * @return ESP_OK after classification, or a state memory transport error.
 */
esp_err_t read_slot(unsigned slot, std::size_t slotBytes, Slot& parsed)
{
    parsed = Slot{};
    const auto base = static_cast<std::uint16_t>(slot * slotBytes);
    auto result = state_memory_read(base, parsed.bytes.data(), kHeaderBytes);
    if (result != ESP_OK)
        return result;
    if (!std::equal(kMagic.begin(), kMagic.end(), parsed.bytes.begin()))
        return is_blank(slot, slotBytes, parsed.blank);
    std::array<std::uint8_t, kCommit.size()> marker{};
    const auto commitAddress = static_cast<std::uint16_t>(base + slotBytes - kCommit.size());
    result = state_memory_read(commitAddress, marker.data(), marker.size());
    if (result != ESP_OK)
        return result;
    if (marker != kCommit)
        return ESP_OK;
    parsed.generation = read_number(parsed.bytes.data() + 8, 8);
    std::copy_n(parsed.bytes.begin() + 16, parsed.key.size(), parsed.key.begin());
    parsed.payloadBytes = static_cast<std::size_t>(read_number(parsed.bytes.data() + 32, 2));
    if (parsed.generation == 0 || parsed.payloadBytes == 0
        || parsed.payloadBytes > max_payload_bytes(slotBytes)
        || !std::all_of(
            parsed.bytes.begin() + 34, parsed.bytes.begin() + kHeaderBytes, [](auto byte) {
                return byte == 0;
            }))
        return ESP_OK;
    result = state_memory_read(base + kHeaderBytes,
                               parsed.bytes.data() + kHeaderBytes,
                               parsed.payloadBytes + kChecksumBytes);
    if (result != ESP_OK)
        return result;
    const auto checked = kHeaderBytes + parsed.payloadBytes;
    parsed.valid = read_number(parsed.bytes.data() + checked, kChecksumBytes)
                   == fcplcn::util::crc32(parsed.bytes.data(), checked);
    return ESP_OK;
}

/**
 * @brief Read both slots before selecting an authoritative record or a write target.
 * @param[in] slotBytes Physical length of one slot in the selected layout.
 * @param[out] slots Independent slot classifications and validated bytes.
 * @return ESP_OK or the first state memory transport error; uncertain media is never overwritten.
 */
esp_err_t read_slots(std::size_t slotBytes, std::array<Slot, 2>& slots)
{
    for (unsigned i = 0; i < slots.size(); ++i) {
        const auto result = read_slot(i, slotBytes, slots[i]);
        if (result != ESP_OK)
            return result;
    }
    return ESP_OK;
}

/**
 * @brief Select the newest valid record, optionally restricted to a configuration identity.
 * @param[in] slots Fully classified physical slots.
 * @param[in] key Optional requested key; nullptr accepts records belonging to any configuration.
 * @return Matching physical slot index, or -1 when no valid record matches.
 */
int newest(const std::array<Slot, 2>& slots, const StateJournalKey* key = nullptr)
{
    int selected = -1;
    for (unsigned i = 0; i < slots.size(); ++i)
        if (slots[i].valid && (key == nullptr || slots[i].key == *key)
            && (selected < 0 || slots[i].generation > slots[selected].generation))
            selected = static_cast<int>(i);
    return selected;
}

/**
 * @brief Invalidate an uncertain candidate after commit/writeback failure when the bus permits.
 * @param[in] commitAddress Candidate slot's physical commit-marker address.
 * @note The previous authoritative slot is never touched. A failing bus can make rollback
 * uncertain, so the public save result still reports the original error.
 */
void abandon(std::uint16_t commitAddress)
{
    (void)state_memory_write(commitAddress, kInvalidCommit.data(), kInvalidCommit.size());
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Load the newest CRC-checked committed snapshot for one configuration key.
 * @param[in] key Configuration identity requested by the caller.
 * @param[out] payload Replaced only after complete matching-record verification.
 * @param[out] extension Optional auxiliary flags, zero for a legacy record or damaged extension.
 * @note A transport error reading the extension leaves both output arguments unchanged.
 * @param[in] reservedBytes Total journal allocation, selecting standard or compact slots.
 * @return ESP_OK, NOT_FOUND, INVALID_RESPONSE, INVALID_ARG or a state memory read error.
 * @endcond
 */
esp_err_t state_journal_load(const StateJournalKey& key,
                             StateJournalPayload& payload,
                             std::uint16_t* extension,
                             std::size_t reservedBytes)
{
    std::lock_guard<std::mutex> lock(journal_mutex);
    if (!valid_layout(reservedBytes))
        return finish(ESP_ERR_INVALID_ARG);
    const auto slotBytes = reservedBytes / 2;
    std::array<Slot, 2> slots;
    const auto result = read_slots(slotBytes, slots);
    if (result != ESP_OK)
        return finish(result);
    const auto selected = newest(slots, &key);
    if (selected < 0) {
        for (const auto& slot : slots)
            if (!slot.valid && !slot.blank)
                return finish(ESP_ERR_INVALID_RESPONSE);
        return finish(ESP_ERR_NOT_FOUND);
    }
    const auto& record = slots[selected];
    if (extension != nullptr) {
        std::array<std::uint8_t, kChecksumBytes + kExtensionBytes> suffix{};
        const auto crcOffset = kHeaderBytes + record.payloadBytes;
        std::copy_n(record.bytes.begin() + crcOffset, kChecksumBytes, suffix.begin());
        const auto extensionAddress =
            static_cast<std::uint16_t>(selected * slotBytes + crcOffset + kChecksumBytes);
        const auto found =
            state_memory_read(extensionAddress, suffix.data() + kChecksumBytes, kExtensionBytes);
        // A failed transfer cannot establish that the guard mask was absent.
        // Keep the entire snapshot unpublished so the caller can retry the same record.
        if (found != ESP_OK)
            return finish(found);
        const bool verified = read_number(suffix.data() + kExtensionCheckedBytes, kChecksumBytes)
                              == fcplcn::util::crc32(suffix.data(), kExtensionCheckedBytes);
        *extension = verified ? static_cast<std::uint16_t>(read_number(
                                    suffix.data() + kChecksumBytes, kExtensionFlagsBytes))
                              : 0;
    }
    payload.assign(record.bytes.begin() + kHeaderBytes,
                   record.bytes.begin() + kHeaderBytes + record.payloadBytes);
    return finish(ESP_OK, record.generation, record.payloadBytes);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Stage, verify and commit one bounded state memory snapshot while preserving the protected
 * slot.
 * @param[in] key Configuration identity owning the replacement.
 * @param[in] payload Validated nonempty controller-state bytes, up to the public maximum.
 * @param[in] protectedKey Optional durable configuration identity whose newest slot survives.
 * @param[in] extension Optional auxiliary flags bound to the same verified committed record.
 * @param[in] reservedBytes Total journal allocation, selecting standard or compact slots.
 * @return ESP_OK after readback, or an argument, generation-exhaustion or state memory transaction
 * error.
 * @endcond
 */
esp_err_t state_journal_save(const StateJournalKey& key,
                             const StateJournalPayload& payload,
                             const StateJournalKey* protectedKey,
                             std::uint16_t extension,
                             std::size_t reservedBytes)
{
    std::lock_guard<std::mutex> lock(journal_mutex);
    if (!valid_layout(reservedBytes))
        return finish(ESP_ERR_INVALID_ARG);
    const auto slotBytes = reservedBytes / 2;
    if (payload.empty() || payload.size() > max_payload_bytes(slotBytes))
        return finish(ESP_ERR_INVALID_SIZE);
    std::array<Slot, 2> slots;
    auto result = read_slots(slotBytes, slots);
    if (result != ESP_OK)
        return finish(result);
    const auto latest = newest(slots);
    if (latest >= 0 && slots[latest].generation == std::numeric_limits<std::uint64_t>::max())
        return finish(ESP_ERR_INVALID_STATE);
    const auto generation = latest < 0 ? 1 : slots[latest].generation + 1;
    auto preserve = protectedKey == nullptr ? -1 : newest(slots, protectedKey);
    if (preserve < 0)
        preserve = newest(slots, &key);
    if (preserve < 0)
        preserve = latest;
    const unsigned target = preserve < 0 ? 0 : 1U - static_cast<unsigned>(preserve);
    const auto base = static_cast<std::uint16_t>(target * slotBytes);
    const auto commitAddress = static_cast<std::uint16_t>(base + slotBytes - kCommit.size());
    std::array<std::uint8_t, kMaxRecordBytes + kExtensionBytes> bytes{};
    std::copy(kMagic.begin(), kMagic.end(), bytes.begin());
    write_number(bytes.data() + 8, 8, generation);
    std::copy(key.begin(), key.end(), bytes.begin() + 16);
    write_number(bytes.data() + 32, 2, payload.size());
    std::copy(payload.begin(), payload.end(), bytes.begin() + kHeaderBytes);
    const auto checked = kHeaderBytes + payload.size();
    write_number(
        bytes.data() + checked, kChecksumBytes, fcplcn::util::crc32(bytes.data(), checked));
    auto record_bytes = checked + kChecksumBytes;
    if (extension != 0) {
        // Bind the extension to the main CRC (including the generation) without changing the
        // legacy length or CRC. An older writer can reuse this slot without restoring old flags.
        write_number(bytes.data() + record_bytes, kExtensionFlagsBytes, extension);
        write_number(bytes.data() + record_bytes + kExtensionFlagsBytes,
                     kChecksumBytes,
                     fcplcn::util::crc32(bytes.data() + checked, kExtensionCheckedBytes));
        record_bytes += kExtensionBytes;
    }
    result = state_memory_write(commitAddress, kInvalidCommit.data(), kInvalidCommit.size());
    if (result != ESP_OK)
        return finish(result);
    result = state_memory_write(base, bytes.data(), record_bytes);
    if (result != ESP_OK)
        return finish(result);
    std::array<std::uint8_t, kMaxRecordBytes + kExtensionBytes> verified{};
    result = state_memory_read(base, verified.data(), record_bytes);
    if (result != ESP_OK)
        return finish(result);
    if (!std::equal(bytes.begin(), bytes.begin() + record_bytes, verified.begin()))
        return finish(ESP_ERR_INVALID_RESPONSE);
    result = state_memory_write(commitAddress, kCommit.data(), kCommit.size());
    if (result != ESP_OK) {
        abandon(commitAddress);
        return finish(result);
    }
    std::array<std::uint8_t, kCommit.size()> marker{};
    result = state_memory_read(commitAddress, marker.data(), marker.size());
    if (result != ESP_OK || marker != kCommit) {
        abandon(commitAddress);
        return finish(result == ESP_OK ? ESP_ERR_INVALID_RESPONSE : result);
    }
    return finish(ESP_OK, generation, payload.size());
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Copy cached journal diagnostics without touching the shared I2C bus.
 * @return Last error, confirmed generation, validity and payload size, copied under the lock.
 * @endcond
 */
StateJournalStatus state_journal_status()
{
    std::lock_guard<std::mutex> lock(journal_mutex);
    return journal_status;
}
