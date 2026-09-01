import Foundation

public enum AiAppBridgeObservationMode: Sendable {
    /// Observe while `AiAppBridge.start` is active. This preserves the existing behavior.
    case auto

    /// Keep observation stopped even when the bridge transport is active.
    case off

    /// Observe independently from the bridge transport lifecycle.
    case on
}

public struct AiAppBridgeObservationChannels: Equatable, Sendable {
    public var ui: Bool

    public init(ui: Bool = true) {
        self.ui = ui
    }
}

enum ObservationTransition: Equatable {
    case none
    case start
    case stop
}

struct ObservationRuntimeStatus {
    let mode: AiAppBridgeObservationMode
    let channels: AiAppBridgeObservationChannels
    let running: Bool
    let bridgeStarted: Bool
}

/// Pure lifecycle policy. Platform hooks execute only the returned transition.
struct ObservationRuntimeController {
    private(set) var mode: AiAppBridgeObservationMode = .auto
    private(set) var channels = AiAppBridgeObservationChannels()
    private(set) var isRunning = false
    private var bridgeStarted = false

    mutating func configure(
        mode: AiAppBridgeObservationMode,
        channels: AiAppBridgeObservationChannels
    ) -> ObservationTransition {
        self.mode = mode
        self.channels = channels
        return reconcile()
    }

    mutating func onBridgeStarted() -> ObservationTransition {
        bridgeStarted = true
        return reconcile()
    }

    mutating func onBridgeStopped() -> ObservationTransition {
        bridgeStarted = false
        return reconcile()
    }

    var status: ObservationRuntimeStatus {
        .init(
            mode: mode,
            channels: channels,
            running: isRunning,
            bridgeStarted: bridgeStarted
        )
    }

    private mutating func reconcile() -> ObservationTransition {
        let enabledByMode: Bool
        switch mode {
        case .auto:
            enabledByMode = bridgeStarted
        case .off:
            enabledByMode = false
        case .on:
            enabledByMode = true
        }
        let shouldRun = enabledByMode
        guard shouldRun != isRunning else { return .none }
        isRunning = shouldRun
        return shouldRun ? .start : .stop
    }
}
