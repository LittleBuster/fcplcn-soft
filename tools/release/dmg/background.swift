/** @file background.swift
 *  @brief Render the standard and high-resolution Finder artwork for the macOS disk images.
 */
// The two Finder backgrounds use the same coordinates in points as config.cts.
import AppKit

let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let brand = CommandLine.arguments[2]
let product = CommandLine.arguments[3]
let bounds = NSRect(x: 0, y: 0, width: 660, height: 380)

/// @brief Convert the packed palette colour to the Finder sRGB colour space.
func rgb(_ hex: Int) -> NSColor {
  NSColor(
    srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat((hex >> 8) & 255) / 255,
    blue: CGFloat(hex & 255) / 255, alpha: 1)
}

let mint = rgb(0x83e5c1)

/// @brief Draw a mint circuit trace through the supplied canvas coordinates.
func trace(_ points: [NSPoint], width: CGFloat, opacity: CGFloat) {
  let path = NSBezierPath()
  path.move(to: points[0])
  for point in points.dropFirst() { path.line(to: point) }
  path.lineWidth = width
  path.lineCapStyle = .round
  path.lineJoinStyle = .round
  mint.withAlphaComponent(opacity).setStroke()
  path.stroke()
}

/// @brief Centre the installation instructions on the background canvas.
func label(_ text: String, y: CGFloat, size: CGFloat, weight: NSFont.Weight, color: NSColor) {
  let title = NSMutableAttributedString(
    string: text,
    attributes: [
      .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color,
    ])
  if text == product {
    title.addAttribute(
      .foregroundColor, value: mint,
      range: (text as NSString).range(of: String(text.dropFirst(brand.count))))
  }
  title.draw(at: NSPoint(x: round(bounds.midX - title.size().width / 2), y: y))
}

/// @brief Compose the product title, installation arrow and decoration behind the Finder icons.
func drawBackground() {
  NSGradient(starting: rgb(0x1b2429), ending: rgb(0x101317))!.draw(in: bounds, angle: 90)
  let glow = NSGradient(
    starting: mint.withAlphaComponent(0.10), ending: mint.withAlphaComponent(0))!
  for x: CGFloat in [155, 505] {
    let center = NSPoint(x: x, y: 224)
    glow.draw(fromCenter: center, radius: 0, toCenter: center, radius: 170, options: [])
    // Finder draws black or white filenames depending on the system appearance.
    let labelArea = NSRect(x: x - 76, y: 286, width: 152, height: 32)
    let plate = NSBezierPath(roundedRect: labelArea, xRadius: 10, yRadius: 10)
    rgb(0x428172).setFill()
    plate.fill()
    mint.withAlphaComponent(0.35).setStroke()
    plate.stroke()
  }

  // Board traces frame the heading without passing behind Finder's icon labels.
  for side: CGFloat in [1, -1] {
    func point(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
      NSPoint(x: side == 1 ? x : bounds.width - x, y: y)
    }
    for i in 0...9 {
      for j in 0...22 {
        let p = point(CGFloat(i * 16 + 10), CGFloat(j * 16 + 12))
        mint.withAlphaComponent(0.14 - CGFloat(i) * 0.014).setFill()
        NSBezierPath(ovalIn: NSRect(x: p.x - 1, y: p.y - 1, width: 2, height: 2)).fill()
      }
    }
    for (x, y) in [(106.0, 44.0), (170.0, 60.0), (90.0, 92.0)] {
      trace(
        [point(-1, y + 32), point(x - 64, y + 32), point(x - 32, y), point(x, y)],
        width: 1.5, opacity: 0.27)
      let p = point(x, y)
      mint.withAlphaComponent(0.65).setFill()
      NSBezierPath(ovalIn: NSRect(x: p.x - 3, y: p.y - 3, width: 6, height: 6)).fill()
    }
  }
  label(product, y: 33, size: 31, weight: .bold, color: rgb(0xe9edf4))
  label(
    "Перетащите приложение в папку «Программы»", y: 84, size: 16,
    weight: .medium, color: rgb(0xbec7d2))

  trace([NSPoint(x: 274, y: 224), NSPoint(x: 282, y: 224)], width: 4, opacity: 0.35)
  trace([NSPoint(x: 294, y: 224), NSPoint(x: 308, y: 224)], width: 4, opacity: 0.65)
  trace([NSPoint(x: 320, y: 224), NSPoint(x: 386, y: 224)], width: 4, opacity: 1)
  trace(
    [NSPoint(x: 370, y: 208), NSPoint(x: 386, y: 224), NSPoint(x: 370, y: 240)],
    width: 4, opacity: 1)
}

for scale in [1, 2] {
  let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: Int(bounds.width) * scale,
    pixelsHigh: Int(bounds.height) * scale, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  bitmap.size = bounds.size
  let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
  context.translateBy(x: 0, y: bounds.height)
  context.scaleBy(x: 1, y: -1)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
  drawBackground()
  NSGraphicsContext.restoreGraphicsState()
  let file = scale == 1 ? "background.png" : "background@2x.png"
  try bitmap.representation(using: .png, properties: [:])!.write(
    to: output.appendingPathComponent(file))
}
