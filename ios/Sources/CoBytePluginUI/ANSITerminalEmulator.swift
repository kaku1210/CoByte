import Foundation

/// Terminal foreground/background color parsed from ANSI SGR escape sequences.
public enum TerminalColor: Equatable, Hashable, Sendable {
    case defaultForeground
    case defaultBackground
    case ansi(UInt8)
    case palette256(UInt8)
    case rgb(r: UInt8, g: UInt8, b: UInt8)

    /// Normalized sRGB components (`0.0...1.0`) suitable for rendering on iOS and macOS dark terminal surfaces.
    public var rgbComponents: (r: Double, g: Double, b: Double) {
        switch self {
        case .defaultForeground:
            return (0.90, 0.93, 0.96)
        case .defaultBackground:
            return (0.05, 0.07, 0.09)
        case .ansi(let index):
            return Self.standard16RGB(index)
        case .palette256(let index):
            return Self.xterm256RGB(index)
        case .rgb(let r, let g, let b):
            return (Double(r) / 255.0, Double(g) / 255.0, Double(b) / 255.0)
        }
    }

    private static func standard16RGB(_ rawIndex: UInt8) -> (r: Double, g: Double, b: Double) {
        let palette: [(UInt8, UInt8, UInt8)] = [
            (30, 34, 42),     // 0: Black
            (248, 81, 73),    // 1: Red
            (63, 185, 80),    // 2: Green
            (210, 153, 34),   // 3: Yellow
            (88, 166, 255),   // 4: Blue
            (188, 140, 255),  // 5: Magenta
            (57, 197, 207),   // 6: Cyan
            (201, 209, 217),  // 7: White
            (110, 118, 129),  // 8: Bright Black
            (255, 123, 114),  // 9: Bright Red
            (86, 211, 100),   // 10: Bright Green
            (227, 179, 65),   // 11: Bright Yellow
            (121, 192, 255),  // 12: Bright Blue
            (210, 168, 255),  // 13: Bright Magenta
            (86, 212, 221),   // 14: Bright Cyan
            (240, 246, 252),  // 15: Bright White
        ]
        let clamped = Int(min(rawIndex, 15))
        let entry = palette[clamped]
        return (Double(entry.0) / 255.0, Double(entry.1) / 255.0, Double(entry.2) / 255.0)
    }

    private static func xterm256RGB(_ index: UInt8) -> (r: Double, g: Double, b: Double) {
        if index < 16 {
            return standard16RGB(index)
        }
        if index <= 231 {
            let offset = Int(index) - 16
            let rLevel = offset / 36
            let gLevel = (offset % 36) / 6
            let bLevel = offset % 6
            let cube: [UInt8] = [0, 95, 135, 175, 215, 255]
            return (
                Double(cube[rLevel]) / 255.0,
                Double(cube[gLevel]) / 255.0,
                Double(cube[bLevel]) / 255.0
            )
        }
        let gray = 8 + (Int(index) - 232) * 10
        let level = Double(min(255, max(0, gray))) / 255.0
        return (level, level, level)
    }
}

/// Active SGR text styling attributes for a terminal cell or styled run.
public struct TerminalTextStyle: Equatable, Hashable, Sendable {
    public var foreground: TerminalColor?
    public var background: TerminalColor?
    public var isBold: Bool
    public var isDim: Bool
    public var isItalic: Bool
    public var isUnderline: Bool
    public var isInverse: Bool

    public static let `default` = TerminalTextStyle()

    public init(
        foreground: TerminalColor? = nil,
        background: TerminalColor? = nil,
        isBold: Bool = false,
        isDim: Bool = false,
        isItalic: Bool = false,
        isUnderline: Bool = false,
        isInverse: Bool = false
    ) {
        self.foreground = foreground
        self.background = background
        self.isBold = isBold
        self.isDim = isDim
        self.isItalic = isItalic
        self.isUnderline = isUnderline
        self.isInverse = isInverse
    }

    /// Effective foreground color accounting for SGR inverse mode.
    public var effectiveForeground: TerminalColor {
        if isInverse {
            return background ?? .defaultBackground
        }
        return foreground ?? .defaultForeground
    }

    /// Effective background color accounting for SGR inverse mode (`nil` when transparent default).
    public var effectiveBackground: TerminalColor? {
        if isInverse {
            return foreground ?? .defaultForeground
        }
        return background
    }
}

/// Contiguous run of characters sharing identical terminal styling.
public struct TerminalStyledRun: Equatable, Hashable, Sendable {
    public var text: String
    public var style: TerminalTextStyle

    public init(text: String, style: TerminalTextStyle = .default) {
        self.text = text
        self.style = style
    }
}

/// Single rendered line inside the terminal scrollback ring buffer.
public struct TerminalLine: Equatable, Hashable, Sendable, Identifiable {
    public let id: UInt64
    public var runs: [TerminalStyledRun]

    public init(id: UInt64, runs: [TerminalStyledRun] = []) {
        self.id = id
        self.runs = runs
    }

    /// Plain unstyled text content of the line.
    public var plainText: String {
        runs.map(\.text).joined()
    }

    /// True when the line contains no visible non-whitespace characters.
    public var isEmptyOrWhitespace: Bool {
        plainText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Special non-printable keys supported by the native touch terminal bar and keyboard encoder.
public enum TerminalSpecialKey: Equatable, Hashable, Sendable {
    case escape
    case tab
    case enter
    case backspace
    case arrowUp
    case arrowDown
    case arrowLeft
    case arrowRight
    case home
    case end
    case pageUp
    case pageDown
    case delete
}

/// Encodes Ctrl/Alt key chords and special terminal keys into VT100/xterm byte sequences.
public enum TerminalKeyEncoder {
    /// Encodes `Ctrl + <character>` into its ASCII control sequence when defined.
    public static func encodeControl(character: Character) -> String? {
        guard let ascii = character.asciiValue else { return nil }
        switch ascii {
        case 0x61...0x7A: // 'a'...'z'
            let scalar = UnicodeScalar(ascii - 0x60)
            return String(scalar)
        case 0x41...0x5A: // 'A'...'Z'
            let scalar = UnicodeScalar(ascii - 0x40)
            return String(scalar)
        case 0x40, 0x20: // '@' or ' ' -> NUL
            return "\u{00}"
        case 0x5B: // '[' -> ESC
            return "\u{1B}"
        case 0x5C: // '\' -> FS
            return "\u{1C}"
        case 0x5D: // ']' -> GS
            return "\u{1D}"
        case 0x5E: // '^' -> RS
            return "\u{1E}"
        case 0x5F: // '_' -> US
            return "\u{1F}"
        case 0x3F: // '?' -> DEL
            return "\u{7F}"
        default:
            return nil
        }
    }

    /// Encodes `Alt + <character>` by prefixing ESC (`\u{1B}`).
    public static func encodeAlt(character: Character) -> String {
        "\u{1B}\(character)"
    }

    /// Encodes a special terminal key with optional Ctrl/Alt modifiers.
    public static func encodeSpecial(
        _ key: TerminalSpecialKey,
        ctrl: Bool = false,
        alt: Bool = false
    ) -> String {
        let modifierCode: Int?
        switch (ctrl, alt) {
        case (false, false):
            modifierCode = nil
        case (false, true):
            modifierCode = 3
        case (true, false):
            modifierCode = 5
        case (true, true):
            modifierCode = 7
        }

        switch key {
        case .escape:
            return "\u{1B}"
        case .tab:
            return alt ? "\u{1B}\t" : "\t"
        case .enter:
            return alt ? "\u{1B}\n" : "\n"
        case .backspace:
            return alt ? "\u{1B}\u{7F}" : "\u{7F}"
        case .arrowUp:
            return modifierCode.map { "\u{1B}[1;\($0)A" } ?? "\u{1B}[A"
        case .arrowDown:
            return modifierCode.map { "\u{1B}[1;\($0)B" } ?? "\u{1B}[B"
        case .arrowRight:
            return modifierCode.map { "\u{1B}[1;\($0)C" } ?? "\u{1B}[C"
        case .arrowLeft:
            return modifierCode.map { "\u{1B}[1;\($0)D" } ?? "\u{1B}[D"
        case .home:
            return modifierCode.map { "\u{1B}[1;\($0)H" } ?? "\u{1B}[H"
        case .end:
            return modifierCode.map { "\u{1B}[1;\($0)F" } ?? "\u{1B}[F"
        case .pageUp:
            return modifierCode.map { "\u{1B}[5;\($0)~" } ?? "\u{1B}[5~"
        case .pageDown:
            return modifierCode.map { "\u{1B}[6;\($0)~" } ?? "\u{1B}[6~"
        case .delete:
            return modifierCode.map { "\u{1B}[3;\($0)~" } ?? "\u{1B}[3~"
        }
    }

    /// Applies active `ctrl` / `alt` modifiers to arbitrary text input.
    public static func encodeInput(_ text: String, ctrl: Bool, alt: Bool) -> String {
        guard !text.isEmpty else { return "" }
        if !ctrl && !alt {
            return text
        }
        var output = ""
        output.reserveCapacity(text.count * 2)
        for char in text {
            var encoded = String(char)
            if ctrl, let ctrlEncoded = encodeControl(character: char) {
                encoded = ctrlEncoded
            }
            if alt {
                output.append("\u{1B}")
            }
            output.append(encoded)
        }
        return output
    }
}

/// Pure Swift VT100/ANSI terminal state machine with a bounded line ring buffer.
/// Fully deterministic and cross-platform so it can be unit-tested on both iOS and macOS.
public struct ANSITerminalEmulator: Sendable {
    private struct Cell: Equatable, Sendable {
        var character: Character
        var style: TerminalTextStyle
    }

    private struct MutableLine: Sendable {
        let id: UInt64
        var cells: [Cell] = []

        func toTerminalLine() -> TerminalLine {
            guard !cells.isEmpty else {
                return TerminalLine(id: id, runs: [])
            }
            var runs: [TerminalStyledRun] = []
            runs.reserveCapacity(4)
            var currentStyle = cells[0].style
            var currentText = ""
            currentText.reserveCapacity(cells.count)

            for cell in cells {
                if cell.style == currentStyle {
                    currentText.append(cell.character)
                } else {
                    runs.append(TerminalStyledRun(text: currentText, style: currentStyle))
                    currentStyle = cell.style
                    currentText = String(cell.character)
                }
            }
            if !currentText.isEmpty {
                runs.append(TerminalStyledRun(text: currentText, style: currentStyle))
            }
            return TerminalLine(id: id, runs: runs)
        }
    }

    private enum ParserState: Equatable, Sendable {
        case ground
        case escape
        case csi(String)
        case osc(String)
        case oscEscape(String)
        case charsetDesignate
    }

    public let maxLines: Int
    public private(set) var windowTitle: String?
    public private(set) var currentStyle: TerminalTextStyle = .default
    public private(set) var cursorColumn: Int = 0

    private var buffer: [MutableLine]
    private var activeRowIndex: Int = 0
    private var nextLineId: UInt64 = 1
    private var parserState: ParserState = .ground

    public init(maxLines: Int = 2_000) {
        self.maxLines = max(1, maxLines)
        self.buffer = [MutableLine(id: 1)]
        self.nextLineId = 2
        self.activeRowIndex = 0
    }

    /// Snapshot of all lines currently retained in the bounded ring buffer.
    public var lines: [TerminalLine] {
        buffer.map { $0.toTerminalLine() }
    }

    /// Current line count retained in the ring buffer.
    public var lineCount: Int {
        buffer.count
    }

    /// Up to the last two non-empty lines in chronological order for the 110pt `.peek` terminal strip.
    public var lastTwoNonEmptyLines: [String] {
        var collected: [String] = []
        collected.reserveCapacity(2)
        for line in buffer.reversed() {
            let text = String(line.cells.map(\.character))
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                collected.append(text)
                if collected.count == 2 {
                    break
                }
            }
        }
        return collected.reversed()
    }

    /// Full plain-text output across all retained lines for clipboard copy.
    public var plainTextSnapshot: String {
        buffer
            .map { String($0.cells.map(\.character)) }
            .joined(separator: "\n")
    }

    /// Clears all buffered output and resets cursor/parser state while preserving monotonic line IDs.
    public mutating func clear() {
        let freshId = allocateLineId()
        buffer = [MutableLine(id: freshId)]
        activeRowIndex = 0
        cursorColumn = 0
        parserState = .ground
    }

    /// Feeds a UTF-8 output chunk from `terminal.session` into the VT100/ANSI state machine.
    public mutating func feed(_ chunk: String) {
        guard !chunk.isEmpty else { return }
        for scalar in chunk.unicodeScalars {
            processScalar(scalar)
        }
    }

    // MARK: - State Machine

    private mutating func processScalar(_ scalar: UnicodeScalar) {
        switch parserState {
        case .ground:
            processGround(scalar)

        case .escape:
            processEscape(scalar)

        case .csi(var params):
            let value = scalar.value
            if value >= 0x40 && value <= 0x7E {
                parserState = .ground
                executeCSI(params: params, finalByte: scalar)
            } else if value == 0x1B {
                // Interrupted CSI starting a fresh escape sequence.
                parserState = .escape
            } else if value < 0x20 {
                // Execute C0 control inside CSI if needed without corrupting params.
                processC0Control(scalar)
            } else {
                if params.count < 128 {
                    params.unicodeScalars.append(scalar)
                }
                parserState = .csi(params)
            }

        case .osc(var payload):
            if scalar.value == 0x07 {
                parserState = .ground
                executeOSC(payload)
            } else if scalar.value == 0x1B {
                parserState = .oscEscape(payload)
            } else {
                if payload.count < 512 {
                    payload.unicodeScalars.append(scalar)
                }
                parserState = .osc(payload)
            }

        case .oscEscape(let payload):
            if scalar == "\\" {
                parserState = .ground
                executeOSC(payload)
            } else {
                // Unexpected byte after ESC inside OSC: finish OSC and reprocess ESC dispatch.
                executeOSC(payload)
                parserState = .escape
                processEscape(scalar)
            }

        case .charsetDesignate:
            // Consume single charset designation byte (e.g., ESC ( B).
            parserState = .ground
        }
    }

    private mutating func processGround(_ scalar: UnicodeScalar) {
        switch scalar.value {
        case 0x1B: // ESC
            parserState = .escape
        case 0x0D: // CR: return to column 0 for in-place line overwrites / progress bars
            cursorColumn = 0
        case 0x0A, 0x0B, 0x0C: // LF / VT / FF
            advanceNewLine()
        case 0x08: // BS
            if cursorColumn > 0 {
                cursorColumn -= 1
            }
        case 0x09: // TAB (8-column stops)
            let nextTabStop = ((cursorColumn / 8) + 1) * 8
            while cursorColumn < nextTabStop {
                writePrintableCharacter(" ")
            }
        case 0x00...0x07, 0x0E...0x1A, 0x1C...0x1F, 0x7F:
            // Ignore non-printable control bytes (BEL, NUL, DEL, etc.).
            break
        default:
            writePrintableCharacter(Character(scalar))
        }
    }

    private mutating func processC0Control(_ scalar: UnicodeScalar) {
        switch scalar.value {
        case 0x0D:
            cursorColumn = 0
        case 0x0A:
            advanceNewLine()
        case 0x08:
            if cursorColumn > 0 {
                cursorColumn -= 1
            }
        default:
            break
        }
    }

    private mutating func processEscape(_ scalar: UnicodeScalar) {
        switch scalar {
        case "[":
            parserState = .csi("")
        case "]":
            parserState = .osc("")
        case "(", ")", "*", "+":
            parserState = .charsetDesignate
        case "c": // RIS: Full terminal reset
            currentStyle = .default
            clear()
        case "7", "8", "M", "D", "E", "=", ">", "\\":
            parserState = .ground
        default:
            parserState = .ground
        }
    }

    // MARK: - Buffer Operations

    private mutating func allocateLineId() -> UInt64 {
        let id = nextLineId
        nextLineId &+= 1
        return id
    }

    private mutating func advanceNewLine() {
        cursorColumn = 0
        if activeRowIndex + 1 < buffer.count {
            activeRowIndex += 1
            return
        }
        let newLine = MutableLine(id: allocateLineId())
        buffer.append(newLine)
        activeRowIndex = buffer.count - 1
        enforceRingBufferLimit()
    }

    private mutating func enforceRingBufferLimit() {
        if buffer.count > maxLines {
            let overflow = buffer.count - maxLines
            buffer.removeFirst(overflow)
            activeRowIndex = max(0, activeRowIndex - overflow)
        }
    }

    private mutating func writePrintableCharacter(_ character: Character) {
        ensureValidActiveRow()
        var cells = buffer[activeRowIndex].cells
        if cursorColumn > cells.count {
            let paddingCount = cursorColumn - cells.count
            cells.append(contentsOf: repeatElement(Cell(character: " ", style: .default), count: paddingCount))
        }
        let cell = Cell(character: character, style: currentStyle)
        if cursorColumn < cells.count {
            cells[cursorColumn] = cell
        } else {
            cells.append(cell)
        }
        buffer[activeRowIndex].cells = cells
        cursorColumn += 1
    }

    private mutating func ensureValidActiveRow() {
        if buffer.isEmpty {
            buffer = [MutableLine(id: allocateLineId())]
            activeRowIndex = 0
        } else if activeRowIndex >= buffer.count {
            activeRowIndex = buffer.count - 1
        } else if activeRowIndex < 0 {
            activeRowIndex = 0
        }
    }

    // MARK: - CSI & OSC Handlers

    private mutating func executeOSC(_ payload: String) {
        guard let semicolon = payload.firstIndex(of: ";") else { return }
        let code = payload[..<semicolon]
        if code == "0" || code == "2" {
            let title = String(payload[payload.index(after: semicolon)...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            windowTitle = title.isEmpty ? nil : title
        }
    }

    private mutating func executeCSI(params rawParams: String, finalByte: UnicodeScalar) {
        // Private-mode sequences such as ?25h / ?25l / ?2004h / >c are acknowledged without leaking text.
        if rawParams.hasPrefix("?") || rawParams.hasPrefix(">") || rawParams.hasPrefix("!") {
            return
        }

        switch finalByte {
        case "m":
            applySGR(rawParams)

        case "K":
            let mode = parseSingleParam(rawParams, defaultValue: 0)
            eraseInLine(mode: mode)

        case "J":
            let mode = parseSingleParam(rawParams, defaultValue: 0)
            eraseInDisplay(mode: mode)

        case "H", "f":
            let parts = parseNumericParams(rawParams)
            let row = max(1, parts.first ?? 1)
            let col = max(1, parts.count >= 2 ? parts[1] : 1)
            cursorColumn = col - 1
            if row == 1 && buffer.count == 1 {
                activeRowIndex = 0
            } else {
                activeRowIndex = min(max(0, row - 1), max(0, buffer.count - 1))
            }

        case "G":
            let col = max(1, parseSingleParam(rawParams, defaultValue: 1))
            cursorColumn = col - 1

        case "C":
            let count = max(1, parseSingleParam(rawParams, defaultValue: 1))
            cursorColumn += count

        case "D":
            let count = max(1, parseSingleParam(rawParams, defaultValue: 1))
            cursorColumn = max(0, cursorColumn - count)

        case "A":
            let count = max(1, parseSingleParam(rawParams, defaultValue: 1))
            activeRowIndex = max(0, activeRowIndex - count)

        case "B":
            let count = max(1, parseSingleParam(rawParams, defaultValue: 1))
            activeRowIndex = min(max(0, buffer.count - 1), activeRowIndex + count)

        default:
            break
        }
    }

    private mutating func eraseInLine(mode: Int) {
        ensureValidActiveRow()
        switch mode {
        case 0:
            if cursorColumn < buffer[activeRowIndex].cells.count {
                buffer[activeRowIndex].cells.removeSubrange(cursorColumn..<buffer[activeRowIndex].cells.count)
            }
        case 1:
            let limit = min(cursorColumn + 1, buffer[activeRowIndex].cells.count)
            for idx in 0..<limit {
                buffer[activeRowIndex].cells[idx] = Cell(character: " ", style: .default)
            }
        case 2:
            buffer[activeRowIndex].cells.removeAll(keepingCapacity: true)
        default:
            break
        }
    }

    private mutating func eraseInDisplay(mode: Int) {
        ensureValidActiveRow()
        switch mode {
        case 2, 3:
            let freshId = allocateLineId()
            buffer = [MutableLine(id: freshId)]
            activeRowIndex = 0
            cursorColumn = 0
        case 0:
            eraseInLine(mode: 0)
            if activeRowIndex + 1 < buffer.count {
                buffer.removeSubrange((activeRowIndex + 1)..<buffer.count)
            }
        case 1:
            for row in 0..<activeRowIndex {
                buffer[row].cells.removeAll(keepingCapacity: false)
            }
            eraseInLine(mode: 1)
        default:
            break
        }
    }

    private mutating func applySGR(_ rawParams: String) {
        let trimmed = rawParams.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            currentStyle = .default
            return
        }

        // Normalize colon subparameter syntax (e.g. 38:2:r:g:b or 38:5:n) into flat tokens.
        let normalized = trimmed.replacingOccurrences(of: ":", with: ";")
        let codes = normalized
            .split(separator: ";", omittingEmptySubsequences: false)
            .map { Int($0) ?? 0 }

        var index = 0
        while index < codes.count {
            let code = codes[index]
            switch code {
            case 0:
                currentStyle = .default
            case 1:
                currentStyle.isBold = true
            case 2:
                currentStyle.isDim = true
            case 3:
                currentStyle.isItalic = true
            case 4:
                currentStyle.isUnderline = true
            case 7:
                currentStyle.isInverse = true
            case 22:
                currentStyle.isBold = false
                currentStyle.isDim = false
            case 23:
                currentStyle.isItalic = false
            case 24:
                currentStyle.isUnderline = false
            case 27:
                currentStyle.isInverse = false
            case 30...37:
                currentStyle.foreground = .ansi(UInt8(code - 30))
            case 39:
                currentStyle.foreground = nil
            case 40...47:
                currentStyle.background = .ansi(UInt8(code - 40))
            case 49:
                currentStyle.background = nil
            case 90...97:
                currentStyle.foreground = .ansi(UInt8(code - 90 + 8))
            case 100...107:
                currentStyle.background = .ansi(UInt8(code - 100 + 8))
            case 38, 48:
                let isForeground = (code == 38)
                if index + 1 < codes.count {
                    let mode = codes[index + 1]
                    if mode == 5, index + 2 < codes.count {
                        let paletteIdx = UInt8(max(0, min(255, codes[index + 2])))
                        let color = TerminalColor.palette256(paletteIdx)
                        if isForeground {
                            currentStyle.foreground = color
                        } else {
                            currentStyle.background = color
                        }
                        index += 2
                    } else if mode == 2, index + 4 < codes.count {
                        let r = UInt8(max(0, min(255, codes[index + 2])))
                        let g = UInt8(max(0, min(255, codes[index + 3])))
                        let b = UInt8(max(0, min(255, codes[index + 4])))
                        let color = TerminalColor.rgb(r: r, g: g, b: b)
                        if isForeground {
                            currentStyle.foreground = color
                        } else {
                            currentStyle.background = color
                        }
                        index += 4
                    }
                }
            default:
                break
            }
            index += 1
        }
    }

    private func parseSingleParam(_ rawParams: String, defaultValue: Int) -> Int {
        let first = rawParams.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first
        if let first, !first.isEmpty, let parsed = Int(first) {
            return parsed
        }
        return defaultValue
    }

    private func parseNumericParams(_ rawParams: String) -> [Int] {
        guard !rawParams.isEmpty else { return [] }
        return rawParams
            .split(separator: ";", omittingEmptySubsequences: false)
            .map { Int($0) ?? 0 }
    }
}
