/**
 * @file oled_boot_frame.cpp
 * @brief Draw the product name, foundation name and IPv4 address in SSD1306 page order.
 */
#include "system/oled_boot_frame.h"

namespace fcplcn::oled_boot {
namespace {
constexpr std::size_t kGlyphHeight = 7;
constexpr std::string_view kFoundationName = "Denisov Foundation Ltd.";

struct Glyph {
    char character;
    std::size_t width;
    std::array<std::uint8_t, kGlyphHeight> rows;
};

// Draw with proportional widths so the complete foundation name fits on one line.
// The most significant bit within each glyph width is its leftmost pixel.
constexpr Glyph kSpace{' ', 2, {}};
constexpr Glyph kGlyphs[] = {
    {'F', 5, {0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000}},
    {'C', 5, {0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110}},
    {'P', 5, {0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000}},
    {'L', 5, {0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111}},
    {'D', 5, {0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110}},
    {'e', 4, {0b0000, 0b0000, 0b0110, 0b1001, 0b1111, 0b1000, 0b0111}},
    {'n', 4, {0b0000, 0b0000, 0b1010, 0b1101, 0b1001, 0b1001, 0b1001}},
    {'i', 3, {0b010, 0b000, 0b110, 0b010, 0b010, 0b010, 0b111}},
    {'s', 4, {0b0000, 0b0000, 0b0111, 0b1000, 0b0110, 0b0001, 0b1110}},
    {'o', 4, {0b0000, 0b0000, 0b0110, 0b1001, 0b1001, 0b1001, 0b0110}},
    {'v', 5, {0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100}},
    {'u', 4, {0b0000, 0b0000, 0b1001, 0b1001, 0b1001, 0b1011, 0b0101}},
    {'d', 4, {0b0001, 0b0001, 0b0101, 0b1011, 0b1001, 0b1001, 0b0111}},
    {'a', 4, {0b0000, 0b0000, 0b0110, 0b0001, 0b0111, 0b1001, 0b0111}},
    {'t', 3, {0b000, 0b010, 0b111, 0b010, 0b010, 0b010, 0b011}},
    {'.', 1, {0, 0, 0, 0, 0, 0, 1}},
    {'0', 4, {0b0110, 0b1001, 0b1001, 0b1001, 0b1001, 0b1001, 0b0110}},
    {'1', 3, {0b010, 0b110, 0b010, 0b010, 0b010, 0b010, 0b111}},
    {'2', 4, {0b0110, 0b1001, 0b0001, 0b0010, 0b0100, 0b1000, 0b1111}},
    {'3', 4, {0b1110, 0b0001, 0b0001, 0b0110, 0b0001, 0b0001, 0b1110}},
    {'4', 4, {0b0010, 0b0110, 0b1010, 0b1010, 0b1111, 0b0010, 0b0010}},
    {'5', 4, {0b1111, 0b1000, 0b1000, 0b1110, 0b0001, 0b0001, 0b1110}},
    {'6', 4, {0b0110, 0b1000, 0b1000, 0b1110, 0b1001, 0b1001, 0b0110}},
    {'7', 4, {0b1111, 0b0001, 0b0010, 0b0010, 0b0100, 0b0100, 0b0100}},
    {'8', 4, {0b0110, 0b1001, 0b1001, 0b0110, 0b1001, 0b1001, 0b0110}},
    {'9', 4, {0b0110, 0b1001, 0b1001, 0b0111, 0b0001, 0b0001, 0b0110}},
};

/**
 * @brief Find a character in the built-in OLED font.
 * @param[in] character Single byte from the text to render.
 * @return Borrowed immutable glyph, using a blank glyph for unsupported characters.
 */
const Glyph& glyph_for(char character)
{
    for (const auto& glyph : kGlyphs)
        if (glyph.character == character)
            return glyph;
    return kSpace;
}

/**
 * @brief Draw one glyph into an SSD1306 page-order frame.
 * @param[in,out] frame Caller-owned framebuffer whose existing pixels are preserved.
 * @param[in] glyph Borrowed font glyph.
 * @param[in] x Left edge in pixels.
 * @param[in] y Top edge in pixels.
 * @param[in] scale Positive integer pixel magnification.
 * @pre The scaled glyph fits in the framebuffer at x and y.
 */
void draw_glyph(Frame& frame, const Glyph& glyph, std::size_t x, std::size_t y, std::size_t scale)
{
    for (std::size_t row = 0; row < kGlyphHeight; ++row) {
        for (std::size_t column = 0; column < glyph.width; ++column) {
            if ((glyph.rows[row] & (1U << (glyph.width - column - 1))) == 0)
                continue;
            for (std::size_t dy = 0; dy < scale; ++dy) {
                const auto pixel_y = y + row * scale + dy;
                const auto offset = pixel_y / 8 * kWidth + x + column * scale;
                const auto bit = static_cast<std::uint8_t>(1U << (pixel_y % 8));
                for (std::size_t dx = 0; dx < scale; ++dx)
                    frame[offset + dx] |= bit;
            }
        }
    }
}

/**
 * @brief Center a single line of text if it fits across the panel.
 * @param[in,out] frame Caller-owned page-order framebuffer.
 * @param[in] text Borrowed characters to render.
 * @param[in] y Top edge in pixels.
 * @param[in] scale Positive integer pixel magnification.
 * @pre The scaled line fits vertically in the framebuffer.
 */
void draw_line(Frame& frame, std::string_view text, std::size_t y, std::size_t scale)
{
    std::size_t width = 0;
    for (const char character : text) {
        width += glyph_for(character).width + (width ? 1 : 0);
        if (width > kWidth / scale)
            return;
    }
    auto x = (kWidth - width * scale) / 2;
    for (const char character : text) {
        const auto& glyph = glyph_for(character);
        draw_glyph(frame, glyph, x, y, scale);
        x += (glyph.width + 1) * scale;
    }
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Clear and render the product, foundation and IP lines for a supported OLED height.
 * @param[out] frame Caller-owned page-order framebuffer.
 * @param[in] productName Borrowed product name.
 * @param[in] ip Borrowed IPv4 address text, which may be empty.
 * @param[in] height Panel height in pixels. Supported layouts are 32 and 64 pixels.
 * @endcond
 */
void render(Frame& frame, std::string_view productName, std::string_view ip, std::size_t height)
{
    frame.fill(0);
    if (height == kHeight) {
        draw_line(frame, productName, 6, 3);
        draw_line(frame, kFoundationName, 33, 1);
        draw_line(frame, ip, 49, 1);
    } else if (height == 32) {
        draw_line(frame, productName, 1, 2);
        draw_line(frame, kFoundationName, 16, 1);
        draw_line(frame, ip, 24, 1);
    }
}
}  // namespace fcplcn::oled_boot
