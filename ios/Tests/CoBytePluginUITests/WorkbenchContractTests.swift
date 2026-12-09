import CoBytePluginUI
import XCTest

final class WorkbenchContractTests: XCTestCase {
    func testCitationFormattedMention() {
        let single = CoByteWorkbenchCitation(filePath: "apps/server/src/ws.ts", startLine: 42)
        XCTAssertEqual(single.formattedMention, "@apps/server/src/ws.ts:L42")

        let range = CoByteWorkbenchCitation(filePath: "ios/Package.swift", startLine: 10, endLine: 24)
        XCTAssertEqual(range.formattedMention, "@ios/Package.swift:L10-L24")
    }

    func testHorizontalSurfacesSuppressEdgeSwipeBack() {
        XCTAssertTrue(CoByteWorkbenchTab.gitDiff.suppressesEdgeSwipeBack)
        XCTAssertTrue(CoByteWorkbenchTab.terminal.suppressesEdgeSwipeBack)
        XCTAssertTrue(CoByteWorkbenchTab.browserPreview.suppressesEdgeSwipeBack)
        XCTAssertFalse(CoByteWorkbenchTab.serverSettings.suppressesEdgeSwipeBack)
    }
}
