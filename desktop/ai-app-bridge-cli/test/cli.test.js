const assert = require('assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const WebSocket = require('ws');

const {
  buildBridgeFailureResult,
  bridgeRequestWithCachedForward,
  bridgeNodeTarget,
  artifactTimestamp,
  clearAppData,
  clearAppDataAdbArgs,
  compactBridgeTree,
  compactStatus,
  compactUiaTree,
  createBridgeForward,
  defaultArtifactDirectory,
  defaultArtifactPath,
  defaultInstallerButtonTexts,
  executeCommand,
  findUiaNodeByAny,
  findFlutterNode,
  findTappableNodeByText,
  filterLogcat,
  foregroundWindowForOptions,
  flutterNodePoint,
  flutterPhysicalViewport,
  helpText,
  installApk,
  observeAndroidInstaller,
  installerButtonTextsForSurface,
  installerIntentCandidates,
  installerPageElements,
  inputText,
  isAdbInputTextSafe,
  isLikelyInstallerSurface,
  normalizeBridgeError,
  normalizeActivityComponent,
  parseWebViewDevToolsSockets,
  parseArgs,
  parseKeyboardState,
  parsePackagePidsFromPs,
  parseLauncherActivityCandidates,
  parseStartExtras,
  parseUiaBounds,
  parseUiaViewport,
  parseComponentFromWindowLine,
  parseForegroundWindow,
  parseAllocatedForwardPort,
  chooseWebViewDevToolsSocket,
  chooseWebViewPage,
  shapeNetworkCapture,
  compactNetworkRecord,
  pruneGeneratedArtifacts,
  resolveFlutterTapTarget,
  shouldSkipInstallerTapForInstalledPackage,
  shouldDismissKeyboardForPoint,
  shouldUseDefaultPortFallback,
  screenshotOutputPath,
  keyevent,
  statusSearchText,
  swipe,
  tap,
  tapFlutterText,
  waitText,
  uiaTree,
  uiautomatorLockPath,
  verifyBridgeTargetPackage,
  waitTextConditionsMet,
  withFileLock,
} = require('../bin/ai-app-bridge.js');
const { uiElementsFromFlutterTree } = require('../bin/ui-observation-summary.js');

const cliPath = path.join(__dirname, '..', 'bin', 'ai-app-bridge.js');
const mcpPath = path.join(__dirname, '..', 'bin', 'mcp-server.js');
const { boundedShutdownGraceMs, executeScriptPlan } = require('../bin/mcp-server.js');
const {
  IOSBridgeProvider,
  formatHostForUrl,
  runtimeActionPayload,
  selectDeviceFromList,
  shapeDevice,
  wdaSessionIdFromResponse,
} = require('../bin/ios-provider.js');

function encodeMcpMessage(message) {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function readMcpMessages(buffer) {
  const messages = [];
  let remaining = buffer;
  while (true) {
    const marker = remaining.indexOf('\r\n\r\n');
    if (marker < 0) break;
    const header = remaining.subarray(0, marker).toString('utf8');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) throw new Error(`bad MCP header: ${header}`);
    const start = marker + 4;
    const end = start + Number(match[1]);
    if (remaining.length < end) break;
    messages.push(JSON.parse(remaining.subarray(start, end).toString('utf8')));
    remaining = remaining.subarray(end);
  }
  return { messages, remaining };
}

function encodeLineJsonMessage(message) {
  return `${JSON.stringify(message)}\n`;
}

function makeGitRepo(files = {}, gitignore = '') {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-git-artifacts-')));
  execFileSync('git', ['init'], { cwd: directory, stdio: 'ignore' });
  if (gitignore) {
    fs.writeFileSync(path.join(directory, '.gitignore'), gitignore);
  }
  for (const [fileName, contents] of Object.entries(files)) {
    const filePath = path.join(directory, fileName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
  }
  return directory;
}

function withCwd(directory, fn) {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

test('automatic bridge forwarding allocates a target-exclusive host port', async () => {
  const calls = [];
  const automatic = await createBridgeForward({ explicitPort: false }, 18080, async (_ctx, args) => {
    calls.push(args);
    return { stdout: '50041\n' };
  });
  const explicit = await createBridgeForward({ explicitPort: true, port: 18091 }, 18091, async (_ctx, args) => {
    calls.push(args);
    return { stdout: '' };
  });

  assert.deepEqual(automatic, { hostPort: 50041, dynamic: true });
  assert.deepEqual(explicit, { hostPort: 18091, dynamic: false });
  assert.deepEqual(calls, [
    ['forward', 'tcp:0', 'tcp:18080'],
    ['forward', 'tcp:18091', 'tcp:18091'],
  ]);
  assert.equal(parseAllocatedForwardPort('65535\n'), 65535);
  assert.equal(parseAllocatedForwardPort('0\n'), null);
  assert.equal(parseAllocatedForwardPort('not-a-port'), null);
});

test('cached-forward recovery never replays a mutating bridge request', async () => {
  const invalidated = [];
  const ensures = [];
  const dependencies = {
    ensureForward: async (_ctx, options = {}) => ensures.push(Boolean(options.force)),
    invalidateForward: (key) => invalidated.push(key),
  };
  const postContext = { forwardReused: true, forwardCacheKey: 'post-cache-key' };
  let postAttempts = 0;

  await assert.rejects(
    bridgeRequestWithCachedForward(postContext, async () => {
      postAttempts += 1;
      throw new Error('ambiguous response loss');
    }, { replaySafe: false, ...dependencies }),
    /ambiguous response loss/,
  );

  assert.equal(postAttempts, 1);
  assert.deepEqual(ensures, [false]);
  assert.deepEqual(invalidated, ['post-cache-key']);

  const getContext = { forwardReused: true, forwardCacheKey: 'get-cache-key' };
  let getAttempts = 0;
  const recovered = await bridgeRequestWithCachedForward(getContext, async () => {
    getAttempts += 1;
    if (getAttempts === 1) throw new Error('stale forward');
    return { ok: true };
  }, { replaySafe: true, ...dependencies });

  assert.deepEqual(recovered, { ok: true });
  assert.equal(getAttempts, 2);
  assert.deepEqual(ensures, [false, false, true]);
  assert.deepEqual(invalidated, ['post-cache-key', 'get-cache-key']);
});

test('coordinate tap uses one app-local bridge action to return the actual component', async () => {
  let bridgeCalls = 0;
  let adbCalls = 0;
  const result = await tap({
    explicitPackageName: true,
    packageName: 'com.example.app',
  }, 12, 34, { feedback: 'auto', appLocalAction: true, runtimeActionId: 'runtime-action-1' }, {
    foregroundWindow: async () => ({ ok: true, packageName: 'com.example.app' }),
    bridgePost: async (_ctx, requestPath, payload) => {
      bridgeCalls += 1;
      assert.equal(requestPath, '/v1/action/tap');
      assert.deepEqual(payload, {
        x: 12,
        y: 34,
        actionId: 'runtime-action-1',
        expectedPackageName: 'com.example.app',
      });
      return {
        ok: true,
        target: { className: 'android.widget.Button', resourceName: 'com.example.app:id/save' },
        handledDown: true,
        handledUp: true,
      };
    },
    adb: async () => { adbCalls += 1; },
  });

  assert.equal(bridgeCalls, 1);
  assert.equal(adbCalls, 0);
  assert.equal(result.transport, 'bridge');
  assert.equal(result.target.resourceName, 'com.example.app:id/save');
});

test('coordinate tap keeps the same dispatch transport when feedback depth changes', async () => {
  const transports = [];
  let feedbackOffResult;
  let bridgeCalls = 0;
  let adbCalls = 0;
  const context = { explicitPackageName: true, packageName: 'com.example.app' };
  const dependencies = {
    foregroundWindow: async () => ({ ok: true, packageName: 'com.example.app' }),
    bridgePost: async () => {
      bridgeCalls += 1;
      return { ok: true, handledDown: true, handledUp: true };
    },
    adb: async () => { adbCalls += 1; },
  };

  for (const feedback of ['off', 'auto', 'full']) {
    const result = await tap(context, 10, 20, { feedback }, dependencies);
    if (feedback === 'off') feedbackOffResult = result;
    transports.push(result.transport);
  }

  assert.deepEqual(transports, ['adb', 'adb', 'adb']);
  assert.deepEqual(feedbackOffResult, { ok: true, transport: 'adb', x: 10, y: 20 });
  assert.equal(bridgeCalls, 0);
  assert.equal(adbCalls, 3);
});

test('ADB tap registers a correlated runtime lease and rejects a stale runtime epoch', async () => {
  const calls = [];
  let adbCalls = 0;
  const context = { explicitPackageName: true, packageName: 'com.example.app' };
  const leased = await tap(context, 10, 20, {
    runtimeActionId: 'action-lease-1',
    runtimeEpoch: 'runtime-1',
  }, {
    bridgePost: async (_ctx, requestPath, payload) => {
      calls.push([requestPath, payload]);
      return { ok: true, actionId: payload.actionId, debugBridge: { runtimeEpoch: 'runtime-1' } };
    },
    adb: async () => { adbCalls += 1; },
  });
  assert.equal(leased.ok, true);
  assert.equal(leased.actionLease.actionId, 'action-lease-1');
  assert.deepEqual(calls[0], ['/v1/action/lease', {
    actionId: 'action-lease-1',
    expectedPackageName: 'com.example.app',
    runtimeEpoch: 'runtime-1',
    durationMs: 2000,
  }]);
  assert.equal(adbCalls, 1);

  const rejected = await tap(context, 30, 40, {
    runtimeActionId: 'action-lease-2',
    runtimeEpoch: 'stale-runtime',
  }, {
    bridgePost: async () => ({
      ok: false,
      error: 'runtime_epoch_mismatch',
      expectedRuntimeEpoch: 'stale-runtime',
      actualRuntimeEpoch: 'runtime-2',
    }),
    adb: async () => { adbCalls += 1; },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'runtime_epoch_mismatch');
  assert.equal(adbCalls, 1);
});

test('coordinate tap uses one ADB action when the foreground app is outside the bridge target', async () => {
  let bridgeCalls = 0;
  let foregroundCalls = 0;
  let adbCalls = 0;
  const dependencies = {
    foregroundWindow: async () => {
      foregroundCalls += 1;
      return { ok: true, packageName: 'com.android.permissioncontroller' };
    },
    bridgePost: async () => {
      bridgeCalls += 1;
      return { ok: true };
    },
    adb: async () => { adbCalls += 1; },
  };
  const context = { explicitPackageName: true, packageName: 'com.example.app' };

  const fast = await tap(context, 1, 2, { feedback: 'off', appLocalAction: true }, dependencies);
  const systemUi = await tap(context, 3, 4, { feedback: 'auto', appLocalAction: true }, dependencies);

  assert.equal(fast.transport, 'adb');
  assert.equal(systemUi.transport, 'adb');
  assert.equal(systemUi.targetFeedback.reason, 'foreground_package_mismatch');
  assert.equal(foregroundCalls, 2);
  assert.equal(bridgeCalls, 0);
  assert.equal(adbCalls, 2);
});

test('coordinate tap falls back only before bridge dispatch and never after ambiguous response loss', async () => {
  let adbCalls = 0;
  const context = { explicitPackageName: true, packageName: 'com.example.app' };
  const foregroundWindow = async () => ({ ok: true, packageName: 'com.example.app' });
  const unavailable = new Error('bridge endpoint unavailable');
  unavailable.aiAppBridgeRequestNotStarted = true;

  const fallback = await tap(context, 7, 8, { feedback: 'auto', appLocalAction: true }, {
    foregroundWindow,
    bridgePost: async () => { throw unavailable; },
    adb: async () => { adbCalls += 1; },
  });
  assert.equal(fallback.transport, 'adb');
  assert.equal(fallback.targetFeedback.reason, 'bridge_action_unavailable');
  assert.equal(adbCalls, 1);

  await assert.rejects(
    tap(context, 9, 10, { feedback: 'auto', appLocalAction: true }, {
      foregroundWindow,
      bridgePost: async () => { throw new Error('socket closed after request'); },
      adb: async () => { adbCalls += 1; },
    }),
    /socket closed after request/,
  );
  assert.equal(adbCalls, 1);
});

test('generic ADB tap fails closed when the in-app action lease resolves to another package', async () => {
  let adbCalls = 0;
  const result = await tap(
    { explicitPackageName: true, packageName: 'com.example.app' },
    9,
    10,
    { runtimeActionId: 'tap-lease-1' },
    {
      bridgePost: async () => ({
        ok: false,
        error: 'runtime_package_mismatch',
        expectedPackageName: 'com.example.app',
        actualPackageName: 'com.other.app',
      }),
      adb: async () => { adbCalls += 1; },
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, 'runtime_package_mismatch');
  assert.equal(result.source, 'bridge-action-lease');
  assert.equal(adbCalls, 0);
});

test('device-level mutations are bound to the foreground surface observed by the Agent', async () => {
  const context = { explicitPackageName: true, packageName: 'com.example.app' };
  const expected = {
    expectedForegroundPackageName: 'com.android.permissioncontroller',
    expectedForegroundActivity: 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity',
  };
  const actual = {
    ok: true,
    packageName: 'com.android.permissioncontroller',
    activity: 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity',
    component: 'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity',
  };
  const adbCalls = [];
  const dependencies = {
    foregroundWindow: async () => actual,
    adb: async (_ctx, args) => { adbCalls.push(args); },
  };

  const tapped = await tap(context, 10, 20, expected, dependencies);
  const backed = await keyevent(context, 4, expected, dependencies);
  assert.equal(tapped.ok, true);
  assert.equal(tapped.surfaceLease.actual.packageName, 'com.android.permissioncontroller');
  assert.equal(backed.ok, true);
  assert.equal(adbCalls.length, 2);

  const stale = await swipe(
    context,
    10,
    100,
    10,
    20,
    300,
    { ...expected, expectedForegroundActivity: 'com.android.permissioncontroller.OtherActivity' },
    dependencies,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'foreground_surface_mismatch');
  assert.equal(stale.expected.activity, 'com.android.permissioncontroller.OtherActivity');
  assert.equal(stale.actual.activity, actual.activity);
  assert.equal(adbCalls.length, 2);
});

test('a foreground surface lease fails closed when the probe is unavailable', async () => {
  let adbCalls = 0;
  const result = await keyevent(
    { explicitPackageName: true, packageName: 'com.example.app' },
    4,
    { expectedForegroundPackageName: 'com.example.app' },
    {
      foregroundWindow: async () => ({ ok: false, error: 'foreground_probe_failed' }),
      adb: async () => { adbCalls += 1; },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'foreground_surface_unavailable');
  assert.equal(adbCalls, 0);
});

test('foreground surface attribution is prioritized and cannot recover the shared ADB transport', async () => {
  const probeContexts = [];
  const mutationContexts = [];
  const originalContext = {
    adbTimeoutMs: 15_000,
    adbTimeoutRecovery: true,
    adbSerialPriority: 'background',
    explicitPackageName: true,
    packageName: 'com.example.app',
  };

  const result = await keyevent(
    originalContext,
    4,
    { expectedForegroundPackageName: 'com.example.app' },
    {
      foregroundWindow: async (probeContext) => {
        probeContexts.push(probeContext);
        return { ok: true, packageName: 'com.example.app' };
      },
      adb: async (mutationContext) => { mutationContexts.push(mutationContext); },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(probeContexts.length, 1);
  assert.equal(probeContexts[0].adbTimeoutMs, 1_000);
  assert.equal(probeContexts[0].adbTimeoutRecovery, false);
  assert.equal(probeContexts[0].adbSerialPriority, 'normal');
  assert.equal(mutationContexts.length, 1);
  assert.equal(mutationContexts[0], originalContext);
  assert.equal(mutationContexts[0].adbTimeoutRecovery, true);
  assert.equal(mutationContexts[0].adbSerialPriority, 'background');
});

test('native input never hides a definite target rejection behind ADB success', async () => {
  let adbCalls = 0;
  let bridgePayload = null;
  const result = await inputText(
    { explicitPackageName: true, packageName: 'com.example.app' },
    'should-not-be-written',
    { runtimeActionId: 'input-action-1' },
    {
      bridgePost: async (_ctx, _path, payload) => {
        bridgePayload = payload;
        return { ok: false, error: 'input_target_not_found' };
      },
      adb: async () => { adbCalls += 1; },
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, 'input_target_not_found');
  assert.equal(result.transport, 'bridge');
  assert.equal(adbCalls, 0);
  assert.equal(bridgePayload.actionId, 'input-action-1');
  assert.equal(bridgePayload.expectedPackageName, 'com.example.app');
});

test('native input falls back only before dispatch and suppresses ambiguous duplicate input', async () => {
  let adbCalls = 0;
  const unavailable = new Error('bridge endpoint unavailable');
  unavailable.aiAppBridgeRequestNotStarted = true;
  const fallback = await inputText(
    { explicitPackageName: true, packageName: 'com.example.app' },
    'safe-ascii',
    {},
    {
      bridgePost: async () => { throw unavailable; },
      adb: async () => { adbCalls += 1; },
    },
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.transport, 'adb');
  assert.equal(adbCalls, 1);

  const ambiguous = await inputText(
    { explicitPackageName: true, packageName: 'com.example.app' },
    'do-not-repeat',
    {},
    {
      bridgePost: async () => { throw new Error('socket hang up after request'); },
      adb: async () => { adbCalls += 1; },
    },
  );
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.dispatch, 'ambiguous');
  assert.equal(adbCalls, 1);
});

test('clear app data preserves exact failure and suppresses ambiguous destructive fallback', async () => {
  let adbCalls = 0;
  let exactPayload = null;
  const context = { explicitPackageName: true, packageName: 'com.example.app' };
  const exact = await clearAppData(context, { runtimeActionId: 'clear-1', runtimeEpoch: 'run-1' }, {
    bridgePost: async (_ctx, _path, payload) => {
      exactPayload = payload;
      return { ok: false, error: 'runtime_epoch_mismatch' };
    },
    adb: async () => { adbCalls += 1; },
  });
  assert.equal(exact.ok, false);
  assert.equal(exact.error, 'runtime_epoch_mismatch');
  assert.equal(exact.method, 'bridge-runtime');
  assert.equal(exactPayload.expectedPackageName, 'com.example.app');
  assert.equal(exactPayload.runtimeEpoch, 'run-1');
  assert.equal(adbCalls, 0);

  const ambiguous = await clearAppData(context, {}, {
    bridgePost: async () => { throw new Error('socket closed after clear dispatch'); },
    adb: async () => { adbCalls += 1; },
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'clear_app_data_ambiguous');
  assert.equal(ambiguous.dispatch, 'ambiguous');
  assert.equal(adbCalls, 0);
});

test('runtime action payload binds iOS mutations to bundle and runtime generation', () => {
  assert.deepEqual(runtimeActionPayload({
    bundleId: 'com.example.ios',
    runtimeActionId: 'ios-action-1',
    runtimeEpoch: 'ios-runtime-1',
  }, { script: '1 + 1' }), {
    script: '1 + 1',
    actionId: 'ios-action-1',
    expectedBundleId: 'com.example.ios',
    runtimeEpoch: 'ios-runtime-1',
  });
});

test('iOS WDA action fails closed when the runtime lease belongs to another bundle', async () => {
  const provider = new IOSBridgeProvider();
  let wdaCalls = 0;
  provider.ensureWdaSession = async () => ({ ok: true, sessionId: 'wda-session-1' });
  provider.registerRuntimeActionLease = async () => ({
    ok: false,
    error: 'runtime_bundle_mismatch',
    expectedBundleId: 'com.example.ios',
    actualBundleId: 'com.other.ios',
  });
  provider.wdaRequest = async () => {
    wdaCalls += 1;
    return {};
  };

  const result = await provider.wdaTap({
    bundleId: 'com.example.ios',
    runtimeActionId: 'ios-wda-action-1',
    tapX: 10,
    tapY: 20,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'runtime_bundle_mismatch');
  assert.equal(wdaCalls, 0);
});

test('iOS WDA only requires a reachable action lease when runtimeEpoch is explicit', async () => {
  const provider = new IOSBridgeProvider();
  let wdaCalls = 0;
  provider.ensureWdaSession = async () => ({ ok: true, sessionId: 'wda-session-1' });
  provider.registerRuntimeActionLease = async () => ({
    ok: false,
    error: 'runtime_action_lease_unavailable',
  });
  provider.wdaRequest = async () => {
    wdaCalls += 1;
    return { value: null };
  };

  const strict = await provider.wdaTap({
    bundleId: 'com.example.ios',
    runtimeActionId: 'strict-ios-action',
    runtimeEpoch: 'ios-runtime-1',
    tapX: 1,
    tapY: 2,
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.error, 'runtime_action_lease_unavailable');
  assert.equal(wdaCalls, 0);

  const compatible = await provider.wdaTap({
    bundleId: 'com.example.blackbox',
    runtimeActionId: 'blackbox-action',
    tapX: 3,
    tapY: 4,
  });
  assert.equal(compatible.ok, true);
  assert.equal(compatible.actionLease.error, 'runtime_action_lease_unavailable');
  assert.equal(wdaCalls, 1);
});

function readLineJsonMessages(buffer) {
  const messages = [];
  let remaining = buffer;
  while (true) {
    const marker = remaining.indexOf('\n');
    if (marker < 0) break;
    const end = marker > 0 && remaining[marker - 1] === 13 ? marker - 1 : marker;
    const line = remaining.subarray(0, end).toString('utf8');
    if (line.trim()) messages.push(JSON.parse(line));
    remaining = remaining.subarray(marker + 1);
  }
  return { messages, remaining };
}

function mcpRequestSequence(requests, options = {}) {
  const expectedIds = new Set([1, ...requests.filter((request) => request.id !== undefined).map((request) => request.id)]);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(options.env || {}),
      },
    });
    const responses = new Map();
    let stdoutBuffer = Buffer.alloc(0);
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP probe timed out. stderr=${stderr}`));
    }, 8000);

    function finishIfReady() {
      if ([...expectedIds].every((id) => responses.has(id))) {
        clearTimeout(timer);
        child.kill();
        resolve(responses);
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      const parsed = readMcpMessages(stdoutBuffer);
      stdoutBuffer = parsed.remaining;
      for (const message of parsed.messages) {
        responses.set(message.id, message);
        if (message.id === 1) {
          child.stdin.write(encodeMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }));
          for (const request of requests) child.stdin.write(encodeMcpMessage(request));
        }
      }
      finishIfReady();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.stdin.write(encodeMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: options.protocolVersion || '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '0' },
      },
    }));
  });
}

function lineJsonMcpRequestSequence(requests, options = {}) {
  const expectedIds = new Set([1, ...requests.filter((request) => request.id !== undefined).map((request) => request.id)]);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(options.env || {}),
      },
    });
    const responses = new Map();
    let stdoutBuffer = Buffer.alloc(0);
    let stderr = '';
    let sawFramedOutput = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`line JSON MCP probe timed out. stderr=${stderr}`));
    }, 8000);

    function finishIfReady() {
      if ([...expectedIds].every((id) => responses.has(id))) {
        clearTimeout(timer);
        child.kill();
        resolve({ responses, sawFramedOutput });
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      sawFramedOutput = sawFramedOutput || stdoutBuffer.includes(Buffer.from('Content-Length:'));
      const parsed = readLineJsonMessages(stdoutBuffer);
      stdoutBuffer = parsed.remaining;
      for (const message of parsed.messages) {
        responses.set(message.id, message);
        if (message.id === 1) {
          child.stdin.write(encodeLineJsonMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }));
          for (const request of requests) child.stdin.write(encodeLineJsonMessage(request));
        }
      }
      finishIfReady();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.stdin.write(encodeLineJsonMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: options.protocolVersion || '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'line-json-test-client', version: '0' },
      },
    }));
  });
}

function createLineJsonMcpClient(options = {}) {
  const child = spawn(process.execPath, [mcpPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(options.env || {}),
    },
  });
  let stdoutBuffer = Buffer.alloc(0);
  let stderr = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
    const parsed = readLineJsonMessages(stdoutBuffer);
    stdoutBuffer = parsed.remaining;
    for (const message of parsed.messages) {
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.on('error', (error) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 8000) {
    const id = nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}. stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
    child.stdin.write(encodeLineJsonMessage(message));
    return promise;
  }

  function notify(method, params = {}) {
    child.stdin.write(encodeLineJsonMessage({ jsonrpc: '2.0', method, params }));
  }

  function close() {
    child.kill();
  }

  return { child, request, notify, close };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function waitUntilTest(predicate, timeoutMs = 3000, intervalMs = 50) {
  const startedAtMs = Date.now();
  let lastError;
  while (Date.now() - startedAtMs < timeoutMs) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError || new Error('waitUntilTest timed out');
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
}

test('--help prints usage without probing adb', () => {
  const output = execFileSync(process.execPath, [cliPath, '--help'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ADB: 'adb-that-should-not-run',
    },
  });

  assert.equal(output, `${helpText}\n`);
  assert.match(output, /Usage: ai-app-bridge <command>/);
  assert.match(output, /--package-name <name>/);
  assert.match(output, /--bundle-id <id>/);
  assert.match(output, /--text <text>\s+Text used by Unicode-safe bridge input commands\./);
});

test('help command prints usage without probing adb', () => {
  const output = execFileSync(process.execPath, [cliPath, 'help'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ADB: 'adb-that-should-not-run',
    },
  });

  assert.equal(output, `${helpText}\n`);
});

test('MCP canonical surface negotiates protocol and exposes a small capability index', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
  ]);

  assert.equal(responses.get(1).result.protocolVersion, '2025-06-18');
  assert.match(responses.get(1).result.instructions, /capabilities/);
  assert.deepEqual(responses.get(2).result, {});
  const tools = responses.get(3).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ['capabilities', 'run']);
  assert.doesNotMatch(JSON.stringify(tools), /oneOf/);
});

test('MCP run schema declares top-level page-summary capture controls', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);
  const runSchema = responses.get(2).result.tools.find((tool) => tool.name === 'run').inputSchema;

  assert.deepEqual(runSchema.properties.captureMode.enum, ['fast', 'full', 'decision', 'audit']);
  assert.equal(runSchema.properties.strictCoherence.type, 'boolean');
  for (const field of [
    'fastCaptureDeadlineMs',
    'maxCoreElements',
    'maxContentBlocks',
    'maxTextCharacters',
    'maxTextBlockCharacters',
  ]) {
    assert.equal(runSchema.properties[field].type, 'number', `run schema must declare numeric ${field}`);
  }
});

test('MCP accepts single-line JSON and responds with single-line JSON', async () => {
  const { responses, sawFramedOutput } = await lineJsonMcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
  ]);

  assert.equal(responses.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(responses.get(2).result, {});
  assert.deepEqual(responses.get(3).result.tools.map((tool) => tool.name), ['capabilities', 'run']);
  assert.equal(sawFramedOutput, false);
});

test('MCP EOF drains observation timers and closes the FactStore', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-mcp-shutdown-'));
  const client = createLineJsonMcpClient({
    env: {
      AI_APP_BRIDGE_FACT_STORE_PATH: cacheDir,
      AI_APP_BRIDGE_FACT_STORE_PROFILE: '64mb',
    },
  });
  try {
    const initialized = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'shutdown-test-client', version: '0' },
    });
    assert.equal(initialized.result.protocolVersion, '2025-06-18');
    client.notify('notifications/initialized');

    const status = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'web-status',
        arguments: { sessionId: 'shutdown-test-session' },
      },
    });
    assert.equal(status.result.isError, true);

    const closed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.child.kill();
        reject(new Error('MCP did not exit after stdin EOF'));
      }, 3_000);
      client.child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    client.child.stdin.end();
    assert.deepEqual(await closed, { code: 0, signal: null });
  } finally {
    if (client.child.exitCode === null && client.child.signalCode === null) client.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('MCP default shutdown grace covers bounded UiAutomator2 cleanup and stays capped', () => {
  assert.equal(boundedShutdownGraceMs(undefined), 3_000);
  assert.equal(boundedShutdownGraceMs('0'), 3_000);
  assert.equal(boundedShutdownGraceMs('10'), 50);
  assert.equal(boundedShutdownGraceMs('60000'), 5_000);
});

test('MCP SIGTERM aborts an active ADB request and exits within its shutdown deadline', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic hanging ADB fixture in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-mcp-sigterm-'));
  const adbPath = path.join(directory, 'adb');
  const adbPidPath = path.join(directory, 'adb.pid');
  const factStorePath = path.join(directory, 'facts');
  fs.writeFileSync(adbPath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.AI_APP_BRIDGE_TEST_ADB_PID_PATH, String(process.pid));",
    "process.on('SIGTERM', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);

  const client = createLineJsonMcpClient({
    env: {
      ADB: adbPath,
      AI_APP_BRIDGE_ADB_TIMEOUT_MS: '60000',
      AI_APP_BRIDGE_FACT_STORE_PATH: factStorePath,
      AI_APP_BRIDGE_FACT_STORE_PROFILE: '64mb',
      AI_APP_BRIDGE_MCP_SHUTDOWN_GRACE_MS: '500',
      AI_APP_BRIDGE_TEST_ADB_PID_PATH: adbPidPath,
    },
  });
  t.after(async () => {
    let adbPid = null;
    try {
      adbPid = Number(fs.readFileSync(adbPidPath, 'utf8'));
    } catch (_) {
      // The fixture may fail before the fake ADB process starts.
    }
    if (processIsAlive(adbPid)) {
      try { process.kill(adbPid, 'SIGKILL'); } catch (_) {}
    }
    if (client.child.exitCode === null && client.child.signalCode === null) {
      client.child.kill('SIGKILL');
      await new Promise((resolve) => client.child.once('close', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const initialized = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'sigterm-test-client', version: '0' },
  });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  client.notify('notifications/initialized');
  client.child.stdin.write(encodeLineJsonMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'run',
      arguments: {
        command: 'keyboard-state',
        serial: 'sigterm-test-device',
        adb: adbPath,
        observer: 'off',
        arguments: { adbTimeoutMs: 60_000 },
      },
    },
  }));

  // Full-suite parallelism can delay booting this Node-based fake ADB. The
  // shutdown deadline assertions below remain unchanged once it is active.
  await waitUntilTest(() => fs.existsSync(adbPidPath), 8_000);
  const adbPid = Number(fs.readFileSync(adbPidPath, 'utf8'));
  assert.equal(processIsAlive(adbPid), true, 'the fake ADB process must be active before SIGTERM');

  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP did not exit within the SIGTERM shutdown deadline')), 1_500);
    client.child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  client.child.kill('SIGTERM');
  assert.deepEqual(await closed, { code: 0, signal: null });
  await waitUntilTest(() => !processIsAlive(adbPid), 1_000, 20);
  assert.equal(processIsAlive(adbPid), false, 'SIGTERM shutdown must not leave the active ADB child alive');
});

test('MCP exposes device-wide log collection only as an explicit additive opt-in', async () => {
  const compactResponses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);
  const compactRun = compactResponses.get(2).result.tools.find((tool) => tool.name === 'run');
  assert.deepEqual(compactRun.inputSchema.properties.deviceLogScope.enum, ['device']);
  assert.equal(compactRun.inputSchema.properties.deviceLogBuffers.type, 'array');

});

test('MCP capabilities advertise install, freeze/thaw, data clear, and app control while target commands reject sample fallback', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capabilities', arguments: { domain: 'app', includeOptions: true } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run', arguments: { command: 'status' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'status', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run', arguments: { command: 'clear-app-data' } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'run', arguments: { command: 'freeze-app' } } },
  ]);

  const capabilitiesText = responses.get(2).result.content[0].text;
  assert.match(capabilitiesText, /install-apk/);
  assert.match(capabilitiesText, /freeze-app/);
  assert.match(capabilitiesText, /thaw-app/);
  assert.match(capabilitiesText, /clear-app-data/);
  assert.match(capabilitiesText, /launch-app/);
  assert.equal(responses.get(3).result.isError, true);
  assert.match(responses.get(3).result.content[0].text, /packageName or explicit port is required/);
  assert.doesNotMatch(responses.get(3).result.content[0].text, /sample/);
  assert.equal(responses.get(4).result.isError, true);
  assert.match(responses.get(4).result.content[0].text, /unknown_tool/);
  assert.equal(responses.get(5).result.isError, true);
  assert.match(responses.get(5).result.content[0].text, /packageName is required/);
  assert.equal(responses.get(7).result.isError, true);
  assert.match(responses.get(7).result.content[0].text, /packageName is required/);
});

test('MCP exposes page-summary separately from raw tree commands', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capabilities', arguments: { domain: 'core', includeOptions: true } } },
  ]);
  const core = JSON.parse(responses.get(2).result.content[0].text).domains.core;
  const pageSummary = core.find((item) => item.command === 'page-summary');
  const tree = core.find((item) => item.command === 'tree');
  const uiaTree = core.find((item) => item.command === 'uia-tree');

  assert(pageSummary);
  assert.match(pageSummary.summary, /short|bounded|compact/i);
  assert.equal(tree.options.includes('compact'), false);
  assert.equal(uiaTree.options.includes('compact'), false);
  assert.equal(uiaTree.options.includes('textFilter'), false);
});

test('MCP advertises page-summary element keys as the Flutter text-tap disambiguation seam', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capabilities', arguments: { command: 'tap-flutter-text' } } },
  ]);
  const capability = JSON.parse(responses.get(2).result.content[0].text);

  assert.equal(capability.ok, true);
  assert.equal(capability.command, 'tap-flutter-text');
  assert(capability.options.includes('targetText'));
  assert(capability.options.includes('elementKey'));
  assert(capability.options.includes('occurrence'));
  assert.match(capability.summary, /coreElements\.key/);
});

test('MCP web provider accepts SDK session captures and commands', async () => {
  const client = createLineJsonMcpClient();
  let socket;
  try {
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'web-provider-test', version: '0' },
    });
    client.notify('notifications/initialized');

    const capabilities = await client.request('tools/call', {
      name: 'capabilities',
      arguments: { domain: 'web', includeOptions: true },
    });
    const capabilityPayload = JSON.parse(capabilities.result.content[0].text);
    assert.equal(capabilityPayload.ok, true);
    assert.match(JSON.stringify(capabilityPayload.domains.web), /web-session-start/);
    assert.match(JSON.stringify(capabilityPayload.domains.web), /web-command/);

    const start = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'web-session-start',
        arguments: {
          webPort: 0,
          token: 'test-web-token',
        },
      },
    });
    const startPayload = JSON.parse(start.result.content[0].text);
    assert.equal(startPayload.ok, true);
    assert.match(startPayload.endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/ai-app-bridge-web$/);

    const received = [];
    socket = new WebSocket(`${startPayload.endpoint}?token=${encodeURIComponent(startPayload.token)}`);
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      received.push(message);
      if (message.type !== 'command') return;
      if (message.command?.name === 'domSnapshot') {
        socket.send(JSON.stringify({
          type: 'commandResult',
          commandId: message.commandId,
          ok: true,
          result: {
            ok: true,
            dom: {
              ok: true,
              title: 'Web Bridge Test',
              bodyText: 'Ready Submit',
              controls: [{ tag: 'button', text: 'Submit' }],
              controlCount: 1,
            },
          },
        }));
        return;
      }
      if (message.command?.name === 'click') {
        socket.send(JSON.stringify({
          type: 'commandResult',
          commandId: message.commandId,
          ok: false,
          result: {
            ok: false,
            error: 'ambiguous_target',
            candidateCount: 2,
            activeSurface: { id: 'dialog:help', kind: 'dialog' },
          },
        }));
        return;
      }
      socket.send(JSON.stringify({
        type: 'commandResult',
        commandId: message.commandId,
        ok: true,
        result: { ok: true, value: `ran:${message.command?.name || ''}` },
      }));
    });

    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({
      type: 'hello',
      sessionId: 'web-test-session',
      appName: 'web-test-app',
      url: 'http://example.test/app',
      origin: 'http://example.test',
      route: '/app',
      capabilities: { logs: true, network: true, state: true, events: true, dom: true, command: true },
    }));
    await waitUntilTest(() => received.some((message) => message.type === 'helloAck'));

    socket.send(JSON.stringify({
      type: 'capture',
      stream: 'logs',
      item: { level: 'info', tag: 'test', message: 'hello web' },
    }));
    socket.send(JSON.stringify({
      type: 'capture',
      stream: 'network',
      item: { method: 'GET', url: 'https://example.test/api', statusCode: 200, durationMs: 12 },
    }));
    socket.send(JSON.stringify({
      type: 'capture',
      stream: 'state',
      item: { namespace: 'cart', key: 'count', value: 2 },
    }));
    socket.send(JSON.stringify({
      type: 'capture',
      stream: 'events',
      item: { category: 'ui', name: 'submitted' },
    }));
    await waitUntilTest(async () => {
      const logs = JSON.parse((await client.request('tools/call', {
        name: 'run',
        arguments: { command: 'web-logs', arguments: { sessionId: 'web-test-session' } },
      })).result.content[0].text);
      return logs.count === 1;
    });

    const batch = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'batch',
        arguments: {
          verification: 'dispatch',
          defaults: { sessionId: 'web-test-session' },
          steps: [
            { id: 'status', command: 'web-status' },
            { id: 'dom', command: 'web-dom' },
            { id: 'logs', command: 'web-logs' },
            { id: 'network', command: 'web-network' },
            { id: 'state', command: 'web-state' },
            { id: 'events', command: 'web-events' },
            { id: 'command', command: 'web-command', arguments: { name: 'demo.action' } },
          ],
          stopOnError: true,
        },
      },
    }, 12000);
    const batchStart = JSON.parse(batch.result.content[0].text);
    assert.equal(batch.result.isError, false);
    assert.equal(batchStart.terminal, false);
    let batchStatus;
    await waitUntilTest(async () => {
      const response = await client.request('tools/call', {
        name: 'run',
        arguments: {
          command: 'execution',
          arguments: { operation: 'status', operationId: batchStart.operationId },
        },
      });
      batchStatus = JSON.parse(response.result.content[0].text);
      return batchStatus.terminal;
    });
    const batchPayload = batchStatus.result;
    assert.equal(batchPayload.ok, true);
    assert.equal(batchPayload.passed, 7);
    assert.deepEqual(batchPayload.steps.map((step) => step.status), [
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
    ]);

    const state = JSON.parse((await client.request('tools/call', {
      name: 'run',
      arguments: { command: 'web-state', arguments: { sessionId: 'web-test-session' } },
    })).result.content[0].text);
    assert.equal(state.values['cart.count'], 2);

    const ambiguous = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'web-click',
        arguments: { sessionId: 'web-test-session', targetText: 'Continue' },
      },
    });
    const ambiguousPayload = JSON.parse(ambiguous.result.content[0].text);
    assert.equal(ambiguous.result.isError, true);
    assert.equal(ambiguousPayload.result.error, 'ambiguous_target');
    assert.equal(ambiguousPayload.result.candidateCount, 2);
    assert.equal(ambiguousPayload.result.activeSurface.id, 'dialog:help');
  } finally {
    if (socket) socket.close();
    client.close();
  }
});

test('MCP capabilities advertise batch as a run command without adding another compact tool', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: { command: 'batch', includeOptions: true } } },
  ]);

  assert.deepEqual(responses.get(2).result.tools.map((tool) => tool.name), ['capabilities', 'run']);
  const runSchema = responses.get(2).result.tools.find((tool) => tool.name === 'run').inputSchema;
  for (const field of [
    'operationId', 'executionMode', 'operation', 'afterSequence', 'decisionId',
    'choiceId', 'decision', 'reason', 'payload', 'resumeToken', 'continuation',
  ]) {
    assert.ok(runSchema.properties[field], `run schema must declare top-level ${field}`);
  }
  const batchCapability = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(batchCapability.ok, true);
  assert.equal(batchCapability.command, 'batch');
  assert.equal(batchCapability.domain, undefined);
  assert.match(JSON.stringify(batchCapability.options), /steps/);
  assert.match(JSON.stringify(batchCapability.options), /stopOnError/);
  assert.match(JSON.stringify(batchCapability.options), /executionMode/);
});

test('MCP managed batch returns immediately and execution control reads durable step progress', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-managed-batch-'));
  const client = createLineJsonMcpClient({
    env: {
      AI_APP_BRIDGE_FACT_STORE_PATH: cacheDir,
      AI_APP_BRIDGE_FACT_STORE_PROFILE: '64mb',
    },
  });
  try {
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'managed-batch-test', version: '0' },
    });
    client.notify('notifications/initialized');

    const start = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'batch',
        arguments: {
          operationId: 'managed-batch-e2e',
          executionMode: 'managed',
          version: 1,
          verification: 'dispatch',
          steps: [{ id: 'provider', command: 'web-provider-status' }],
        },
      },
    });
    const started = JSON.parse(start.result.content[0].text);
    assert.equal(start.result.isError, false);
    assert.equal(started.operationId, 'managed-batch-e2e');
    assert.equal(started.state, 'running');

    let terminal;
    await waitUntilTest(async () => {
      const response = await client.request('tools/call', {
        name: 'run',
        arguments: {
          command: 'execution',
          arguments: { operation: 'status', operationId: 'managed-batch-e2e' },
        },
      });
      terminal = JSON.parse(response.result.content[0].text);
      return terminal.terminal;
    });
    assert.equal(terminal.state, 'completed');
    assert.equal(terminal.result.ok, true);
    assert(terminal.events.some((event) => event.type === 'script.step.started'));
    assert(terminal.events.some((event) => event.type === 'script.step.completed'));
  } finally {
    client.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('MCP capabilities advertise iOS full-control commands through compact run', async () => {
  const responses = await mcpRequestSequence([
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: { domain: 'ios', includeOptions: true } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capabilities', arguments: { command: 'ios-tap', includeOptions: true } } },
  ]);

  assert.deepEqual(responses.get(2).result.tools.map((tool) => tool.name), ['capabilities', 'run']);
  const iosCapabilities = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(iosCapabilities.ok, true);
  assert.match(JSON.stringify(iosCapabilities.domains.ios), /ios-setup/);
  assert.match(JSON.stringify(iosCapabilities.domains.ios), /ios-tap/);
  assert.match(JSON.stringify(iosCapabilities.domains.ios), /ios-flutter-action/);
  const iosTap = JSON.parse(responses.get(4).result.content[0].text);
  assert.equal(iosTap.ok, true);
  assert.equal(iosTap.targetKind, 'ios-device');
  assert.deepEqual(iosTap.options, ['bundleId', 'wdaUrl', 'wdaSessionId', 'tapX', 'tapY']);
});

test('MCP run always dispatches batch as an observable operation', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-observable-batch-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const client = createLineJsonMcpClient({
    env: {
      AI_APP_BRIDGE_FACT_STORE_PATH: cacheDir,
      AI_APP_BRIDGE_FACT_STORE_PROFILE: '64mb',
    },
  });
  try {
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'observable-batch-test', version: '0' },
    });
    client.notify('notifications/initialized');
    const start = await client.request('tools/call', {
      name: 'run',
      arguments: {
        command: 'batch',
        arguments: {
          operationId: 'invalid-observable-batch',
          steps: [
            { id: 'same', command: 'status', arguments: { port: 18080 } },
            { id: 'same', command: 'logs', arguments: { port: 18080 } },
          ],
        },
      },
    });
    const started = JSON.parse(start.result.content[0].text);
    assert.equal(start.result.isError, false);
    assert.equal(started.operationId, 'invalid-observable-batch');
    assert.equal(started.executionMode, 'managed');

    let terminal;
    await waitUntilTest(async () => {
      const response = await client.request('tools/call', {
        name: 'run',
        arguments: {
          command: 'execution',
          arguments: { operation: 'status', operationId: 'invalid-observable-batch' },
        },
      });
      terminal = JSON.parse(response.result.content[0].text);
      return terminal.terminal;
    });
    assert.equal(terminal.state, 'failed');
    assert.equal(terminal.result.error, 'duplicate_batch_step_id');
    assert.equal(terminal.result.stepId, 'same');
  } finally {
    client.close();
  }
});

test('MCP batch runs steps serially with stable step ids and skips after failure', async () => {
  const calls = [];
  const result = await executeScriptPlan({
    batchId: 'batch-test',
    verification: 'dispatch',
    defaults: { serial: 'device-1', packageName: 'com.example.app' },
    steps: [
      { id: 'launch', command: 'launch-app' },
      { id: 'tap', command: 'tap-text', arguments: { targetText: 'Missing' } },
      { id: 'screenshot', command: 'screenshot' },
    ],
  }, async (command, args) => {
    calls.push({ command, args });
    if (command === 'tap-text') {
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'text_not_found', targetText: args.targetText }) }],
        isError: false,
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, command, packageName: args.packageName }) }],
      isError: false,
    };
  });

  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.batchId, 'batch-test');
  assert.equal(payload.passed, 1);
  assert.equal(payload.failed, 1);
  assert.equal(payload.skipped, 1);
  assert.deepEqual(payload.steps.map((step) => step.id), ['launch', 'tap', 'screenshot']);
  assert.deepEqual(payload.steps.map((step) => step.status), ['passed', 'failed', 'skipped']);
  assert.equal(payload.version, 1);
  assert.equal(payload.steps[0].required, true);
  assert.equal(payload.steps[0].attemptCount, 1);
  assert.deepEqual(calls.map((call) => call.command), ['launch-app', 'tap-text']);
  assert.equal(calls[0].args.serial, 'device-1');
  assert.equal(calls[1].args.packageName, 'com.example.app');
  assert.equal(calls[1].args.targetText, 'Missing');
});

test('MCP batch can continue after failure when stopOnError is false', async () => {
  const result = await executeScriptPlan({
    verification: 'dispatch',
    defaults: { port: 18080 },
    stopOnError: false,
    steps: [
      { command: 'status' },
      { command: 'logs' },
    ],
  }, async (command) => ({
    content: [{ type: 'text', text: JSON.stringify({ ok: command !== 'status', error: command === 'status' ? 'bridge_not_ready' : undefined }) }],
    isError: false,
  }));

  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.failed, 1);
  assert.equal(payload.skipped, 0);
  assert.deepEqual(payload.steps.map((step) => step.status), ['failed', 'passed']);
  assert.deepEqual(payload.steps.map((step) => step.id), ['step_1', 'step_2']);
});

test('MCP batch stops dependent steps when effect feedback is inconclusive', async () => {
  const result = await executeScriptPlan({
    verification: 'effect',
    defaults: { port: 18080 },
    steps: [
      { id: 'uncertain-tap', command: 'tap' },
      { id: 'follow-up-tree', command: 'tree' },
    ],
  }, async (command) => ({
    content: [{
      type: 'text',
      text: JSON.stringify(command === 'tap'
        ? { ok: true, _feedback: { status: 'inconclusive' } }
        : { ok: true, _feedback: { status: 'completed' } }),
    }],
    isError: false,
  }));

  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.passed, 0);
  assert.equal(payload.failed, 0);
  assert.equal(payload.inconclusive, 1);
  assert.equal(payload.skipped, 1);
  assert.deepEqual(payload.steps.map((step) => step.status), ['inconclusive', 'skipped']);
  assert.deepEqual(payload.steps[0].verdict.layers, {
    dispatch: { status: 'completed', transport: null },
    effect: { status: 'inconclusive' },
    goal: { status: 'not_evaluated' },
  });
});

test('MCP batch verification=dispatch evaluates only the dispatch layer', async () => {
  const result = await executeScriptPlan({
    verification: 'dispatch',
    defaults: { port: 18080 },
    steps: [
      { id: 'uncertain-tap', command: 'tap' },
      { id: 'follow-up-tree', command: 'tree' },
    ],
  }, async (command) => ({
    content: [{
      type: 'text',
      text: JSON.stringify(command === 'tap'
        ? { ok: true, _feedback: { status: 'inconclusive' } }
        : { ok: true, _feedback: { status: 'completed' } }),
    }],
    isError: false,
  }));

  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.passed, 2);
  assert.equal(payload.inconclusive, 0);
  assert.deepEqual(payload.steps.map((step) => step.status), ['passed', 'passed']);
  assert.equal(payload.steps[0].verdict.mode, 'dispatch');
  assert.equal(payload.steps[0].verdict.layers.effect.status, 'inconclusive');
});

test('MCP Script applies top-level effect verification only to mutations while preserving explicit step overrides', async () => {
  const calls = [];
  const result = await executeScriptPlan({
    verification: 'effect',
    stopOnError: false,
    steps: [
      { id: 'read-default', command: 'status' },
      { id: 'mutate-default', command: 'tap' },
      { id: 'read-explicit-effect', command: 'status', arguments: { verification: 'effect' } },
      { id: 'mutate-explicit-dispatch', command: 'tap', arguments: { verification: 'dispatch' } },
    ],
  }, async (command, args) => {
    calls.push({ command, verification: args.verification });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ ok: true, _feedback: { status: 'inconclusive' } }),
      }],
      isError: false,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.verification, 'effect');
  assert.deepEqual(payload.steps.map((step) => step.verdict.mode), [
    'dispatch',
    'effect',
    'effect',
    'dispatch',
  ]);
  assert.deepEqual(payload.steps.map((step) => step.status), [
    'passed',
    'inconclusive',
    'inconclusive',
    'passed',
  ]);
  assert.deepEqual(calls.map((call) => call.verification), [
    'dispatch',
    'effect',
    'effect',
    'dispatch',
  ]);
});

test('MCP batch rejects duplicate step ids before execution', async () => {
  const result = await executeScriptPlan({
    steps: [
      { id: 'same', command: 'status', port: 18080 },
      { id: 'same', command: 'logs', port: 18080 },
    ],
  }, async () => {
    throw new Error('runner should not be called');
  });

  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'duplicate_batch_step_id');
  assert.equal(payload.stepId, 'same');
});

test('MCP canonical Script runs an optional probe and only enters its fallback branch', async () => {
  const calls = [];
  const result = await executeScriptPlan({
    version: 1,
    verification: 'dispatch',
    defaults: { port: 18080 },
    steps: [
      { id: 'probe', command: 'wait-text', required: false },
      { id: 'fallback', command: 'tap-text', when: { step: 'probe', status: 'failed' } },
      { id: 'verify', command: 'wait-text', when: { step: 'fallback', status: 'passed' } },
    ],
  }, async (command) => {
    calls.push(command);
    const ok = calls.length !== 1;
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok, error: ok ? undefined : 'text_not_found' }) }],
      isError: false,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.isError, false);
  assert.equal(payload.ok, true);
  assert.equal(payload.version, 1);
  assert.equal(payload.requiredFailed, 0);
  assert.equal(payload.optionalFailed, 1);
  assert.deepEqual(calls, ['wait-text', 'tap-text', 'wait-text']);
  assert.deepEqual(payload.steps.map((step) => step.status), ['failed', 'passed', 'passed']);
});

test('MCP canonical Script retries a read with distinct request ids', async () => {
  const requestIds = [];
  const result = await executeScriptPlan({
    version: 1,
    verification: 'dispatch',
    defaults: { port: 18080, requestId: 'recipe-root' },
    steps: [{
      id: 'wait',
      command: 'wait-text',
      retry: { maxAttempts: 2, on: ['failed'] },
    }],
  }, async (_command, args) => {
    requestIds.push(args.requestId);
    const ok = requestIds.length === 2;
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok, error: ok ? undefined : 'text_not_found' }) }],
      isError: false,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(new Set(requestIds).size, 2);
  assert.equal(payload.steps[0].attemptCount, 2);
  assert.deepEqual(payload.steps[0].attempts.map((attempt) => attempt.status), ['failed', 'passed']);
});

test('MCP canonical Script requires explicit safe redispatch for mutation retries', async () => {
  let calls = 0;
  const guarded = await executeScriptPlan({
    version: 1,
    steps: [{ id: 'tap', command: 'tap', retry: { maxAttempts: 2 } }],
  }, async () => { calls += 1; });
  const guardedPayload = JSON.parse(guarded.content[0].text);
  assert.equal(guarded.isError, true);
  assert.equal(guardedPayload.error, 'mutation_retry_requires_allow_redispatch');
  assert.equal(calls, 0);

  const unsafe = await executeScriptPlan({
    version: 1,
    steps: [{
      id: 'tap',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['ambiguous'], allowRedispatch: true },
    }],
  }, async () => { calls += 1; });
  const unsafePayload = JSON.parse(unsafe.content[0].text);
  assert.equal(unsafePayload.error, 'unsafe_mutation_retry_status');
  assert.equal(calls, 0);
});

test('MCP canonical Script requires a stable request id for mutation retries', async () => {
  let calls = 0;
  const result = await executeScriptPlan({
    version: 1,
    steps: [{
      id: 'tap',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['failed'], allowRedispatch: true },
    }],
  }, async () => { calls += 1; });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(payload.error, 'mutation_retry_requires_request_id');
  assert.equal(calls, 0);
});

test('MCP batch never redispatches an ambiguous mutation as an ordinary failure', async () => {
  let calls = 0;
  const result = await executeScriptPlan({
    version: 1,
    verification: 'dispatch',
    defaults: { port: 18080, requestId: 'ambiguous-root' },
    steps: [{
      id: 'tap',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['failed'], allowRedispatch: true },
    }],
  }, async () => {
    calls += 1;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: 'request_ambiguous',
          _feedback: { status: 'ambiguous', dispatch: { durable: true } },
        }),
      }],
      isError: true,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.ambiguous, 1);
  assert.equal(payload.steps[0].status, 'ambiguous');
  assert.equal(calls, 1);
});

test('MCP batch suppresses mutation retry without durable ledger feedback', async () => {
  let calls = 0;
  const result = await executeScriptPlan({
    version: 1,
    verification: 'dispatch',
    defaults: { port: 18080, requestId: 'non-durable-root' },
    steps: [{
      id: 'tap',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['failed'], allowRedispatch: true },
    }],
  }, async () => {
    calls += 1;
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'tap_failed' }) }],
      isError: true,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(calls, 1);
  assert.equal(payload.steps[0].retrySuppressed, 'durable_execution_ledger_required');
});

test('MCP batch retries a definitively failed mutation only with durable ledger feedback', async () => {
  const requestIds = [];
  const result = await executeScriptPlan({
    version: 1,
    verification: 'dispatch',
    defaults: { port: 18080, requestId: 'durable-root' },
    steps: [{
      id: 'tap',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['failed'], allowRedispatch: true },
    }],
  }, async (_command, args) => {
    requestIds.push(args.requestId);
    const ok = requestIds.length === 2;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok,
          ...(ok ? {} : { error: 'definitive_rejection' }),
          _feedback: {
            status: ok ? 'completed' : 'failed',
            dispatch: { durable: true },
          },
        }),
      }],
      isError: !ok,
    };
  });

  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(requestIds.length, 2);
  assert.equal(new Set(requestIds).size, 2);
  assert.equal(payload.steps[0].attemptCount, 2);
  assert.deepEqual(payload.steps[0].attempts.map((attempt) => attempt.status), ['failed', 'passed']);
});

test('parseArgs keeps repeated launch categories and extras', () => {
  const parsed = parseArgs([
    'launch-activity',
    '--activity',
    '.MainActivity',
    '--category',
    'android.intent.category.DEFAULT',
    '--category',
    'com.example.CUSTOM',
    '--extra',
    'first=1',
    '--extra',
    'second=two=kept',
  ]);

  assert.equal(parsed.command, 'launch-activity');
  assert.equal(parsed.options.activity, '.MainActivity');
  assert.deepEqual(parsed.options.category, ['android.intent.category.DEFAULT', 'com.example.CUSTOM']);
  assert.deepEqual(parsed.options.extra, ['first=1', 'second=two=kept']);
});

test('iOS provider shapes devicectl devices and WDA responses', () => {
  const device = shapeDevice({
    identifier: 'CORE-DEVICE-ID',
    connectionProperties: {
      pairingState: 'paired',
      transportType: 'wired',
      tunnelIPAddress: 'fd00::1234',
      potentialHostnames: ['iPhone.coredevice.local'],
    },
    deviceProperties: {
      bootState: 'booted',
      developerModeStatus: 'enabled',
      ddiServicesAvailable: true,
      name: 'iPhone',
      osVersionNumber: '27.0',
    },
    hardwareProperties: {
      marketingName: 'iPhone 17 Pro Max',
      platform: 'iOS',
      productType: 'iPhone18,2',
      serialNumber: 'SERIAL',
      udid: 'UDID',
    },
  });

  assert.equal(device.identifier, 'CORE-DEVICE-ID');
  assert.equal(device.udid, 'UDID');
  assert.equal(device.developerModeStatus, 'enabled');
  assert.equal(device.tunnelIPAddress, 'fd00::1234');
  assert.equal(formatHostForUrl(device.tunnelIPAddress), '[fd00::1234]');
  assert.equal(selectDeviceFromList([device], { deviceId: 'UDID' }).device.identifier, 'CORE-DEVICE-ID');
  assert.equal(wdaSessionIdFromResponse({ value: { sessionId: 'wda-1' } }), 'wda-1');
});

test('iOS provider returns structured install signing failures', async () => {
  const provider = new IOSBridgeProvider({
    execFile(command, args, options, callback) {
      if (args.includes('list') && args.includes('devices')) {
        const jsonPath = args[args.indexOf('--json-output') + 1];
        fs.writeFileSync(jsonPath, JSON.stringify({
          result: {
            devices: [{
              identifier: 'device-1',
              deviceProperties: {
                name: 'iPhone',
                developerModeStatus: 'enabled',
                ddiServicesAvailable: true,
              },
              hardwareProperties: {
                platform: 'iOS',
                udid: 'udid-1',
              },
              connectionProperties: {
                pairingState: 'paired',
              },
            }],
          },
        }));
        callback(null, '', '');
        return;
      }
      const error = new Error('Command failed: No code signature found.');
      error.stderr = 'No code signature found.';
      callback(error, '', 'No code signature found.');
    },
  });

  const result = await provider.run('ios-install-app', {
    deviceId: 'device-1',
    appPath: '/tmp/AiAppBridgeIOSSample.app',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'ios_code_signing_required');
  assert.equal(result.command, 'ios-install-app');
  assert.match(result.message, /No code signature found/);
});

test('iOS default screenshots use the shared bounded artifact lifecycle', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-ios-artifacts-'));
  try {
    const nowMs = Date.now();
    for (let index = 0; index < 21; index += 1) {
      const filePath = path.join(
        directory,
        `ios-screenshot-20260830-0101${String(index).padStart(2, '0')}-000-42-old${String(index).padStart(2, '0')}.png`,
      );
      fs.writeFileSync(filePath, 'old');
      const mtime = new Date(nowMs - (index + 1) * 1_000);
      fs.utimesSync(filePath, mtime, mtime);
    }
    const expiredPath = path.join(directory, 'ios-screenshot-20260828-010100-000-42-expired.png');
    fs.writeFileSync(expiredPath, 'expired');
    const expiredTime = new Date(nowMs - (25 * 60 * 60 * 1000));
    fs.utimesSync(expiredPath, expiredTime, expiredTime);

    const provider = new IOSBridgeProvider({
      execFile(_command, args, _options, callback) {
        const jsonPath = args[args.indexOf('--json-output') + 1];
        if (args.includes('list') && args.includes('devices')) {
          fs.writeFileSync(jsonPath, JSON.stringify({
            result: {
              devices: [{
                identifier: 'ios-artifact-device',
                deviceProperties: { name: 'iPhone', developerModeStatus: 'enabled' },
                hardwareProperties: { platform: 'iOS', udid: 'ios-artifact-udid' },
                connectionProperties: { pairingState: 'paired' },
              }],
            },
          }));
        } else {
          const destination = args[args.indexOf('--destination') + 1];
          fs.writeFileSync(destination, 'new screenshot');
          fs.writeFileSync(jsonPath, JSON.stringify({ result: { captured: true } }));
        }
        callback(null, '', '');
      },
    });

    const result = await provider.run('ios-screenshot', {
      deviceId: 'ios-artifact-device',
      artifactDir: directory,
    });

    assert.equal(result.ok, true);
    assert.equal(result.artifact.path, result.outFile);
    assert.equal(result.artifact.generatedDefault, true);
    assert.equal(result.artifact.retention.keep, 20);
    assert.equal(result.artifact.retention.maxAgeMs, 24 * 60 * 60 * 1000);
    assert.equal(result.artifact.retention.maxBytes, 64 * 1024 * 1024);
    assert.equal(fs.existsSync(expiredPath), false);
    assert.equal(fs.readdirSync(directory).filter((name) => name.startsWith('ios-screenshot-')).length, 20);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('iOS doctor fails fast when the selected device cannot expose a debug runtime tunnel', async () => {
  let unexpectedDeviceCalls = 0;
  let httpCalls = 0;
  const provider = new IOSBridgeProvider({
    execFile(command, args, options, callback) {
      if (command === 'xcodebuild') {
        callback(null, 'Xcode 27.0\nBuild version 18A123\n', '');
        return;
      }
      if (args.includes('list') && args.includes('devices')) {
        const jsonPath = args[args.indexOf('--json-output') + 1];
        fs.writeFileSync(jsonPath, JSON.stringify({
          result: {
            devices: [{
              identifier: 'device-unavailable',
              deviceProperties: {
                name: 'iPhone',
                developerModeStatus: 'disabled',
                ddiServicesAvailable: false,
              },
              hardwareProperties: {
                platform: 'iOS',
                udid: 'udid-unavailable',
              },
              connectionProperties: {
                pairingState: 'paired',
                tunnelState: 'unavailable',
                potentialHostnames: ['iPhone.coredevice.local'],
              },
            }],
          },
        }));
        callback(null, '', '');
        return;
      }
      unexpectedDeviceCalls += 1;
      callback(new Error('unexpected devicectl call'), '', '');
    },
    httpRequest: async () => {
      httpCalls += 1;
      throw new Error('must not probe an unavailable tunnel');
    },
  });

  const result = await provider.run('ios-doctor', {
    deviceId: 'udid-unavailable',
    bundleId: 'com.example.ios',
  });

  assert.equal(result.ok, true);
  assert.equal(result.ready, false);
  assert.equal(result.checks.find((check) => check.name === 'runtime').error, 'ios_tunnel_unavailable');
  assert.equal(unexpectedDeviceCalls, 0);
  assert.equal(httpCalls, 0);
});

test('clear-app-data requires an explicit package and builds adb pm clear args', () => {
  let missingPackage;
  try {
    execFileSync(process.execPath, [
      cliPath,
      'clear-app-data',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ADB: 'adb-that-should-not-run',
      },
      stdio: 'pipe',
    });
  } catch (error) {
    missingPackage = error;
  }
  assert(missingPackage);
  assert.match(String(missingPackage.stderr), /packageName is required for clear-app-data/);

  assert.deepEqual(clearAppDataAdbArgs('com.example.app'), ['shell', 'pm', 'clear', 'com.example.app']);
});

test('launch helpers parse and normalize Android Activity components', () => {
  assert.equal(
    normalizeActivityComponent('com.example.app', '.MainActivity'),
    'com.example.app/.MainActivity',
  );
  assert.equal(
    normalizeActivityComponent('com.example.app', 'com.example.app.MainActivity'),
    'com.example.app/com.example.app.MainActivity',
  );
  assert.equal(
    normalizeActivityComponent('com.example.app', 'com.other/.EntryActivity'),
    'com.other/.EntryActivity',
  );

  assert.deepEqual(parseStartExtras(['route=/home', 'token=a=b']), [
    { key: 'route', value: '/home' },
    { key: 'token', value: 'a=b' },
  ]);
  assert.throws(() => parseStartExtras(['broken']), /extra must use key=value/);
});

test('launcher query output reports concrete Activity candidates', () => {
  const output = [
    '2 activities found:',
    '  Activity #0:',
    '    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false',
    '    com.example/.LeakLauncherActivity',
    '  Activity #1:',
    '    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false',
    '    com.example/.ui.SplashActivity',
    '',
  ].join('\n');

  assert.deepEqual(parseLauncherActivityCandidates(output), [
    'com.example/.LeakLauncherActivity',
    'com.example/.ui.SplashActivity',
  ]);
});

test('logcat app-pid filtering does not fall back to unfiltered logs when pid is missing', () => {
  const rawLogcat = [
    '05-20 16:40:46.266  2225  2225 D SensorFeature: unrelated system line',
    '05-20 16:40:47.100  3333  3333 E AndroidRuntime: crash line',
  ].join('\n');

  assert.equal(filterLogcat(rawLogcat, { appPid: true, pid: '' }), '');
  assert.match(filterLogcat(rawLogcat, {}), /SensorFeature/);
});

test('help documents every implemented CLI command', () => {
  const source = fs.readFileSync(cliPath, 'utf8');
  const implementedCommands = [...source.matchAll(/case '([^']+)'/g)]
    .map((match) => match[1])
    .sort();

  for (const command of implementedCommands) {
    assert.match(helpText, new RegExp(`^\\s{2}${escapeRegExp(command)}\\s`, 'm'));
  }
  assert.match(helpText, /^\s{2}help\s/m);
  assert.doesNotMatch(helpText, /--compact|compact tree|--visible-only|--max-nodes/);
  assert.match(helpText, /complete original Android View tree/);
});

test('ADB input fallback is limited to ASCII text', () => {
  assert.equal(isAdbInputTextSafe('hello world 123'), true);
  assert.equal(isAdbInputTextSafe('name_with-symbols.@'), true);
  assert.equal(isAdbInputTextSafe('斗破苍穹'), false);
  assert.equal(isAdbInputTextSafe('hello🙂'), false);
});

test('generated default artifact paths are unique and run-scoped', () => {
  assert.equal(
    defaultArtifactDirectory(),
    path.join(fs.realpathSync(path.join(__dirname, '..')), 'node_modules', '.cache', 'ai_app_bridge_artifacts'),
  );

  const first = defaultArtifactPath('ai app bridge screenshot', 'png', {
    artifactDir: path.join(os.tmpdir(), 'ai-app-bridge-artifact-test'),
    now: new Date('2026-05-12T10:11:12.123Z'),
    pid: 42,
    randomSuffix: 'abc123',
  });
  const second = defaultArtifactPath('ai app bridge screenshot', 'png', {
    artifactDir: path.join(os.tmpdir(), 'ai-app-bridge-artifact-test'),
    now: new Date('2026-05-12T10:11:12.123Z'),
    pid: 42,
    randomSuffix: 'def456',
  });

  assert.equal(artifactTimestamp(new Date('2026-05-12T10:11:12.123Z')), '20260512-101112-123');
  assert.equal(path.dirname(first), path.resolve(path.join(os.tmpdir(), 'ai-app-bridge-artifact-test')));
  assert.equal(path.basename(first), 'ai_app_bridge_screenshot-20260512-101112-123-42-abc123.png');
  assert.notEqual(first, second);
});

test('generated default artifact directory uses ignored Gradle build directory', () => {
  const repo = makeGitRepo(
    { 'settings.gradle.kts': 'pluginManagement {}\n' },
    'build/\n',
  );

  assert.equal(
    defaultArtifactDirectory({ cwd: repo }),
    path.join(repo, 'build', 'ai_app_bridge_artifacts'),
  );
});

test('generated default artifact directory uses ignored Node cache when build is not ignored', () => {
  const repo = makeGitRepo(
    { 'package.json': '{"name":"node-only"}\n' },
    'node_modules/\n',
  );

  assert.equal(
    defaultArtifactDirectory({ cwd: repo }),
    path.join(repo, 'node_modules', '.cache', 'ai_app_bridge_artifacts'),
  );
});

test('generated default artifact directory prefers the nearest ignored project directory in a monorepo', () => {
  const repo = makeGitRepo(
    {
      'settings.gradle.kts': 'rootProject.name = "root"\n',
      'examples/android-native-sample/settings.gradle.kts': 'rootProject.name = "sample"\n',
    },
    'build/\n',
  );
  const sample = path.join(repo, 'examples', 'android-native-sample');

  assert.equal(
    defaultArtifactDirectory({ cwd: sample }),
    path.join(sample, 'build', 'ai_app_bridge_artifacts'),
  );
});

test('generated default artifact directory falls back inside git metadata when no candidate is ignored', () => {
  const repo = makeGitRepo({ 'package.json': '{"name":"tracked-build"}\n' });

  assert.equal(
    defaultArtifactDirectory({ cwd: repo }),
    path.join(repo, '.git', 'ai_app_bridge_artifacts'),
  );
});

test('screenshot default output path uses generated artifacts unless explicit', () => {
  assert.equal(
    path.dirname(screenshotOutputPath()),
    path.join(fs.realpathSync(path.join(__dirname, '..')), 'node_modules', '.cache', 'ai_app_bridge_artifacts'),
  );
  assert.match(
    screenshotOutputPath({ artifactDir: path.join(os.tmpdir(), 'ai-app-bridge-artifact-test') }),
    /ai_app_bridge_screenshot-\d{8}-\d{6}-\d{3}-\d+-[a-z0-9]+\.png$/,
  );
  assert.match(
    screenshotOutputPath({ artifactDir: path.join(os.tmpdir(), 'ai-app-bridge-artifact-test') }, 'ai_app_bridge_smoke_screenshot'),
    /ai_app_bridge_smoke_screenshot-\d{8}-\d{6}-\d{3}-\d+-[a-z0-9]+\.png$/,
  );
  assert.equal(
    screenshotOutputPath({ outFile: path.join(os.tmpdir(), 'custom.png') }),
    path.join(os.tmpdir(), 'custom.png'),
  );
});

test('screenshot starts raw frame capture without waiting for a stalled full foreground dump', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-screenshot-routing-'));
  const adbPath = path.join(directory, 'adb');
  const probeStartedPath = path.join(directory, 'probe-started');
  const captureStartedPath = path.join(directory, 'capture-started');
  const releaseProbePath = path.join(directory, 'release-probe');
  const framePath = path.join(directory, 'frame.png');
  const outputPath = path.join(directory, 'captured.png');
  const frame = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(frame, 0);
  frame.writeUInt32BE(1080, 16);
  frame.writeUInt32BE(2400, 20);
  fs.writeFileSync(framePath, frame);
  fs.writeFileSync(adbPath, [
    '#!/bin/sh',
    'case "$*" in',
    `  *"shell dumpsys window"*) touch '${probeStartedPath}'; while [ ! -f '${releaseProbePath}' ]; do sleep 0.01; done; echo 'mCurrentFocus=Window{1 u0 com.example.system/.AuthActivity}' ;;`,
    `  *"exec-out screencap -p"*) touch '${captureStartedPath}'; cat '${framePath}' ;;`,
    '  *) echo "unexpected fake adb call: $*" >&2; exit 2 ;;',
    'esac',
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const pending = executeCommand('screenshot', {
    adb: adbPath,
    adbTimeoutMs: 5_000,
    serial: 'fake-device',
    packageName: 'com.example.app',
    outFile: outputPath,
  });
  const firstTransportStarted = await (async () => {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(probeStartedPath) || fs.existsSync(captureStartedPath)) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  })();
  const captureStartedBeforeProbeRelease = fs.existsSync(captureStartedPath);
  fs.writeFileSync(releaseProbePath, 'release');
  const result = await pending;

  assert.equal(firstTransportStarted, true, 'the fake adb transport did not start');
  assert.equal(
    captureStartedBeforeProbeRelease,
    true,
    'raw screencap must not be queued behind a potentially 15-second dumpsys window probe',
  );
  assert.equal(fs.existsSync(outputPath), true);
  assert.equal(result.width, 1080);
  assert.equal(result.height, 2400);
});

test('a timed-out screenshot attribution probe never reconnects the shared ADB transport', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-screenshot-attribution-'));
  const adbPath = path.join(directory, 'adb');
  const callsPath = path.join(directory, 'calls.jsonl');
  const outputPath = path.join(directory, 'captured.png');
  fs.writeFileSync(adbPath, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    `const callsPath = ${JSON.stringify(callsPath)};`,
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(callsPath, JSON.stringify(args) + '\\n');",
    "const command = args.join(' ');",
    "if (command.includes('exec-out screencap -p')) {",
    "  const frame = Buffer.alloc(24);",
    "  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(frame, 0);",
    "  frame.writeUInt32BE(1080, 16);",
    "  frame.writeUInt32BE(2400, 20);",
    "  process.stdout.write(frame);",
    "} else if (command.includes('shell dumpsys window') || command.includes('shell dumpsys activity')) {",
    "  setInterval(() => {}, 1000);",
    "} else if (command.endsWith('shell true')) {",
    "  process.exit(1);",
    "} else if (command.endsWith('reconnect') || command.endsWith('wait-for-device')) {",
    "  process.stdout.write('ok');",
    "} else {",
    "  console.error(`unexpected fake adb call: ${command}`);",
    "  process.exit(2);",
    "}",
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const result = await executeCommand('screenshot', {
    adb: adbPath,
    adbTimeoutMs: 3_000,
    adbKillGraceMs: 10,
    adbTimeoutRecoveryMs: 1_000,
    serial: 'fake-device',
    packageName: 'com.example.app',
    outFile: outputPath,
  });

  const calls = fs.readFileSync(callsPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(result.ok, true);
  assert.equal(result.foregroundAttribution.status, 'unavailable');
  assert.equal(calls.some((args) => args.at(-1) === 'reconnect'), false, JSON.stringify(calls));
  assert.equal(calls.some((args) => args.at(-1) === 'true'), false, JSON.stringify(calls));
});

test('screenshot reports a bounded ADB timeout instead of an exit-code-null transport error', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-screenshot-timeout-'));
  const adbPath = path.join(directory, 'adb');
  const outputPath = path.join(directory, 'captured.png');
  fs.writeFileSync(adbPath, [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2).join(' ');",
    "if (args.includes('exec-out screencap -p')) { setInterval(() => {}, 1000); }",
    "else if (args.includes('shell dumpsys window')) { console.log('mCurrentFocus=Window{1 u0 com.example.system/.AuthActivity}'); }",
    "else { console.error(`unexpected fake adb call: ${args}`); process.exit(2); }",
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  await assert.rejects(
    () => executeCommand('screenshot', {
      adb: adbPath,
      adbTimeoutMs: 50,
      serial: 'fake-device',
      packageName: 'com.example.app',
      outFile: outputPath,
    }),
    (error) => (
      error.code === 'adb_timeout'
      && /adb timed out after 50ms/.test(error.message)
      && /exec-out screencap -p/.test(error.message)
      && !/exit code null/.test(error.message)
    ),
  );
});

test('generated screenshot artifact pruning keeps the newest 20 per prefix', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-prune-test-'));
  try {
    const baseTime = new Date('2026-05-12T10:00:00.000Z').getTime();
    const makeFile = (name, index) => {
      const filePath = path.join(directory, name);
      fs.writeFileSync(filePath, String(index));
      const mtime = new Date(baseTime + index * 1000);
      fs.utimesSync(filePath, mtime, mtime);
      return filePath;
    };

    for (let index = 0; index < 23; index += 1) {
      makeFile(`ai_app_bridge_screenshot-20260512-1000${String(index).padStart(2, '0')}-000-42-${String(index).padStart(6, 'a')}.png`, index);
    }
    const currentPath = makeFile('ai_app_bridge_screenshot-20260512-100099-000-42-current.png', 99);
    const smokePath = makeFile('ai_app_bridge_smoke_screenshot-20260512-100000-000-42-smoke1.png', 100);
    const explicitPath = makeFile('manual.png', 101);

    const result = await pruneGeneratedArtifacts({
      directory,
      prefix: 'ai_app_bridge_screenshot',
      extension: 'png',
      currentPath,
      nowMs: baseTime + 100_000,
    });

    const remaining = fs.readdirSync(directory);
    const screenshotFiles = remaining.filter((name) => name.startsWith('ai_app_bridge_screenshot-'));
    assert.equal(result.keep, 20);
    assert.equal(result.maxAgeMs, 24 * 60 * 60 * 1000);
    assert.equal(result.maxBytes, 64 * 1024 * 1024);
    assert.equal(result.deleted, 4);
    assert.equal(result.bytesAfter <= result.maxBytes, true);
    assert.equal(screenshotFiles.length, 20);
    assert.equal(fs.existsSync(currentPath), true);
    assert.equal(fs.existsSync(smokePath), true);
    assert.equal(fs.existsSync(explicitPath), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('generated screenshot artifact pruning enforces TTL and total-byte limits', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-prune-bounds-'));
  try {
    const nowMs = new Date('2026-05-12T10:00:00.000Z').getTime();
    const makeFile = (name, contents, mtimeMs) => {
      const filePath = path.join(directory, name);
      fs.writeFileSync(filePath, contents);
      const mtime = new Date(mtimeMs);
      fs.utimesSync(filePath, mtime, mtime);
      return filePath;
    };
    const expiredPath = makeFile(
      'ai_app_bridge_screenshot-20260512-090000-000-42-expired.png',
      'expired',
      nowMs - 2_000,
    );
    const currentPath = makeFile(
      'ai_app_bridge_screenshot-20260512-100000-000-42-current.png',
      '123456',
      nowMs,
    );
    const recentPath = makeFile(
      'ai_app_bridge_screenshot-20260512-095959-990-42-recent1.png',
      'abcdef',
      nowMs - 10,
    );
    const olderPath = makeFile(
      'ai_app_bridge_screenshot-20260512-095959-980-42-recent2.png',
      'uvwxyz',
      nowMs - 20,
    );
    const unrelatedPath = makeFile('manual.png', 'manual', nowMs - 100_000);

    const result = await pruneGeneratedArtifacts({
      directory,
      prefix: 'ai_app_bridge_screenshot',
      extension: 'png',
      currentPath,
      keep: 20,
      maxAgeMs: 1_000,
      maxBytes: 10,
      nowMs,
    });

    assert.equal(result.deletedExpired, 1);
    assert.equal(result.deletedForBytes, 2);
    assert.equal(result.bytesBefore, 25);
    assert.equal(result.bytesAfter, 6);
    assert.equal(fs.existsSync(expiredPath), false);
    assert.equal(fs.existsSync(recentPath), false);
    assert.equal(fs.existsSync(olderPath), false);
    assert.equal(fs.existsSync(currentPath), true);
    assert.equal(fs.existsSync(unrelatedPath), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('normalizes socket hang-up as structured not-ready status', () => {
  const error = new Error('socket hang up');
  error.code = 'ECONNRESET';

  const normalized = normalizeBridgeError(error);
  assert.equal(normalized.code, 'bridge_not_ready');

  const result = buildBridgeFailureResult(
    {
      packageName: 'com.example.reader',
      port: 18080,
      hostPort: 18083,
      devicePort: 18083,
      devicePortSource: 'package-port-file',
      explicitPort: false,
    },
    'status',
    '/v1/status',
    error,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, 'bridge_not_ready');
  assert.equal(result.packageName, 'com.example.reader');
  assert.equal(result.attempted.localPort, 18083);
  assert.equal(result.attempted.devicePort, 18083);
});

test('normalizes status HTTP timeout as structured not-ready status', () => {
  const normalized = normalizeBridgeError(new Error('HTTP timeout: http://127.0.0.1:18080/v1/status'));
  assert.equal(normalized.code, 'bridge_not_ready');
});

test('normalizes adb timeout separately from bridge HTTP readiness', () => {
  const normalized = normalizeBridgeError(new Error('adb timed out after 15000ms: adb shell run-as app cat file'));
  assert.equal(normalized.code, 'adb_timeout');
});

test('explicit package bridge status rejects a response from another package', () => {
  assert.doesNotThrow(() => verifyBridgeTargetPackage(
    { explicitPackageName: true, packageName: 'com.example.target' },
    { app: { packageName: 'com.example.target' } },
    '/v1/status',
  ));

  assert.throws(
    () => verifyBridgeTargetPackage(
      { explicitPackageName: true, packageName: 'com.example.target' },
      { app: { packageName: 'com.example.other' } },
      '/v1/status',
    ),
    (error) => {
      assert.equal(error.aiAppBridgePackageMismatch, true);
      assert.equal(normalizeBridgeError(error).code, 'bridge_package_mismatch');
      return true;
    },
  );
});

test('explicit package port discovery failure does not fall back to default sample port', () => {
  assert.equal(shouldUseDefaultPortFallback({ explicitPackageName: true }), false);
  assert.equal(shouldUseDefaultPortFallback({ explicitPackageName: false }), true);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-adb-mock-'));
  const logPath = path.join(tempDir, 'adb.log');
  const isWindows = process.platform === 'win32';
  const adbPath = path.join(tempDir, isWindows ? 'adb.cmd' : 'adb');
  const script = isWindows
    ? [
      '@echo off',
      `echo %*>>"${logPath}"`,
      'echo %* | findstr /C:"shell run-as" >nul',
      'if %errorlevel%==0 (',
      '  echo run-as failed 1>&2',
      '  exit /b 1',
      ')',
      'echo unexpected adb call %* 1>&2',
      'exit /b 1',
      '',
    ].join('\r\n')
    : [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${logPath}'`,
      'case "$*" in',
      '  *"shell run-as"*) echo "run-as failed" >&2; exit 1 ;;',
      '  *) echo "unexpected adb call $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n');

  try {
    fs.writeFileSync(adbPath, script);
    if (!isWindows) fs.chmodSync(adbPath, 0o755);

    const output = execFileSync(process.execPath, [
      cliPath,
      'status',
      '--package-name',
      'com.example.noport',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ADB: adbPath,
      },
    });

    const result = JSON.parse(output);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'bridge_port_discovery_failed');
    assert.equal(result.packageName, 'com.example.noport');
    assert.equal(result.attempted.devicePortSource, 'package-port-file');

    if (fs.existsSync(logPath)) {
      const adbLog = fs.readFileSync(logPath, 'utf8');
      assert.doesNotMatch(adbLog, /forward/);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('parses foreground package and activity from window dumpsys lines', () => {
  const line = 'mCurrentFocus=Window{123 u0 com.example.reader/.ui.activity.MainActivity}';
  const component = parseComponentFromWindowLine(line);
  assert.deepEqual(component, {
    packageName: 'com.example.reader',
    activity: 'com.example.reader.ui.activity.MainActivity',
    component: 'com.example.reader/.ui.activity.MainActivity',
  });

  const foreground = parseForegroundWindow(`irrelevant\n${line}\n`);
  assert.equal(foreground.ok, true);
  assert.equal(foreground.source, 'mCurrentFocus');
  assert.equal(foreground.packageName, 'com.example.reader');
  assert.equal(foreground.activity, 'com.example.reader.ui.activity.MainActivity');
});

test('foreground observation uses the bounded display probe before heavyweight window dumps', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-foreground-observation-'));
  const adbPath = path.join(directory, 'adb');
  fs.writeFileSync(adbPath, [
    '#!/bin/sh',
    'case "$*" in',
    "  *\"shell dumpsys window displays\"*) echo 'mCurrentFocus=Window{123 u0 org.wikipedia.dev/org.wikipedia.main.MainActivity}' ;;",
    '  *) echo "heavy foreground probe must not run: $*" >&2; exit 2 ;;',
    'esac',
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const fixtureOutput = execFileSync(adbPath, [
    '-s', 'fake-device', 'shell', 'dumpsys', 'window', 'displays',
  ], { encoding: 'utf8', timeout: 1_000 });
  assert.match(fixtureOutput, /mCurrentFocus/);

  const foreground = await foregroundWindowForOptions({
    adb: adbPath,
    adbTimeoutMs: 5_000,
    adbKillGraceMs: 10,
    serial: 'fake-device',
  });

  assert.equal(foreground.ok, true, JSON.stringify({ foreground }));
  assert.equal(foreground.source, 'mCurrentFocus');
  assert.equal(foreground.packageName, 'org.wikipedia.dev');
  assert.equal(foreground.activity, 'org.wikipedia.main.MainActivity');
  assert.equal(foreground.probeAttempts, 1);
});

test('page-summary foreground probe outlasts one in-flight observation command', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-foreground-probe-budget-'));
  const adbPath = path.join(directory, 'adb');
  fs.writeFileSync(adbPath, [
    '#!/bin/sh',
    'case "$*" in',
    "  *\"shell dumpsys window displays\"*)",
    '    sleep 0.4',
    "    echo 'mCurrentFocus=Window{123 u0 org.wikipedia.dev/org.wikipedia.main.MainActivity}'",
    '    ;;',
    '  *) echo "heavy foreground probe must not run: $*" >&2; exit 2 ;;',
    'esac',
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const startedAtMs = Date.now();
  const foreground = await foregroundWindowForOptions({
    adb: adbPath,
    adbTimeoutMs: 5_000,
    adbKillGraceMs: 10,
    serial: 'fake-device',
  });
  const elapsedMs = Date.now() - startedAtMs;

  assert.equal(foreground.ok, true, JSON.stringify({ foreground }));
  assert.equal(foreground.packageName, 'org.wikipedia.dev');
  assert.equal(foreground.probeAttempts, 1);
  assert.ok(elapsedMs >= 350, `probe returned before the 400ms holder finished: ${elapsedMs}ms`);
  assert.ok(elapsedMs < 1_000, `page-summary probe should not fall through to heavier dumps: ${elapsedMs}ms`);
});

test('tap-text candidate selection skips offscreen bridge nodes', () => {
  const tree = {
    root: {
      bounds: { left: 0, top: 0, right: 100, bottom: 200, width: 100, height: 200 },
      children: [
        {
          text: 'Open Detail',
          visible: true,
          effectiveVisible: true,
          bounds: { left: 0, top: 240, right: 100, bottom: 280, width: 100, height: 40 },
        },
        {
          text: 'Open Detail',
          visible: true,
          effectiveVisible: true,
          bounds: { left: 0, top: 20, right: 100, bottom: 60, width: 100, height: 40 },
        },
      ],
    },
  };

  const match = findTappableNodeByText(tree, 'Open Detail');
  assert.equal(match.node.bounds.top, 20);
  assert.deepEqual(
    bridgeNodeTarget({
      className: 'android.widget.Button',
      resourceName: 'com.example:id/open_detail',
      clickable: true,
      enabled: true,
      bounds: match.node.bounds,
    }, 'dialog'),
    {
      className: 'android.widget.Button',
      resourceName: 'com.example:id/open_detail',
      clickable: true,
      enabled: true,
      windowType: 'dialog',
      bounds: match.node.bounds,
    },
  );
});

test('tap-text candidate selection reports offscreen-only bridge match', () => {
  const tree = {
    root: {
      bounds: { left: 0, top: 0, right: 100, bottom: 200, width: 100, height: 200 },
      children: [
        {
          contentDescription: 'Hidden Action',
          visible: true,
          effectiveVisible: true,
          bounds: { left: 0, top: 260, right: 100, bottom: 300, width: 100, height: 40 },
        },
      ],
    },
  };

  const match = findTappableNodeByText(tree, 'Hidden Action');
  assert.equal(match.node, null);
  assert.equal(match.rejected.reason, 'center_outside_viewport');
});

test('flutter tap fallback resolves operable text to physical coordinates', () => {
  const viewport = {
    devicePixelRatio: 3.5,
    logicalWidth: 361.14285714285717,
    logicalHeight: 794.2857142857143,
    physicalWidth: 1264,
    physicalHeight: 2780,
  };
  const operable = {
    viewport,
    nodes: [
      {
        text: 'Run AI Bridge Probe',
        actions: ['tap'],
        tap: {
          bounds: {
            left: 54,
            top: 222,
            right: 176.9781265258789,
            bottom: 242,
            centerX: 115.48906326293945,
            centerY: 232,
          },
        },
      },
    ],
  };

  const node = findFlutterNode(operable, 'Run AI Bridge Probe', 'tap');
  assert.equal(node.text, 'Run AI Bridge Probe');
  assert.deepEqual(flutterNodePoint(node.tap.bounds, viewport), { x: 404, y: 812 });
  assert.deepEqual(flutterPhysicalViewport(viewport), {
    left: 0,
    top: 0,
    right: 1264,
    bottom: 2780,
    width: 1264,
    height: 2780,
  });
});

test('flutter tap selector keeps unique-text behavior and closes over page-summary element keys', () => {
  const operable = {
    viewport: {
      devicePixelRatio: 3,
      logicalWidth: 360,
      logicalHeight: 800,
      physicalWidth: 1080,
      physicalHeight: 2400,
    },
    nodes: [
      {
        id: 7,
        widgetType: 'Text',
        text: '打开设置',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 40, right: 180, bottom: 88 } },
      },
    ],
  };
  const summaryElement = uiElementsFromFlutterTree({ operable }).elements[0];

  const byText = resolveFlutterTapTarget(operable, { targetText: '打开设置' });
  assert.equal(byText.ok, true);
  assert.equal(byText.elementKey, summaryElement.key);
  assert.equal(byText.node.id, 7);

  const byKey = resolveFlutterTapTarget(operable, {
    targetText: '打开设置',
    elementKey: summaryElement.key,
  });
  assert.equal(byKey.ok, true);
  assert.equal(byKey.elementKey, summaryElement.key);
  assert.deepEqual(byKey.bounds, { left: 20, top: 40, right: 180, bottom: 88 });
});

test('flutter tap selector requires explicit disambiguation for duplicate text at different targets', () => {
  const operable = {
    viewport: { devicePixelRatio: 3 },
    nodes: [
      {
        id: 10,
        widgetType: 'Text',
        text: '跟随系统',
        actions: ['tap'],
        tap: { bounds: { left: 176, top: 191, right: 326, bottom: 239 } },
      },
      {
        id: 11,
        widgetType: 'RichText',
        text: '跟随系统',
        actions: ['tap'],
        tap: { bounds: { left: 176, top: 254, right: 326, bottom: 302 } },
      },
      {
        id: 12,
        widgetType: 'Text',
        text: '跟随系统',
        actions: ['tap'],
        tap: { bounds: { left: 176, top: 317, right: 326, bottom: 367 } },
      },
    ],
  };

  const ambiguous = resolveFlutterTapTarget(operable, { targetText: '跟随系统' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'flutter_selector_ambiguous');
  assert.equal(ambiguous.matchCount, 3);
  assert.equal(ambiguous.targetCount, 3);
  assert.deepEqual(ambiguous.candidates.map((candidate) => candidate.nodeId), [10, 11, 12]);

  const second = resolveFlutterTapTarget(operable, {
    targetText: '跟随系统',
    occurrence: 2,
  });
  assert.equal(second.ok, true);
  assert.equal(second.node.id, 11);
  assert.equal(second.occurrence, 2);

  const secondKey = uiElementsFromFlutterTree({ operable }).elements
    .find((element) => element.id === 'flutter-operable-11').key;
  const secondByKey = resolveFlutterTapTarget(operable, {
    targetText: '跟随系统',
    elementKey: secondKey,
  });
  assert.equal(secondByKey.ok, true);
  assert.equal(secondByKey.node.id, 11);
  assert.equal(secondByKey.elementKey, secondKey);
});

test('flutter occurrence uses deterministic visual order instead of framework traversal order', () => {
  const operable = {
    viewport: { devicePixelRatio: 2 },
    nodes: [
      {
        id: 40,
        widgetType: 'Text',
        text: '选择',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 300, right: 180, bottom: 348 } },
      },
      {
        id: 41,
        widgetType: 'Text',
        text: '选择',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 100, right: 180, bottom: 148 } },
      },
    ],
  };

  const first = resolveFlutterTapTarget(operable, {
    targetText: '选择',
    occurrence: 1,
  });
  assert.equal(first.ok, true);
  assert.equal(first.node.id, 41);

  const ambiguous = resolveFlutterTapTarget(operable, { targetText: '选择' });
  assert.deepEqual(ambiguous.candidates.map((candidate) => candidate.nodeId), [41, 40]);
});

test('flutter tap selector excludes same-text targets whose tap center is outside the viewport', () => {
  const operable = {
    viewport: {
      devicePixelRatio: 2,
      logicalWidth: 360,
      logicalHeight: 800,
      physicalWidth: 720,
      physicalHeight: 1600,
    },
    nodes: [
      {
        id: 50,
        widgetType: 'Text',
        text: '选择',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 900, right: 180, bottom: 948 } },
      },
      {
        id: 51,
        widgetType: 'Text',
        text: '选择',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 100, right: 180, bottom: 148 } },
      },
    ],
  };

  const selected = resolveFlutterTapTarget(operable, { targetText: '选择' });

  assert.equal(selected.ok, true);
  assert.equal(selected.node.id, 51);
  assert.equal(selected.matchCount, 1);
  assert.equal(selected.targetCount, 1);
});

test('flutter tap selector treats duplicate render nodes with the same tap bounds as one target', () => {
  const sharedBounds = { left: 176, top: 191, right: 326, bottom: 239 };
  const operable = {
    viewport: { devicePixelRatio: 3 },
    nodes: [
      { id: 13, widgetType: 'Text', text: '跟随系统', actions: ['tap'], tap: { bounds: sharedBounds } },
      { id: 14, widgetType: 'RichText', text: '跟随系统', actions: ['tap'], tap: { bounds: sharedBounds } },
    ],
  };

  const result = resolveFlutterTapTarget(operable, { targetText: '跟随系统' });
  assert.equal(result.ok, true);
  assert.equal(result.matchCount, 2);
  assert.equal(result.targetCount, 1);
  assert.deepEqual(result.bounds, sharedBounds);
});

test('flutter tap selector rejects an invalid or stale element key without text fallback', () => {
  const operable = {
    viewport: { devicePixelRatio: 2 },
    nodes: [
      {
        id: 20,
        widgetType: 'Text',
        text: '继续',
        actions: ['tap'],
        tap: { bounds: { left: 40, top: 80, right: 240, bottom: 140 } },
      },
    ],
  };

  const stale = resolveFlutterTapTarget(operable, {
    targetText: '继续',
    elementKey: 'flutter:stale-page-element',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'flutter_selector_stale');
  assert.equal(stale.reason, 'element_key_not_found_in_current_snapshot');
  assert.equal(stale.node, undefined);
  assert.equal(stale.candidates.length, 1);
});

test('flutter tap selector does not interpret a substring as an exact visible label', () => {
  const operable = {
    viewport: { devicePixelRatio: 2 },
    nodes: [{
      id: 21,
      widgetType: 'Text',
      text: '取消安装',
      actions: ['tap'],
      tap: { bounds: { left: 40, top: 80, right: 240, bottom: 140 } },
    }],
  };

  const result = resolveFlutterTapTarget(operable, { targetText: '安装' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'flutter_selector_not_found');
});

test('flutter tap selector rejects a key from another semantic page with identical controls', () => {
  const base = {
    viewport: { devicePixelRatio: 2, physicalWidth: 720, physicalHeight: 1600 },
    nodes: [{
      id: 22,
      widgetType: 'Text',
      text: '继续',
      actions: ['tap'],
      tap: { bounds: { left: 40, top: 80, right: 240, bottom: 140 } },
    }],
  };
  const firstPage = {
    operable: base,
    semantics: { root: { nodeId: 1, label: '步骤一', children: [] } },
  };
  const secondPage = {
    operable: base,
    semantics: { root: { nodeId: 1, label: '步骤二', children: [] } },
  };
  const firstKey = uiElementsFromFlutterTree(firstPage).elements[0].key;
  const secondProjection = uiElementsFromFlutterTree(secondPage);
  const currentOperable = {
    ...base,
    pageGeneration: secondProjection.generation,
  };

  const result = resolveFlutterTapTarget(currentOperable, {
    targetText: '继续',
    elementKey: firstKey,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'flutter_selector_stale');
});

test('flutter physical viewport scales logical fallback dimensions with DPR', () => {
  assert.deepEqual(flutterPhysicalViewport({
    devicePixelRatio: 3,
    logicalWidth: 360,
    logicalHeight: 800,
  }), {
    left: 0,
    top: 0,
    right: 1080,
    bottom: 2400,
    width: 1080,
    height: 2400,
  });
});

test('tap-flutter-text never dispatches an ambiguous or stale selector', async () => {
  const operable = {
    viewport: { devicePixelRatio: 2, physicalWidth: 720, physicalHeight: 1600 },
    nodes: [
      {
        id: 30,
        widgetType: 'Text',
        text: '同名操作',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 100, right: 180, bottom: 148 } },
      },
      {
        id: 31,
        widgetType: 'Text',
        text: '同名操作',
        actions: ['tap'],
        tap: { bounds: { left: 20, top: 200, right: 180, bottom: 248 } },
      },
    ],
  };
  const taps = [];
  const dependencies = {
    flutterNodes: async () => operable,
    tap: async (_ctx, x, y) => {
      taps.push({ x, y });
      return { ok: true, transport: 'test' };
    },
    maybeHideKeyboardForPoint: async () => ({
      dismissed: false,
      state: { ok: true, visible: false },
      decision: { dismiss: false, reason: 'keyboard_not_visible' },
    }),
  };

  const ambiguous = await tapFlutterText({}, '同名操作', {}, dependencies);
  assert.equal(ambiguous.error, 'flutter_selector_ambiguous');
  assert.equal(taps.length, 0);

  const stale = await tapFlutterText({}, '同名操作', {
    elementKey: 'flutter:stale-page-element',
  }, dependencies);
  assert.equal(stale.error, 'flutter_selector_stale');
  assert.equal(taps.length, 0);

  const second = await tapFlutterText({}, '同名操作', { occurrence: 2 }, dependencies);
  assert.equal(second.ok, true);
  assert.deepEqual(taps, [{ x: 200, y: 448 }]);
  assert.equal(second.node.id, 31);
});

test('parses visible Android keyboard state from dumpsys input_method markers', () => {
  const visible = parseKeyboardState('mInputShown=true\nmImeWindowVis=0x1');
  assert.equal(visible.ok, true);
  assert.equal(visible.visible, true);
  assert.deepEqual(visible.markers, ['mInputShown=true', 'mImeWindowVis']);

  const hidden = parseKeyboardState('mInputShown=false\nmImeWindowVis=0x0');
  assert.equal(hidden.visible, false);

  const staleInputView = parseKeyboardState('mImeWindowVis=0\nmInputShown=false\nmWindowVisible=false\nmIsInputViewShown=true');
  assert.equal(staleInputView.visible, false);
  assert.ok(staleInputView.hiddenMarkers.includes('mWindowVisible=false'));
});

test('keyboard guard only dismisses for lower-screen targets while IME is visible', () => {
  const viewport = { left: 0, top: 0, right: 1080, bottom: 2400 };
  assert.equal(shouldDismissKeyboardForPoint({
    point: { x: 540, y: 1800 },
    viewport,
    keyboardVisible: true,
  }).dismiss, true);
  assert.equal(shouldDismissKeyboardForPoint({
    point: { x: 540, y: 500 },
    viewport,
    keyboardVisible: true,
  }).dismiss, false);
  assert.equal(shouldDismissKeyboardForPoint({
    point: { x: 540, y: 1800 },
    viewport,
    keyboardVisible: false,
  }).dismiss, false);
});

test('parses UIAutomator root viewport for keyboard-aware fallback taps', () => {
  const viewport = parseUiaViewport(
    '<hierarchy><node index="0" bounds="[0,0][1264,2780]"><node bounds="[10,20][30,40]" /></node></hierarchy>',
  );

  assert.deepEqual(viewport, {
    left: 0,
    top: 0,
    right: 1264,
    bottom: 2780,
    width: 1264,
    height: 2780,
  });
});

test('parses Appium UiAutomator2 class-name root viewport', () => {
  const viewport = parseUiaViewport([
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>",
    '<hierarchy index="0" class="hierarchy" rotation="3" width="2414" height="1080">',
    '<android.widget.FrameLayout index="0" class="android.widget.FrameLayout" bounds="[0,0][2414,1080]">',
    '<android.view.View index="0" bounds="[20,30][200,140]" />',
    '</android.widget.FrameLayout>',
    '</hierarchy>',
  ].join(''));

  assert.deepEqual(viewport, {
    left: 0,
    top: 0,
    right: 2414,
    bottom: 1080,
    width: 2414,
    height: 1080,
  });
});

test('parses UIAutomator bounds strings', () => {
  assert.deepEqual(parseUiaBounds('[10,20][30,45]'), {
    left: 10,
    top: 20,
    right: 30,
    bottom: 45,
    width: 20,
    height: 25,
  });
  assert.equal(parseUiaBounds(''), null);
});

test('compacts bridge tree by text and max nodes', () => {
  const compact = compactBridgeTree({
    activity: 'ExampleActivity',
    nodeCount: 4,
    root: {
      className: 'android.widget.FrameLayout',
      bounds: { left: 0, top: 0, right: 100, bottom: 200, width: 100, height: 200 },
      children: [
        {
          className: 'android.widget.TextView',
          resourceName: 'app:id/title',
          text: 'OpenAI result',
          visible: true,
          effectiveVisible: true,
          bounds: { left: 0, top: 20, right: 100, bottom: 60, width: 100, height: 40 },
        },
        {
          className: 'android.widget.TextView',
          text: 'Other result',
          visible: true,
          effectiveVisible: true,
          bounds: { left: 0, top: 80, right: 100, bottom: 120, width: 100, height: 40 },
        },
      ],
    },
  }, {
    textFilter: 'openai',
    maxNodes: 1,
  });

  assert.equal(compact.ok, true);
  assert.equal(compact.source, 'bridge-tree');
  assert.equal(compact.nodes.length, 1);
  assert.equal(compact.nodes[0].text, 'OpenAI result');
  assert.equal(compact.activity, 'ExampleActivity');
});

test('compacts UIAutomator tree by resource id and visible viewport', () => {
  const compact = compactUiaTree(
    [
      '<hierarchy>',
      '<node index="0" class="android.widget.FrameLayout" bounds="[0,0][100,200]">',
      '<node index="0" text="OpenAI" resource-id="app:id/title" class="android.widget.TextView" package="app" clickable="false" enabled="true" focusable="false" focused="false" selected="false" scrollable="false" checked="false" bounds="[0,20][100,60]" />',
      '<node index="1" text="Hidden" resource-id="app:id/title" class="android.widget.TextView" package="app" clickable="false" enabled="true" focusable="false" focused="false" selected="false" scrollable="false" checked="false" bounds="[-100,20][-10,60]" />',
      '</node>',
      '</hierarchy>',
    ].join(''),
    {
      resourceIdFilter: 'title',
      visibleOnly: true,
    },
  );

  assert.equal(compact.ok, true);
  assert.equal(compact.source, 'uiautomator');
  assert.equal(compact.nodes.length, 1);
  assert.equal(compact.nodes[0].text, 'OpenAI');
  assert.equal(compact.nodes[0].resourceId, 'app:id/title');
});

test('compacts and resolves tap targets from Appium UiAutomator2 class-name XML', () => {
  const xml = [
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>",
    '<hierarchy index="0" class="hierarchy" rotation="3" width="2414" height="1080">',
    '<android.widget.FrameLayout index="0" class="android.widget.FrameLayout" package="org.example" bounds="[0,0][2414,1080]">',
    '<android.view.View index="0" text="更多" content-desc="" resource-id="org.example:id/more" class="android.view.View" package="org.example" clickable="true" enabled="true" bounds="[2100,80][2300,220]" />',
    '</android.widget.FrameLayout>',
    '</hierarchy>',
  ].join('');

  const compact = compactUiaTree(xml, { visibleOnly: true });
  const target = findUiaNodeByAny(xml, { texts: ['更多'], exact: true });

  assert.equal(compact.scannedNodes, 2);
  assert.deepEqual(compact.nodes.map((node) => node.text).filter(Boolean), ['更多']);
  assert.deepEqual(target, {
    left: 2100,
    top: 80,
    right: 2300,
    bottom: 220,
    matched: {
      text: '更多',
      contentDescription: '',
      resourceId: 'org.example:id/more',
      className: 'android.view.View',
      clickable: true,
      target: '更多',
    },
  });
});

test('status compacts large Flutter layout dumps by default', () => {
  const status = compactStatus({
    ok: true,
    flutter: {
      app: { name: 'platform_design' },
      layout: {
        widgetInspector: {
          description: 'MyAdaptingApp',
          type: '_ElementDiagnosticableTreeNode',
          hasChildren: true,
          children: [{ description: 'MaterialApp' }],
        },
        widgetDump: {
          ok: true,
          text: 'x'.repeat(5000),
          length: 5000,
          truncated: true,
        },
        semantics: {
          ok: false,
          error: 'no_root_semantics_node',
          semanticsEnabled: true,
        },
        operable: {
          ok: true,
          count: 20,
          visitedCount: 100,
          textCount: 10,
          actionCount: 40,
          sampleWidgetTypes: Array.from({ length: 30 }, (_, index) => `Widget${index}`),
          nodes: Array.from({ length: 20 }, (_, index) => ({
            id: index,
            widgetType: 'Text',
            text: `Node ${index}`,
            bounds: { left: 0, top: index, right: 10, bottom: index + 1 },
            actions: ['tap'],
            depth: index,
            noisy: 'ignored',
          })),
        },
      },
    },
  });

  assert.equal(status.flutter.layout.widgetDump.ok, true);
  assert.equal(status.flutter.layout.widgetDump.length, 5000);
  assert.equal(Object.prototype.hasOwnProperty.call(status.flutter.layout.widgetDump, 'text'), false);
  assert.equal(status.flutter.layout.widgetInspector.childCount, 1);
  assert.equal(status.flutter.layout.operable.nodes.length, 12);
  assert.equal(status.flutter.layout.operable.sampleWidgetTypes.length, 20);
  assert.equal(Object.prototype.hasOwnProperty.call(status.flutter.layout.operable.nodes[0], 'noisy'), false);
});

test('uiautomator lock path is stable and filesystem-safe', () => {
  const lockPath = uiautomatorLockPath({
    serial: 'device:5555',
    adb: 'C:\\Android SDK\\platform-tools\\adb.exe',
  });

  assert.equal(path.dirname(lockPath), os.tmpdir());
  assert.match(path.basename(lockPath), /^ai-app-bridge-uiautomator-/);
  assert.doesNotMatch(path.basename(lockPath), /[:\\/\s]/);
});

test('uia tree is removed and never issues adb', async () => {
  let adbCalls = 0;
  await assert.rejects(
    uiaTree({ serial: 'device-1', adb: 'adb' }, {
      runAdb: async () => {
        adbCalls += 1;
        throw new Error('Android UIA must not issue adb');
      },
      uia2Provider: {
        source: async () => {
          throw new Error('Android UIA must not attach UiA2');
        },
      },
    }),
    (error) => error?.code === 'uia_removed',
  );
  assert.equal(adbCalls, 0);
});

test('file lock serializes concurrent uiautomator-style work', async () => {
  const lockPath = path.join(os.tmpdir(), `ai-app-bridge-test-${process.pid}-${Date.now()}.lock`);
  let active = 0;
  let maxActive = 0;
  const runLocked = () => withFileLock(lockPath, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 40));
    active -= 1;
  }, {
    pollMs: 5,
    timeoutMs: 1000,
    staleMs: 5000,
  });

  try {
    await Promise.all([runLocked(), runLocked(), runLocked()]);
    assert.equal(maxActive, 1);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
});

test('network output can be filtered and compacted without bodies', () => {
  const shaped = shapeNetworkCapture({
    ok: true,
    type: 'network',
    count: 3,
    items: [
      {
        id: 1,
        source: 'okhttp-auto',
        method: 'GET',
        url: 'https://example.test/api/feed',
        statusCode: 200,
        durationMs: 10,
        responseHeaders: { 'Content-Type': 'application/json' },
        responseBody: '{"ok":true}',
        redacted: true,
      },
      {
        id: 2,
        source: 'okhttp-auto',
        method: 'GET',
        url: 'https://example.test/image.png',
        statusCode: 200,
        durationMs: 15,
        responseHeaders: { 'content-type': 'image/png' },
        responseBody: '\u0000'.repeat(2000),
        redacted: true,
      },
      {
        id: 3,
        source: 'okhttp-auto',
        method: 'POST',
        url: 'https://example.test/api/feed',
        statusCode: 500,
        durationMs: 20,
        requestBody: 'request',
        responseBody: 'error',
        redacted: true,
      },
    ],
  }, {
    compact: true,
    urlFilter: '/api/',
    method: 'GET',
    statusCode: 200,
  });

  assert.equal(shaped.count, 1);
  assert.equal(shaped.sourceCount, 3);
  assert.equal(shaped.items[0].url, 'https://example.test/api/feed');
  assert.equal(shaped.items[0].contentType, 'application/json');
  assert.equal(Object.prototype.hasOwnProperty.call(shaped.items[0], 'responseBody'), false);
  assert.equal(shaped.items[0].responseBodyBytes, 11);
});

test('network output can omit or truncate request and response bodies', () => {
  const source = {
    ok: true,
    type: 'network',
    count: 1,
    items: [
      {
        id: 1,
        method: 'POST',
        url: 'https://example.test/api',
        requestBody: 'abcdef',
        responseBody: '0123456789',
      },
    ],
  };

  const truncated = shapeNetworkCapture(source, { bodyMaxBytes: 4 });
  assert.equal(truncated.items[0].requestBody, 'abcd...[truncated]');
  assert.equal(truncated.items[0].responseBody, '0123...[truncated]');

  const omitted = shapeNetworkCapture(source, { noBodies: true });
  assert.equal(Object.prototype.hasOwnProperty.call(omitted.items[0], 'requestBody'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(omitted.items[0], 'responseBody'), false);
  assert.equal(omitted.items[0].requestBodyOmitted, true);
  assert.equal(omitted.items[0].responseBodyOmitted, true);
});

test('wait-text conditions require page context, activity, and absent text', () => {
  const snapshot = {
    text: 'New Task\nBridge Todo\nSave task',
    activity: 'com.example.todo.TodoActivity',
  };

  assert.equal(waitTextConditionsMet(snapshot, 'Bridge Todo').ok, true);
  assert.equal(waitTextConditionsMet(snapshot, 'Bridge Todo', {
    requireTexts: ['All Tasks'],
  }).reason, 'required_text_missing');
  assert.equal(waitTextConditionsMet(snapshot, 'Bridge Todo', {
    absentTexts: ['New Task'],
  }).reason, 'absent_text_present');
  assert.equal(waitTextConditionsMet(snapshot, 'Bridge Todo', {
    requireActivity: 'OtherActivity',
  }).reason, 'activity_mismatch');
});

test('wait-text races bridge status and tree, and skips UIA when a fast source satisfies the sentinel', async () => {
  const calls = [];
  let releaseStatus;
  const status = new Promise((resolve) => { releaseStatus = resolve; });
  const result = await Promise.race([
    waitText({}, 'Ready', { timeoutSec: 1 }, {
      loadStatus: async () => {
        calls.push('status');
        return status;
      },
      loadBridgeTree: async () => {
        calls.push('tree');
        releaseStatus({ activity: { current: 'com.example.fast.FastActivity' } });
        return {
          activity: 'com.example.fast.FastActivity',
          root: { text: 'Ready', children: [] },
        };
      },
      loadUiaTree: async () => {
        calls.push('uia-tree');
        return '<hierarchy><node text="Ready" /></hierarchy>';
      },
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('fast bridge sentinel timed out')), 100)),
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.matched.source, 'bridge-tree');
  assert.deepEqual(calls, ['status', 'tree']);
});

test('wait-text does not start UIA after a short bridge budget', async () => {
  const calls = [];
  const unavailable = new Promise(() => {});
  const result = await waitText({}, 'Ready', { timeoutSec: 0.05 }, {
    bridgeProbeBudgetMs: 5,
    pollIntervalMs: 5,
    loadStatus: async () => {
      calls.push('status');
      return unavailable;
    },
    loadBridgeTree: async () => {
      calls.push('tree');
      return unavailable;
    },
    loadUiaTree: async () => {
      calls.push('uia-tree');
      return '<hierarchy><node text="Ready" /></hierarchy>';
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'text_not_found');
  assert.equal(calls.includes('uia-tree'), false);
});

test('wait-text re-samples Flutter bridge state during an autonomous transition', async () => {
  const unavailable = new Promise(() => {});
  let statusReads = 0;
  const result = await Promise.race([
    waitText({}, 'Home Ready', { timeoutSec: 0.15 }, {
      bridgeProbeBudgetMs: 1,
      pollIntervalMs: 10,
      loadStatus: async () => {
        statusReads += 1;
        return {
          activity: { current: 'com.example.flutter.MainActivity' },
          flutter: {
            layout: {
              operable: {
                nodes: [{
                  widgetType: 'Text',
                  text: statusReads === 1 ? 'Leaving detail page' : 'Home Ready',
                  actions: [],
                }],
              },
            },
          },
        };
      },
      loadBridgeTree: async () => ({
        activity: 'com.example.flutter.MainActivity',
        root: { text: 'Leaving detail page', children: [] },
      }),
      loadUiaTree: async () => unavailable,
    }),
    new Promise((_, reject) => setTimeout(() => {
      reject(new Error('wait-text did not re-sample Flutter bridge state'));
    }, 300)),
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.matched.source, 'bridge-status');
  assert.ok(statusReads >= 2);
});

test('wait-text caps one pending snapshot probe to the remaining timeout budget', async () => {
  const unavailable = new Promise(() => {});
  const startedAtMs = Date.now();
  const result = await Promise.race([
    waitText({}, 'Never Present', { timeoutSec: 0.04 }, {
      bridgeProbeBudgetMs: 1,
      pollIntervalMs: 1_000,
      loadStatus: async () => unavailable,
      loadBridgeTree: async () => unavailable,
      loadUiaTree: async () => unavailable,
    }),
    new Promise((_, reject) => setTimeout(() => {
      reject(new Error('one snapshot probe exceeded the wait-text timeout budget'));
    }, 200)),
  ]);
  const elapsedMs = Date.now() - startedAtMs;

  assert.equal(result.ok, false);
  assert.equal(result.error, 'text_not_found');
  assert.ok(elapsedMs < 150, `wait-text took ${elapsedMs}ms for a 40ms timeout`);
});

test('wait-text keeps each slow snapshot source to one in-flight probe while polling', async () => {
  const unavailable = new Promise(() => {});
  const calls = { status: 0, tree: 0, uia: 0 };
  const result = await waitText({}, 'Never Present', { timeoutSec: 0.04 }, {
    bridgeProbeBudgetMs: 1,
    pollIntervalMs: 5,
    loadStatus: async () => {
      calls.status += 1;
      return unavailable;
    },
    loadBridgeTree: async () => {
      calls.tree += 1;
      return unavailable;
    },
    loadUiaTree: async () => {
      calls.uia += 1;
      return unavailable;
    },
  });

  assert.equal(result.ok, false);
  assert.deepEqual(calls, { status: 1, tree: 1, uia: 0 });
});

test('wait-text never sleeps past its overall timeout deadline', async () => {
  let nowMs = 0;
  const sleeps = [];
  const result = await waitText({}, 'Never Present', { timeoutSec: 0.1 }, {
    now: () => nowMs,
    sleep: async (durationMs) => {
      sleeps.push(durationMs);
      nowMs += durationMs;
    },
    loadStatus: async () => ({}),
    loadBridgeTree: async () => ({}),
    loadUiaTree: async () => '<hierarchy />',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'text_not_found');
  assert.equal(nowMs, 100);
  assert.deepEqual(sleeps, [100]);
});

test('wait-text status search ignores raw Flutter widget dump text', () => {
  const text = statusSearchText({
    activity: { current: 'dev.flutter.platform_design.MainActivity' },
    flutter: {
      layout: {
        widgetDump: {
          ok: true,
          text: 'Offstage old route item Odd Bell',
        },
        operable: {
          nodes: [
            { widgetType: 'Text', text: 'Sad Word', actions: ['tap'] },
          ],
        },
      },
    },
  });

  assert.match(text, /Sad Word/);
  assert.doesNotMatch(text, /Odd Bell/);
  assert.equal(waitTextConditionsMet(
    { text, activity: 'dev.flutter.platform_design.MainActivity' },
    'Sad Word',
    { absentTexts: ['Odd Bell'], requireActivity: 'MainActivity' },
  ).ok, true);
});

test('installer assistant recognises ROM installer surfaces and safe positive labels', () => {
  assert.equal(isLikelyInstallerSurface(
    { packageName: 'com.oplus.appdetail' },
    '<node text="检测结果：涉及敏感权限" package="com.oplus.appdetail" />',
  ), true);
  assert.equal(isLikelyInstallerSurface(
    { packageName: 'com.example.app' },
    '<node text="安装" package="com.example.app" />',
  ), false);
  assert.equal(isLikelyInstallerSurface(
    { packageName: 'com.heytap.market' },
    '<node text="打开" resource-id="com.heytap.market:id/bt_notification_snack_bar" package="com.heytap.market" />',
  ), false);
  assert.equal(isLikelyInstallerSurface(
    {
      packageName: 'com.oplus.appdetail',
      activity: 'com.oplus.appdetail.model.finish.InstallFinishActivity',
    },
    '<node text="安装" resource-id="com.oplus.appdetail:id/btn_install" package="com.oplus.appdetail" />',
  ), true);
  assert.ok(defaultInstallerButtonTexts().includes('继续安装'));
  assert.ok(defaultInstallerButtonTexts().includes('安装'));
  assert.equal(defaultInstallerButtonTexts().includes('打开'), false);
  assert.equal(defaultInstallerButtonTexts().includes('Open'), false);
  assert.ok(installerButtonTextsForSurface({ finish: true, market: false }).includes('完成'));
  assert.equal(installerButtonTextsForSurface({ finish: true, market: false }).includes('关闭'), false);
  assert.equal(installerButtonTextsForSurface({ finish: true, market: false }).includes('安装'), false);
  assert.equal(installerButtonTextsForSurface({ finish: true, market: false }).includes('Install'), false);
  assert.equal(installerButtonTextsForSurface({ finish: true, market: false }).includes('Close'), false);
  assert.equal(installerButtonTextsForSurface({ finish: true, market: false }).includes('Open'), false);
  assert.equal(installerButtonTextsForSurface({ finish: false, market: true }).includes('Install'), false);
});

test('installer observation reports every core element while semantic hints keep Install and Cancel distinct', () => {
  const xml = `<?xml version="1.0"?><hierarchy>
    <node class="android.widget.FrameLayout" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
      <node text="检测结果：涉及敏感权限" resource-id="oppo:id/risk" class="android.widget.TextView" clickable="false" enabled="true" bounds="[20,200][1060,400]" />
      <node text="取消安装" resource-id="oppo:id/cancel" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,1700][500,1850]" />
      <node text="安装" resource-id="oppo:id/install" class="android.widget.Button" clickable="true" enabled="true" bounds="[580,1700][1060,1850]" />
      <node text="搜索相关应用" resource-id="oppo:id/search" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,1880][1060,2020]" />
      <node text="" content-desc="设置" resource-id="oppo:id/settings" class="android.widget.ImageButton" clickable="true" enabled="true" bounds="[900,20][1060,180]" />
    </node>
  </hierarchy>`;
  const elements = installerPageElements(xml);
  const candidates = installerIntentCandidates(xml, {
    installer: true,
    market: false,
    finish: false,
    source: 'installer_package',
  });
  assert.deepEqual(elements.map((element) => [element.label, element.role, element.actionable]), [
    ['检测结果：涉及敏感权限', 'text', false],
    ['取消安装', 'button', true],
    ['安装', 'button', true],
    ['搜索相关应用', 'button', true],
    ['设置', 'button', true],
  ]);
  assert.deepEqual(candidates.map((candidate) => [candidate.intent, candidate.label]), [
    ['cancel', '取消安装'],
    ['confirm', '安装'],
    ['other', '搜索相关应用'],
    ['other', '设置'],
  ]);
  assert.notEqual(candidates[0].key, candidates[1].key);
  assert.ok(candidates.every((candidate) => candidate.bounds && candidate.role));
});

test('installer observation keeps APK transfer lightweight until an installer surface appears', async () => {
  const home = {
    ok: true,
    packageName: 'com.android.launcher',
    activity: 'Launcher',
    component: 'com.android.launcher/.Launcher',
  };
  let foreground = home;
  let treeReads = 0;
  const runtimeContext = {
    memory: {
      androidInstallBaselineForeground: home,
      androidInstallProcess: { done: false, dispatch: 'in_progress' },
    },
  };
  const dependencies = {
    foregroundWindow: async () => foreground,
    uiaTree: async () => {
      treeReads += 1;
      return `<?xml version="1.0"?><hierarchy>
        <node text="安装" resource-id="oppo:id/install" class="android.widget.Button" clickable="true" enabled="true" bounds="[580,1700][1060,1850]" />
      </hierarchy>`;
    },
  };

  const transferring = await observeAndroidInstaller({ packageName: 'com.example.app' }, {
    intervalMs: 700,
    captureDecisionScreenshot: false,
  }, runtimeContext, dependencies);
  assert.equal(transferring.observationMode, 'foreground-only');
  assert.equal(transferring.surface.installer, false);
  assert.equal(treeReads, 0);

  foreground = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallActivity',
    component: 'com.oplus.appdetail/.InstallActivity',
  };
  const installer = await observeAndroidInstaller({ packageName: 'com.example.app' }, {
    intervalMs: 700,
    captureDecisionScreenshot: false,
  }, runtimeContext, dependencies);
  assert.equal(installer.observationMode, 'full-tree');
  assert.equal(installer.surface.installer, true);
  assert.deepEqual(installer.candidates.map((candidate) => candidate.label), ['安装']);
  assert.match(installer.generation, /^sha256:/);
  assert.equal(installer.evidence.length, 1);
  assert.equal(installer.evidence[0].command, 'uia-tree');
  assert.equal(installer.evidence[0].result.generation, installer.generation);
  assert.match(installer.evidence[0].result.value, /text="安装"/);
  assert.equal(
    installer.evidence[0].result.rawBytes,
    Buffer.byteLength(installer.evidence[0].result.value, 'utf8'),
  );
  assert.equal(treeReads, 2); // actionable surfaces are double-sampled before any decision
});

test('installer observation never attributes an unchanged pre-existing installer page to the new operation', async () => {
  const foreground = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallGuideActivity',
    component: 'com.oplus.appdetail/.InstallGuideActivity',
  };
  const staleXml = [
    '<?xml version="1.0"?><hierarchy>',
    '<node text="" resource-id="" class="android.widget.FrameLayout" clickable="false" enabled="true" bounds="[0,0][1080,2400]">',
    '<node text="另一个应用" resource-id="oppo:id/app_name" class="android.widget.TextView" clickable="false" enabled="true" bounds="[20,100][800,200]" />',
    '<node text="继续安装" resource-id="oppo:id/install" class="android.widget.Button" clickable="true" enabled="true" bounds="[580,1700][1060,1850]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  let treeReads = 0;
  const observation = await observeAndroidInstaller({ packageName: 'com.example.target' }, {
    intervalMs: 700,
    captureDecisionScreenshot: false,
  }, { memory: {} }, {
    baselineForeground: foreground,
    baselineInstallerXml: staleXml,
    foregroundWindow: async () => foreground,
    uiaTree: async () => { treeReads += 1; return staleXml; },
  });

  assert.equal(observation.observationMode, 'baseline-installer-unchanged');
  assert.equal(observation.operationCorrelation.status, 'unrelated');
  assert.equal(observation.operationCorrelation.reason, 'baseline_installer_unchanged');
  assert.deepEqual(observation.candidates.map((candidate) => candidate.label), ['继续安装']);
  assert.equal(observation.evidence[0].result.value, staleXml);
  assert.equal(treeReads, 1);
});

test('unknown OEM foreground is sampled on a cooldown so a later installer dialog is not missed', async () => {
  const runtimeContext = {
    memory: {
      androidInstallBaselineForeground: {
        ok: true,
        packageName: 'com.android.launcher',
        activity: 'Launcher',
        component: 'com.android.launcher/.Launcher',
      },
      androidInstallProcess: { done: false, dispatch: 'in_progress' },
    },
  };
  const foreground = {
    ok: true,
    packageName: 'vendor.guard',
    activity: 'GateActivity',
    component: 'vendor.guard/.GateActivity',
  };
  let nowMs = 1_000;
  let treeReads = 0;
  let showInstaller = false;
  const dependencies = {
    now: () => nowMs,
    foregroundWindow: async () => foreground,
    uiaTree: async () => {
      treeReads += 1;
      return showInstaller
        ? '<hierarchy><node text="未知来源" /><node text="继续安装" clickable="true" enabled="true" bounds="[500,1600][1000,1800]" /></hierarchy>'
        : '<hierarchy><node text="Preparing security check" /></hierarchy>';
    },
  };
  const options = {
    intervalMs: 700,
    unknownInstallerProbeIntervalMs: 5_000,
    captureDecisionScreenshot: false,
  };

  const first = await observeAndroidInstaller({}, options, runtimeContext, dependencies);
  assert.equal(first.observationMode, 'full-tree');
  assert.equal(first.surface.installer, false);
  assert.equal(treeReads, 1);

  nowMs = 2_000;
  const cooldown = await observeAndroidInstaller({}, options, runtimeContext, dependencies);
  assert.equal(cooldown.observationMode, 'foreground-only');
  assert.equal(treeReads, 1);

  nowMs = 6_000;
  showInstaller = true;
  const laterDialog = await observeAndroidInstaller({}, options, runtimeContext, dependencies);
  assert.equal(laterDialog.observationMode, 'full-tree');
  assert.equal(laterDialog.surface.installer, true);
  assert.deepEqual(laterDialog.candidates.map((candidate) => candidate.label), ['继续安装']);
  assert.equal(treeReads, 3); // initial sample plus the actionable double-sample
});

test('installer observation rejects a tree and screenshot captured across different activities', async () => {
  const parsing = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'PackageParsingV2Activity',
    component: 'com.oplus.appdetail/.PackageParsingV2Activity',
  };
  const guide = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallGuideActivity',
    component: 'com.oplus.appdetail/.InstallGuideActivity',
  };
  const finish = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallFinishActivity',
    component: 'com.oplus.appdetail/.InstallFinishActivity',
  };
  let foregroundReads = 0;
  const result = await observeAndroidInstaller({}, {
    intervalMs: 700,
    decisionPolicy: 'agent',
  }, { memory: {} }, {
    foregroundWindow: async () => {
      foregroundReads += 1;
      return foregroundReads === 1 ? parsing : finish;
    },
    uiaTree: async () => '<hierarchy><node text="继续安装" clickable="true" enabled="true" bounds="[500,1600][1000,1800]" /></hierarchy>',
    captureScreenshot: async () => ({
      path: '/tmp/stale-installer-shot.png',
      width: 1080,
      height: 2400,
      foreground: guide,
    }),
  });

  assert.equal(result.observationMode, 'transient-ui-changed');
  assert.equal(result.transientUiChanged.reason, 'foreground_changed_during_capture');
  assert.deepEqual(result.candidates, []);
  assert.equal(result.tree, null);
  assert.equal(result.screenshot, null);
  assert.equal(result.probeError, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.transition.trigger, 'autonomous');
  assert.equal(result.transition.reason, 'capture_generation_changed');
  assert.equal(result.transition.to.foreground.component, finish.component);
  assert.equal(result.transition.to.surface.finish, true);
});

test('installer observation rejects actionable candidates whose second tree signature moved', async () => {
  const foreground = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallGuideActivity',
    component: 'com.oplus.appdetail/.InstallGuideActivity',
  };
  let treeReads = 0;
  const result = await observeAndroidInstaller({}, {
    intervalMs: 700,
    captureDecisionScreenshot: false,
  }, { memory: {} }, {
    foregroundWindow: async () => foreground,
    uiaTree: async () => {
      treeReads += 1;
      return treeReads === 1
        ? '<hierarchy><node text="继续安装" clickable="true" enabled="true" bounds="[500,1600][1000,1800]" /></hierarchy>'
        : '<hierarchy><node text="取消" clickable="true" enabled="true" bounds="[20,1700][500,1850]" /></hierarchy>';
    },
  });

  assert.equal(treeReads, 2);
  assert.equal(result.observationMode, 'transient-ui-changed');
  assert.equal(result.transientUiChanged.reason, 'actionable_signature_changed');
  assert.deepEqual(result.candidates, []);
});

test('install-apk provider delegates to the bounded Intent runtime and returns its canonical result', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-intent-'));
  const apkPath = path.join(directory, 'app.apk');
  fs.writeFileSync(apkPath, 'fixture');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let childState = { done: false, code: null, stdout: '', stderr: '', error: null };
  const processHandle = {
    snapshot: () => ({ ...childState }),
    wait: async () => ({ ...childState }),
    cancel: () => { childState = { ...childState, done: true, signal: 'SIGTERM', error: 'cancelled' }; },
  };
  let packageReads = 0;
  const result = await installApk({
    adb: 'unused',
    serial: 'device-1',
    packageName: 'com.example.app',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
    decisionTimeoutMs: 100,
    decisionHardTimeoutMs: 1_000,
    decisionPolicy: 'agent',
    executionContext: {
      requestDecision: async (_request, options) => {
        assert.deepEqual(options, { timeoutMs: 100, hardTimeoutMs: 1_000 });
        return { decision: 'choose', choiceId: 'confirm-1' };
      },
    },
  }, {
    process: processHandle,
    readPackageState: async () => {
      packageReads += 1;
      return packageReads === 1
        ? { known: true, installed: false }
        : { known: true, installed: true, paths: ['package:/data/app/base.apk'] };
    },
    observeInstaller: async () => ({
      foreground: { packageName: 'com.oplus.appdetail' },
      surface: { installer: true, market: false, finish: false, source: 'installer_package' },
      candidates: [{
        id: 'confirm-1',
        key: 'confirm-key',
        intent: 'confirm',
        label: '安装',
        x: 800,
        y: 1800,
      }],
    }),
    performInstallerAction: async () => {
      childState = { done: true, code: 0, stdout: 'Success', stderr: '', error: null };
      return { ok: true, source: 'uiautomator', x: 800, y: 1800 };
    },
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'install-apk');
  assert.equal(result.transport, 'adb');
  assert.equal(result.packageName, 'com.example.app');
  assert.equal(result.error, null);
  assert.equal(result.execution.intent, 'android.install_apk');
  assert.equal(result.installerActions.length, 1);
});

test('install-apk reports preflight immediately and runs advisory package and foreground probes concurrently', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-preflight-'));
  const apkPath = path.join(directory, 'app.apk');
  fs.writeFileSync(apkPath, 'fixture');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  let releasePackageProbe;
  let releaseForegroundProbe;
  const packageProbeGate = new Promise((resolve) => { releasePackageProbe = resolve; });
  const foregroundProbeGate = new Promise((resolve) => { releaseForegroundProbe = resolve; });
  let packageReads = 0;
  let packageProbeStarted = false;
  let foregroundProbeStarted = false;
  let foregroundProbeTimeoutMs = null;
  const events = [];
  const processState = { done: true, code: 0, stdout: 'Success', stderr: '', error: null };
  const processHandle = {
    snapshot: () => ({ ...processState }),
    wait: async () => ({ ...processState }),
    cancel: () => false,
  };

  const pending = installApk({
    adb: 'unused',
    adbTimeoutMs: 15_000,
    serial: 'device-1',
    packageName: 'com.example.app',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
    executionContext: { emit: (event) => events.push(event) },
  }, {
    process: processHandle,
    readPackageState: async () => {
      packageReads += 1;
      if (packageReads === 1) {
        packageProbeStarted = true;
        await packageProbeGate;
        return { known: true, installed: false };
      }
      return { known: true, installed: true, paths: ['package:/data/app/base.apk'] };
    },
    foregroundWindow: async (probeContext) => {
      foregroundProbeStarted = true;
      foregroundProbeTimeoutMs = probeContext.adbTimeoutMs;
      await foregroundProbeGate;
      return {
        ok: true,
        packageName: 'com.android.launcher',
        activity: 'Launcher',
        component: 'com.android.launcher/.Launcher',
      };
    },
    uiaTree: async () => { throw new Error('must not read a non-installer tree'); },
    performInstallerAction: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  await new Promise((resolve) => setImmediate(resolve));
  const beforeRelease = {
    packageProbeStarted,
    foregroundProbeStarted,
    eventTypes: events.map((event) => event.type),
  };
  releasePackageProbe();
  releaseForegroundProbe();
  const result = await pending;

  assert.equal(beforeRelease.packageProbeStarted, true);
  assert.equal(beforeRelease.foregroundProbeStarted, true);
  assert.equal(beforeRelease.eventTypes[0], 'intent.preflight.started');
  assert.equal(foregroundProbeTimeoutMs <= 2_000, true);
  assert.equal(result.ok, true);
});

test('install-apk keeps a failed package-state probe unknown instead of claiming the app is absent', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-unknown-state-'));
  const apkPath = path.join(directory, 'app.apk');
  const fakeAdb = path.join(directory, 'adb-fails');
  fs.writeFileSync(apkPath, 'fixture');
  fs.writeFileSync(fakeAdb, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const processState = { done: true, code: 0, stdout: 'Success', stderr: '', error: null };

  const result = await installApk({
    adb: fakeAdb,
    serial: 'device-1',
    packageName: 'com.example.app',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
  }, {
    startInstallProcess: () => ({
      snapshot: () => ({ ...processState }),
      wait: async () => ({ ...processState }),
      cancel: () => false,
    }),
    observeInstaller: async () => { throw new Error('must not observe a completed process'); },
    performInstallerAction: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  assert.equal(result.installedBefore.known, false);
  assert.equal(result.installedBefore.reason, 'package_state_probe_failed');
  assert.equal(result.installMode, 'unknown_package_state');
  assert.equal(result.ok, true);
  assert.equal(result.execution.verification.packageVerified, null);
});

test('large APK install delegates transport selection to adb and reports the exact requested mode', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-large-install-'));
  const apkPath = path.join(directory, 'large-app.apk');
  fs.closeSync(fs.openSync(apkPath, 'w'));
  fs.truncateSync(apkPath, 271 * 1024 * 1024);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  let starts = 0;
  let observed = 0;
  let packageReads = 0;
  let capturedArgs = null;
  const result = await installApk({
    adb: 'unused',
    serial: 'device-1',
    packageName: 'org.localsend.localsend_app.debug',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
  }, {
    readPackageState: async () => {
      packageReads += 1;
      return { known: true, installed: false };
    },
    startInstallProcess: (_ctx, installArgs) => {
      starts += 1;
      capturedArgs = [...installArgs];
      const snapshot = {
        done: true,
        code: 1,
        stdout: '',
        stderr: 'adb: error: 40847-byte write failed: Undefined error: 0',
      };
      return {
        snapshot: () => ({ ...snapshot }),
        wait: async () => ({ ...snapshot }),
        cancel: () => false,
      };
    },
    observeInstaller: async () => {
      observed += 1;
      return { surface: { installer: false, market: false } };
    },
    performInstallerAction: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  assert.equal(starts, 1);
  assert.equal(observed, 0);
  assert.equal(packageReads, 2);
  assert.equal(capturedArgs.includes('--streaming'), false);
  assert.equal(capturedArgs.includes('--no-streaming'), false);
  assert.equal(result.transport, 'adb');
  assert.deepEqual(result.installTransport, {
    requested: 'auto',
    selection: 'adb-negotiated',
    observed: 'not-reported',
    flag: null,
    apkBytes: 271 * 1024 * 1024,
    attempts: 1,
    dispatch: 'ambiguous',
    automaticRetry: false,
    retryDisposition: 'verify-before-retry',
  });
  assert.equal(result.process.dispatch, 'ambiguous');
  assert.equal(result.error, 'adb_install_ambiguous');
});

test('install-apk honors explicit streaming choices while auto remains the default', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-transport-'));
  const apkPath = path.join(directory, 'app.apk');
  fs.writeFileSync(apkPath, 'fixture');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const run = async (streaming) => {
    let capturedArgs;
    const result = await installApk({
      adb: 'unused',
      serial: 'device-1',
      packageName: 'com.example.app',
      explicitPackageName: true,
    }, {
      apkPath,
      streaming,
      intervalMs: 10,
      installTimeoutMs: 1_000,
    }, {
      readPackageState: async () => ({ known: true, installed: false }),
      startInstallProcess: (_ctx, installArgs) => {
        capturedArgs = [...installArgs];
        const snapshot = { done: true, code: 1, stdout: '', stderr: 'failed' };
        return {
          snapshot: () => ({ ...snapshot }),
          wait: async () => ({ ...snapshot }),
          cancel: () => false,
        };
      },
      observeInstaller: async () => { throw new Error('must not observe a completed process'); },
      performInstallerAction: async () => { throw new Error('must not act'); },
      sleep: async () => {},
    });
    return { capturedArgs, result };
  };

  const forcedStreaming = await run(true);
  assert.equal(forcedStreaming.capturedArgs.includes('--streaming'), true);
  assert.equal(forcedStreaming.result.installTransport.requested, 'streaming');

  const forcedPush = await run(false);
  assert.equal(forcedPush.capturedArgs.includes('--no-streaming'), true);
  assert.equal(forcedPush.result.installTransport.requested, 'no-streaming');
});

test('install-apk wires the pre-install foreground into lightweight transfer observation', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-observation-'));
  const apkPath = path.join(directory, 'app.apk');
  fs.writeFileSync(apkPath, 'fixture');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const home = {
    ok: true,
    packageName: 'com.android.launcher',
    activity: 'Launcher',
    component: 'com.android.launcher/.Launcher',
  };
  const installer = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallActivity',
    component: 'com.oplus.appdetail/.InstallActivity',
  };
  let foreground = home;
  let foregroundReads = 0;
  let treeReads = 0;
  let packageReads = 0;
  let processState = { done: false, code: null, stdout: '', stderr: '' };
  const processHandle = {
    snapshot: () => ({ ...processState }),
    wait: async () => ({ ...processState }),
    cancel: () => false,
  };

  const result = await installApk({
    adb: 'unused',
    serial: 'device-1',
    packageName: 'com.example.app',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
    captureDecisionScreenshot: false,
  }, {
    process: processHandle,
    readPackageState: async () => {
      packageReads += 1;
      return packageReads === 1
        ? { known: true, installed: false }
        : { known: true, installed: true, paths: ['package:/data/app/base.apk'] };
    },
    foregroundWindow: async () => {
      foregroundReads += 1;
      return foreground;
    },
    uiaTree: async () => {
      treeReads += 1;
      return '<hierarchy><node text="安装" resource-id="oppo:id/install" clickable="true" enabled="true" bounds="[580,1700][1060,1850]" /></hierarchy>';
    },
    performInstallerAction: async () => {
      processState = { done: true, code: 0, stdout: 'Success', stderr: '' };
      return { ok: true, source: 'uiautomator' };
    },
    sleep: async () => {
      foreground = installer;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(foregroundReads, 3); // baseline, post-dispatch installer poll, coherence recheck
  assert.equal(treeReads, 2); // actionable candidates must remain stable across two trees
  assert.equal(result.execution.verification.packageVerified, true);
});

test('install-apk captures an existing installer baseline and never acts on that unchanged page', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-install-stale-baseline-'));
  const apkPath = path.join(directory, 'app.apk');
  fs.writeFileSync(apkPath, 'fixture');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const foreground = {
    ok: true,
    packageName: 'com.oplus.appdetail',
    activity: 'InstallGuideActivity',
    component: 'com.oplus.appdetail/.InstallGuideActivity',
  };
  const staleXml = [
    '<hierarchy>',
    '<node class="android.widget.FrameLayout" enabled="true" bounds="[0,0][1080,2400]">',
    '<node text="另一个应用" class="android.widget.TextView" enabled="true" bounds="[20,100][800,200]" />',
    '<node text="继续安装" resource-id="oppo:id/install" class="android.widget.Button" clickable="true" enabled="true" bounds="[580,1700][1060,1850]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  let processState = { done: false, code: null, stdout: '', stderr: '' };
  let packageReads = 0;
  let treeReads = 0;
  let actionCalls = 0;
  const processHandle = {
    snapshot: () => ({ ...processState }),
    wait: async () => ({ ...processState }),
    cancel: () => false,
  };

  const result = await installApk({
    adb: 'unused',
    serial: 'device-1',
    packageName: 'com.example.target',
    explicitPackageName: true,
  }, {
    apkPath,
    intervalMs: 10,
    installTimeoutMs: 1_000,
    captureDecisionScreenshot: false,
  }, {
    process: processHandle,
    readPackageState: async () => {
      packageReads += 1;
      return packageReads === 1
        ? { known: true, installed: false }
        : { known: true, installed: true, paths: ['package:/data/app/base.apk'] };
    },
    foregroundWindow: async () => foreground,
    uiaTree: async () => {
      treeReads += 1;
      return staleXml;
    },
    performInstallerAction: async () => {
      actionCalls += 1;
      return { ok: true };
    },
    sleep: async () => {
      processState = { done: true, code: 0, stdout: 'Success', stderr: '' };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(actionCalls, 0);
  assert.equal(treeReads, 2); // one pre-operation baseline and one correlated observation
  assert.deepEqual(result.installerActions, []);
  assert.equal(result.execution.verification.packageVerified, true);
});

test('installer assistant can confirm reinstall while avoiding post-install ad taps', () => {
  assert.equal(shouldSkipInstallerTapForInstalledPackage({
    phase: 'install-pending',
    packageState: { installed: true },
  }), false);
  assert.equal(shouldSkipInstallerTapForInstalledPackage({
    phase: 'post-install',
    packageState: { installed: true },
  }), true);
  assert.equal(shouldSkipInstallerTapForInstalledPackage({
    phase: 'install-pending',
    packageState: { installed: false },
  }), false);
});

test('parses and selects WebView DevTools sockets by target package pid', () => {
  const procNetUnix = [
    'Num RefCount Protocol Flags Type St Inode Path',
    '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_1111',
    '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_2222',
  ].join('\n');

  const sockets = parseWebViewDevToolsSockets(procNetUnix, ['2222']);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].name, 'webview_devtools_remote_2222');
  assert.equal(sockets[1].packageMatch, true);

  const selected = chooseWebViewDevToolsSocket(sockets, {}, ['2222']);
  assert.equal(selected.socket.name, 'webview_devtools_remote_2222');

  const explicit = chooseWebViewDevToolsSocket(sockets, { socketName: '@webview_devtools_remote_1111' }, ['2222']);
  assert.equal(explicit.socket.name, 'webview_devtools_remote_1111');
});

test('parses package main and remote process pids from Android ps output', () => {
  const pids = parsePackagePidsFromPs([
    'PID NAME',
    '123 com.example.app',
    '124 com.example.app:remote',
    '125 com.example.app.debug',
    '126 other.process',
  ].join('\n'), 'com.example.app');

  assert.deepEqual(pids, ['123', '124']);
});

test('selects WebView CDP page by target id, URL filter, then first page', () => {
  const pages = [
    { id: 'worker-1', type: 'service_worker', url: 'http://debug.local/worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/worker-1' },
    { id: 'page-1', type: 'page', url: 'http://debug.local/native-webview', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1' },
    { id: 'page-2', type: 'page', url: 'http://example.test/other', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-2' },
  ];

  assert.equal(chooseWebViewPage(pages, { targetId: 'page-2' }).id, 'page-2');
  assert.equal(chooseWebViewPage(pages, { pageUrlFilter: 'native-webview' }).id, 'page-1');
  assert.equal(chooseWebViewPage(pages, {}).id, 'page-1');
});
