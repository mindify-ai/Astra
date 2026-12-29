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

    func testSignsInWorksOnTheComputerAndSignsOut() {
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
        XCTAssert(app.staticTexts["Mission Control"].waitForExistence(timeout: 30))
        XCTAssert(app.textFields["Ask Commander"].exists || app.textViews["Ask Commander"].exists)
        shot("2-control")
        showActive()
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
        showActive()
        XCTAssert(live.waitForExistence(timeout: 30), app.debugDescription)

        // One mission: what was said in it, and the question its tester asked. Answered here, decided there.
        live.tap()
        XCTAssert(containing("Use the Redis store we already have").waitForExistence(timeout: 30))
        XCTAssert(containing("pnpm db:migrate").waitForExistence(timeout: 10))
        shot("3-mission")
        app.buttons["Approve"].tap()
        XCTAssert(app.buttons["Approve"].waitForNonExistence(timeout: 30))
        app.buttons["Back"].tap()

        // A new mission, started here and run by the computer's agent in its own repository.
        app.buttons["New mission"].tap()
        type("Add a greeting file", into: "Goal")
        XCTAssert(containing("demo/app").exists)
        shot("4-new-mission")
        app.buttons["Start mission"].tap()
        XCTAssert(containing("Wrote hello.txt").waitForExistence(timeout: 60))
        XCTAssert(containing("Pick a result").waitForExistence(timeout: 30))
        shot("5-result")
        app.buttons["View changes of Result A"].tap()
        XCTAssert(containing("Hello from Astra").waitForExistence(timeout: 30))
        shot("6-changes")
        app.buttons["Close"].tap()

        // A word to the agents, which have stopped: the builder picks the work up and answers.
        type("Thank you", into: "Message")
        app.buttons["Send"].tap()
        XCTAssert(containing("You're welcome").waitForExistence(timeout: 60))
        XCTAssert(containing("Pick a result").waitForExistence(timeout: 30))

        // Merged on the computer, from here.
        app.buttons["Merge Result A"].tap()
        let confirm = app.buttons["Merge into main"]
        XCTAssert(confirm.waitForExistence(timeout: 10))
        confirm.tap()
        XCTAssert(containing("Merged").waitForExistence(timeout: 60))
        shot("7-merged")
        app.buttons["Back"].tap()

        app.buttons["Done"].tap()
        XCTAssert(containing("Refresh the onboarding docs").waitForExistence(timeout: 10))
        XCTAssert(containing("Add a greeting file").exists)
        app.buttons["Open sidebar"].tap()
        app.buttons["Account"].tap()
        XCTAssert(containing("Lin").waitForExistence(timeout: 10))
        shot("8-account")
        app.buttons["Sign out"].tap()
        XCTAssert(app.buttons["Continue with Astra"].waitForExistence(timeout: 10))
    }

    private func showActive() {
        XCTAssert(app.buttons["Open sidebar"].waitForExistence(timeout: 30))
        app.buttons["Open sidebar"].tap()
        XCTAssert(app.buttons["Active"].waitForExistence(timeout: 5))
        shot("2-sidebar")
        app.buttons["Active"].tap()
    }

    /// Whatever says these words: a line of text, or a row that reads several as one.
    private func containing(_ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    /// Types into a box that grows with its text, which the system may call a text view or a text field.
    private func type(_ text: String, into box: String) {
        let view = app.textViews[box]
        let element = view.waitForExistence(timeout: 15) ? view : app.textFields[box]
        XCTAssert(element.waitForExistence(timeout: 15), app.debugDescription)
        element.tap()
        element.typeText(text)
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
