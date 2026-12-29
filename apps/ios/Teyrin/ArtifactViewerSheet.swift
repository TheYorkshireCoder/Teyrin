import SwiftUI
import TeyrinCore
import UIKit

/// Full-screen Mobile Artifacts / Canvas viewer with clean typography,
/// Copy All, and zero-dependency native exports via the iOS Share Sheet
/// (PDF via `UIGraphicsPDFRenderer`, Word `.docx` via pure-Swift OOXML ZIP,
/// and Markdown `.md`).
struct ArtifactViewerSheet: View {
    let artifact: DetectedArtifact
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false
    @State private var shareItem: ExportedShareItem?
    @State private var exportError: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    MarkdownView(text: artifact.markdown)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(24)
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
            }
            .background(Color.canvas)
            .navigationTitle(artifact.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(copied ? "Copied" : "Copy All", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = artifact.markdown
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(2))
                            copied = false
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .safeAreaInset(edge: .bottom) {
                exportBar
            }
            .sheet(item: $shareItem) { item in
                ActivityShareSheet(items: [item.url])
                    .ignoresSafeArea()
            }
            .alert("Export failed", isPresented: Binding(get: { exportError != nil }, set: { if !$0 { exportError = nil } })) {
                Button("OK") {}
            } message: {
                Text(exportError ?? "")
            }
        }
        .foregroundStyle(Color.ink)
    }

    private var exportBar: some View {
        HStack(spacing: 10) {
            exportButton("Export PDF", systemImage: "doc.richtext", format: .pdf)
            exportButton("Word (.docx)", systemImage: "doc.text", format: .docx)
            exportButton("Markdown", systemImage: "text.alignleft", format: .markdown)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .background(Color.surface)
        .overlay(alignment: .top) { Rectangle().fill(Color.line).frame(height: 1) }
    }

    private func exportButton(_ title: String, systemImage: String, format: DocumentExporter.ExportFormat) -> some View {
        Button {
            do {
                let url = try DocumentExporter.exportToTemporaryFile(artifact: artifact, format: format)
                shareItem = ExportedShareItem(url: url)
            } catch {
                exportError = error.localizedDescription
            }
        } label: {
            Label(title, systemImage: systemImage)
                .font(.footnote.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .frame(maxWidth: .infinity, minHeight: 42)
                .background(Color.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

struct ExportedShareItem: Identifiable {
    let id = UUID()
    let url: URL
}

struct ActivityShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - Full-Screen Lightbox for Generated FLUX Images

struct GeneratedImageLightboxSheet: View {
    let attachment: GeneratedImageAttachment
    let fileURL: URL
    @Environment(\.dismiss) private var dismiss
    @State private var shareItem: ExportedShareItem?
    @State private var saveFeedback: String?

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                VStack(spacing: 16) {
                    if let uiImage = UIImage(contentsOfFile: fileURL.path) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .scaledToFit()
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .padding(.horizontal, 12)
                    } else {
                        ContentUnavailableView("Image unavailable", systemImage: "photo")
                            .foregroundStyle(.white)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(attachment.prompt)
                            .font(.footnote)
                            .foregroundStyle(.white.opacity(0.9))
                            .lineLimit(3)
                        Text("\(attachment.model) · \(attachment.width)×\(attachment.height)")
                            .font(.caption2)
                            .foregroundStyle(.white.opacity(0.65))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.black.opacity(0.85), for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("Save", systemImage: "square.and.arrow.down") {
                        saveToPhotos()
                    }
                    Button("Share", systemImage: "square.and.arrow.up") {
                        shareItem = ExportedShareItem(url: fileURL)
                    }
                }
            }
            .sheet(item: $shareItem) { item in
                ActivityShareSheet(items: [item.url])
                    .ignoresSafeArea()
            }
            .alert("Photos", isPresented: Binding(get: { saveFeedback != nil }, set: { if !$0 { saveFeedback = nil } })) {
                Button("OK") {}
            } message: {
                Text(saveFeedback ?? "")
            }
        }
    }

    private func saveToPhotos() {
        guard let image = UIImage(contentsOfFile: fileURL.path) else {
            saveFeedback = "Could not open the image file."
            return
        }
        PhotoLibrarySaver.save(image) { error in
            if let error {
                saveFeedback = "Could not save photo: \(error.localizedDescription)"
            } else {
                saveFeedback = "Saved to your Photos library."
            }
        }
    }
}

private final class PhotoLibrarySaver: NSObject {
    private static var activeSavers: [PhotoLibrarySaver] = []
    private let completion: @MainActor (Error?) -> Void

    private init(completion: @escaping @MainActor (Error?) -> Void) {
        self.completion = completion
    }

    @MainActor
    static func save(_ image: UIImage, completion: @escaping @MainActor (Error?) -> Void) {
        let saver = PhotoLibrarySaver(completion: completion)
        activeSavers.append(saver)
        UIImageWriteToSavedPhotosAlbum(image, saver, #selector(didFinishSaving(_:didFinishSavingWithError:contextInfo:)), nil)
    }

    @objc private func didFinishSaving(_ image: UIImage, didFinishSavingWithError error: Error?, contextInfo: UnsafeRawPointer?) {
        let finish = completion
        Task { @MainActor in
            finish(error)
            Self.activeSavers.removeAll { $0 === self }
        }
    }
}
