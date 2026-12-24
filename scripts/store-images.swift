// Draws the app icons and Google Play's banner from the one logo file.
//   swift scripts/store-images.swift        (Mac only, from the repository root)
import AppKit

let mark = CGImageSourceCreateImageAtIndex(
    CGImageSourceCreateWithURL(
        URL(filePath: "apps/desktop/src/renderer/assets/teyrin-mark-v2.png") as CFURL, nil)!, 0, nil)!
let navy = CGColor(srgbRed: 9 / 255, green: 19 / 255, blue: 28 / 255, alpha: 1)

func draw(_ path: String, _ width: Int, _ height: Int, opaque: Bool = true, _ work: (CGContext) -> Void) throws {
    let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: (opaque ? CGImageAlphaInfo.noneSkipLast : .premultipliedLast).rawValue)!
    context.interpolationQuality = .high
    if opaque {
        context.setFillColor(navy)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    }
    work(context)
    let url = URL(filePath: path)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let file = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
    CGImageDestinationAddImage(file, context.makeImage()!, nil)
    guard CGImageDestinationFinalize(file) else { fatalError("Couldn't write \(path)") }
    print(path)
}

/// `size` is the width of the whole artwork, which has a margin of its own.
func drawMark(_ context: CGContext, centre: CGPoint, size: CGFloat) {
    context.draw(mark, in: CGRect(x: centre.x - size / 2, y: centre.y - size / 2, width: size, height: size))
}

func write(_ text: String, _ size: CGFloat, _ weight: NSFont.Weight, _ colour: NSColor, at point: CGPoint) {
    NSAttributedString(string: text, attributes: [
        .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: colour, .kern: -size * 0.015,
    ]).draw(at: point)
}

let assets = "apps/ios/Teyrin/Assets.xcassets"
try draw("\(assets)/AppIcon.appiconset/icon.png", 1024, 1024) {
    drawMark($0, centre: CGPoint(x: 512, y: 512), size: 800)
}
try draw("\(assets)/Mark.imageset/mark.png", 384, 384, opaque: false) {
    drawMark($0, centre: CGPoint(x: 192, y: 192), size: 384)
}
try draw("docs/store/google-play/icon-512.png", 512, 512) {
    drawMark($0, centre: CGPoint(x: 256, y: 256), size: 420)
}
try draw("docs/store/google-play/feature-1024x500.png", 1024, 500) { context in
    let glow = CGGradient(
        colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
        colors: [CGColor(srgbRed: 0.04, green: 0.36, blue: 0.56, alpha: 0.75), navy.copy(alpha: 0)!] as CFArray,
        locations: [0, 1])!
    let centre = CGPoint(x: 800, y: 250)
    context.drawRadialGradient(glow, startCenter: centre, startRadius: 0, endCenter: centre, endRadius: 460, options: [])
    drawMark(context, centre: centre, size: 340)
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    write("Teyrin", 92, .semibold, .white, at: CGPoint(x: 72, y: 236))
    write("Your own computer, in your pocket.", 30, .regular, NSColor(white: 0.78, alpha: 1), at: CGPoint(x: 76, y: 186))
}
