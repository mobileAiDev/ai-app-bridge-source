enum AiAppBridgeObservationMode { auto, off, on }

class AiAppBridgeObservationChannels {
  const AiAppBridgeObservationChannels({this.ui = true});

  final bool ui;

  @override
  bool operator ==(Object other) =>
      other is AiAppBridgeObservationChannels && other.ui == ui;

  @override
  int get hashCode => ui.hashCode;
}

enum AiAppBridgeObservationTransition { none, start, stop }

/// Pure policy shared by the Flutter runtime hooks and unit tests.
class AiAppBridgeObservationRuntimeController {
  AiAppBridgeObservationMode mode = AiAppBridgeObservationMode.auto;
  AiAppBridgeObservationChannels channels =
      const AiAppBridgeObservationChannels();
  bool isRunning = false;
  bool _bridgeStarted = false;

  AiAppBridgeObservationTransition configure({
    required AiAppBridgeObservationMode mode,
    required AiAppBridgeObservationChannels channels,
  }) {
    this.mode = mode;
    this.channels = channels;
    return _reconcile();
  }

  AiAppBridgeObservationTransition onBridgeStarted() {
    _bridgeStarted = true;
    return _reconcile();
  }

  AiAppBridgeObservationTransition onBridgeStopped() {
    _bridgeStarted = false;
    return _reconcile();
  }

  AiAppBridgeObservationTransition _reconcile() {
    final bool enabledByMode = switch (mode) {
      AiAppBridgeObservationMode.auto => _bridgeStarted,
      AiAppBridgeObservationMode.off => false,
      AiAppBridgeObservationMode.on => true,
    };
    final bool shouldRun = enabledByMode;
    if (shouldRun == isRunning) {
      return AiAppBridgeObservationTransition.none;
    }
    isRunning = shouldRun;
    return shouldRun
        ? AiAppBridgeObservationTransition.start
        : AiAppBridgeObservationTransition.stop;
  }
}
