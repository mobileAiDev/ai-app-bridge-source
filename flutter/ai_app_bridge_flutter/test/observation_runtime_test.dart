import 'package:ai_app_bridge_flutter/src/observation_runtime.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('auto follows bridge lifecycle', () {
    final AiAppBridgeObservationRuntimeController controller =
        AiAppBridgeObservationRuntimeController();

    expect(
      controller.onBridgeStarted(),
      AiAppBridgeObservationTransition.start,
    );
    expect(controller.isRunning, isTrue);
    expect(
      controller.onBridgeStopped(),
      AiAppBridgeObservationTransition.stop,
    );
    expect(controller.isRunning, isFalse);
  });

  test('on and off are independent from bridge lifecycle', () {
    final AiAppBridgeObservationRuntimeController controller =
        AiAppBridgeObservationRuntimeController();

    expect(
      controller.configure(
        mode: AiAppBridgeObservationMode.on,
        channels: const AiAppBridgeObservationChannels(),
      ),
      AiAppBridgeObservationTransition.start,
    );
    expect(
      controller.onBridgeStopped(),
      AiAppBridgeObservationTransition.none,
    );
    expect(controller.isRunning, isTrue);
    expect(
      controller.configure(
        mode: AiAppBridgeObservationMode.off,
        channels: const AiAppBridgeObservationChannels(),
      ),
      AiAppBridgeObservationTransition.stop,
    );
  });

  test('disabled UI channel keeps fact runtime running', () {
    final AiAppBridgeObservationRuntimeController controller =
        AiAppBridgeObservationRuntimeController();

    expect(
      controller.configure(
        mode: AiAppBridgeObservationMode.on,
        channels: const AiAppBridgeObservationChannels(ui: false),
      ),
      AiAppBridgeObservationTransition.start,
    );
    expect(
      controller.onBridgeStarted(),
      AiAppBridgeObservationTransition.none,
    );
    expect(controller.isRunning, isTrue);
    expect(controller.channels.ui, isFalse);

    expect(
      controller.configure(
        mode: AiAppBridgeObservationMode.on,
        channels: const AiAppBridgeObservationChannels(ui: true),
      ),
      AiAppBridgeObservationTransition.none,
    );
    expect(controller.isRunning, isTrue);
    expect(controller.channels.ui, isTrue);
  });
}
