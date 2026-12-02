// Draws the app's icon at one size: a dark tile, a green speech bubble, and
// "SMS" in it. Usage: swift make-icon.swift <pixels> <out.png>
import Cocoa

let args = CommandLine.arguments
guard args.count == 3, let px = Int(args[1]) else {
  FileHandle.standardError.write("usage: make-icon.swift <pixels> <out.png>\n".data(using: .utf8)!)
  exit(2)
}
let s = CGFloat(px)
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

// The tile, inset the way macOS icons are so the Dock's shadow has room.
let tile = NSRect(x: s * 0.1, y: s * 0.1, width: s * 0.8, height: s * 0.8)
let tilePath = NSBezierPath(roundedRect: tile, xRadius: s * 0.18, yRadius: s * 0.18)
NSGradient(
  starting: NSColor(calibratedRed: 0.20, green: 0.21, blue: 0.24, alpha: 1),
  ending: NSColor(calibratedRed: 0.10, green: 0.11, blue: 0.13, alpha: 1))!
  .draw(in: tilePath, angle: -90)

// The bubble, with its tail at the lower left.
let bubble = NSRect(x: s * 0.22, y: s * 0.36, width: s * 0.56, height: s * 0.36)
let path = NSBezierPath(roundedRect: bubble, xRadius: s * 0.15, yRadius: s * 0.15)
let tail = NSBezierPath()
tail.move(to: NSPoint(x: s * 0.30, y: s * 0.40))
tail.line(to: NSPoint(x: s * 0.24, y: s * 0.27))
tail.line(to: NSPoint(x: s * 0.42, y: s * 0.37))
tail.close()
path.append(tail)
NSGradient(
  starting: NSColor(calibratedRed: 0.36, green: 0.86, blue: 0.45, alpha: 1),
  ending: NSColor(calibratedRed: 0.16, green: 0.72, blue: 0.30, alpha: 1))!
  .draw(in: path, angle: -90)

let style = NSMutableParagraphStyle()
style.alignment = .center
let text = NSAttributedString(
  string: "SMS",
  attributes: [
    .font: NSFont.systemFont(ofSize: s * 0.17, weight: .heavy),
    .foregroundColor: NSColor.white,
    .paragraphStyle: style,
    .kern: s * 0.008,
  ])
let h = text.size().height
text.draw(in: NSRect(x: bubble.minX, y: bubble.midY - h / 2, width: bubble.width, height: h))

NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
