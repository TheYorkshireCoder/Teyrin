import Compression
import CoreGraphics
import CoreText
import Foundation
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

// MARK: - Generated Image Cache

/// Stores generated FLUX images cleanly in the app's Caches directory so large
/// base64 blobs never bloat JSON state or iCloud backups.
public enum GeneratedImageCache {
    public static func defaultDirectory() -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appending(path: "TeyrinGeneratedImages", directoryHint: .isDirectory)
    }

    public static func fileExtension(for mimeType: String) -> String {
        switch mimeType.lowercased() {
        case "image/jpeg", "image/jpg": "jpg"
        case "image/webp": "webp"
        default: "png"
        }
    }

    /// Decodes `imageBase64` and persists it to `directory`, returning the safe filename.
    public static func save(
        imageBase64: String,
        id: String,
        mimeType: String,
        in directory: URL = defaultDirectory()
    ) throws -> String {
        guard let data = Data(base64Encoded: imageBase64), !data.isEmpty else {
            throw PlainError("Generated image data was empty or malformed.")
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let safeId = id
            .replacingOccurrences(of: #"[^a-zA-Z0-9_-]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        let stem = safeId.isEmpty ? UUID().uuidString.lowercased() : String(safeId.prefix(64))
        let fileName = "\(stem).\(fileExtension(for: mimeType))"
        let url = directory.appending(path: fileName)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        return fileName
    }

    /// Resolves a stored cache filename safely (refuses path traversal).
    public static func fileURL(
        for fileName: String,
        in directory: URL = defaultDirectory()
    ) -> URL? {
        let trimmed = fileName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("..")
        else { return nil }
        return directory.appending(path: trimmed)
    }
}

// MARK: - Artifact / Canvas Detection

public struct DetectedArtifact: Equatable, Identifiable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case document
        case code
    }

    public let id: String
    public let title: String
    public let markdown: String
    public let kind: Kind

    public init(id: String, title: String, markdown: String, kind: Kind) {
        self.id = id
        self.title = title
        self.markdown = markdown
        self.kind = kind
    }

    public var sanitizedFileStem: String {
        let cleaned = title
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return cleaned.isEmpty ? "teyrin-document" : String(cleaned.prefix(48))
    }
}

public enum ArtifactDetector {
    private static let richCardLanguages: Set<String> = [
        "teyrin-weather",
        "teyrin-gallery",
        "teyrin-bars",
        "teyrin-chart",
        "teyrin-cards",
        "teyrin-map",
    ]

    /// Detects substantial structured assistant outputs eligible for the
    /// "Open as document" mobile canvas viewer and native export:
    /// - Markdown reports/plans/tables >= 600 chars containing headings or tables
    /// - Fenced code/document blocks >= 12 lines (excluding Teyrin rich cards)
    public static func detect(messageId: String, content: String) -> DetectedArtifact? {
        let cleaned = stripRichCardFences(content)
            .replacingOccurrences(of: #"\[\[cite:[^\]]*\]\]"#, with: "", options: [.regularExpression])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }

        let blocks = MarkdownBlock.parse(cleaned)
        var firstHeading: String?
        var hasHeadingOrTable = false
        var substantialCode: (language: String, lineCount: Int)?

        for block in blocks {
            switch block {
            case .heading(_, let text):
                hasHeadingOrTable = true
                if firstHeading == nil {
                    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !t.isEmpty { firstHeading = t }
                }
            case .table:
                hasHeadingOrTable = true
            case .code(let lang, let code):
                let cleanLang = lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard !richCardLanguages.contains(cleanLang) else { continue }
                let lineCount = code.components(separatedBy: "\n").count
                if lineCount >= 12 {
                    if substantialCode == nil || lineCount > substantialCode!.lineCount {
                        substantialCode = (lang.trimmingCharacters(in: .whitespacesAndNewlines), lineCount)
                    }
                }
            default:
                break
            }
        }

        if cleaned.count >= 600 && hasHeadingOrTable {
            return DetectedArtifact(
                id: messageId,
                title: firstHeading ?? "Teyrin Document",
                markdown: cleaned,
                kind: .document
            )
        }

        if let codeMatch = substantialCode {
            let title: String
            if let heading = firstHeading {
                title = heading
            } else if !codeMatch.language.isEmpty {
                title = "\(codeMatch.language.capitalized) Document"
            } else {
                title = "Code Snippet"
            }
            return DetectedArtifact(
                id: messageId,
                title: title,
                markdown: cleaned,
                kind: .code
            )
        }

        return nil
    }

    private static func stripRichCardFences(_ text: String) -> String {
        text.replacingOccurrences(
            of: #"```teyrin-(?:weather|gallery|bars|chart|cards|map|generated-image)[\s\S]*?```"#,
            with: "",
            options: [.regularExpression]
        )
    }
}

// MARK: - Zero-Dependency Standalone Document Exporter (PDF, DOCX, Markdown)

public enum DocumentExporter {
    public enum ExportFormat: String, Sendable {
        case pdf
        case docx
        case markdown = "md"

        public var fileExtension: String { rawValue }
    }

    /// Exports an artifact to a temporary file suitable for iOS Share Sheet (`UIActivityViewController`).
    public static func exportToTemporaryFile(
        artifact: DetectedArtifact,
        format: ExportFormat,
        directory: URL = FileManager.default.temporaryDirectory.appending(path: "teyrin-exports", directoryHint: .isDirectory)
    ) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data: Data
        switch format {
        case .markdown:
            data = exportMarkdownData(title: artifact.title, markdown: artifact.markdown)
        case .docx:
            data = try exportDocxData(title: artifact.title, markdown: artifact.markdown)
        case .pdf:
            data = try exportPdfData(title: artifact.title, markdown: artifact.markdown)
        }
        let fileURL = directory.appending(path: "\(artifact.sanitizedFileStem).\(format.fileExtension)")
        try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        return fileURL
    }

    // MARK: Markdown Export

    public static func exportMarkdownData(title: String, markdown: String) -> Data {
        let clean = stripCitationMarkers(markdown).trimmingCharacters(in: .whitespacesAndNewlines)
        let needsHeading = !clean.hasPrefix("#") && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let finalText = needsHeading ? "# \(title)\n\n\(clean)\n" : "\(clean)\n"
        return Data(finalText.utf8)
    }

    // MARK: Pure-Swift OOXML Word (.docx) Export

    public static func exportDocxData(title: String, markdown: String, deflate: Bool = true) throws -> Data {
        let clean = stripCitationMarkers(markdown)
        let blocks = MarkdownBlock.parse(clean)

        let contentTypesXml = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
          <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
        </Types>
        """

        let rootRelsXml = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
        </Relationships>
        """

        let docRelsXml = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
        </Relationships>
        """

        let stylesXml = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
            <w:name w:val="Normal"/>
            <w:rPr>
              <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
              <w:sz w:val="22"/>
            </w:rPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="Heading1">
            <w:name w:val="heading 1"/>
            <w:basedOn w:val="Normal"/>
            <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
            <w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="14171C"/></w:rPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="Heading2">
            <w:name w:val="heading 2"/>
            <w:basedOn w:val="Normal"/>
            <w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>
            <w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="14171C"/></w:rPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="Heading3">
            <w:name w:val="heading 3"/>
            <w:basedOn w:val="Normal"/>
            <w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>
            <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="14171C"/></w:rPr>
          </w:style>
        </w:styles>
        """

        var bodyXml = ""
        let hasTopHeading = blocks.first.map {
            if case .heading = $0 { return true }
            return false
        } ?? false
        if !hasTopHeading, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            bodyXml += docxHeading(level: 1, text: title)
        }

        for block in blocks {
            switch block {
            case .heading(let level, let text):
                bodyXml += docxHeading(level: level, text: stripInlineMarkdown(text))
            case .paragraph(let text):
                bodyXml += docxParagraph(text: stripInlineMarkdown(text), spacingAfter: 140)
            case .item(let depth, let marker, let text):
                let indent = 360 + (depth * 360)
                bodyXml += docxBullet(marker: marker, text: stripInlineMarkdown(text), indentTwips: indent)
            case .quote(let text):
                bodyXml += docxQuote(text: stripInlineMarkdown(text))
            case .code(_, let code):
                for line in code.components(separatedBy: "\n") {
                    bodyXml += docxCodeLine(line)
                }
            case .table(let header, let rows):
                bodyXml += docxTable(header: header, rows: rows)
            case .rule:
                bodyXml += "<w:p><w:pPr><w:pBdr><w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" w:color=\"CCCCCC\"/></w:pBdr></w:pPr></w:p>"
            }
        }

        let documentXml = """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            \(bodyXml)
            <w:sectPr>
              <w:pgSz w:w="11906" w:h="16838"/>
              <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
            </w:sectPr>
          </w:body>
        </w:document>
        """

        return try buildZipArchive(
            entries: [
                ("[Content_Types].xml", Data(contentTypesXml.utf8)),
                ("_rels/.rels", Data(rootRelsXml.utf8)),
                ("word/_rels/document.xml.rels", Data(docRelsXml.utf8)),
                ("word/styles.xml", Data(stylesXml.utf8)),
                ("word/document.xml", Data(documentXml.utf8)),
            ],
            deflate: deflate
        )
    }

    private static func docxHeading(level: Int, text: String) -> String {
        let clamped = max(1, min(3, level))
        let style = "Heading\(clamped)"
        let size = clamped == 1 ? 36 : (clamped == 2 ? 28 : 24)
        return """
        <w:p><w:pPr><w:pStyle w:val="\(style)"/><w:spacing w:before="200" w:after="100"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="\(size)"/></w:rPr><w:t xml:space="preserve">\(xmlEscape(text))</w:t></w:r></w:p>
        """
    }

    private static func docxParagraph(text: String, spacingAfter: Int) -> String {
        let lines = text.components(separatedBy: "\n")
        var runs = ""
        for (idx, line) in lines.enumerated() {
            if idx > 0 { runs += "<w:r><w:br/></w:r>" }
            runs += "<w:r><w:t xml:space=\"preserve\">\(xmlEscape(line))</w:t></w:r>"
        }
        return "<w:p><w:pPr><w:spacing w:after=\"\(spacingAfter)\"/></w:pPr>\(runs)</w:p>"
    }

    private static func docxBullet(marker: String, text: String, indentTwips: Int) -> String {
        let prefix = marker.isEmpty ? "•" : marker
        return """
        <w:p><w:pPr><w:ind w:left="\(indentTwips)" w:hanging="240"/><w:spacing w:after="80"/></w:pPr><w:r><w:t xml:space="preserve">\(xmlEscape(prefix)) </w:t></w:r><w:r><w:t xml:space="preserve">\(xmlEscape(text))</w:t></w:r></w:p>
        """
    }

    private static func docxQuote(text: String) -> String {
        return """
        <w:p><w:pPr><w:ind w:left="480"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:i/><w:color w:val="52555E"/></w:rPr><w:t xml:space="preserve">\(xmlEscape(text))</w:t></w:r></w:p>
        """
    }

    private static func docxCodeLine(_ line: String) -> String {
        let display = line.isEmpty ? " " : line
        return """
        <w:p><w:pPr><w:ind w:left="240"/><w:spacing w:after="20"/><w:shd w:val="clear" w:color="auto" w:fill="F6F7F9"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">\(xmlEscape(display))</w:t></w:r></w:p>
        """
    }

    private static func docxTable(header: [String], rows: [[String]]) -> String {
        var xml = """
        <w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="4" w:color="E3E0D8"/></w:tblBorders></w:tblPr>
        """
        xml += "<w:tr>"
        for cell in header {
            xml += "<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space=\"preserve\">\(xmlEscape(stripInlineMarkdown(cell)))</w:t></w:r></w:p></w:tc>"
        }
        xml += "</w:tr>"
        for row in rows {
            xml += "<w:tr>"
            for cell in row {
                xml += "<w:tc><w:p><w:r><w:t xml:space=\"preserve\">\(xmlEscape(stripInlineMarkdown(cell)))</w:t></w:r></w:p></w:tc>"
            }
            xml += "</w:tr>"
        }
        xml += "</w:tbl>"
        return xml
    }

    private static func xmlEscape(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count + 16)
        for scalar in text.unicodeScalars {
            // Filter illegal XML 1.0 control characters while preserving tab, LF, CR.
            let v = scalar.value
            let allowed = v == 0x09 || v == 0x0A || v == 0x0D || (v >= 0x20 && v <= 0xD7FF) || (v >= 0xE000 && v <= 0xFFFD) || (v >= 0x10000 && v <= 0x10FFFF)
            guard allowed else { continue }
            switch scalar {
            case "&": out += "&amp;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            case "\"": out += "&quot;"
            case "'": out += "&apos;"
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    // MARK: Pure-Swift ZIP Writer (CRC32 + Stored / Deflate)

    static func buildZipArchive(entries: [(name: String, content: Data)], deflate: Bool) throws -> Data {
        var out = Data()
        var centralDir = Data()

        for entry in entries {
            let nameData = Data(entry.name.utf8)
            let localOffset = UInt32(out.count)
            let crc = crc32(entry.content)
            let uncompSize = UInt32(entry.content.count)

            let payload: Data
            let method: UInt16
            if deflate && !entry.content.isEmpty {
                let rawBytes = [UInt8](entry.content)
                let cap = max(rawBytes.count * 2 + 64, 256)
                var dst = [UInt8](repeating: 0, count: cap)
                let encodedCount = rawBytes.withUnsafeBufferPointer { srcPtr -> Int in
                    guard let base = srcPtr.baseAddress else { return 0 }
                    return compression_encode_buffer(&dst, cap, base, rawBytes.count, nil, COMPRESSION_ZLIB)
                }
                if encodedCount > 0 && encodedCount < rawBytes.count {
                    method = 8
                    payload = Data(dst[0..<encodedCount])
                } else {
                    method = 0
                    payload = entry.content
                }
            } else {
                method = 0
                payload = entry.content
            }

            let compSize = UInt32(payload.count)

            // Local file header (30 bytes + name + data)
            appendUInt32LE(&out, 0x04034B50)
            appendUInt16LE(&out, 20)        // version needed
            appendUInt16LE(&out, 0x0800)    // UTF-8 filename flag
            appendUInt16LE(&out, method)
            appendUInt16LE(&out, 0)         // mod time
            appendUInt16LE(&out, 0)         // mod date
            appendUInt32LE(&out, crc)
            appendUInt32LE(&out, compSize)
            appendUInt32LE(&out, uncompSize)
            appendUInt16LE(&out, UInt16(nameData.count))
            appendUInt16LE(&out, 0)         // extra len
            out.append(nameData)
            out.append(payload)

            // Central directory header (46 bytes + name)
            appendUInt32LE(&centralDir, 0x02014B50)
            appendUInt16LE(&centralDir, 20) // version made by
            appendUInt16LE(&centralDir, 20) // version needed
            appendUInt16LE(&centralDir, 0x0800)
            appendUInt16LE(&centralDir, method)
            appendUInt16LE(&centralDir, 0)
            appendUInt16LE(&centralDir, 0)
            appendUInt32LE(&centralDir, crc)
            appendUInt32LE(&centralDir, compSize)
            appendUInt32LE(&centralDir, uncompSize)
            appendUInt16LE(&centralDir, UInt16(nameData.count))
            appendUInt16LE(&centralDir, 0)
            appendUInt16LE(&centralDir, 0)
            appendUInt16LE(&centralDir, 0)
            appendUInt16LE(&centralDir, 0)
            appendUInt32LE(&centralDir, 0)
            appendUInt32LE(&centralDir, localOffset)
            centralDir.append(nameData)
        }

        let cdOffset = UInt32(out.count)
        let cdSize = UInt32(centralDir.count)
        out.append(centralDir)

        // End of central directory (22 bytes)
        appendUInt32LE(&out, 0x06054B50)
        appendUInt16LE(&out, 0)
        appendUInt16LE(&out, 0)
        appendUInt16LE(&out, UInt16(entries.count))
        appendUInt16LE(&out, UInt16(entries.count))
        appendUInt32LE(&out, cdSize)
        appendUInt32LE(&out, cdOffset)
        appendUInt16LE(&out, 0)
        return out
    }

    private static let crcTable: [UInt32] = {
        (0..<256).map { i -> UInt32 in
            var c = UInt32(i)
            for _ in 0..<8 {
                c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1)
            }
            return c
        }
    }()

    static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xFFFFFFFF
        for byte in data {
            let idx = Int((crc ^ UInt32(byte)) & 0xFF)
            crc = crcTable[idx] ^ (crc >> 8)
        }
        return crc ^ 0xFFFFFFFF
    }

    private static func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
        data.append(UInt8(value & 0xFF))
        data.append(UInt8((value >> 8) & 0xFF))
    }

    private static func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
        data.append(UInt8(value & 0xFF))
        data.append(UInt8((value >> 8) & 0xFF))
        data.append(UInt8((value >> 16) & 0xFF))
        data.append(UInt8((value >> 24) & 0xFF))
    }

    // MARK: Multi-Page A4 PDF Export (UIGraphicsPDFRenderer on iOS, CoreText PDF on macOS)

    public static func exportPdfData(title: String, markdown: String) throws -> Data {
        let clean = stripCitationMarkers(markdown)
        let blocks = MarkdownBlock.parse(clean)
        let pageRect = CGRect(x: 0, y: 0, width: 595.2, height: 841.8) // A4 in points
        let margin: CGFloat = 48
        let contentWidth = pageRect.width - (margin * 2)
        let footerReserve: CGFloat = 28

        #if canImport(UIKit)
        let meta: [String: Any] = [
            kCGPDFContextTitle as String: title,
            kCGPDFContextCreator as String: "Teyrin",
        ]
        let format = UIGraphicsPDFRendererFormat()
        format.documentInfo = meta
        let renderer = UIGraphicsPDFRenderer(bounds: pageRect, format: format)

        let attributed = buildPdfAttributedString(title: title, blocks: blocks)
        let framesetter = CTFramesetterCreateWithAttributedString(attributed as CFAttributedString)
        let printableRect = CGRect(
            x: margin,
            y: margin + footerReserve,
            width: contentWidth,
            height: pageRect.height - (margin * 2) - footerReserve
        )

        return renderer.pdfData { ctx in
            var currentIndex = 0
            var pageNumber = 0
            let totalLength = attributed.length
            repeat {
                ctx.beginPage()
                pageNumber += 1
                let cg = ctx.cgContext
                cg.saveGState()
                // CoreText draws bottom-up while UIGraphicsPDFRenderer is top-down.
                cg.translateBy(x: 0, y: pageRect.height)
                cg.scaleBy(x: 1, y: -1)
                let path = CGPath(rect: printableRect, transform: nil)
                let frame = CTFramesetterCreateFrame(framesetter, CFRange(location: currentIndex, length: 0), path, nil)
                CTFrameDraw(frame, cg)
                let visible = CTFrameGetVisibleStringRange(frame)
                cg.restoreGState()

                // Page footer
                let footer = "Teyrin · Page \(pageNumber)" as NSString
                let footerAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 9),
                    .foregroundColor: UIColor.secondaryLabel,
                ]
                footer.draw(at: CGPoint(x: margin, y: pageRect.height - margin + 6), withAttributes: footerAttrs)

                if visible.length <= 0 { break }
                currentIndex += visible.length
            } while currentIndex < totalLength && pageNumber < 200
        }
        #else
        let attributed = buildPdfAttributedString(title: title, blocks: blocks)
        let framesetter = CTFramesetterCreateWithAttributedString(attributed as CFAttributedString)
        let printableRect = CGRect(
            x: margin,
            y: margin + footerReserve,
            width: contentWidth,
            height: pageRect.height - (margin * 2) - footerReserve
        )
        let output = NSMutableData()
        var mediaBox = pageRect
        let auxiliary: [CFString: Any] = [
            kCGPDFContextTitle: title,
            kCGPDFContextCreator: "Teyrin",
        ]
        guard let consumer = CGDataConsumer(data: output as CFMutableData),
              let cg = CGContext(consumer: consumer, mediaBox: &mediaBox, auxiliary as CFDictionary)
        else {
            throw PlainError("Could not initialise PDF export.")
        }
        var currentIndex = 0
        var pageNumber = 0
        let totalLength = attributed.length
        repeat {
            cg.beginPDFPage(nil)
            pageNumber += 1
            let path = CGPath(rect: printableRect, transform: nil)
            let frame = CTFramesetterCreateFrame(framesetter, CFRange(location: currentIndex, length: 0), path, nil)
            CTFrameDraw(frame, cg)
            let visible = CTFrameGetVisibleStringRange(frame)

            let footerAttr = NSAttributedString(
                string: "Teyrin · Page \(pageNumber)",
                attributes: [
                    NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 9, nil),
                ]
            )
            let footerLine = CTLineCreateWithAttributedString(footerAttr)
            cg.textPosition = CGPoint(x: margin, y: margin - 14)
            CTLineDraw(footerLine, cg)

            cg.endPDFPage()
            if visible.length <= 0 { break }
            currentIndex += visible.length
        } while currentIndex < totalLength && pageNumber < 200
        cg.closePDF()
        return output as Data
        #endif
    }

    private static func buildPdfAttributedString(title: String, blocks: [MarkdownBlock]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let hasTopHeading = blocks.first.map {
            if case .heading = $0 { return true }
            return false
        } ?? false

        func makeFont(size: CGFloat, bold: Bool = false, mono: Bool = false) -> Any {
            #if canImport(UIKit)
            if mono { return UIFont.monospacedSystemFont(ofSize: size, weight: .regular) }
            return bold ? UIFont.boldSystemFont(ofSize: size) : UIFont.systemFont(ofSize: size)
            #else
            if mono { return CTFontCreateWithName("Courier" as CFString, size, nil) }
            return CTFontCreateWithName((bold ? "Helvetica-Bold" : "Helvetica") as CFString, size, nil)
            #endif
        }

        func appendChunk(_ text: String, size: CGFloat, bold: Bool = false, mono: Bool = false, indent: CGFloat = 0, spaceAfter: CGFloat = 8) {
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = 3
            paragraph.paragraphSpacing = spaceAfter
            paragraph.headIndent = indent
            paragraph.firstLineHeadIndent = indent

            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: paragraph,
            ]
            #if canImport(UIKit)
            attrs[.font] = makeFont(size: size, bold: bold, mono: mono)
            attrs[.foregroundColor] = UIColor.label
            #else
            attrs[NSAttributedString.Key(kCTFontAttributeName as String)] = makeFont(size: size, bold: bold, mono: mono)
            #endif
            out.append(NSAttributedString(string: text + "\n", attributes: attrs))
        }

        if !hasTopHeading, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            appendChunk(title, size: 18, bold: true, spaceAfter: 12)
        }

        for block in blocks {
            switch block {
            case .heading(let level, let text):
                let size: CGFloat = level == 1 ? 18 : (level == 2 ? 14.5 : 12.5)
                appendChunk(stripInlineMarkdown(text), size: size, bold: true, spaceAfter: 8)
            case .paragraph(let text):
                appendChunk(stripInlineMarkdown(text), size: 11, spaceAfter: 8)
            case .item(let depth, let marker, let text):
                let prefix = marker.isEmpty ? "•" : marker
                appendChunk("\(prefix) \(stripInlineMarkdown(text))", size: 11, indent: CGFloat(14 + depth * 12), spaceAfter: 4)
            case .quote(let text):
                appendChunk("“\(stripInlineMarkdown(text))”", size: 10.5, indent: 16, spaceAfter: 8)
            case .code(_, let code):
                appendChunk(code, size: 9.5, mono: true, indent: 10, spaceAfter: 8)
            case .table(let header, let rows):
                appendChunk(header.map(stripInlineMarkdown).joined(separator: "  |  "), size: 10.5, bold: true, spaceAfter: 4)
                for row in rows {
                    appendChunk(row.map(stripInlineMarkdown).joined(separator: "  |  "), size: 10, spaceAfter: 3)
                }
                appendChunk("", size: 4, spaceAfter: 4)
            case .rule:
                appendChunk("────────────────────────────", size: 9, spaceAfter: 8)
            }
        }

        if out.length == 0 {
            appendChunk(title.isEmpty ? "Document" : title, size: 12)
        }
        return out
    }

    private static func stripCitationMarkers(_ text: String) -> String {
        text.replacingOccurrences(of: #"\[\[cite:[^\]]*\]\]"#, with: "", options: [.regularExpression])
    }

    private static func stripInlineMarkdown(_ text: String) -> String {
        var s = stripCitationMarkers(text)
        s = s.replacingOccurrences(of: #"\[([^\]]+)\]\((https?://[^\)]+)\)"#, with: "$1 ($2)", options: [.regularExpression])
        s = s.replacingOccurrences(of: #"\*\*([^*]+)\*\*"#, with: "$1", options: [.regularExpression])
        s = s.replacingOccurrences(of: #"__([^_]+)__"#, with: "$1", options: [.regularExpression])
        s = s.replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: [.regularExpression])
        return s
    }
}
