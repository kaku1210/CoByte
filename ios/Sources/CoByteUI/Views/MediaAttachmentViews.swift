import CoByteCore
import Foundation
import SwiftUI
#if canImport(UIKit) && os(iOS)
import UIKit
#elseif canImport(AppKit) && os(macOS)
import AppKit
#endif

/// Horizontal strip of lazy-loaded encrypted image thumbnails and document chips attached to a message.
public struct MediaAttachmentStripView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let attachments: [RelayAttachmentItem]
    public let threadId: String
    public let cacheScope: String
    public let connector: RelayClientConnector?
    public let onInspectDocument: ((RelayAttachmentItem) -> Void)?

    @State private var activeLightboxItem: RelayAttachmentItem?

    public init(
        attachments: [RelayAttachmentItem],
        threadId: String = "",
        cacheScope: String = "default",
        connector: RelayClientConnector?,
        onInspectDocument: ((RelayAttachmentItem) -> Void)? = nil
    ) {
        self.attachments = attachments
        self.threadId = threadId
        self.cacheScope = cacheScope
        self.connector = connector
        self.onInspectDocument = onInspectDocument
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { item in
                    if item.mimeType.lowercased().hasPrefix("image/") {
                        Button {
                            CoByteHaptics.selection()
                            activeLightboxItem = item
                        } label: {
                            EncryptedThumbCard(
                                item: item,
                                threadId: threadId,
                                cacheScope: cacheScope,
                                connector: connector
                            )
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            CoByteHaptics.selection()
                            if let onInspectDocument {
                                onInspectDocument(item)
                            } else {
                                activeLightboxItem = item
                            }
                        } label: {
                            documentChip(item)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.vertical, 2)
        }
        .sheet(item: $activeLightboxItem) { item in
            MediaLightboxSheetView(
                item: item,
                threadId: threadId,
                cacheScope: cacheScope,
                connector: connector,
                onClose: { activeLightboxItem = nil }
            )
        }
    }

    private func documentChip(_ item: RelayAttachmentItem) -> some View {
        HStack(spacing: 8) {
            Image(systemName: iconName(for: item.mimeType))
                .font(.subheadline)
                .foregroundStyle(Color.accentColor)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.name)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(ByteCountFormatter.string(fromByteCount: Int64(item.sizeBytes), countStyle: .file))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(CoByteTheme.separator.opacity(0.5), lineWidth: 0.8)
        )
    }

    private func iconName(for mimeType: String) -> String {
        let lower = mimeType.lowercased()
        if lower.contains("pdf") { return "doc.richtext" }
        if lower.contains("json") || lower.contains("javascript") || lower.contains("text") { return "doc.text" }
        if lower.contains("zip") || lower.contains("archive") { return "doc.zipper" }
        return "paperclip"
    }
}

private struct EncryptedThumbCard: View {
    let item: RelayAttachmentItem
    let threadId: String
    let cacheScope: String
    let connector: RelayClientConnector?

    @State private var imageData: Data?
    @State private var failed = false

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10)
                .fill(CoByteTheme.surfaceSecondary)

            if let imageData, let swiftUIImage = Self.makeImage(from: imageData) {
                swiftUIImage
                    .resizable()
                    .scaledToFill()
            } else if failed {
                VStack(spacing: 4) {
                    Image(systemName: "photo")
                        .foregroundStyle(.secondary)
                    Text(item.name)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(6)
            } else {
                ProgressView()
                    .controlSize(.small)
            }
        }
        .frame(width: 96, height: 96)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(CoByteTheme.separator.opacity(0.45), lineWidth: 0.8)
        )
        .task(id: "\(cacheScope)::\(item.id)") {
            guard imageData == nil else { return }
            do {
                imageData = try await MediaTransferCoordinator.shared.loadThumbnail(
                    item: item,
                    scope: cacheScope,
                    threadId: threadId,
                    connector: connector
                )
            } catch {
                failed = true
            }
        }
    }

    static func makeImage(from data: Data) -> Image? {
        #if canImport(UIKit) && os(iOS)
        return UIImage(data: data).map { Image(uiImage: $0) }
        #elseif canImport(AppKit) && os(macOS)
        return NSImage(data: data).map { Image(nsImage: $0) }
        #else
        return nil
        #endif
    }
}

/// Full-resolution offline-first lightbox viewer with pinch-to-zoom, leased local file share, and automatic cleanup.
public struct MediaLightboxSheetView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let item: RelayAttachmentItem
    public let threadId: String
    public let cacheScope: String
    public let connector: RelayClientConnector?
    public let onClose: () -> Void

    @State private var fullData: Data?
    @State private var progress: Double = 0
    @State private var errorMessage: LocalizedBannerMessage?
    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var shareFileURL: URL?
    @State private var activeLease: MediaCacheFileLease?
    @State private var ephemeralTempDir: URL?

    public init(
        item: RelayAttachmentItem,
        threadId: String = "",
        cacheScope: String = "default",
        connector: RelayClientConnector?,
        onClose: @escaping () -> Void
    ) {
        self.item = item
        self.threadId = threadId
        self.cacheScope = cacheScope
        self.connector = connector
        self.onClose = onClose
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()

                if let fullData {
                    if item.mimeType.lowercased().hasPrefix("image/"),
                       let img = EncryptedThumbCard.makeImage(from: fullData)
                    {
                        img
                            .resizable()
                            .scaledToFit()
                            .scaleEffect(scale)
                            .gesture(
                                MagnificationGesture()
                                    .onChanged { value in
                                        scale = min(5.0, max(1.0, lastScale * value))
                                    }
                                    .onEnded { _ in
                                        lastScale = scale
                                    }
                            )
                            .onTapGesture(count: 2) {
                                withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                                    scale = scale > 1.2 ? 1.0 : 2.5
                                    lastScale = scale
                                }
                            }
                    } else if let text = String(data: fullData, encoding: .utf8) {
                        ScrollView([.vertical, .horizontal]) {
                            Text(text)
                                .font(.system(size: 13, design: .monospaced))
                                .foregroundStyle(.white)
                                .padding()
                                .textSelection(.enabled)
                        }
                    } else {
                        VStack(spacing: 10) {
                            Image(systemName: "doc.fill")
                                .font(.largeTitle)
                                .foregroundStyle(.white)
                            Text(item.name)
                                .foregroundStyle(.white)
                            Text(ByteCountFormatter.string(fromByteCount: Int64(fullData.count), countStyle: .file))
                                .font(.caption)
                                .foregroundStyle(.white.opacity(0.7))
                        }
                    }
                } else if let errorMessage {
                    VStack(spacing: 12) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.largeTitle)
                            .foregroundStyle(.orange)
                        Text(errorMessage.text(in: language.resolvedLocale))
                            .font(.footnote)
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                    }
                } else {
                    VStack(spacing: 12) {
                        ProgressView(value: progress)
                            .frame(width: 180)
                            .tint(.white)
                        Text(L10n.tr("Decrypting attachment (\(Int(progress * 100))%)...", zh: "正在解密附件（\(Int(progress * 100))%）..."))
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.8))
                    }
                }
            }
            .navigationTitle(item.name)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Done", zh: "完成")) { onClose() }
                }
                if let shareFileURL {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: shareFileURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel(L10n.tr("Share", zh: "分享"))
                    }
                }
            }
            .task(id: "\(cacheScope)::\(item.id)") {
                await downloadChunks()
            }
            .onDisappear {
                releaseResources()
            }
        }
    }

    @MainActor
    private func downloadChunks() async {
        do {
            let (bytes, lease) = try await MediaTransferCoordinator.shared.loadOriginal(
                item: item,
                scope: cacheScope,
                threadId: threadId,
                connector: connector,
                onProgress: { value in
                    Task { @MainActor in
                        progress = value
                    }
                }
            )
            fullData = bytes
            if let lease {
                activeLease?.release()
                activeLease = lease
                shareFileURL = lease.fileURL
            } else {
                let tempDir = FileManager.default.temporaryDirectory
                    .appendingPathComponent("CoByteShareTemp", isDirectory: true)
                    .appendingPathComponent(UUID().uuidString, isDirectory: true)
                try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
                let safeName = item.name.replacingOccurrences(of: "/", with: "_")
                let tempURL = tempDir.appendingPathComponent(safeName.isEmpty ? "attachment.bin" : safeName)
                #if os(iOS)
                try? bytes.write(to: tempURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                #else
                try? bytes.write(to: tempURL, options: [.atomic])
                #endif
                ephemeralTempDir = tempDir
                shareFileURL = tempURL
            }
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Could not load attachment", zh: "无法加载附件", error: error)
        }
    }

    @MainActor
    private func releaseResources() {
        activeLease?.release()
        activeLease = nil
        if let ephemeralTempDir {
            try? FileManager.default.removeItem(at: ephemeralTempDir)
            self.ephemeralTempDir = nil
        }
    }
}

/// Renders optimistic `PersistentOutbox` delivery status pills (`🕒 / ↻ / ✓ / ⚠`) with Retry & Discard actions.
public struct OutboxMessageRowView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let item: PersistentOutboxItem
    public let onRetry: (String) -> Void
    public let onDiscard: (String) -> Void

    public init(
        item: PersistentOutboxItem,
        onRetry: @escaping (String) -> Void,
        onDiscard: @escaping (String) -> Void
    ) {
        self.item = item
        self.onRetry = onRetry
        self.onDiscard = onDiscard
    }

    private var messageText: String {
        if case .string(let text) = item.payload["text"] {
            return text
        }
        return item.op
    }

    public var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 5) {
                Text(messageText)
                    .font(.body)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(Color.accentColor.opacity(item.status.isTerminalFailure ? 0.14 : 0.22))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(
                                item.status.isTerminalFailure ? Color.red.opacity(0.6) : Color.clear,
                                lineWidth: 1
                            )
                    )

                HStack(spacing: 8) {
                    switch item.status {
                    case .queued:
                        Text(L10n.tr("\(item.status.badgeSymbol) Queued offline", zh: "\(item.status.badgeSymbol) 离线排队中"))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    case .sending:
                        HStack(spacing: 4) {
                            ProgressView()
                                .controlSize(.mini)
                            Text(L10n.tr("\(item.status.badgeSymbol) Sending...", zh: "\(item.status.badgeSymbol) 发送中..."))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    case .sent:
                        Text(L10n.tr("\(item.status.badgeSymbol) Sent", zh: "\(item.status.badgeSymbol) 已发送"))
                            .font(.caption2)
                            .foregroundStyle(.green)
                    case .failed(let reason):
                        Text(L10n.tr("\(item.status.badgeSymbol) Failed: \(reason)", zh: "\(item.status.badgeSymbol) 发送失败：\(reason)"))
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .lineLimit(1)
                        Button(L10n.tr("Retry", zh: "重试")) {
                            CoByteHaptics.selection()
                            onRetry(item.commandId)
                        }
                        .font(.caption2.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.mini)

                        Button(L10n.tr("Discard", zh: "丢弃"), role: .destructive) {
                            CoByteHaptics.warning()
                            onDiscard(item.commandId)
                        }
                        .font(.caption2.weight(.semibold))
                        .buttonStyle(.plain)
                        .foregroundStyle(.red)
                    }
                }
            }
        }
    }
}
