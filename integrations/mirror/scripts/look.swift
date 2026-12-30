// What is in a picture, so a crop keeps it: faces, what the eye goes to, and
// how much of it is printed words, and whether it is several pictures in one. All on this Mac (Apple Vision).
// Boxes are fractions of the picture, origin top left: [x, y, w, h].
//
//   swiftc -O look.swift -o look && ./look photo.jpg
import Foundation
import ImageIO
import Vision

let url = URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL
guard let source = CGImageSourceCreateWithURL(url, nil),
  let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else { exit(1) }

let faces = VNDetectFaceRectanglesRequest()
let salient = VNGenerateAttentionBasedSaliencyImageRequest()
let words = VNRecognizeTextRequest()
words.recognitionLevel = .fast
let kinds = VNClassifyImageRequest()
do { try VNImageRequestHandler(cgImage: image).perform([faces, salient, words, kinds]) } catch { exit(2) }

// A thin white line from edge to edge, with picture either side, is a collage.
func seam() -> Bool {
  let w = 320
  let h = max(1, image.height * w / image.width)
  var grey = [UInt8](repeating: 0, count: w * h)
  guard let context = CGContext(data: &grey, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
  else { return false }
  context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
  func white(_ count: Int, _ at: (Int) -> Int) -> Double {
    Double((0..<count).filter { grey[at($0)] >= 236 }.count) / Double(count)
  }
  func line(_ length: Int, _ across: Int, _ at: (Int, Int) -> Int) -> Bool {
    for i in (across / 10)..<(across * 9 / 10) where white(length, { at(i, $0) }) > 0.97 {
      if white(length, { at(i - 6, $0) }) < 0.8 && white(length, { at(i + 6, $0) }) < 0.8 { return true }
    }
    return false
  }
  return line(h, w, { x, y in y * w + x }) || line(w, h, { y, x in y * w + x })
}

func box(_ r: CGRect) -> [Double] {
  [Double(r.minX), Double(1 - r.maxY), Double(r.width), Double(r.height)]
}
let out: [String: Any] = [
  "width": image.width,
  "height": image.height,
  "collage": seam(),
  // A drawing or a painting is not a photograph of anything that happened.
  "drawn": (kinds.results ?? []).contains { ["illustrations", "art"].contains($0.identifier) && $0.confidence > 0.4 },
  "faces": (faces.results ?? []).map { box($0.boundingBox) },
  "salient": (salient.results?.first?.salientObjects ?? []).map { box($0.boundingBox) },
  // Signs and jerseys are small; a banner or a title card is not.
  "words": (words.results ?? []).filter { $0.boundingBox.height > 0.035 }
    .reduce(0.0) { $0 + Double($1.boundingBox.width * $1.boundingBox.height) },
]
print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
