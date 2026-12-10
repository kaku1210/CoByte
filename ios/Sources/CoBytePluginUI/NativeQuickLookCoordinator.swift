import CoByteCore
import Foundation
import SwiftUI

#if os(iOS) && canImport(QuickLook) && canImport(UIKit)
import QuickLook
import UIKit
#endif

/// Represents a protected temporary or cached-lease file prepared for native Quick Look presentation.
public struct NativeQuickLookPreviewItem: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let fileURL: URL
    public let directoryURL: URL
    public let title: String
    public let byteCount: Int
    public let isCachedLease: Bool

    public init(
        id: UUID = UUID(),
        fileURL: URL,
        directoryURL: URL,
        title: String,
        byteCount: Int,
        isCachedLease: Bool = false
    ) {
        self.id = id
        self.fileURL = fileURL
        self.directoryURL = directoryURL
        self.title = title
        self.byteCount = byteCount
        self.isCachedLease = isCachedLease
    }
}

public enum NativeQuickLookError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case notConnected
    case missingTarget
    case missingProjectContext
    case emptyPayload
    case remoteReadFailed(LocalizedText)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .notConnected:
            return L10n.tr(
                "Connect to a CoByte host to preview files.",
                zh: "请先连接到 CoByte 主机以预览文件。",
                locale: locale
            )
        case .missingTarget:
            return L10n.tr(
                "Quick Look request requires a filePath or attachmentId.",
                zh: "快速查看请求需要提供文件路径或附件 ID。",
                locale: locale
            )
        case .missingProjectContext:
            return L10n.tr(
                "Project context is required to read a workspace file.",
                zh: "读取工作区文件需要项目上下文。",
                locale: locale
            )
        case .emptyPayload:
            return L10n.tr(
                "The requested file has no previewable content.",
                zh: "请求的文件没有可预览的内容。",
                locale: locale
            )
        case .remoteReadFailed(let detail):
            return detail.localized(in: locale)
        }
    }
}

/// Thread-safe tracker ensuring temporary Quick Look directories are deleted and cached file leases are released
/// even if the coordinator is deallocated mid-preview.
private final class QuickLookTempCleanupBox: @unchecked Sendable {
    private let lock = NSLock()
    private var directoryURL: URL?
    private var activeLease: MediaCacheFileLease?

    func trackTempDirectory(_ url: URL?) {
        lock.lock()
        let previousDir = directoryURL
        let previousLease = activeLease
        directoryURL = url
        activeLease = nil
        lock.unlock()

        previousLease?.release()
        if let previousDir, previousDir != url {
            try? FileManager.default.removeItem(at: previousDir)
        }
    }

    func trackLease(_ lease: MediaCacheFileLease?) {
        lock.lock()
        let previousDir = directoryURL
        let previousLease = activeLease
        directoryURL = nil
        activeLease = lease
        lock.unlock()

        previousLease?.release()
        if let previousDir {
            try? FileManager.default.removeItem(at: previousDir)
        }
    }

    func clear() {
        trackTempDirectory(nil)
    }

    deinit {
        clear()
    }
}

/// Fetches remote workspace files (`fs.ops` `read`) or attachments (`LocalMediaCache` / `media.chunk`) over E2EE,
/// presents leased cached files directly (or protected temp files when uncached), and cleans up on dismissal.
@MainActor
public final class NativeQuickLookCoordinator: ObservableObject {
    @Published public var activeItem: NativeQuickLookPreviewItem?
    @Published public var isLoading: Bool = false
    @Published public var errorMessage: LocalizedBannerMessage?

    private let tempCleanupBox = QuickLookTempCleanupBox()

    nonisolated public init() {}

    /// Loads the requested file/attachment (offline-first for attachments) and prepares a preview for `QLPreviewController`.
    public func openPreview(
        request: WebCoreQuickLookRequest,
        context: CoByteWorkbenchContext,
        connectionManager: AppConnectionManager
    ) async {
        if let attachmentId = request.attachmentId, !attachmentId.isEmpty {
            let resolvedName = request.fileName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? request.fileName!
                : attachmentId
            let item = RelayAttachmentItem(
                id: attachmentId,
                name: resolvedName,
                mimeType: request.mimeType ?? "application/octet-stream",
                sizeBytes: 0
            )
            await openAttachmentPreview(
                item: item,
                threadId: context.threadId ?? "",
                scope: connectionManager.activeCacheScope,
                connector: connectionManager.connector
            )
            return
        }

        guard let connector = connectionManager.connector else {
            errorMessage = LocalizedBannerMessage(error: NativeQuickLookError.notConnected)
            return
        }

        isLoading = true
        errorMessage = nil

        do {
            let (bytes, resolvedFileName) = try await fetchPreviewBytes(
                request: request,
                context: context,
                connector: connector
            )
            let item = try writeProtectedTempFile(
                bytes: bytes,
                preferredName: resolvedFileName,
                mimeType: request.mimeType
            )

            tempCleanupBox.trackTempDirectory(item.directoryURL)
            activeItem = item
            isLoading = false
        } catch is CancellationError {
            isLoading = false
        } catch {
            isLoading = false
            errorMessage = LocalizedBannerMessage(error: error)
        }
    }

    /// Loads an attachment offline-first through `MediaTransferCoordinator`, presenting a pinned `LocalMediaCache`
    /// lease directly whenever possible so `QLPreviewController` opens without extra disk copies.
    public func openAttachmentPreview(
        item: RelayAttachmentItem,
        threadId: String,
        scope: String,
        connector: RelayClientConnector?
    ) async {
        isLoading = true
        errorMessage = nil

        do {
            let (bytes, lease) = try await MediaTransferCoordinator.shared.loadOriginal(
                item: item,
                scope: scope,
                threadId: threadId,
                connector: connector
            )
            guard !bytes.isEmpty else {
                lease?.release()
                throw NativeQuickLookError.emptyPayload
            }
            if let lease {
                let preview = NativeQuickLookPreviewItem(
                    fileURL: lease.fileURL,
                    directoryURL: lease.fileURL.deletingLastPathComponent(),
                    title: Self.sanitizeFileName(item.name, mimeType: item.mimeType),
                    byteCount: bytes.count,
                    isCachedLease: true
                )
                tempCleanupBox.trackLease(lease)
                activeItem = preview
            } else {
                let tempItem = try writeProtectedTempFile(
                    bytes: bytes,
                    preferredName: item.name,
                    mimeType: item.mimeType
                )
                tempCleanupBox.trackTempDirectory(tempItem.directoryURL)
                activeItem = tempItem
            }
            isLoading = false
        } catch is CancellationError {
            isLoading = false
        } catch {
            isLoading = false
            errorMessage = LocalizedBannerMessage(error: error)
        }
    }

    /// Dismisses the active Quick Look item, releasing any cached file lease and deleting ephemeral temp directories.
    public func dismissAndCleanup() {
        if let item = activeItem {
            Self.cleanup(item)
        }
        tempCleanupBox.clear()
        activeItem = nil
    }

    /// Removes the temporary Quick Look folder from disk (never removes shared `LocalMediaCache` directories).
    public static func cleanup(_ item: NativeQuickLookPreviewItem) {
        guard !item.isCachedLease else { return }
        try? FileManager.default.removeItem(at: item.directoryURL)
    }

    // MARK: - Remote Fetch & Protected Temp File Creation

    private func fetchPreviewBytes(
        request: WebCoreQuickLookRequest,
        context: CoByteWorkbenchContext,
        connector: RelayClientConnector
    ) async throws -> (Data, String) {
        if let filePath = request.filePath, !filePath.isEmpty {
            guard let projectId = request.projectId ?? context.projectId, !projectId.isEmpty else {
                throw NativeQuickLookError.missingProjectContext
            }
            let reply = try await connector.fsOps(
                action: "read",
                projectId: projectId,
                worktreePath: request.worktreePath ?? context.worktreePath,
                path: filePath
            )
            let data: Data
            if reply.encoding?.lowercased() == "base64" {
                guard let content = reply.content, let decoded = Data(base64Encoded: content) else {
                    throw NativeQuickLookError.remoteReadFailed(
                        LocalizedText("Failed to decode base64 file content.", zh: "解码 Base64 文件内容失败。")
                    )
                }
                data = decoded
            } else {
                data = Data((reply.content ?? "").utf8)
            }
            let defaultName = (filePath as NSString).lastPathComponent
            let resolvedName = request.fileName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? request.fileName!
                : defaultName
            return (data, resolvedName)
        }

        if let attachmentId = request.attachmentId, !attachmentId.isEmpty {
            let safeId = attachmentId
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? attachmentId
            let reply = try await connector.rpcHttp(
                method: "GET",
                path: "/api/attachments/\(safeId)"
            )
            guard (200...299).contains(reply.status), let data = reply.decodedBodyData() else {
                throw NativeQuickLookError.remoteReadFailed(
                    LocalizedText(
                        "Attachment preview failed (HTTP \(reply.status)).",
                        zh: "附件预览失败（HTTP \(reply.status)）。"
                    )
                )
            }
            let resolvedName = request.fileName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? request.fileName!
                : attachmentId
            return (data, resolvedName)
        }

        throw NativeQuickLookError.missingTarget
    }

    private func writeProtectedTempFile(
        bytes: Data,
        preferredName: String,
        mimeType: String?
    ) throws -> NativeQuickLookPreviewItem {
        let id = UUID()
        let baseTemp = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteQuickLook", isDirectory: true)
            .appendingPathComponent(id.uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: baseTemp, withIntermediateDirectories: true)

        let sanitizedName = Self.sanitizeFileName(preferredName, mimeType: mimeType)
        let fileURL = baseTemp.appendingPathComponent(sanitizedName, isDirectory: false)

        #if os(iOS)
        try bytes.write(
            to: fileURL,
            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: fileURL.path
        )
        #else
        try bytes.write(to: fileURL, options: [.atomic])
        #endif

        return NativeQuickLookPreviewItem(
            id: id,
            fileURL: fileURL,
            directoryURL: baseTemp,
            title: sanitizedName,
            byteCount: bytes.count
        )
    }

    nonisolated internal static func sanitizeFileName(_ rawName: String, mimeType: String?) -> String {
        let baseComponent = (rawName.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
        let cleaned = baseComponent
            .components(separatedBy: CharacterSet(charactersIn: "/:\\\0\n\r\t"))
            .joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        var fileName = (cleaned.isEmpty || cleaned == "." || cleaned == "..") ? "preview" : cleaned
        let ext = (fileName as NSString).pathExtension
        if ext.isEmpty, let inferred = inferredExtension(forMimeType: mimeType) {
            fileName += ".\(inferred)"
        }
        return fileName
    }

    nonisolated private static func inferredExtension(forMimeType mimeType: String?) -> String? {
        guard let lower = mimeType?.lowercased().split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) else {
            return nil
        }
        switch lower {
        case "application/pdf":
            return "pdf"
        case "image/png":
            return "png"
        case "image/jpeg", "image/jpg":
            return "jpg"
        case "image/webp":
            return "webp"
        case "image/gif":
            return "gif"
        case "image/svg+xml":
            return "svg"
        case "text/markdown":
            return "md"
        case "text/html":
            return "html"
        case "application/json":
            return "json"
        case "text/plain":
            return "txt"
        case "text/csv":
            return "csv"
        default:
            return nil
        }
    }
}

/// SwiftUI wrapper presenting native `QLPreviewController` on iOS (and a clean fallback sheet on macOS).
public struct NativeQuickLookSheetView: View {
    @ObservedObject private var language = AppLanguageController.shared
    public let item: NativeQuickLookPreviewItem
    public let onDismiss: () -> Void

    public init(item: NativeQuickLookPreviewItem, onDismiss: @escaping () -> Void) {
        self.item = item
        self.onDismiss = onDismiss
    }

    public var body: some View {
        #if os(iOS) && canImport(QuickLook) && canImport(UIKit)
        NavigationStack {
            QLPreviewControllerRepresentable(fileURL: item.fileURL)
                .navigationTitle(item.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(L10n.tr("Done", zh: "完成"), action: onDismiss)
                    }
                }
        }
        .onDisappear {
            onDismiss()
        }
        #else
        VStack(spacing: 12) {
            HStack {
                Text(item.title)
                    .font(.headline)
                Spacer()
                Button(L10n.tr("Done", zh: "完成"), action: onDismiss)
            }
            Divider()
            if let text = try? String(contentsOf: item.fileURL, encoding: .utf8) {
                ScrollView {
                    Text(text)
                        .font(.system(size: 12, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                Text(L10n.tr("Binary file (\(item.byteCount) bytes)", zh: "二进制文件（\(item.byteCount) 字节）"))
                    .foregroundStyle(.secondary)
                Spacer()
            }
        }
        .padding()
        .frame(minWidth: 420, minHeight: 320)
        .onDisappear {
            onDismiss()
        }
        #endif
    }
}

#if os(iOS) && canImport(QuickLook) && canImport(UIKit)
private struct QLPreviewControllerRepresentable: UIViewControllerRepresentable {
    let fileURL: URL

    func makeCoordinator() -> Coordinator {
        Coordinator(fileURL: fileURL)
    }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        if context.coordinator.fileURL != fileURL {
            context.coordinator.fileURL = fileURL
            uiViewController.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var fileURL: URL

        init(fileURL: URL) {
            self.fileURL = fileURL
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
            1
        }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            fileURL as NSURL
        }
    }
}
#endif
