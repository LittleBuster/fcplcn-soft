/**
 * @file lcd_dashboard_frame.cpp
 * @brief Paint the local two-sensor dashboard and its touch targets.
 */
#include "system/lcd_dashboard_frame.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdio>
#include <cstdlib>

namespace fcplcn::lcd_dashboard {
namespace {
using Color = std::uint16_t;
using Glyph = std::array<std::uint8_t, 8>;

struct Rect {
    int x;
    int y;
    int width;
    int height;
};

/**
 * @brief Pack red, green and blue components for this RGB565 panel.
 * @param[in] r Red, from 0 to 255.
 * @param[in] g Green, from 0 to 255.
 * @param[in] b Blue, from 0 to 255.
 * @return The packed pixel.
 */
constexpr Color rgb(unsigned r, unsigned g, unsigned b)
{
    return static_cast<Color>(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3));
}

constexpr Color kBackground = rgb(16, 23, 34);
constexpr Color kRoomSurface = rgb(27, 44, 54);
constexpr Color kRoomBorder = rgb(51, 86, 102);
constexpr Color kFloorSurface = rgb(35, 40, 52);
constexpr Color kFloorBorder = rgb(72, 81, 103);
constexpr Color kNeutralSurface = rgb(24, 35, 50);
constexpr Color kNeutralBorder = rgb(53, 73, 99);
constexpr Color kText = rgb(230, 238, 250);
constexpr Color kMuted = rgb(163, 183, 205);
constexpr Color kBlue = rgb(152, 194, 248);
constexpr Color kAmber = rgb(250, 209, 137);
constexpr Color kCyan = rgb(125, 213, 230);
constexpr Color kGreen = rgb(90, 229, 153);
constexpr Color kCoral = rgb(243, 163, 165);
constexpr Rect kRoomCard{16, 91, 448, 164};
constexpr Rect kFloorCard{16, 269, 448, 164};
constexpr Rect kSingleCard{16, 91, 448, 342};
constexpr Rect kBack{16, 14, 146, 50};
constexpr Rect kDetailCard{16, 100, 448, 325};
constexpr Rect kScreen{0, 0, kWidth, kHeight};

#include "lcd_dashboard_glyphs.inc"

constexpr Glyph kReplacement{31, 17, 21, 17, 21, 17, 31};

/**
 * @brief Resolve a Unicode character to the built-in Latin or Cyrillic font.
 * @param[in] character A decoded Unicode scalar.
 * @return Its eight bitmap rows, with a replacement mark for unsupported scripts.
 */
Glyph glyph(char32_t character)
{
    if (character >= U'A' && character <= U'Z')
        return kLatinUpper[character - U'A'];
    if (character >= U'a' && character <= U'z')
        return kLatinLower[character - U'a'];
    if (character >= U'0' && character <= U'9')
        return kDigits[character - U'0'];
    if (character >= U'А' && character <= U'Я')
        return kCyrillicUpper[character - U'А'];
    if (character >= U'а' && character <= U'я')
        return kCyrillicLower[character - U'а'];
    switch (character) {
        case U'Ё':
            return {10, 0, 31, 16, 30, 16, 31};
        case U'ё':
            return {10, 0, 14, 17, 31, 16, 15};
        case U' ':
        case U'\u00a0':
            return {};
        case U'.':
            return {0, 0, 0, 0, 0, 0, 4};
        case U',':
            return {0, 0, 0, 0, 0, 4, 4, 8};
        case U'…':
            return {0, 0, 0, 0, 0, 0, 21};
        case U':':
            return {0, 0, 4, 0, 0, 4};
        case U'-':
        case U'−':
            return {0, 0, 0, 14};
        case U'–':
        case U'—':
            return {0, 0, 0, 31};
        case U'+':
            return {0, 0, 4, 14, 4};
        case U'%':
            return {24, 25, 2, 4, 8, 19, 3};
        case U'°':
            return {14, 10, 14};
        case U'/':
            return {1, 1, 2, 4, 8, 16, 16};
        case U'\\':
            return {16, 16, 8, 4, 2, 1, 1};
        case U'_':
            return {0, 0, 0, 0, 0, 0, 31};
        case U'(':
            return {2, 4, 8, 8, 8, 4, 2};
        case U')':
            return {8, 4, 2, 2, 2, 4, 8};
        case U'[':
            return {14, 8, 8, 8, 8, 8, 14};
        case U']':
            return {14, 2, 2, 2, 2, 2, 14};
        case U'«':
            return {0, 0, 9, 18, 9};
        case U'»':
            return {0, 0, 18, 9, 18};
        case U'\'':
            return {4, 4, 8};
        case U'"':
            return {10, 10, 20};
        case U'!':
            return {4, 4, 4, 4, 4, 0, 4};
        case U'?':
            return {14, 17, 1, 2, 4, 0, 4};
        case U'#':
            return {10, 10, 31, 10, 31, 10, 10};
        case U'№':
            return {20, 26, 22, 18, 4, 31, 0};
        default:
            return kReplacement;
    }
}

/**
 * @brief Consume the first complete UTF-8 scalar of a nonempty string.
 * @param[in,out] text Remaining bytes, shortened even for malformed input.
 * @return The scalar or U+FFFD for malformed input.
 */
char32_t pop_character(std::string_view& text)
{
    const auto first = static_cast<std::uint8_t>(text.front());
    text.remove_prefix(1);
    if (first < 0x80)
        return first;
    if (first < 0xc2 || first > 0xf4)
        return U'\ufffd';

    const auto tails = first < 0xe0 ? 1U : first < 0xf0 ? 2U : 3U;
    if (text.size() < tails)
        return U'\ufffd';
    char32_t result = first & (0x7f >> (tails + 1));
    for (unsigned i = 0; i < tails; ++i) {
        const auto next = static_cast<std::uint8_t>(text[i]);
        if ((next & 0xc0) != 0x80)
            return U'\ufffd';
        result = (result << 6) | (next & 0x3f);
    }
    text.remove_prefix(tails);
    if ((tails == 2 && result < 0x800) || (tails == 3 && result < 0x10000)
        || (result >= 0xd800 && result <= 0xdfff) || result > 0x10ffff)
        return U'\ufffd';
    return result;
}

/**
 * @brief Count characters in display cells, including unsupported scalars.
 * @param[in] text UTF-8 text to measure.
 * @return Number of glyph cells occupied by the string.
 */
std::size_t cell_count(std::string_view text)
{
    std::size_t count = 0;
    while (!text.empty()) {
        pop_character(text);
        ++count;
    }
    return count;
}

/**
 * @brief Fill a clipped rectangle.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] rect Bounds including left/top and excluding right/bottom.
 * @param[in] color Fill color.
 */
void fill(std::uint16_t* pixels, Rect rect, Color color)
{
    const auto left = std::clamp(rect.x, 0, kWidth);
    const auto right = std::clamp(rect.x + rect.width, 0, kWidth);
    const auto top = std::clamp(rect.y, 0, kHeight);
    const auto bottom = std::clamp(rect.y + rect.height, 0, kHeight);
    for (auto y = top; y < bottom; ++y)
        std::fill(pixels + y * kWidth + left, pixels + y * kWidth + right, color);
}

/**
 * @brief Fill a rounded rectangle with circular corners.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] rect Rectangle.
 * @param[in] radius Radius fitting within both sides of the rectangle.
 * @param[in] color Fill color.
 */
void rounded(std::uint16_t* pixels, Rect rect, int radius, Color color)
{
    fill(pixels, {rect.x, rect.y + radius, rect.width, rect.height - 2 * radius}, color);
    for (auto row = 0; row < radius; ++row) {
        const auto dy = radius - row - 1;
        auto dx = radius;
        while (dx * dx + dy * dy > radius * radius)
            --dx;
        const auto edge = radius - dx;
        const auto width = rect.width - 2 * edge;
        fill(pixels, {rect.x + edge, rect.y + row, width, 1}, color);
        fill(pixels, {rect.x + edge, rect.y + rect.height - row - 1, width, 1}, color);
    }
}

/**
 * @brief Fill an outlined surface with a one-pixel border.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] rect Outer rectangle.
 * @param[in] radius Outer corner radius.
 * @param[in] background Inner color.
 * @param[in] border Line color.
 */
void card(std::uint16_t* pixels, Rect rect, int radius, Color background, Color border)
{
    rounded(pixels, rect, radius, border);
    rounded(
        pixels, {rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2}, radius - 1, background);
}

/**
 * @brief Fill a dot with an integer pixel radius.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] cx Center x.
 * @param[in] cy Center y.
 * @param[in] radius Dot radius.
 * @param[in] color Fill color.
 */
void dot(std::uint16_t* pixels, int cx, int cy, int radius, Color color)
{
    for (int dy = -radius; dy <= radius; ++dy) {
        int dx = radius;
        while (dx * dx + dy * dy > radius * radius)
            --dx;
        fill(pixels, {cx - dx, cy + dy, 2 * dx + 1, 1}, color);
    }
}

/**
 * @brief Draw a short straight stroke with round ends.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x1 Start x.
 * @param[in] y1 Start y.
 * @param[in] x2 End x.
 * @param[in] y2 End y.
 * @param[in] color Stroke color.
 */
void stroke(std::uint16_t* pixels, int x1, int y1, int x2, int y2, Color color)
{
    const auto dx = x2 - x1;
    const auto dy = y2 - y1;
    const auto length = std::max(std::abs(dx), std::abs(dy));
    if (length == 0) {
        dot(pixels, x1, y1, 1, color);
        return;
    }
    for (auto step = 0; step <= length; ++step)
        dot(pixels, x1 + step * dx / length, y1 + step * dy / length, 1, color);
}

/**
 * @brief Blit one scaled bitmap glyph.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Glyph left.
 * @param[in] y Glyph top.
 * @param[in] bitmap Eight rows of five column bits each.
 * @param[in] scale Pixels per column or row.
 * @param[in] color Text color.
 */
void blit(std::uint16_t* pixels, int x, int y, const Glyph& bitmap, int scale, Color color)
{
    for (std::size_t row = 0; row < bitmap.size(); ++row) {
        for (auto column = 0; column < 5; ++column) {
            if ((bitmap[row] & (16 >> column)) != 0)
                fill(pixels,
                     {x + column * scale, y + static_cast<int>(row) * scale, scale, scale},
                     color);
        }
    }
}

/**
 * @brief Draw one UTF-8 line within a fixed horizontal budget.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Line left.
 * @param[in] y Line top.
 * @param[in] string UTF-8 text.
 * @param[in] scale Pixels per font bit.
 * @param[in] color Text color.
 * @param[in] max_width Horizontal limit in pixels. Overflow ends with an ellipsis.
 * @return X coordinate immediately following the rendered cells.
 */
int text(std::uint16_t* pixels,
         int x,
         int y,
         std::string_view string,
         int scale,
         Color color,
         int max_width)
{
    const auto pitch = 6 * scale;
    const auto cells = max_width / pitch;
    for (auto i = 0; i < cells && !string.empty(); ++i, x += pitch) {
        auto character = pop_character(string);
        if (i == cells - 1 && !string.empty())
            character = U'…';
        blit(pixels, x, y, glyph(character), scale, color);
    }
    return x;
}

/**
 * @brief Split a sensor name at a word boundary or after the maximum cells.
 * @param[in] name UTF-8 text.
 * @param[in] max_cells Number of glyph cells on the first line.
 * @return Byte offset past the first line.
 */
std::size_t name_break(std::string_view name, int max_cells)
{
    const auto size = name.size();
    std::size_t space = 0;
    for (auto i = 0; i < max_cells && !name.empty(); ++i) {
        const auto position = size - name.size();
        if (pop_character(name) == U' ')
            space = position;
    }
    return space > 0 && !name.empty() ? space : size - name.size();
}

/**
 * @brief Draw a directional chevron for a touch target.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Tip x coordinate.
 * @param[in] y Tip y coordinate.
 * @param[in] left True for a left arrow.
 * @param[in] color Stroke color.
 */
void chevron(std::uint16_t* pixels, int x, int y, bool left, Color color)
{
    const auto tail = left ? x + 7 : x - 7;
    stroke(pixels, tail, y - 7, x, y, color);
    stroke(pixels, x, y, tail, y + 7, color);
}

/**
 * @brief Draw a line icon identifying the room or floor sensor.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Left of the 34-pixel icon tile.
 * @param[in] y Top of the 34-pixel icon tile.
 * @param[in] room True for the thermometer. False for heating coils.
 */
void sensor_icon(std::uint16_t* pixels, int x, int y, bool room)
{
    const auto accent = room ? kCyan : kAmber;
    rounded(pixels, {x, y, 34, 34}, 10, room ? rgb(32, 63, 76) : rgb(59, 52, 48));
    if (room) {
        const auto inside = rgb(32, 63, 76);
        rounded(pixels, {x + 12, y + 5, 9, 19}, 4, accent);
        rounded(pixels, {x + 14, y + 7, 5, 17}, 2, inside);
        dot(pixels, x + 16, y + 23, 6, accent);
        dot(pixels, x + 16, y + 23, 4, inside);
        stroke(pixels, x + 16, y + 15, x + 16, y + 23, accent);
        return;
    }
    stroke(pixels, x + 7, y + 26, x + 27, y + 26, accent);
    for (auto i = 0; i < 3; ++i) {
        const auto coil = x + 10 + 7 * i;
        stroke(pixels, coil - 1, y + 21, coil + 1, y + 17, accent);
        stroke(pixels, coil + 1, y + 17, coil - 1, y + 13, accent);
        stroke(pixels, coil - 1, y + 13, coil + 1, y + 9, accent);
    }
}

/**
 * @brief Display feedback for the recorded freshness or failure state.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Left of the status dot.
 * @param[in] y Top of the status line.
 * @param[in] status State resolved by the local controller.
 */
void status_line(std::uint16_t* pixels, int x, int y, Status status)
{
    std::string_view label;
    auto color = kMuted;
    switch (status) {
        case Status::Unassigned:
            label = "Выберите датчик в веб-панели";
            break;
        case Status::Missing:
            label = "Датчик удалён";
            color = kCoral;
            break;
        case Status::Unavailable:
            label = "Нет показаний";
            color = kAmber;
            break;
        case Status::Stale:
            label = "Показания устарели";
            color = kAmber;
            break;
        case Status::Fresh:
            label = "Свежее показание";
            color = kGreen;
            break;
        case Status::Incompatible:
            label = "Нужен датчик температуры";
            color = kCoral;
            break;
        case Status::Disabled:
            label = "Метео выключено";
            break;
    }
    dot(pixels, x + 4, y + 8, 4, color);
    text(pixels, x + 17, y, label, 2, status == Status::Fresh ? kMuted : color, 375);
}

/**
 * @brief Draw a tenths-resolution reading in Russian notation.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] x Reading left, including the sign.
 * @param[in] y Reading top.
 * @param[in] reading Signed integer tenths or empty for a dash.
 * @param[in] units Short unit suffix.
 * @param[in] scale Pixels per font bit for the number.
 * @param[in] color Reading color.
 * @param[in] width Available width including units.
 */
void metric(std::uint16_t* pixels,
            int x,
            int y,
            std::optional<int> reading,
            std::string_view units,
            int scale,
            Color color,
            int width)
{
    if (!reading) {
        text(pixels, x, y, "—", scale, kMuted, width);
        return;
    }

    char buffer[20];
    const auto value = static_cast<std::int64_t>(*reading);
    const auto magnitude = value < 0 ? -value : value;
    std::snprintf(buffer,
                  sizeof(buffer),
                  "%s%lld,%lld",
                  value < 0 ? "−" : "",
                  static_cast<long long>(magnitude / 10),
                  static_cast<long long>(magnitude % 10));
    const auto unit_scale = scale <= 5 ? 2 : 3;
    const auto unit_width = static_cast<int>(cell_count(units)) * 6 * unit_scale;
    const auto number_width = width - unit_width - 8;
    const auto measured_scale = number_width / (6 * static_cast<int>(cell_count(buffer)));
    const auto fitting_scale = std::min(scale, std::max(2, measured_scale));
    const auto right = text(pixels, x, y, buffer, fitting_scale, color, number_width);
    text(pixels,
         right + 8,
         y + 7 * (fitting_scale - unit_scale),
         units,
         unit_scale,
         color,
         unit_width);
}

/**
 * @brief Get the human-facing name of a dashboard slot.
 * @param[in] room True for the room slot. False for the floor slot.
 * @return Immutable Russian label.
 */
std::string_view slot_title(bool room)
{
    return room ? "Помещение" : "Тёплый пол";
}

/**
 * @brief Derive the home card bounds from the current assignments.
 * @param[in] frame Current sensor slots.
 * @param[in] room True for the room slot. False for the floor slot.
 * @return Visible card rectangle, or an empty rectangle for an unassigned slot.
 */
Rect home_target(const Frame& frame, bool room)
{
    const auto& tile = room ? frame.room : frame.floor;
    if (tile.status == Status::Unassigned)
        return {};
    const auto& other = room ? frame.floor : frame.room;
    if (other.status == Status::Unassigned)
        return kSingleCard;
    return room ? kRoomCard : kFloorCard;
}

/**
 * @brief Draw a sensor name, live readings and status on a tappable home card.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] tile Slot readings.
 * @param[in] room True for the room slot. False for the floor slot.
 * @param[in] rect Layout and tap bounds resolved from both assignments.
 */
void home_card(std::uint16_t* pixels, const Tile& tile, bool room, Rect rect)
{
    card(pixels, rect, 20, room ? kRoomSurface : kFloorSurface, room ? kRoomBorder : kFloorBorder);
    const auto y = rect.y;
    sensor_icon(pixels, 33, y + 12, room);
    text(pixels, 80, y + 21, slot_title(room), 3, kText, 315);
    chevron(pixels, 440, y + 29, false, kMuted);
    if (!tile.name.empty())
        text(pixels, 34, y + 56, tile.name, 2, kMuted, 404);

    const auto fresh = tile.status == Status::Fresh;
    const auto humidity = room && fresh && tile.humidityTenths.has_value();
    const auto temperature = fresh ? tile.temperatureTenths : std::nullopt;
    if (rect.height == kSingleCard.height) {
        const auto label_y = y + (humidity ? 99 : 143);
        text(pixels, 34, label_y, "Температура", 2, kMuted, 404);
        metric(pixels, 33, label_y + 24, temperature, "°C", humidity ? 11 : 13, kAmber, 404);
        if (humidity) {
            fill(pixels, {34, y + 218, 412, 1}, kRoomBorder);
            text(pixels, 34, y + 229, "Влажность", 2, kMuted, 404);
            metric(pixels, 33, y + 253, tile.humidityTenths, "%", 6, kCyan, 404);
        }
        status_line(pixels, 34, y + 311, tile.status);
        return;
    }

    metric(pixels, 33, y + 79, temperature, "°C", 6, kAmber, 232);
    if (humidity) {
        fill(pixels, {270, y + 82, 1, 35}, kRoomBorder);
        metric(pixels, 290, y + 83, tile.humidityTenths, "%", 5, kCyan, 149);
    }
    status_line(pixels, 34, y + 132, tile.status);
}

/**
 * @brief Show where to assign the first sensor when neither slot is configured.
 * @param[in,out] pixels Full screen draw buffer.
 */
void setup_panel(std::uint16_t* pixels)
{
    card(pixels, kSingleCard, 20, kNeutralSurface, kNeutralBorder);
    sensor_icon(pixels, 223, 170, true);
    text(pixels, 78, 224, "Датчики не выбраны", 3, kText, 324);
    text(pixels, 102, 274, "Откройте веб-панель ПЛК", 2, kMuted, 276);
    text(pixels, 126, 302, "Система / Экран ПЛК", 2, kBlue, 228);
}

/**
 * @brief Draw the current dashboard identity and network address footer.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] ip IPv4 address, possibly empty during boot.
 */
void footer(std::uint16_t* pixels, std::string_view ip)
{
    if (!ip.empty()) {
        fill(pixels, {16, 447, 448, 1}, kNeutralBorder);
        const auto width = std::min<std::size_t>(ip.size() * 12, 432);
        text(pixels, 464 - static_cast<int>(width), 456, ip, 2, kMuted, static_cast<int>(width));
    }
}

/**
 * @brief Draw the configured slots and dashboard header.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] frame Current readings.
 * @param[in] product_name Canonical FCPLCn product name.
 */
void home(std::uint16_t* pixels, const Frame& frame, std::string_view product_name)
{
    card(pixels, {16, 16, 58, 58}, 16, kNeutralSurface, kNeutralBorder);
    stroke(pixels, 30, 43, 45, 28, kBlue);
    stroke(pixels, 45, 28, 60, 43, kBlue);
    stroke(pixels, 35, 43, 35, 60, kBlue);
    stroke(pixels, 55, 43, 55, 60, kBlue);
    stroke(pixels, 35, 60, 55, 60, kBlue);
    stroke(pixels, 42, 60, 42, 49, kBlue);
    stroke(pixels, 42, 49, 48, 49, kBlue);
    stroke(pixels, 48, 49, 48, 60, kBlue);
    text(pixels, 90, 17, product_name, 2, kMuted, 360);
    text(pixels, 88, 36, "Пульт ПЛК", 4, kText, 370);
    const auto room = home_target(frame, true);
    const auto floor = home_target(frame, false);
    if (room.width > 0)
        home_card(pixels, frame.room, true, room);
    if (floor.width > 0)
        home_card(pixels, frame.floor, false, floor);
    if (room.width == 0 && floor.width == 0)
        setup_panel(pixels);
}

/**
 * @brief Draw a focused sensor view and an explicit return target.
 * @param[in,out] pixels Full screen draw buffer.
 * @param[in] tile Slot readings.
 * @param[in] room True for the room slot. False for the floor slot.
 */
void detail(std::uint16_t* pixels, const Tile& tile, bool room)
{
    card(pixels, kBack, 12, kNeutralSurface, kNeutralBorder);
    chevron(pixels, 32, 39, true, kBlue);
    text(pixels, 50, 31, "Назад", 2, kText, 100);
    sensor_icon(pixels, 177, 22, room);
    text(pixels, 224, 29, slot_title(room), 3, kText, 228);
    card(pixels,
         kDetailCard,
         22,
         room ? kRoomSurface : kFloorSurface,
         room ? kRoomBorder : kFloorBorder);

    auto name = std::string_view(tile.name);
    const auto split = name_break(name, 22);
    if (split > 0) {
        text(pixels, 34, 121, name.substr(0, split), 3, kText, 400);
        name.remove_prefix(split);
        if (!name.empty() && name.front() == ' ')
            name.remove_prefix(1);
        text(pixels, 34, 149, name, 3, kText, 400);
    }

    const auto fresh = tile.status == Status::Fresh;
    const auto humidity = room && fresh && tile.humidityTenths.has_value();
    text(pixels, 34, 190, "Температура", 2, kMuted, 390);
    metric(pixels, 34, 211, fresh ? tile.temperatureTenths : std::nullopt, "°C", 9, kAmber, 410);
    if (humidity) {
        fill(pixels, {34, 283, 412, 1}, kRoomBorder);
        text(pixels, 34, 302, "Влажность", 2, kMuted, 390);
        metric(pixels, 34, 322, tile.humidityTenths, "%", 6, kCyan, 410);
    }
    status_line(pixels, 34, 393, tile.status);
}

/**
 * @brief Check whether the point is within a target's clipped rectangle.
 * @param[in] rect Hit rectangle.
 * @param[in] x Horizontal coordinate.
 * @param[in] y Vertical coordinate.
 * @return True for an interior point.
 */
bool contains(Rect rect, int x, int y)
{
    return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

/**
 * @brief Fall back to the home screen when the current detail assignment is cleared.
 * @param[in] frame Dashboard data and requested page.
 * @return Page drawn on the panel.
 */
Screen visible_screen(const Frame& frame)
{
    if ((frame.screen == Screen::Room && frame.room.status == Status::Unassigned)
        || (frame.screen == Screen::Floor && frame.floor.status == Status::Unassigned))
        return Screen::Home;
    return frame.screen;
}
}  // namespace

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Render a complete dashboard frame into the caller's draw buffer.
 * @param[out] pixels Buffer of kWidth × kHeight RGB565 pixels.
 * @param[in] frame Current page and the two independent snapshots.
 * @param[in] productName Canonical product name.
 * @endcond
 */
void render(std::uint16_t* pixels, const Frame& frame, std::string_view productName)
{
    fill(pixels, kScreen, kBackground);
    const auto screen = visible_screen(frame);
    if (screen == Screen::Home)
        home(pixels, frame, productName);
    else if (screen == Screen::Room)
        detail(pixels, frame.room, true);
    else
        detail(pixels, frame.floor, false);
    footer(pixels, frame.ipv4);
}

/**
 * @cond FCPLCN_SOURCE_CONTRACTS
 * @brief Use the same target rectangles for visual rendering and touch navigation.
 * @param[in] frame Current assignments and page displayed.
 * @param[in] x Tap x in display coordinates.
 * @param[in] y Tap y in display coordinates.
 * @return Screen to show after processing the tap.
 * @endcond
 */
Screen tap(const Frame& frame, int x, int y)
{
    const auto screen = visible_screen(frame);
    if (screen != Screen::Home)
        return contains(kBack, x, y) ? Screen::Home : screen;
    if (contains(home_target(frame, true), x, y))
        return Screen::Room;
    return contains(home_target(frame, false), x, y) ? Screen::Floor : screen;
}
}  // namespace fcplcn::lcd_dashboard
