import XCTest

/// The whole app against a real relay, with `demo_computer` as the person's computer. The relay's address comes from
/// the environment variable `ASTRA_RELAY` (`TEST_RUNNER_ASTRA_RELAY` for xcodebuild).
@MainActor
final class LiveMissionsTests: XCTestCase {
    private let app = XCUIApplication()
    private let relay = ProcessInfo.processInfo.environment["ASTRA_RELAY"] ?? "http://127.0.0.1:8787"

    override func setUp() async throws {
        continueAfterFailure = false
    }

    func testSignsInFollowsMissionsAndSignsOut() {
        app.launch()
        XCTAssert(app.buttons["Continue with Astra"].waitForExistence(timeout: 30))
        shot("1-sign-in")
        app.buttons["Use another server"].tap()
        fill("Sync server", with: "not a server")
        app.buttons["Continue with Astra"].tap()
        XCTAssert(containing("That isn't a server address").waitForExistence(timeout: 10))

        fill("Sync server", with: relay)
        fill("Developer name", with: "Lin")
        app.buttons["Dev sign-in"].tap()
        let live = containing("Add rate limiting to the gateway, step")
        XCTAssert(live.waitForExistence(timeout: 30))
        shot("2-missions")

        // The computer renames this mission every two seconds: its new names arrive by themselves.
        let first = live.label
        expectation(for: NSPredicate(format: "label != %@", first), evaluatedWith: live)
        waitForExpectations(timeout: 30)

        // In the background and back, it follows on.
        XCUIDevice.shared.press(.home)
        app.activate()
        let second = live.label
        expectation(for: NSPredicate(format: "label != %@", second), evaluatedWith: live)
        waitForExpectations(timeout: 30)

        // Ended and started again, the missions are there without signing in.
        app.terminate()
        app.launch()
        XCTAssert(live.waitForExistence(timeout: 30), app.debugDescription)

        app.buttons["Done"].tap()
        XCTAssert(containing("Refresh the onboarding docs").waitForExistence(timeout: 10))
        app.buttons["Account"].tap()
        XCTAssert(containing("Lin").waitForExistence(timeout: 10))
        shot("3-account")
        app.buttons["Sign out"].tap()
        XCTAssert(app.buttons["Continue with Astra"].waitForExistence(timeout: 10))
    }

    private func containing(_ words: String) -> XCUIElement {
        app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    private func fill(_ field: String, with text: String) {
        let element = app.textFields[field]
        // In the box's edge, which puts the cursor at the end of the text, so deleting takes all of it.
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        let old = element.value as? String ?? ""
        element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count) + text)
    }

    private func shot(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
