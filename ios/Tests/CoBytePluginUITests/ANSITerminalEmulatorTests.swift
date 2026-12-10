import CoBytePluginUI
import XCTest

final class ANSITerminalEmulatorTests: XCTestCase {
    func testStandard16SGRColorsAndAttributes() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("\u{1B}[1;31;44mERR\u{1B}[0m ok \u{1B}[2;4;7;92mWARN\u{1B}[0m")

        XCTAssertEqual(emulator.lines.count, 1)
        let line = emulator.lines[0]
        XCTAssertEqual(line.plainText, "ERR ok WARN")
        XCTAssertEqual(line.runs.count, 3)

        XCTAssertEqual(line.runs[0].text, "ERR")
        XCTAssertTrue(line.runs[0].style.isBold)
        XCTAssertEqual(line.runs[0].style.foreground, .ansi(1))
        XCTAssertEqual(line.runs[0].style.background, .ansi(4))

        XCTAssertEqual(line.runs[1].text, " ok ")
        XCTAssertEqual(line.runs[1].style, .default)

        XCTAssertEqual(line.runs[2].text, "WARN")
        XCTAssertTrue(line.runs[2].style.isDim)
        XCTAssertTrue(line.runs[2].style.isUnderline)
        XCTAssertTrue(line.runs[2].style.isInverse)
        XCTAssertEqual(line.runs[2].style.foreground, .ansi(10))
    }

    func test256ColorAndTrueColorSGRIncludingSplitChunks() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("\u{1B}[38;5;196mRed256\u{1B}[48;5;240mBg")
        // Split a 24-bit TrueColor sequence across two chunks.
        emulator.feed("\u{1B}[38;2;12;")
        emulator.feed("180;255mCyanTC\u{1B}[0m")

        let runs = emulator.lines[0].runs
        XCTAssertEqual(runs.count, 3)
        XCTAssertEqual(runs[0].text, "Red256")
        XCTAssertEqual(runs[0].style.foreground, .palette256(196))

        XCTAssertEqual(runs[1].text, "Bg")
        XCTAssertEqual(runs[1].style.foreground, .palette256(196))
        XCTAssertEqual(runs[1].style.background, .palette256(240))

        XCTAssertEqual(runs[2].text, "CyanTC")
        XCTAssertEqual(runs[2].style.foreground, .rgb(r: 12, g: 180, b: 255))
        XCTAssertEqual(emulator.currentStyle, .default)
    }

    func testCarriageReturnOverwriteAndEraseInLine() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("Downloading 10%\rDownloading 50%\rDone!\u{1B}[K")

        XCTAssertEqual(emulator.lines.count, 1)
        XCTAssertEqual(emulator.lines[0].plainText, "Done!")
    }

    func testBackspaceAndTabHandling() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("abc\u{08}d\tX")

        XCTAssertEqual(emulator.lines[0].plainText, "abd     X")
    }

    func testClearScreenSequenceResetsBuffer() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("line 1\nline 2\nline 3")
        XCTAssertEqual(emulator.lineCount, 3)

        emulator.feed("\u{1B}[2J\u{1B}[Hfresh prompt$")
        XCTAssertEqual(emulator.lineCount, 1)
        XCTAssertEqual(emulator.lines[0].plainText, "fresh prompt$")
    }

    func testOSCTitleExtractionAndStripping() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("\u{1B}]0;CoByte Build Runner\u{07}Building...")

        XCTAssertEqual(emulator.windowTitle, "CoByte Build Runner")
        XCTAssertEqual(emulator.lines[0].plainText, "Building...")

        emulator.feed("\u{1B}]2;Tests Passed\u{1B}\\ Done")
        XCTAssertEqual(emulator.windowTitle, "Tests Passed")
        XCTAssertEqual(emulator.lines[0].plainText, "Building... Done")
    }

    func testRingBufferCapEnforcesMaxLines() {
        var emulator = ANSITerminalEmulator(maxLines: 5)
        for idx in 1...12 {
            emulator.feed("line-\(idx)\n")
        }

        XCTAssertEqual(emulator.lineCount, 5)
        let texts = emulator.lines.map(\.plainText)
        XCTAssertEqual(texts, ["line-9", "line-10", "line-11", "line-12", ""])
    }

    func testLastTwoNonEmptyLinesForPeekMode() {
        var emulator = ANSITerminalEmulator()
        emulator.feed("step 1: compile\nstep 2: test\nstep 3: PASS\n   \n\n")

        XCTAssertEqual(
            emulator.lastTwoNonEmptyLines,
            ["step 2: test", "step 3: PASS"]
        )
    }

    func testCtrlAltAndSpecialKeyEncoding() {
        XCTAssertEqual(TerminalKeyEncoder.encodeControl(character: "c"), "\u{03}")
        XCTAssertEqual(TerminalKeyEncoder.encodeControl(character: "C"), "\u{03}")
        XCTAssertEqual(TerminalKeyEncoder.encodeControl(character: "d"), "\u{04}")
        XCTAssertEqual(TerminalKeyEncoder.encodeControl(character: "l"), "\u{0C}")
        XCTAssertEqual(TerminalKeyEncoder.encodeControl(character: "z"), "\u{1A}")
        XCTAssertEqual(TerminalKeyEncoder.encodeAlt(character: "f"), "\u{1B}f")

        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.escape), "\u{1B}")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.tab), "\t")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.arrowUp), "\u{1B}[A")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.arrowDown), "\u{1B}[B")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.arrowRight), "\u{1B}[C")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.arrowLeft), "\u{1B}[D")
        XCTAssertEqual(TerminalKeyEncoder.encodeSpecial(.arrowLeft, ctrl: true), "\u{1B}[1;5D")
        XCTAssertEqual(TerminalKeyEncoder.encodeInput("c", ctrl: true, alt: false), "\u{03}")
        XCTAssertEqual(TerminalKeyEncoder.encodeInput("b", ctrl: false, alt: true), "\u{1B}b")
    }

    func testModifierKeyStateTransitions() {
        var state: TerminalModifierKeyState = .off
        state.toggleTap()
        XCTAssertEqual(state, .armed)
        state.consumeIfArmed()
        XCTAssertEqual(state, .off)

        state.toggleLock()
        XCTAssertEqual(state, .locked)
        state.consumeIfArmed()
        XCTAssertEqual(state, .locked)
        state.toggleTap()
        XCTAssertEqual(state, .off)
    }
}
