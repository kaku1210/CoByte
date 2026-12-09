import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI
import UniformTypeIdentifiers
#if canImport(PhotosUI)
import PhotosUI
#endif

/// Single-handed Super Composer supporting 1–7 line auto-expanding input, explicit Send/Stop Run,
/// PhotosPicker & FileImporter chunked E2EE uploads, Speech dictation, `/slash` workflow menus,
/// `@file` live workspace search mentions, and compact parameter/workbench pill triggers.
public struct SuperComposerView: View {
    public struct SlashCommandItem: Identifiable, Hashable, Sendable {
        public let id: String
        public let command: String
        public let summary: String

        public static var defaults: [SlashCommandItem] {
            [
                SlashCommandItem(id: "plan", command: "/plan", summary: L10n.tr("Plan before editing", zh: "编辑前先制定计划")),
                SlashCommandItem(id: "review", command: "/review", summary: L10n.tr("Review recent changes", zh: "审查近期变更")),
                SlashCommandItem(id: "compact", command: "/compact", summary: L10n.tr("Summarize & compact context", zh: "总结并压缩上下文")),
                SlashCommandItem(id: "clear", command: "/clear", summary: L10n.tr("Clear current draft", zh: "清空当前草稿")),
            ]
        }
    }

    @ObservedObject private var language = AppLanguageController.shared

    @Binding public var draftText: String
    @FocusState.Binding public var isFocused: Bool
    public let projectId: String?
    public let worktreePath: String?
    public let threadId: String?
    public let cacheScope: String
    public let modelSummaryLabel: String
    public let permissionLabel: String
    public let queuedCount: Int
    public let isWorkInProgress: Bool
    public let isSending: Bool
    public let isStopping: Bool
    public let isDisabled: Bool
    public let disabledPlaceholder: String
    public let connector: RelayClientConnector?
    public let onSend: (_ text: String, _ attachmentIds: [String]) -> Void
    public let onStopRun: () -> Void
    public let onOpenConfigSheet: () -> Void
    public let onOpenWorkbench: ((CoByteWorkbenchTab) -> Void)?

    @StateObject private var dictation = SpeechDictationController()
    @State private var uploadedAttachments: [RelayMediaUploadResult] = []
    @State private var isUploadingAttachment = false
    @State private var uploadProgress: Double = 0
    @State private var uploadError: LocalizedBannerMessage?
    @State private var isFileImporterPresented = false
    @State private var mentionResults: [RelayFsSearchResult] = []
    @State private var mentionSearchTask: Task<Void, Never>?
    @State private var dictationBaseDraft = ""

    #if canImport(PhotosUI)
    @State private var isPhotosPickerPresented = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    #endif

    public init(
        draftText: Binding<String>,
        isFocused: FocusState<Bool>.Binding,
        projectId: String? = nil,
        worktreePath: String? = nil,
        threadId: String? = nil,
        cacheScope: String = "default",
        modelSummaryLabel: String,
        permissionLabel: String,
        queuedCount: Int = 0,
        isWorkInProgress: Bool,
        isSending: Bool,
        isStopping: Bool,
        isDisabled: Bool,
        disabledPlaceholder: String = "Message CoByte...",
        connector: RelayClientConnector?,
        onSend: @escaping (_ text: String, _ attachmentIds: [String]) -> Void,
        onStopRun: @escaping () -> Void,
        onOpenConfigSheet: @escaping () -> Void,
        onOpenWorkbench: ((CoByteWorkbenchTab) -> Void)? = nil
    ) {
        self._draftText = draftText
        self._isFocused = isFocused
        self.projectId = projectId
        self.worktreePath = worktreePath
        self.threadId = threadId
        self.cacheScope = cacheScope
        self.modelSummaryLabel = modelSummaryLabel
        self.permissionLabel = permissionLabel
        self.queuedCount = queuedCount
        self.isWorkInProgress = isWorkInProgress
        self.isSending = isSending
        self.isStopping = isStopping
        self.isDisabled = isDisabled
        self.disabledPlaceholder = disabledPlaceholder
        self.connector = connector
        self.onSend = onSend
        self.onStopRun = onStopRun
        self.onOpenConfigSheet = onOpenConfigSheet
        self.onOpenWorkbench = onOpenWorkbench
    }

    private var activeSlashQuery: String? {
        guard let token = trailingToken(in: draftText), token.hasPrefix("/") else {
            return nil
        }
        return String(token.dropFirst()).lowercased()
    }

    private var filteredSlashCommands: [SlashCommandItem] {
        guard let query = activeSlashQuery else { return [] }
        if query.isEmpty {
            return SlashCommandItem.defaults
        }
        return SlashCommandItem.defaults.filter {
            $0.command.lowercased().contains(query) || $0.summary.lowercased().contains(query)
        }
    }

    private var activeAtMentionQuery: String? {
        guard let token = trailingToken(in: draftText),
              token.hasPrefix("@"),
              token.count >= 2
        else {
            return nil
        }
        return String(token.dropFirst())
    }

    private var canSend: Bool {
        guard !isSending && !isDisabled && !isUploadingAttachment else { return false }
        let hasText = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasText || !uploadedAttachments.isEmpty
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // /slash Command Menu
            if !filteredSlashCommands.isEmpty {
                slashMenuStrip
            }

            // @file Mention Autocomplete Menu
            if activeAtMentionQuery != nil && !mentionResults.isEmpty {
                fileMentionStrip
            }

            // Pending Upload Progress & Attached Chips
            if isUploadingAttachment || !uploadedAttachments.isEmpty || uploadError != nil || dictation.errorMessage != nil {
                attachmentsAndStatusStrip
            }

            // Compact Config & Workbench Pill Bar
            compactControlStrip

            // Main Multi-line Composer Input + Action Buttons
            HStack(alignment: .bottom, spacing: 8) {
                attachmentMenuButton

                TextField(
                    isDisabled
                        ? (disabledPlaceholder == "Message CoByte..."
                            ? L10n.tr("Message CoByte...", zh: "向 CoByte 发送消息...")
                            : disabledPlaceholder)
                        : L10n.tr("Message CoByte...", zh: "向 CoByte 发送消息..."),
                    text: $draftText,
                    axis: .vertical
                )
                .lineLimit(1...7)
                .focused($isFocused)
                .disabled(isDisabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(CoByteTheme.surfaceSecondary)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(
                            isFocused ? Color.accentColor.opacity(0.6) : CoByteTheme.separator.opacity(0.45),
                            lineWidth: 1
                        )
                )

                // Voice Dictation Button
                if dictation.isSupported && !isDisabled {
                    Button {
                        toggleDictation()
                    } label: {
                        Image(systemName: dictation.isRecording ? "waveform.circle.fill" : "mic")
                            .font(.title3)
                            .foregroundStyle(dictation.isRecording ? .red : .secondary)
                            .frame(width: 34, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(dictation.isRecording ? L10n.tr("Stop Dictation", zh: "停止语音输入") : L10n.tr("Start Dictation", zh: "开始语音输入"))
                }

                // Stop Run Button (when running)
                if connector != nil && isWorkInProgress {
                    Button(role: .destructive) {
                        CoByteHaptics.warning()
                        onStopRun()
                    } label: {
                        Group {
                            if isStopping {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "stop.fill")
                                    .font(.subheadline.weight(.bold))
                            }
                        }
                        .frame(width: 36, height: 36)
                        .background(Circle().fill(Color.red.opacity(0.16)))
                        .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .disabled(isStopping || isDisabled)
                    .accessibilityLabel(L10n.tr("Stop Run", zh: "停止运行"))
                }

                // Explicit Send Button (so Return inserts newline cleanly on iOS!)
                Button {
                    dispatchSend()
                } label: {
                    Group {
                        if isSending {
                            ProgressView()
                                .controlSize(.small)
                                .tint(.white)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.bold))
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(canSend ? Color.accentColor : CoByteTheme.surfaceTertiary))
                    .foregroundStyle(canSend ? Color.white : .secondary)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(L10n.tr("Send Message", zh: "发送消息"))
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 10)
        }
        .padding(.top, 6)
        .background(CoByteTheme.surfacePrimary)
        .overlay(alignment: .top) {
            Divider()
        }
        .fileImporter(
            isPresented: $isFileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: false
        ) { result in
            handleFileImport(result)
        }
        #if canImport(PhotosUI)
        .photosPicker(
            isPresented: $isPhotosPickerPresented,
            selection: $selectedPhotoItem,
            matching: .images
        )
        .onChange(of: selectedPhotoItem) { _, nextItem in
            guard let nextItem else { return }
            selectedPhotoItem = nil
            Task { @MainActor in
                await uploadSelectedPhoto(nextItem)
            }
        }
        #endif
        .onChange(of: draftText) { _, _ in
            scheduleMentionSearchIfNeeded()
        }
        .onDisappear {
            mentionSearchTask?.cancel()
            if dictation.isRecording {
                dictation.stop()
            }
        }
    }

    // MARK: - Subviews

    private var compactControlStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    CoByteHaptics.selection()
                    isFocused = false
                    onOpenConfigSheet()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.caption2)
                        Text(modelSummaryLabel)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                        Text("·")
                            .foregroundStyle(.tertiary)
                        Text(permissionLabel)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                    .foregroundStyle(.primary)
                }
                .buttonStyle(.plain)

                if queuedCount > 0 {
                    Button {
                        CoByteHaptics.selection()
                        isFocused = false
                        onOpenConfigSheet()
                    } label: {
                        Label(
                            L10n.tr("\(queuedCount) Queued · Steer", zh: "\(queuedCount) 条排队 · 立即引导"),
                            systemImage: "bolt.circle.fill"
                        )
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(Color.orange.opacity(0.16)))
                        .foregroundStyle(.orange)
                    }
                    .buttonStyle(.plain)
                }

                if let onOpenWorkbench {
                    Button {
                        CoByteHaptics.detentSnap()
                        isFocused = false
                        onOpenWorkbench(.terminal)
                    } label: {
                        Label(L10n.tr("Terminal", zh: "终端"), systemImage: "terminal")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)

                    Button {
                        CoByteHaptics.detentSnap()
                        isFocused = false
                        onOpenWorkbench(.gitDiff)
                    } label: {
                        Label(L10n.tr("Diff", zh: "差异"), systemImage: "arrow.triangle.branch")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
        }
    }

    @ViewBuilder
    private var attachmentMenuButton: some View {
        Menu {
            #if canImport(PhotosUI)
            Button {
                isPhotosPickerPresented = true
            } label: {
                Label(L10n.tr("Photo Library", zh: "相册"), systemImage: "photo.on.rectangle")
            }
            #endif

            Button {
                isFileImporterPresented = true
            } label: {
                Label(L10n.tr("Choose File", zh: "选择文件"), systemImage: "doc")
            }
        } label: {
            Image(systemName: "plus.circle.fill")
                .font(.title2)
                .foregroundStyle(isDisabled || connector == nil ? .tertiary : .secondary)
                .frame(width: 34, height: 36)
        }
        .disabled(isDisabled || connector == nil || isUploadingAttachment)
        .accessibilityLabel(L10n.tr("Attach Image or File", zh: "添加图片或文件"))
    }

    private var slashMenuStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(filteredSlashCommands) { item in
                    Button {
                        CoByteHaptics.selection()
                        applySlashCommand(item)
                    } label: {
                        HStack(spacing: 4) {
                            Text(item.command)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                            Text(item.summary)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
        }
    }

    private var fileMentionStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(mentionResults) { match in
                    Button {
                        CoByteHaptics.selection()
                        replaceTrailingToken(with: "@\(match.path) ")
                        mentionResults = []
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "doc.text")
                                .font(.caption2)
                                .foregroundStyle(Color.accentColor)
                            Text(match.path)
                                .font(.caption2.monospaced())
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
        }
    }

    private var attachmentsAndStatusStrip: some View {
        VStack(alignment: .leading, spacing: 4) {
            if isUploadingAttachment {
                HStack(spacing: 8) {
                    ProgressView(value: uploadProgress)
                        .frame(width: 110)
                    Text(L10n.tr("Encrypting & uploading \(Int(uploadProgress * 100))%...", zh: "正在加密上传 \(Int(uploadProgress * 100))%..."))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 12)
            }

            if !uploadedAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(uploadedAttachments, id: \.attachmentId) { item in
                            HStack(spacing: 5) {
                                Image(systemName: item.mimeType.hasPrefix("image/") ? "photo" : "paperclip")
                                    .font(.caption2)
                                    .foregroundStyle(Color.accentColor)
                                Text(item.name)
                                    .font(.caption2.weight(.medium))
                                    .lineLimit(1)
                                Button {
                                    uploadedAttachments.removeAll { $0.attachmentId == item.attachmentId }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            if let err = uploadError ?? dictation.errorMessage {
                Text(err.text(in: language.resolvedLocale))
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 12)
            }
        }
    }

    // MARK: - Actions & Helpers

    private func dispatchSend() {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !uploadedAttachments.isEmpty else { return }
        if dictation.isRecording {
            dictation.stop()
        }
        let ids = uploadedAttachments.map(\.attachmentId)
        let textToSend = trimmed.isEmpty
            ? L10n.tr("Attached \(ids.count) \(ids.count == 1 ? "file" : "files").", zh: "已附加 \(ids.count) 个文件。")
            : trimmed
        uploadedAttachments = []
        uploadError = nil
        mentionResults = []
        CoByteHaptics.success()
        onSend(textToSend, ids)
    }

    private func applySlashCommand(_ item: SlashCommandItem) {
        if item.command == "/clear" {
            draftText = ""
            return
        }
        replaceTrailingToken(with: "\(item.command) ")
    }

    private func toggleDictation() {
        if dictation.isRecording {
            dictation.stop()
            return
        }
        dictationBaseDraft = draftText
        dictation.toggle { partial in
            let prefix = dictationBaseDraft.isEmpty ? "" : "\(dictationBaseDraft) "
            draftText = prefix + partial
        }
    }

    private func scheduleMentionSearchIfNeeded() {
        mentionSearchTask?.cancel()
        guard let query = activeAtMentionQuery,
              let connector,
              let projectId,
              !projectId.isEmpty
        else {
            mentionResults = []
            return
        }
        let wtPath = worktreePath
        mentionSearchTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 180_000_000)
            guard !Task.isCancelled else { return }
            do {
                let reply = try await connector.fsOps(
                    action: "search",
                    projectId: projectId,
                    worktreePath: wtPath,
                    query: query,
                    limit: 8
                )
                guard !Task.isCancelled else { return }
                mentionResults = reply.results ?? []
            } catch {
                mentionResults = []
            }
        }
    }

    #if canImport(PhotosUI)
    @MainActor
    private func uploadSelectedPhoto(_ item: PhotosPickerItem) async {
        guard let connector else { return }
        isUploadingAttachment = true
        uploadProgress = 0
        uploadError = nil
        defer { isUploadingAttachment = false }
        do {
            guard let data = try await item.loadTransferable(type: Data.self), !data.isEmpty else {
                uploadError = LocalizedBannerMessage("Selected photo could not be read.", zh: "无法读取所选照片。")
                return
            }
            let mimeType = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
            let fileName = "photo-\(Int(Date().timeIntervalSince1970)).\(ext)"
            let result = try await connector.uploadAttachment(
                fileName: fileName,
                mimeType: mimeType,
                data: data,
                onProgress: { p in
                    Task { @MainActor in
                        uploadProgress = p
                    }
                }
            )
            uploadedAttachments.append(result)
            if let threadId, !threadId.isEmpty {
                await LocalMediaCache.shared.stageOutboundUpload(
                    data: data,
                    scope: cacheScope,
                    threadId: threadId,
                    fileName: result.name,
                    mimeType: result.mimeType
                )
            }
            CoByteHaptics.success()
        } catch {
            uploadError = LocalizedBannerMessage(prefix: "Photo upload failed", zh: "照片上传失败", error: error)
            CoByteHaptics.rigidError()
        }
    }
    #endif

    private func handleFileImport(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let error):
            uploadError = LocalizedBannerMessage(prefix: "File selection failed", zh: "文件选择失败", error: error)
        case .success(let urls):
            guard let url = urls.first, let connector else { return }
            Task { @MainActor in
                isUploadingAttachment = true
                uploadProgress = 0
                uploadError = nil
                defer { isUploadingAttachment = false }

                let didAccess = url.startAccessingSecurityScopedResource()
                defer {
                    if didAccess {
                        url.stopAccessingSecurityScopedResource()
                    }
                }
                do {
                    let data = try await Task.detached(priority: .userInitiated) {
                        try Data(contentsOf: url)
                    }.value
                    let utType = UTType(filenameExtension: url.pathExtension)
                    let mimeType = utType?.preferredMIMEType ?? "application/octet-stream"
                    let uploaded = try await connector.uploadAttachment(
                        fileName: url.lastPathComponent,
                        mimeType: mimeType,
                        data: data,
                        onProgress: { p in
                            Task { @MainActor in
                                uploadProgress = p
                            }
                        }
                    )
                    uploadedAttachments.append(uploaded)
                    if let threadId, !threadId.isEmpty {
                        await LocalMediaCache.shared.stageOutboundUpload(
                            data: data,
                            scope: cacheScope,
                            threadId: threadId,
                            fileName: uploaded.name,
                            mimeType: uploaded.mimeType
                        )
                    }
                    CoByteHaptics.success()
                } catch {
                    uploadError = LocalizedBannerMessage(prefix: "File upload failed", zh: "文件上传失败", error: error)
                    CoByteHaptics.rigidError()
                }
            }
        }
    }

    private func trailingToken(in text: String) -> String? {
        guard !text.isEmpty, !text.hasSuffix(" "), !text.hasSuffix("\n") else { return nil }
        let parts = text.split(whereSeparator: { $0.isWhitespace })
        return parts.last.map(String.init)
    }

    private func replaceTrailingToken(with replacement: String) {
        if let lastSpace = draftText.lastIndex(where: { $0.isWhitespace }) {
            let prefixEnd = draftText.index(after: lastSpace)
            draftText = String(draftText[..<prefixEnd]) + replacement
        } else {
            draftText = replacement
        }
    }
}
