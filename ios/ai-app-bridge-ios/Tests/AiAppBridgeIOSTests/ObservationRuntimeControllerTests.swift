import XCTest
@testable import AiAppBridgeIOS

final class ObservationRuntimeControllerTests: XCTestCase {
    func testAutoStartsAndStopsWithBridgeLifecycle() {
        var controller = ObservationRuntimeController()

        XCTAssertEqual(controller.onBridgeStarted(), .start)
        XCTAssertTrue(controller.isRunning)
        XCTAssertEqual(controller.onBridgeStarted(), .none)
        XCTAssertEqual(controller.onBridgeStopped(), .stop)
        XCTAssertFalse(controller.isRunning)
    }

    func testOnRunsIndependentlyAndOffStopsIt() {
        var controller = ObservationRuntimeController()

        XCTAssertEqual(
            controller.configure(mode: .on, channels: .init(ui: true)),
            .start
        )
        XCTAssertEqual(controller.onBridgeStopped(), .none)
        XCTAssertTrue(controller.isRunning)
        XCTAssertEqual(
            controller.configure(mode: .off, channels: .init(ui: true)),
            .stop
        )
    }

    func testDisabledUiChannelKeepsFactRuntimeRunningWithoutUiObservation() {
        var controller = ObservationRuntimeController()

        XCTAssertEqual(
            controller.configure(mode: .on, channels: .init(ui: false)),
            .start
        )
        XCTAssertEqual(controller.onBridgeStarted(), .none)
        XCTAssertTrue(controller.isRunning)
        XCTAssertFalse(controller.channels.ui)

        XCTAssertEqual(
            controller.configure(mode: .on, channels: .init(ui: true)),
            .none
        )
        XCTAssertTrue(controller.isRunning)
        XCTAssertTrue(controller.channels.ui)
    }
}
