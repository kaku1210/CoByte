import CoByteCore
import Foundation

/// Workbench surfaces hosted inside the persistent S/M/L Sheet Detent layer (`L3`) or inline artifact cards.
public enum CoByteWorkbenchTab: String, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case gitDiff = "gitDiff"
    case terminal = "terminal"
    case files = "files"
    case pullRequests = "pullRequests"
    case browserPreview = "browserPreview"
    case controlCenter = "controlCenter"
    case serverSettings = "serverSettings"
    case htmlArtifact = "htmlArtifact"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .gitDiff:
            return "Git & Diff"
        case .terminal:
            return "Terminal"
        case .files:
            return "Files"
        case .pullRequests:
            return "PRs & Issues"
        case .browserPreview:
            return "Preview"
        case .controlCenter:
            return "Control Center"
        case .serverSettings:
            return "Server Settings"
        case .htmlArtifact:
            return "Artifact"
        }
    }

    public var systemImage: String {
        switch self {
        case .gitDiff:
            return "arrow.triangle.branch"
        case .terminal:
            return "terminal"
        case .files:
            return "folder"
        case .pullRequests:
            return "arrow.triangle.pull"
        case .browserPreview:
            return "safari"
        case .controlCenter:
            return "slider.horizontal.3"
        case .serverSettings:
            return "gearshape.2"
        case .htmlArtifact:
            return "doc.richtext"
        }
    }

    /// Surfaces with horizontal code scrolling, PTY gestures, or remote canvas touch MUST suppress edge-swipe-back.
    public var suppressesEdgeSwipeBack: Bool {
        switch self {
        case .gitDiff, .terminal, .files, .browserPreview, .htmlArtifact:
            return true
        case .pullRequests, .controlCenter, .serverSettings:
            return false
        }
    }
}

/// Three-tier persistent sheet detent levels replacing desktop Dockview split panes on iOS.
public enum CoByteSheetDetentLevel: String, CaseIterable, Codable, Hashable, Sendable {
    /// ~110pt status peek (live terminal tail, dirty git chips, task progress) yielding room to Composer without unmounting.
    case peek
    /// ~45% interactive half-sheet (change tree, quick settings, plugin switches).
    case half
    /// ~95% full-height workbench (interactive terminal, unified diff, browser preview, code viewer).
    case large
}

/// One-tap project action / quick command surfaced in the terminal bar and workbench peek strip.
public struct CoByteQuickCommandItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let command: String
    public let icon: String?

    public init(id: String, name: String, command: String, icon: String? = nil) {
        self.id = id
        self.name = name
        self.command = command
        self.icon = icon
    }
}

/// Line-range or file reference emitted from Diff / File Viewer back into the Super Composer (`@path:L10-L25`).
public struct CoByteWorkbenchCitation: Codable, Equatable, Hashable, Sendable {
    public let filePath: String
    public let startLine: Int?
    public let endLine: Int?
    public let snippet: String?

    public init(filePath: String, startLine: Int? = nil, endLine: Int? = nil, snippet: String? = nil) {
        self.filePath = filePath
        self.startLine = startLine
        self.endLine = endLine
        self.snippet = snippet
    }

    public var formattedMention: String {
        if let startLine, let endLine, endLine > startLine {
            return "@\(filePath):L\(startLine)-L\(endLine)"
        }
        if let startLine {
            return "@\(filePath):L\(startLine)"
        }
        return "@\(filePath)"
    }
}

/// Scoped workspace parameters passed from `CoByteUI` into `CoByteWorkbenchHostView`.
public struct CoByteWorkbenchContext: Equatable, Sendable {
    public let projectId: String?
    public let projectTitle: String?
    public let worktreePath: String?
    public let branch: String?
    public let threadId: String?
    public let initialFilePath: String?
    public let initialHtmlPayload: String?
    public let quickCommands: [CoByteQuickCommandItem]

    public init(
        projectId: String? = nil,
        projectTitle: String? = nil,
        worktreePath: String? = nil,
        branch: String? = nil,
        threadId: String? = nil,
        initialFilePath: String? = nil,
        initialHtmlPayload: String? = nil,
        quickCommands: [CoByteQuickCommandItem] = []
    ) {
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.worktreePath = worktreePath
        self.branch = branch
        self.threadId = threadId
        self.initialFilePath = initialFilePath
        self.initialHtmlPayload = initialHtmlPayload
        self.quickCommands = quickCommands
    }
}
