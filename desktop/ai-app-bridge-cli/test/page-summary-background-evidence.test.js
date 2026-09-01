'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runBridgeChecked, runRawCommand } = require('../bin/mcp-server');
const {
  closeAllAndroidUia2Providers,
  closeBridgeForwards,
} = require('../bin/ai-app-bridge');
const { ExecutionCore } = require('../bin/execution-core');
const { FactRecorder } = require('../bin/fact-recorder');
const { createTemporarySegmentedStore } = require('../test-support/segmented-store');

function payloadOf(result) {
  return JSON.parse(result.content[0].text);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAbortAwareAdb(directory) {
  const executable = path.join(directory, 'abort-aware-adb');
  fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const tracePath = path.join(__dirname, 'adb-trace.jsonl');
const trace = (event) => fs.appendFileSync(tracePath, JSON.stringify({ event, pid: process.pid, args }) + '\\n');
trace('started');
process.on('SIGTERM', () => {
  trace('sigterm');
  process.exit(143);
});

const slowCapture = (
  (args.includes('shell') && args.includes('run-as'))
  || (args.includes('exec-out') && args.includes('screencap'))
  || (args.includes('shell') && args.includes('getprop'))
);
if (slowCapture) {
  setTimeout(() => {
    trace('completed');
    process.exit(0);
  }, 3000);
} else if (args.includes('forward') && args.includes('tcp:0')) {
  process.stdout.write('19191\\n');
} else {
  process.stdout.write('ok\\n');
}
`, { mode: 0o755 });
  return {
    executable,
    tracePath: path.join(directory, 'adb-trace.jsonl'),
  };
}

async function waitForTrace(tracePath, predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(tracePath)) {
      const records = fs.readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (records.some(predicate)) return records;
    }
    await delay(10);
  }
  throw new Error(`timed out waiting for ADB trace: ${tracePath}`);
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-fast-evidence-'));
  const screenshotPath = path.join(directory, 'screen.png');
  fs.writeFileSync(screenshotPath, Buffer.from('deterministic-screenshot'));
  const store = createTemporarySegmentedStore(t, {
    prefix: 'ai-app-bridge-fast-evidence-store-',
    budgetBytes: 1024 * 1024,
  });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    screenshotPath,
    factRecorder: new FactRecorder({ store }),
  };
}

function nativeSnapshot() {
  return {
    ok: true,
    generation: 'sha256:native-fast-generation',
    activity: 'com.example.MainActivity',
    elements: [{
      key: 'native:button',
      label: 'Continue',
      text: 'Continue',
      role: 'button',
      className: 'android.widget.Button',
      clickable: true,
      enabled: true,
      actionable: true,
      bounds: { left: 20, top: 40, right: 240, bottom: 120 },
    }],
    nodeCount: 2,
    omittedElementCount: 0,
    rawTree: {
      ok: true,
      activity: 'com.example.MainActivity',
      root: { className: 'android.widget.FrameLayout', children: [] },
      nodeCount: 2,
    },
  };
}

function delayedProvider({ screenshotPath, uiaDelayMs = 2700, calls }) {
  const xml = '<hierarchy><node text="Late UIA" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
  return async (command, args) => {
    calls.push({ command, args });
    if (command === 'native-page-summary') {
      await delay(20);
      return nativeSnapshot();
    }
    if (command === 'screenshot') {
      await delay(500);
      return {
        ok: true,
        path: screenshotPath,
        width: 1080,
        height: 2400,
        foreground: { packageName: 'com.example', activity: 'com.example.MainActivity' },
      };
    }
    if (command === 'uia-tree') {
      await delay(uiaDelayMs);
      return xml;
    }
    if (command === 'flutter-tree') {
      await delay(30);
      return null;
    }
    if (command === 'h5-dom') {
      await delay(30);
      return { ok: false, error: 'no_webview' };
    }
    throw new Error(`unexpected command ${command}`);
  };
}

test('fast page-summary returns tree and screenshot ids inside the deadline and persists slower channels', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const calls = [];
  const dependencies = {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner: delayedProvider({ screenshotPath, calls }),
  };
  const startedAtMs = Date.now();
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-fast-evidence',
    packageName: 'com.example',
    requestId: 'capture-fast-evidence-1',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 700,
  }, dependencies));
  const elapsedMs = Date.now() - startedAtMs;

  assert.equal(payload.ok, true);
  assert.ok(elapsedMs < 850, `fast capture exceeded its ${700}ms screenshot wait: ${elapsedMs}ms`);
  assert.deepEqual(calls.map((call) => call.command), [
    'native-page-summary',
    'screenshot',
    'uia-tree',
    'flutter-tree',
    'h5-dom',
  ]);
  assert.equal(
    calls.every((call) => call.args.adbTimeoutRecovery === false),
    true,
    `page-summary read channel inherited transport recovery: ${JSON.stringify(calls)}`,
  );
  const uiaArgs = calls.find((call) => call.command === 'uia-tree').args;
  assert.equal(uiaArgs.adbSerialPriority, 'background');
  assert.ok(uiaArgs.adbBackgroundIdleMs >= 100);
  assert.match(payload.evidence.summary.factId, /^aibf1\./);
  assert.match(payload.evidence.tree.factId, /^aibf1\./);
  assert.match(payload.evidence.screenshot.factId, /^aibf1\./);
  assert.equal(payload.capture.channels['native-page-summary'].state, 'ready');
  assert.match(payload.capture.channels['native-page-summary'].factId, /^aibf1\./);
  assert.equal(payload.capture.channels.screenshot.state, 'ready');
  assert.match(payload.capture.channels.screenshot.factId, /^aibf1\./);
  assert.equal(payload.capture.channels['uia-tree'].state, 'pending');
  assert.match(payload.capture.channels['uia-tree'].reservationId, /^reservation:/);
  assert.equal(payload.capture.channels['uia-tree'].reservationFactId, undefined);
  assert.equal(payload.capture.channels['uia-tree'].factId, undefined);
  assert.equal(JSON.stringify(payload).includes('<hierarchy>'), false);
  assert.equal(JSON.stringify(payload).includes('rawTree'), false);

  const reservationLookup = payloadOf(await runBridgeChecked('uia-tree', {
    factId: payload.capture.channels['uia-tree'].reservationId,
    serial: 'android-fast-evidence',
    packageName: 'com.example',
  }, dependencies));
  assert.equal(reservationLookup.ok, false, 'a reservation is never queryable as an evidence fact');

  let status = null;
  for (let revision = 0; revision < 5; revision += 1) {
    status = payloadOf(await runBridgeChecked('capture-status', {
      captureId: payload.capture.captureHandle,
      waitMs: 4000,
    }, dependencies));
    if (status.state !== 'pending') break;
  }
  assert.equal(status.ok, true);
  assert.equal(status.state, 'ready');
  assert.equal(status.channels.screenshot.state, 'ready');
  assert.match(status.channels.screenshot.factId, /^aibf1\./);
  assert.equal(status.channels['uia-tree'].state, 'ready');
  assert.match(status.channels['uia-tree'].factId, /^aibf1\./);
  assert.equal(status.channels['uia-tree'].reservationId, undefined);
  assert.equal(status.channels['uia-tree'].reservationFactId, undefined);

  const exact = payloadOf(await runBridgeChecked('uia-tree', {
    factId: status.channels['uia-tree'].factId,
    serial: 'android-fast-evidence',
    packageName: 'com.example',
  }, dependencies));
  assert.match(exact.items[0].value, /Late UIA/);
});

test('fast page-summary never binds a stale native Activity snapshot to a newer foreground Activity', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const settingsXml = '<hierarchy><node text="Settings" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-native-activity-transition',
    packageName: 'com.example',
    requestId: 'capture-native-activity-transition',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 300,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => {
      await delay(30);
      return {
        ok: true,
        packageName: 'com.example',
        activity: 'com.example.SettingsActivity',
      };
    },
    rawRunner: async (command) => {
      if (command === 'native-page-summary') {
        await delay(5);
        return nativeSnapshot();
      }
      if (command === 'uia-tree') {
        await delay(70);
        return settingsXml;
      }
      if (command === 'screenshot') {
        await delay(150);
        return {
          ok: true,
          path: screenshotPath,
          foreground: {
            packageName: 'com.example',
            activity: 'com.example.SettingsActivity',
          },
        };
      }
      if (command === 'flutter-tree') return null;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));

  assert.equal(payload.ok, true);
  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, true);
  assert.equal(payload.foreground.packageName, 'com.example');
  assert.equal(payload.source, 'uiautomator');
  assert.equal(payload.capture.selectedSemanticChannel, 'uia-tree');
  assert.deepEqual(payload.contentPreview.map((item) => item.text), ['Settings']);
  assert.notEqual(payload.generation, nativeSnapshot().generation);
});

test('full page-summary keeps slow UIA evidence synchronous', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const calls = [];
  const startedAtMs = Date.now();
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-full-evidence',
    packageName: 'com.example',
    requestId: 'capture-full-evidence-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner: delayedProvider({ screenshotPath, uiaDelayMs: 300, calls }),
  }));
  const elapsedMs = Date.now() - startedAtMs;

  assert.equal(payload.ok, true);
  assert.ok(elapsedMs >= 1200, `full capture returned before its synchronous channels: ${elapsedMs}ms`);
  assert.equal(payload.evidence.tree.stream, 'uia-tree');
  assert.equal(payload.evidence.screenshot.stream, 'screenshot');
  assert.equal(payload.capture.captureHandle, undefined);
});

for (const [name, nativePatch] of [
  ['requires accessibility fallback', {
    requiresAccessibilityFallback: true,
    semanticCoverage: 0.25,
    semanticNodeCount: 0,
  }],
  ['reports zero semantic coverage', {
    requiresAccessibilityFallback: false,
    semanticCoverage: 0,
    semanticNodeCount: 0,
  }],
]) {
  test(`fast page-summary does not select an empty native summary that ${name}`, async (t) => {
    const { screenshotPath, factRecorder } = fixture(t);
    const xml = '<hierarchy><node text="UIA fallback" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
    const payload = payloadOf(await runBridgeChecked('page-summary', {
      serial: `android-empty-native-${name}`,
      packageName: 'com.example',
      requestId: `capture-empty-native-${name}`,
      captureMode: 'fast',
      fastCaptureDeadlineMs: 300,
    }, {
      factRecorder,
      executionCore: new ExecutionCore(),
      foregroundProbe: async () => ({
        ok: true,
        packageName: 'com.example',
        activity: 'com.example.MainActivity',
      }),
      rawRunner: async (command) => {
        if (command === 'native-page-summary') {
          return {
            ...nativeSnapshot(),
            ...nativePatch,
            elements: [],
            nodeCount: 105,
          };
        }
        if (command === 'screenshot') {
          return {
            ok: true,
            path: screenshotPath,
            foreground: {
              ok: true,
              packageName: 'com.example',
              activity: 'com.example.MainActivity',
            },
          };
        }
        if (command === 'uia-tree') return xml;
        if (command === 'flutter-tree') return null;
        if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
        throw new Error(`unexpected command ${command}`);
      },
    }));

    assert.equal(payload.ok, true);
    assert.equal(payload.source, 'uiautomator');
    assert.equal(payload.capture.selectedSemanticChannel, 'uia-tree');
    assert.equal(payload.evidence.tree.stream, 'uia-tree');
    assert.equal(payload.capture.channels['native-page-summary'].state, 'ready');
  });
}

test('fast page-summary waits for its deadline when no semantic channel is usable', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const startedAtMs = Date.now();
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-no-fast-semantics',
    packageName: 'com.example',
    requestId: 'capture-no-fast-semantics',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 200,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner: async (command) => {
      if (command === 'native-page-summary') {
        return {
          ...nativeSnapshot(),
          elements: [],
          requiresAccessibilityFallback: true,
          semanticCoverage: 0,
          semanticNodeCount: 0,
        };
      }
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          foreground: { packageName: 'com.example', activity: 'com.example.MainActivity' },
        };
      }
      if (command === 'uia-tree') {
        await delay(500);
        return '<hierarchy />';
      }
      if (command === 'flutter-tree') return null;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));
  const elapsedMs = Date.now() - startedAtMs;

  assert.ok(elapsedMs >= 170, `capture returned without usable semantics after ${elapsedMs}ms`);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'page_summary_evidence_not_persisted');
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.capture.selectedSemanticChannel, null);
});

test('fast page-summary fails closed when neither probe nor screenshot provides foreground attribution', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const startedAtMs = Date.now();
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-unattributed-fast-summary',
    packageName: 'com.requested.but.unverified',
    requestId: 'capture-unattributed-fast-summary',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 300,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => null,
    rawRunner: async (command) => {
      if (command === 'native-page-summary') return nativeSnapshot();
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      if (command === 'uia-tree') {
        await delay(500);
        return '<hierarchy />';
      }
      if (command === 'flutter-tree') return null;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));
  const elapsedMs = Date.now() - startedAtMs;

  assert.ok(elapsedMs >= 260, `unattributed capture returned before its deadline after ${elapsedMs}ms`);
  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'native-compact-runtime');
  assert.equal(payload.foreground, null);
  assert.equal(payload.surface.foregroundPackageName, null);
  assert.equal(payload.surface.attributionAvailable, false);
  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.decisionBlockReason, 'foreground_attribution_unavailable');
  assert.notEqual(payload.foreground?.packageName, 'com.requested.but.unverified');
});

test('fast page-summary never issues dumpsys window probes', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  let foregroundProbeCalls = 0;
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-no-dumpsys-fast-summary',
    packageName: 'org.wikipedia.dev',
    requestId: 'capture-no-dumpsys-fast-summary',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 400,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => {
      foregroundProbeCalls += 1;
      throw new Error('dumpsys window must not run on page-summary');
    },
    rawRunner: async (command) => {
      if (command === 'native-page-summary') {
        return {
          ...nativeSnapshot(),
          elements: [],
          requiresAccessibilityFallback: true,
          semanticCoverage: 0,
          semanticNodeCount: 0,
        };
      }
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      if (command === 'uia-tree') {
        return '<hierarchy><node text="设置" class="android.widget.TextView" package="org.wikipedia.dev" bounds="[0,0][100,100]" /></hierarchy>';
      }
      if (command === 'flutter-tree') return null;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));

  assert.equal(foregroundProbeCalls, 0);
  assert.equal(payload.source, 'uiautomator');
  assert.equal(payload.surface.attributionAvailable, true);
  assert.equal(payload.surface.foregroundPackageName, 'org.wikipedia.dev');
  assert.equal(payload.decisionReady, true);
});

test('fast page-summary selects Flutter or UIA from the trees, not from dumpsys', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const flutterTree = {
    operable: {
      ok: true,
      nodes: [{
        id: 1,
        widgetType: 'Text',
        text: '设置',
        actions: ['tap'],
        bounds: { left: 0, top: 0, right: 80, bottom: 40 },
      }],
    },
  };
  const run = async ({ packageName, uiaXml, requestId }) => payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-no-guess-channel',
    packageName,
    requestId,
    captureMode: 'fast',
    fastCaptureDeadlineMs: 400,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => {
      throw new Error('page-summary must not guess Flutter vs UIA from dumpsys');
    },
    rawRunner: async (command) => {
      if (command === 'native-page-summary') {
        return {
          ...nativeSnapshot(),
          elements: [],
          requiresAccessibilityFallback: true,
          semanticCoverage: 0,
          semanticNodeCount: 0,
        };
      }
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      if (command === 'uia-tree') return uiaXml;
      if (command === 'flutter-tree') return flutterTree;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));

  const flutterPage = await run({
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'capture-select-flutter-tree',
    uiaXml: '<hierarchy><node text="设置" class="android.widget.TextView" package="org.localsend.localsend_app.debug" bounds="[0,0][80,40]" /></hierarchy>',
  });
  assert.equal(flutterPage.source, 'flutter-runtime');
  assert.equal(flutterPage.capture.selectedSemanticChannel, 'flutter-tree');
  assert.equal(flutterPage.surface.foregroundPackageName, 'org.localsend.localsend_app.debug');

  const visibleSystem = await run({
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'capture-select-visible-uia-tree',
    uiaXml: '<hierarchy><node text="Allow" class="android.widget.Button" package="com.android.permissioncontroller" bounds="[0,0][80,40]" /></hierarchy>',
  });
  assert.equal(visibleSystem.source, 'uiautomator');
  assert.equal(visibleSystem.capture.selectedSemanticChannel, 'uia-tree');
  assert.equal(visibleSystem.surface.foregroundPackageName, 'com.android.permissioncontroller');
  assert.equal(visibleSystem.surface.external, true);
});

test('fast page-summary attributes the target from a ready UIA tree when dumpsys misses', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const payload = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-uia-attributed-fast-summary',
    packageName: 'org.wikipedia.dev',
    requestId: 'capture-uia-attributed-fast-summary',
    captureMode: 'fast',
    fastCaptureDeadlineMs: 400,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => null,
    rawRunner: async (command) => {
      if (command === 'native-page-summary') {
        return {
          ...nativeSnapshot(),
          elements: [],
          requiresAccessibilityFallback: true,
          semanticCoverage: 0,
          semanticNodeCount: 0,
        };
      }
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      if (command === 'uia-tree') {
        return '<hierarchy><node text="设置" class="android.widget.TextView" package="org.wikipedia.dev" bounds="[0,0][100,100]" /></hierarchy>';
      }
      if (command === 'flutter-tree') return null;
      if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
      throw new Error(`unexpected command ${command}`);
    },
  }));

  assert.equal(payload.source, 'uiautomator');
  assert.equal(payload.surface.attributionAvailable, true);
  assert.equal(payload.surface.foregroundPackageName, 'org.wikipedia.dev');
  assert.equal(payload.foreground.packageName, 'org.wikipedia.dev');
  assert.equal(payload.decisionReady, true);
  assert.equal(payload.decisionBlockReason, undefined);
});

test('a burst of fast page-summary calls caps unresolved raw capture batches per target', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const calls = [];
  const pending = [];
  let released = false;
  let inFlight = 0;
  let maxInFlight = 0;
  const valueFor = (command) => {
    if (command === 'native-page-summary') return nativeSnapshot();
    if (command === 'screenshot') {
      return {
        ok: true,
        path: screenshotPath,
        foreground: { packageName: 'com.example', activity: 'com.example.MainActivity' },
      };
    }
    if (command === 'uia-tree') {
      return '<hierarchy><node text="Shared UIA" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
    }
    if (command === 'flutter-tree') return null;
    if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
    throw new Error(`unexpected command ${command}`);
  };
  const rawRunner = async (command) => {
    calls.push(command);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (!released) {
      await new Promise((resolve) => pending.push(resolve));
    }
    inFlight -= 1;
    return valueFor(command);
  };
  const dependencies = {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner,
  };

  const resultsPromise = Promise.all(Array.from({ length: 4 }, (_, index) => runBridgeChecked('page-summary', {
    serial: 'android-fast-overlap-coalescing',
    packageName: 'com.example',
    requestId: `capture-fast-overlap-${index}`,
    captureMode: 'fast',
    fastCaptureDeadlineMs: 100,
  }, dependencies)));
  const payloads = (await resultsPromise).map(payloadOf);
  released = true;
  for (const resolve of pending.splice(0)) resolve();

  assert.equal(calls.length, 10, `started ${calls.length / 5} unresolved capture batches for one target`);
  assert.equal(maxInFlight, 10, `allowed ${maxInFlight / 5} unresolved capture batches for one target`);
  assert.equal(new Set(payloads.map((payload) => payload.capture.captureHandle)).size, 2);
  assert.deepEqual(new Set(calls), new Set([
    'native-page-summary',
    'screenshot',
    'uia-tree',
    'flutter-tree',
    'h5-dom',
  ]));

  const captureId = payloads.at(-1).capture.captureHandle;
  const status = payloadOf(await runBridgeChecked('capture-status', {
    captureId,
    waitMs: 100,
  }, dependencies));
  assert.equal(status.ok, true);
  assert.equal(status.state, 'ready');
  assert.match(status.channels['native-page-summary'].factId, /^aibf1\./);
  assert.match(status.channels.screenshot.factId, /^aibf1\./);
});

test('parallel fast observations with different request ids keep distinct capture ownership', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const calls = [];
  const pending = [];
  let released = false;
  const rawRunner = async (command) => {
    calls.push(command);
    if (!released) await new Promise((resolve) => pending.push(resolve));
    if (command === 'native-page-summary') return nativeSnapshot();
    if (command === 'screenshot') {
      return {
        ok: true,
        path: screenshotPath,
        foreground: { packageName: 'com.example', activity: 'com.example.MainActivity' },
      };
    }
    if (command === 'uia-tree') {
      return '<hierarchy><node text="Parallel UIA" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
    }
    if (command === 'flutter-tree') return null;
    if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
    throw new Error(`unexpected command ${command}`);
  };
  const observe = (requestId) => runBridgeChecked('page-summary', {
    serial: 'android-fast-parallel-ownership',
    packageName: 'com.example',
    requestId,
    captureMode: 'fast',
    fastCaptureDeadlineMs: 100,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner,
  });

  const firstPromise = observe('capture-parallel-scope-1');
  const secondPromise = observe('capture-parallel-scope-2');
  await delay(10);
  const deferredPromise = observe('capture-parallel-scope-3');
  await delay(10);
  released = true;
  for (const resolve of pending.splice(0)) resolve();
  const [first, second, deferred] = (await Promise.all([
    firstPromise,
    secondPromise,
    deferredPromise,
  ])).map(payloadOf);

  assert.equal(calls.length, 10);
  assert.equal(first.capture.captureHandle, 'capture-parallel-scope-1');
  assert.equal(second.capture.captureHandle, 'capture-parallel-scope-2');
  assert.notEqual(first.capture.captureHandle, second.capture.captureHandle);
  assert.equal(deferred.capture.deferred, true);
  assert.ok([
    first.capture.captureHandle,
    second.capture.captureHandle,
  ].includes(deferred.capture.captureHandle));
  assert.match(first.evidence.tree.factId, /^aibf1\./);
  assert.match(second.evidence.tree.factId, /^aibf1\./);
});

test('repeated fast observations supersede stale semantics but cap cancellation-resistant capture batches', async (t) => {
  const { screenshotPath, factRecorder } = fixture(t);
  const calls = [];
  const pendingUia = [];
  let inFlightUia = 0;
  let maxInFlightUia = 0;
  const rawRunner = async (command, args) => {
    calls.push({ command, requestId: args.requestId });
    if (command === 'native-page-summary') {
      return {
        ...nativeSnapshot(),
        elements: [],
        requiresAccessibilityFallback: true,
        semanticCoverage: 0,
        semanticNodeCount: 0,
      };
    }
    if (command === 'screenshot') {
      return {
        ok: true,
        path: screenshotPath,
        foreground: { packageName: 'com.example', activity: 'com.example.MainActivity' },
      };
    }
    if (command === 'flutter-tree') return null;
    if (command === 'h5-dom') return { ok: false, error: 'no_webview' };
    if (command === 'uia-tree') {
      inFlightUia += 1;
      maxInFlightUia = Math.max(maxInFlightUia, inFlightUia);
      // Deliberately ignore args.signal. The MCP concurrency bound must not
      // depend on a provider successfully dequeuing an aborted waiter.
      const xml = await new Promise((resolve) => pendingUia.push(resolve));
      inFlightUia -= 1;
      return xml;
    }
    throw new Error(`unexpected command ${command}`);
  };
  const dependencies = {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example',
      activity: 'com.example.MainActivity',
    }),
    rawRunner,
  };
  const observe = async (requestId) => payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-fast-supersession-bound',
    packageName: 'com.example',
    requestId,
    captureMode: 'fast',
    fastCaptureDeadlineMs: 100,
  }, dependencies));

  const first = await observe('capture-supersession-1');
  const second = await observe('capture-supersession-2');
  const thirdStartedAtMs = Date.now();
  const third = await observe('capture-supersession-3');
  const thirdElapsedMs = Date.now() - thirdStartedAtMs;

  assert.equal(calls.length, 10, `started ${calls.length / 5} capture batches instead of applying backpressure`);
  assert.equal(maxInFlightUia, 2);
  assert.notEqual(first.capture.captureHandle, second.capture.captureHandle);
  assert.equal(third.capture.captureHandle, second.capture.captureHandle);
  assert.equal(third.capture.deferred, true);
  assert.equal(third.decisionReady, false);
  assert.equal(third.decisionBlockReason, 'capture_supersession_backpressure');
  assert.ok(thirdElapsedMs < 90, `backpressure started another ${100}ms capture: ${thirdElapsedMs}ms`);

  const firstSuperseded = payloadOf(await runBridgeChecked('capture-status', {
    captureId: first.capture.captureHandle,
  }, dependencies));
  assert.equal(firstSuperseded.state, 'stale');
  assert.equal(firstSuperseded.staleReason, 'capture_superseded');
  assert.match(firstSuperseded.channels.screenshot.factId, /^aibf1\./);
  assert.equal(firstSuperseded.channels['uia-tree'].error.error, 'capture_superseded');

  const xml = '<hierarchy><node text="Fresh UIA" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
  for (const resolve of pendingUia.splice(0)) resolve(xml);
  await delay(20);
  const firstSettled = payloadOf(await runBridgeChecked('capture-status', {
    captureId: first.capture.captureHandle,
    waitMs: 100,
  }, dependencies));
  assert.equal(firstSettled.state, 'stale');
  assert.equal(firstSettled.channels.screenshot.state, 'ready');
  assert.match(firstSettled.channels.screenshot.factId, /^aibf1\./);
  assert.equal(firstSettled.channels['uia-tree'].state, 'stale');
  assert.match(firstSettled.channels['uia-tree'].factId, /^aibf1\./);
  assert.equal(firstSettled.channels['uia-tree'].error.error, 'capture_superseded');
});

test('superseding fast capture aborts the real runRawCommand ADB process', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the abort-aware fake ADB process uses POSIX signals');
    return;
  }
  const { factRecorder } = fixture(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-fast-real-raw-abort-'));
  const fakeAdb = createAbortAwareAdb(directory);
  t.after(async () => {
    await closeAllAndroidUia2Providers();
    await closeBridgeForwards();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const dependencies = {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'com.example.real.raw.abort',
      activity: 'com.example.real.raw.abort.MainActivity',
    }),
    rawRunner: runRawCommand,
  };
  const observe = (requestId) => runBridgeChecked('page-summary', {
    adb: fakeAdb.executable,
    adbTimeoutMs: 5_000,
    serial: 'real-raw-abort-device',
    packageName: 'com.example.real.raw.abort',
    requestId,
    captureMode: 'fast',
    fastCaptureDeadlineMs: 100,
  }, dependencies);

  const first = payloadOf(await observe('capture-real-raw-abort-1'));
  await waitForTrace(fakeAdb.tracePath, (record) => (
    record.event === 'started'
    && record.args.includes('run-as')
  ));
  await observe('capture-real-raw-abort-2');

  const trace = await waitForTrace(fakeAdb.tracePath, (record) => (
    record.event === 'sigterm'
    && record.args.includes('run-as')
  ), 500);
  assert.equal(trace.some((record) => record.event === 'sigterm' && record.args.includes('run-as')), true);

  const firstStatus = payloadOf(await runBridgeChecked('capture-status', {
    captureId: first.capture.captureHandle,
    waitMs: 500,
  }, dependencies));
  assert.equal(firstStatus.staleReason, 'capture_superseded');
  assert.notEqual(firstStatus.channels['native-page-summary'].state, 'pending');

  await runBridgeChecked('keyevent', {
    adb: fakeAdb.executable,
    adbTimeoutMs: 5_000,
    serial: 'real-raw-abort-device',
    packageName: 'com.example.real.raw.abort',
    requestId: 'capture-real-raw-abort-cleanup',
    keyCode: 3,
  }, dependencies);
});
