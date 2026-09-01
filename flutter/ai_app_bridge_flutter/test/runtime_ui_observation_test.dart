import 'dart:async';
import 'dart:convert';

import 'package:ai_app_bridge_flutter/ai_app_bridge_flutter.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    AiAppBridge.instance.configureObservation(
      mode: AiAppBridgeObservationMode.auto,
    );
  });

  testWidgets('records route and pointer UI events',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    addTearDown(() {
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'ui-observation-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
    );
    await tester.pumpWidget(
      MaterialApp(
        navigatorObservers: <NavigatorObserver>[
          AiAppBridge.instance.navigatorObserver,
        ],
        home: Builder(
          builder: (BuildContext context) => Scaffold(
            body: TextButton(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute<void>(
                  settings: const RouteSettings(name: '/details'),
                  builder: (_) => const Scaffold(body: Text('Details')),
                ),
              ),
              child: const Text('Open'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 120));

    final List<Map<String, Object?>> events = calls
        .where((MethodCall call) => call.method == 'recordEvent')
        .map((MethodCall call) => (jsonDecode(call.arguments! as String) as Map)
            .cast<String, Object?>())
        .toList();
    expect(
      events.any((Map<String, Object?> event) =>
          event['name'] == 'ui.route.changed' &&
          (event['data'] as Map)['location'] == '/details' &&
          (event['data'] as Map)['semanticChanged'] == true &&
          (event['data'] as Map)['renderChanged'] == false),
      isTrue,
    );
    expect(
      events.any((Map<String, Object?> event) =>
          event['name'] == 'pointer.tap' &&
          (event['data'] as Map)['interactionObserved'] == true),
      isTrue,
    );
    AiAppBridge.instance.shutdown();
  });

  testWidgets('does not publish secure EditableText contents in snapshots',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    final TextEditingController controller =
        TextEditingController(text: 's3cr3t-value');
    addTearDown(() {
      controller.dispose();
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'secure-input-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TextField(controller: controller, obscureText: true),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 150));

    final List<String> snapshots = calls
        .where((MethodCall call) => call.method == 'updateSnapshot')
        .map((MethodCall call) => call.arguments! as String)
        .toList();
    expect(snapshots, isNotEmpty);
    expect(snapshots.join(), isNot(contains('s3cr3t-value')));
    expect(snapshots.join(), contains('[secure:length=12]'));
    AiAppBridge.instance.shutdown();
  });

  testWidgets('publishes semantics from the active RenderView after navigation',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    addTearDown(() {
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'render-view-semantics-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
    );
    await tester.pumpWidget(
      MaterialApp(
        navigatorObservers: <NavigatorObserver>[
          AiAppBridge.instance.navigatorObserver,
        ],
        home: Builder(
          builder: (BuildContext context) => Scaffold(
            body: Column(
              children: <Widget>[
                const Text('Semantic home marker'),
                TextButton(
                  onPressed: () => Navigator.of(context).push<void>(
                    MaterialPageRoute<void>(
                      builder: (_) => const Scaffold(
                        body: Text('Semantic detail marker'),
                      ),
                    ),
                  ),
                  child: const Text('Open semantic detail'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 150));

    Map<String, Object?> latestSemantics() {
      final Map<String, Object?> snapshot = (jsonDecode(calls
              .lastWhere((MethodCall call) => call.method == 'updateSnapshot')
              .arguments! as String) as Map)
          .cast<String, Object?>();
      final Map<String, Object?> layout =
          (snapshot['layout'] as Map).cast<String, Object?>();
      return (layout['semantics'] as Map).cast<String, Object?>();
    }

    Iterable<String> labels(Object? value) sync* {
      if (value is Map) {
        final Object? label = value['label'];
        if (label is String && label.isNotEmpty) {
          yield label;
        }
        for (final Object? child in value.values) {
          yield* labels(child);
        }
      } else if (value is List) {
        for (final Object? child in value) {
          yield* labels(child);
        }
      }
    }

    Map<String, Object?> semantics = latestSemantics();
    expect(semantics['ok'], isTrue);
    expect(semantics['nodeCount'], greaterThan(0));
    expect(
        labels(semantics['root']).join('\n'), contains('Semantic home marker'));

    await tester.tap(find.text('Open semantic detail'));
    await tester.pumpAndSettle();
    // The bridge also republishes the current layout periodically, after any
    // route-transition snapshot that may have been captured mid-animation.
    await tester.pump(const Duration(milliseconds: 1350));

    semantics = latestSemantics();
    expect(semantics['ok'], isTrue);
    expect(semantics['nodeCount'], greaterThan(0));
    expect(
      labels(semantics['root']).join('\n'),
      contains('Semantic detail marker'),
    );
    AiAppBridge.instance.shutdown();
  });

  testWidgets(
      'operable snapshot and actions include controls built inside framework widgets',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    addTearDown(() {
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'framework-controls-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
    );
    var selectedIndex = 0;
    await tester.pumpWidget(
      StatefulBuilder(
        builder: (BuildContext context, StateSetter setState) => MaterialApp(
          home: Scaffold(
            body: const Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text('Body'),
                  Offstage(child: Text('Hidden action')),
                ],
              ),
            ),
            bottomNavigationBar: BottomNavigationBar(
              currentIndex: selectedIndex,
              onTap: (int index) => setState(() => selectedIndex = index),
              items: const <BottomNavigationBarItem>[
                BottomNavigationBarItem(
                  icon: Icon(Icons.download),
                  label: '接收',
                ),
                BottomNavigationBarItem(
                  icon: Icon(Icons.send),
                  label: '发送',
                ),
                BottomNavigationBarItem(
                  icon: Icon(Icons.settings),
                  label: '设置',
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 150));

    final Map<String, Object?> snapshot = (jsonDecode(calls
            .lastWhere((MethodCall call) => call.method == 'updateSnapshot')
            .arguments! as String) as Map)
        .cast<String, Object?>();
    final Map<String, Object?> layout =
        (snapshot['layout'] as Map).cast<String, Object?>();
    final Map<String, Object?> operable =
        (layout['operable'] as Map).cast<String, Object?>();
    final List<Map<String, Object?>> nodes = (operable['nodes'] as List)
        .whereType<Map>()
        .map((Map node) => node.cast<String, Object?>())
        .toList(growable: false);

    for (final String label in <String>['接收', '发送', '设置']) {
      final Map<String, Object?> node = nodes.firstWhere(
        (Map<String, Object?> candidate) => candidate['text'] == label,
      );
      expect(node['actions'], contains('tap'));
      expect(node['tap'], isA<Map>());
    }
    expect(
      nodes.any((Map<String, Object?> node) => node['text'] == 'Hidden action'),
      isFalse,
    );
    expect(operable['count'], lessThanOrEqualTo(600));
    expect(
      nodes.every((Map<String, Object?> node) => (node['depth'] as int) <= 140),
      isTrue,
    );
    expect(operable['visitedCount'], greaterThan(100));

    const StandardMethodCodec codec = StandardMethodCodec();
    final Completer<ByteData?> hiddenResponse = Completer<ByteData?>();
    await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .handlePlatformMessage(
      channel.name,
      codec.encodeMethodCall(
        MethodCall(
          'runAction',
          jsonEncode(<String, Object?>{
            'action': 'tapText',
            'text': 'Hidden action',
          }),
        ),
      ),
      hiddenResponse.complete,
    );
    final Map<Object?, Object?> hiddenActionResult =
        codec.decodeEnvelope((await hiddenResponse.future)!)
            as Map<Object?, Object?>;
    expect(hiddenActionResult['ok'], isFalse);
    expect(hiddenActionResult['error'], 'text_not_found');

    final Completer<ByteData?> response = Completer<ByteData?>();
    final Future<void> dispatch = TestDefaultBinaryMessengerBinding
        .instance.defaultBinaryMessenger
        .handlePlatformMessage(
      channel.name,
      codec.encodeMethodCall(
        MethodCall(
          'runAction',
          jsonEncode(<String, Object?>{
            'action': 'tapText',
            'text': '设置',
          }),
        ),
      ),
      response.complete,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump();
    await dispatch;
    final Map<Object?, Object?> actionResult =
        codec.decodeEnvelope((await response.future)!) as Map<Object?, Object?>;
    expect(actionResult['ok'], isTrue);
    expect(selectedIndex, 2);
    AiAppBridge.instance.shutdown();
  });

  testWidgets(
      'operable snapshot does not inherit tap from a scrolling RawGestureDetector',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    addTearDown(() {
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'operable-gesture-scope-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: Column(
              children: <Widget>[
                const Text('Passive heading'),
                InkWell(
                  onTap: () {},
                  child: const SizedBox(
                    width: 200,
                    height: 48,
                    child: Center(child: Text('Active row')),
                  ),
                ),
                DropdownButton<String>(
                  value: 'one',
                  items: const <DropdownMenuItem<String>>[
                    DropdownMenuItem<String>(
                      value: 'one',
                      child: Text('Generic dropdown value'),
                    ),
                  ],
                  onChanged: (String? value) {},
                ),
                const SizedBox(height: 1200),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 150));

    final Map<String, Object?> snapshot = (jsonDecode(calls
            .lastWhere((MethodCall call) => call.method == 'updateSnapshot')
            .arguments! as String) as Map)
        .cast<String, Object?>();
    final Map<String, Object?> layout =
        (snapshot['layout'] as Map).cast<String, Object?>();
    final Map<String, Object?> operable =
        (layout['operable'] as Map).cast<String, Object?>();
    expect(operable['ok'], isTrue);
    final List<Map<String, Object?>> nodes = (operable['nodes'] as List)
        .whereType<Map>()
        .map((Map node) => node.cast<String, Object?>())
        .toList(growable: false);

    final List<Map<String, Object?>> passive = nodes
        .where((Map<String, Object?> node) => node['text'] == 'Passive heading')
        .toList(growable: false);
    expect(passive, isNotEmpty);
    expect(
      passive.every((Map<String, Object?> node) =>
          !(node['actions'] as List).contains('tap')),
      isTrue,
    );

    final Map<String, Object?> active = nodes.firstWhere(
      (Map<String, Object?> node) =>
          node['text'] == 'Active row' &&
          (node['actions'] as List).contains('tap'),
    );
    final Map<String, Object?> tap =
        (active['tap'] as Map).cast<String, Object?>();
    final Map<String, Object?> tapBounds =
        (tap['bounds'] as Map).cast<String, Object?>();
    expect(tapBounds['height'] as num, lessThan(100));
    AiAppBridge.instance.shutdown();
  });

  testWidgets('UI channel can be stopped and started without bridge shutdown',
      (WidgetTester tester) async {
    const MethodChannel channel = MethodChannel('ai_app_bridge');
    final List<MethodCall> calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (MethodCall call) async {
      calls.add(call);
      return <String, Object?>{'ok': true};
    });
    addTearDown(() {
      AiAppBridge.instance.stopObservation();
      AiAppBridge.instance.shutdown();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    AiAppBridge.instance.initialize(
      appName: 'ui-switch-test',
      captureDebugPrint: false,
      captureFlutterErrors: false,
      captureHttpClient: false,
      observationMode: AiAppBridgeObservationMode.off,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TextButton(onPressed: () {}, child: const Text('Tap')),
        ),
      ),
    );
    await tester.pump();
    Map<String, Object?> latestNativeObservation() => (jsonDecode(calls
            .lastWhere(
                (MethodCall call) => call.method == 'configureObservation')
            .arguments! as String) as Map)
        .cast<String, Object?>();
    expect(latestNativeObservation()['enabled'], isFalse);
    expect(latestNativeObservation()['ui'], isTrue);
    await tester.tap(find.text('Tap'));
    await tester.pump(const Duration(milliseconds: 150));
    expect(
      calls.where((MethodCall call) => call.method == 'recordEvent'),
      isEmpty,
    );

    AiAppBridge.instance.startObservation();
    await tester.pump();
    expect(latestNativeObservation()['enabled'], isTrue);
    expect(latestNativeObservation()['requestedMode'], 'on');
    await tester.tap(find.text('Tap'));
    await tester.pump(const Duration(milliseconds: 150));
    final List<Map<String, Object?>> events = calls
        .where((MethodCall call) => call.method == 'recordEvent')
        .map((MethodCall call) => (jsonDecode(call.arguments! as String) as Map)
            .cast<String, Object?>())
        .toList();
    expect(
      events
          .any((Map<String, Object?> event) => event['name'] == 'pointer.tap'),
      isTrue,
    );
    AiAppBridge.instance.stopObservation();
    await tester.pump();
    expect(latestNativeObservation()['enabled'], isFalse);
    expect(latestNativeObservation()['requestedMode'], 'off');
    AiAppBridge.instance.shutdown();
  });
}
