import CoByteCore
import Foundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Share Extension view controller that extracts shared text, URLs, images, and files into
/// the App Group `ShareInboxQueue` using strictly Extension-safe APIs (zero `UIApplication.shared`).
final class ShareViewController: UIViewController {
    private let viewModel = ShareExtensionViewModel()
    private var hostingController: UIHostingController<ShareExtensionCardView>?

    override func viewDidLoad() {
        super.viewDidLoad()
        AppLanguagePreferences.shared.refreshResolvedLocale()
        AppLanguageController.shared.syncFromPreferences()
        view.backgroundColor = UIColor(red: 0.06, green: 0.08, blue: 0.11, alpha: 1.0)

        let cardView = ShareExtensionCardView(
            viewModel: viewModel,
            onCancel: { [weak self] in
                self?.cancelExtension()
            },
            onSave: { [weak self] in
                self?.commitToInboxAndComplete()
            }
        )

        let host = UIHostingController(rootView: cardView)
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        hostingController = host

        let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        Task { @MainActor [weak self] in
            await self?.viewModel.loadItems(from: inputItems)
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        AppLanguagePreferences.shared.refreshResolvedLocale()
        AppLanguageController.shared.syncFromPreferences()
    }

    private func cancelExtension() {
        let error = NSError(
            domain: NSCocoaErrorDomain,
            code: NSUserCancelledError,
            userInfo: nil
        )
        extensionContext?.cancelRequest(withError: error)
    }

    private func commitToInboxAndComplete() {
        guard viewModel.saveToShareInbox() else {
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
        }
    }
}

private struct ExtractedShareAttachment: Identifiable, Sendable {
    let id = UUID()
    let fileName: String
    let mimeType: String
    let data: Data
}

@MainActor
private final class ShareExtensionViewModel: ObservableObject {
    /// Conservative per-file cap to remain safely inside iOS Share Extension memory limits.
    private static let maxAttachmentBytes = 25 * 1024 * 1024

    @Published var noteText: String = ""
    @Published var extractedTexts: [String] = []
    @Published var extractedURLString: String?
    @Published var attachments: [ExtractedShareAttachment] = []
    @Published var isLoadingItems = true
    @Published var isSaving = false
    @Published var didSave = false
    @Published var warningMessage: LocalizedBannerMessage?
    @Published var errorMessage: LocalizedBannerMessage?

    var combinedPreviewText: String {
        extractedTexts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")
    }

    var canSubmit: Bool {
        guard !isLoadingItems && !isSaving && !didSave else { return false }
        let hasNote = !noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasText = !combinedPreviewText.isEmpty
        let hasURL = extractedURLString?.isEmpty == false
        return hasNote || hasText || hasURL || !attachments.isEmpty
    }

    func loadItems(from extensionItems: [NSExtensionItem]) async {
        isLoadingItems = true
        defer { isLoadingItems = false }

        var texts: [String] = []
        var foundURL: String?
        var files: [ExtractedShareAttachment] = []
        var skippedLargeFiles = 0

        for item in extensionItems {
            let providers = item.attachments ?? []
            var itemHandledTextFromProvider = false

            for (providerIndex, provider) in providers.enumerated() {
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    if let attachment = await ShareItemLoader.loadImageAttachment(
                        from: provider,
                        fallbackIndex: files.count + providerIndex + 1
                    ) {
                        if attachment.data.count <= Self.maxAttachmentBytes {
                            files.append(attachment)
                        } else {
                            skippedLargeFiles += 1
                        }
                    }
                    continue
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    if let attachment = await ShareItemLoader.loadFileAttachment(
                        from: provider,
                        typeIdentifier: UTType.fileURL.identifier,
                        fallbackIndex: files.count + providerIndex + 1
                    ) {
                        if attachment.data.count <= Self.maxAttachmentBytes {
                            files.append(attachment)
                        } else {
                            skippedLargeFiles += 1
                        }
                        continue
                    }
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if let url = await ShareItemLoader.loadURL(from: provider) {
                        if url.isFileURL {
                            if let attachment = ShareItemLoader.readLocalFileAttachment(url: url, fallbackIndex: files.count + 1) {
                                if attachment.data.count <= Self.maxAttachmentBytes {
                                    files.append(attachment)
                                } else {
                                    skippedLargeFiles += 1
                                }
                            }
                        } else if foundURL == nil {
                            foundURL = url.absoluteString
                        } else {
                            texts.append(url.absoluteString)
                        }
                        continue
                    }
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if let text = await ShareItemLoader.loadPlainText(from: provider) {
                        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            itemHandledTextFromProvider = true
                            if foundURL == nil,
                               let parsed = URL(string: trimmed),
                               let scheme = parsed.scheme?.lowercased(),
                               (scheme == "http" || scheme == "https"),
                               !trimmed.contains(" "),
                               !trimmed.contains("\n")
                            {
                                foundURL = trimmed
                            } else {
                                texts.append(trimmed)
                            }
                        }
                        continue
                    }
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier) {
                    if let attachment = await ShareItemLoader.loadFileAttachment(
                        from: provider,
                        typeIdentifier: UTType.data.identifier,
                        fallbackIndex: files.count + providerIndex + 1
                    ) {
                        if attachment.data.count <= Self.maxAttachmentBytes {
                            files.append(attachment)
                        } else {
                            skippedLargeFiles += 1
                        }
                    }
                }
            }

            if !itemHandledTextFromProvider,
               let contentText = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines),
               !contentText.isEmpty,
               contentText != foundURL
            {
                texts.append(contentText)
            }
        }

        extractedTexts = texts
        extractedURLString = foundURL
        attachments = files
        if skippedLargeFiles > 0 {
            warningMessage = LocalizedBannerMessage(
                "Skipped \(skippedLargeFiles) file(s) larger than 25 MB.",
                zh: "已跳过 \(skippedLargeFiles) 个超过 25 MB 的文件。"
            )
        }
    }

    func saveToShareInbox() -> Bool {
        guard canSubmit else { return false }
        isSaving = true
        errorMessage = nil

        let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let extracted = combinedPreviewText
        let mergedText: String?
        switch (trimmedNote.isEmpty, extracted.isEmpty) {
        case (true, true):
            mergedText = nil
        case (false, true):
            mergedText = trimmedNote
        case (true, false):
            mergedText = extracted
        case (false, false):
            mergedText = "\(trimmedNote)\n\n\(extracted)"
        }

        let inputs = attachments.map {
            ShareInboxAttachmentInput(
                fileName: $0.fileName,
                mimeType: $0.mimeType,
                data: $0.data
            )
        }

        do {
            _ = try ShareInboxQueue.shared.enqueue(
                text: mergedText,
                urlString: extractedURLString,
                attachmentInputs: inputs
            )
            isSaving = false
            didSave = true
            return true
        } catch {
            isSaving = false
            errorMessage = LocalizedBannerMessage(
                prefix: "Could not queue shared item",
                zh: "无法将分享内容加入队列",
                error: error
            )
            return false
        }
    }
}

/// Non-isolated helper performing `NSItemProvider` loading and file reads off the main actor.
private enum ShareItemLoader {
    static func loadPlainText(from provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                if let text = item as? String {
                    continuation.resume(returning: text)
                } else if let attributed = item as? NSAttributedString {
                    continuation.resume(returning: attributed.string)
                } else if let data = item as? Data, let decoded = String(data: data, encoding: .utf8) {
                    continuation.resume(returning: decoded)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    static func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let text = item as? String, let url = URL(string: text) {
                    continuation.resume(returning: url)
                } else if let data = item as? Data,
                          let text = String(data: data, encoding: .utf8),
                          let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines))
                {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    static func loadImageAttachment(
        from provider: NSItemProvider,
        fallbackIndex: Int
    ) async -> ExtractedShareAttachment? {
        let suggested = provider.suggestedName
        return await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(
                        returning: readLocalFileAttachment(
                            url: url,
                            suggestedName: suggested,
                            fallbackMimeType: "image/jpeg",
                            fallbackIndex: fallbackIndex
                        )
                    )
                    return
                }
                if let image = item as? UIImage {
                    if let jpegData = image.jpegData(compressionQuality: 0.85) {
                        let base = (suggested?.isEmpty == false ? suggested! : "shared-image-\(fallbackIndex)")
                        let name = base.lowercased().hasSuffix(".jpg") || base.lowercased().hasSuffix(".jpeg")
                            ? base
                            : "\(base).jpg"
                        continuation.resume(
                            returning: ExtractedShareAttachment(fileName: name, mimeType: "image/jpeg", data: jpegData)
                        )
                        return
                    }
                    if let pngData = image.pngData() {
                        let base = (suggested?.isEmpty == false ? suggested! : "shared-image-\(fallbackIndex)")
                        let name = base.lowercased().hasSuffix(".png") ? base : "\(base).png"
                        continuation.resume(
                            returning: ExtractedShareAttachment(fileName: name, mimeType: "image/png", data: pngData)
                        )
                        return
                    }
                }
                if let data = item as? Data, !data.isEmpty {
                    let base = (suggested?.isEmpty == false ? suggested! : "shared-image-\(fallbackIndex).jpg")
                    continuation.resume(
                        returning: ExtractedShareAttachment(fileName: base, mimeType: "image/jpeg", data: data)
                    )
                    return
                }
                continuation.resume(returning: nil)
            }
        }
    }

    static func loadFileAttachment(
        from provider: NSItemProvider,
        typeIdentifier: String,
        fallbackIndex: Int
    ) async -> ExtractedShareAttachment? {
        let suggested = provider.suggestedName
        let resolvedType = provider.registeredTypeIdentifiers
            .compactMap { UTType($0) }
            .first { $0.preferredMIMEType != nil }
        let preferredMime = resolvedType?.preferredMIMEType ?? "application/octet-stream"
        let preferredExt = resolvedType?.preferredFilenameExtension

        return await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
                if let url {
                    // Copy bytes synchronously before returning because iOS removes the temporary URL immediately after.
                    let copied = readLocalFileAttachment(
                        url: url,
                        suggestedName: suggested,
                        fallbackMimeType: preferredMime,
                        fallbackIndex: fallbackIndex
                    )
                    continuation.resume(returning: copied)
                    return
                }

                provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, _ in
                    guard let data, !data.isEmpty else {
                        continuation.resume(returning: nil)
                        return
                    }
                    let fallbackBase = "shared-file-\(fallbackIndex)"
                    let base = (suggested?.isEmpty == false ? suggested! : fallbackBase)
                    let finalName: String
                    if let preferredExt, !base.contains(".") {
                        finalName = "\(base).\(preferredExt)"
                    } else {
                        finalName = base
                    }
                    continuation.resume(
                        returning: ExtractedShareAttachment(
                            fileName: finalName,
                            mimeType: preferredMime,
                            data: data
                        )
                    )
                }
            }
        }
    }

    static func readLocalFileAttachment(
        url: URL,
        suggestedName: String? = nil,
        fallbackMimeType: String = "application/octet-stream",
        fallbackIndex: Int
    ) -> ExtractedShareAttachment? {
        let didAccess = url.startAccessingSecurityScopedResource()
        defer {
            if didAccess {
                url.stopAccessingSecurityScopedResource()
            }
        }
        guard let data = try? Data(contentsOf: url), !data.isEmpty else {
            return nil
        }
        let pathExtension = url.pathExtension
        let utType = pathExtension.isEmpty ? nil : UTType(filenameExtension: pathExtension)
        let mimeType = utType?.preferredMIMEType ?? fallbackMimeType
        let candidateName = url.lastPathComponent.isEmpty
            ? (suggestedName ?? "shared-file-\(fallbackIndex)")
            : url.lastPathComponent
        return ExtractedShareAttachment(fileName: candidateName, mimeType: mimeType, data: data)
    }
}

private struct ShareExtensionCardView: View {
    @ObservedObject var viewModel: ShareExtensionViewModel
    @ObservedObject private var language = AppLanguageController.shared
    let onCancel: () -> Void
    let onSave: () -> Void

    var body: some View {
        ZStack {
            Color(red: 0.06, green: 0.08, blue: 0.11)
                .ignoresSafeArea()

            VStack(spacing: 0) {
                headerBar

                Divider()
                    .overlay(Color.white.opacity(0.10))

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if viewModel.isLoadingItems {
                            HStack(spacing: 10) {
                                ProgressView()
                                    .tint(.white)
                                Text(L10n.tr("Preparing shared content...", zh: "正在准备分享内容…"))
                                    .font(.subheadline)
                                    .foregroundStyle(.white.opacity(0.72))
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                        } else {
                            noteCard
                            sharedSummaryCard
                        }

                        if let warning = viewModel.warningMessage {
                            Text(warning.text(in: language.resolvedLocale))
                                .font(.caption)
                                .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
                        }

                        if let error = viewModel.errorMessage {
                            Text(error.text(in: language.resolvedLocale))
                                .font(.caption)
                                .foregroundStyle(Color(red: 0.98, green: 0.42, blue: 0.42))
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.red.opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
                        }

                        if viewModel.didSave {
                            HStack(spacing: 8) {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(Color(red: 0.24, green: 0.86, blue: 0.56))
                                Text(
                                    L10n.tr(
                                        "Queued for CoByte — open CoByte to review and send.",
                                        zh: "已加入 CoByte 队列 — 打开 CoByte 即可查看并发送。"
                                    )
                                )
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.white)
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(red: 0.20, green: 0.84, blue: 0.52).opacity(0.16), in: RoundedRectangle(cornerRadius: 12))
                        }
                    }
                    .padding(16)
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private var headerBar: some View {
        HStack {
            Button(L10n.tr("Cancel", zh: "取消"), action: onCancel)
                .font(.subheadline)
                .foregroundStyle(.white.opacity(0.75))
                .disabled(viewModel.isSaving)

            Spacer()

            HStack(spacing: 6) {
                Image(systemName: "paperplane.circle.fill")
                    .foregroundStyle(Color(red: 0.34, green: 0.72, blue: 1.0))
                Text(L10n.tr("Send to CoByte", zh: "发送到 CoByte"))
                    .font(.headline)
                    .foregroundStyle(.white)
            }

            Spacer()

            Button(action: onSave) {
                if viewModel.isSaving {
                    ProgressView()
                        .controlSize(.small)
                        .tint(.white)
                } else {
                    Text(viewModel.didSave ? L10n.tr("Done", zh: "完成") : L10n.tr("Queue", zh: "加入队列"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(
                            viewModel.canSubmit
                                ? Color(red: 0.34, green: 0.72, blue: 1.0)
                                : .white.opacity(0.35)
                        )
                }
            }
            .disabled(!viewModel.canSubmit)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    private var noteCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n.tr("Optional Note", zh: "补充说明（可选）"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white.opacity(0.65))

            TextField(
                L10n.tr("Add instructions or context for your agent...", zh: "为智能体补充指令或上下文…"),
                text: $viewModel.noteText,
                axis: .vertical
            )
            .lineLimit(3...6)
            .font(.subheadline)
            .foregroundStyle(.white)
            .padding(10)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    private var sharedSummaryCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(L10n.tr("Shared Content", zh: "分享的内容"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white.opacity(0.65))

            if let urlString = viewModel.extractedURLString {
                HStack(spacing: 8) {
                    Image(systemName: "link")
                        .foregroundStyle(Color(red: 0.34, green: 0.72, blue: 1.0))
                    Text(urlString)
                        .font(.caption.monospaced())
                        .foregroundStyle(.white.opacity(0.9))
                        .lineLimit(2)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            }

            if !viewModel.combinedPreviewText.isEmpty {
                Text(viewModel.combinedPreviewText)
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.85))
                    .lineLimit(6)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            }

            if !viewModel.attachments.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(viewModel.attachments) { file in
                        HStack(spacing: 10) {
                            Image(systemName: file.mimeType.hasPrefix("image/") ? "photo.fill" : "doc.fill")
                                .foregroundStyle(Color(red: 0.24, green: 0.86, blue: 0.56))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(file.fileName)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Text("\(file.mimeType) · \(ByteCountFormatter.string(fromByteCount: Int64(file.data.count), countStyle: .file))")
                                    .font(.caption2)
                                    .foregroundStyle(.white.opacity(0.55))
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(10)
                        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
                    }
                }
            }

            if viewModel.extractedURLString == nil
                && viewModel.combinedPreviewText.isEmpty
                && viewModel.attachments.isEmpty
            {
                Text(
                    L10n.tr(
                        "No supported text, URL, image, or file was attached.",
                        zh: "未附带受支持的文本、链接、图片或文件。"
                    )
                )
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.55))
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }
}
