#!/usr/bin/env node

const crypto = require('node:crypto');
const fs = require('node:fs');
const packageInfo = require('../package.json');
const {
  closeAllAndroidUia2Providers,
  closeBridgeForwards,
  executeCommand,
  foregroundWindowForOptions,
} = require('./ai-app-bridge');
const { executeAndroidUiTaskIntent, normalizeUiTaskInput } = require('./android-ui-task-intent');
const { createFactStore } = require('./fact-store');
const { FactRecorder, historyDescriptor } = require('./fact-recorder');
const { runWithFeedbackProbe } = require('./feedback-probe');
const { IOSBridgeProvider } = require('./ios-provider');
const { ObservationCollector } = require('./observation-collector');
const { WebBridgeProvider } = require('./web-provider');
const { BatchExecutor } = require('./batch-executor');
const { ExecutionCore, targetFor } = require('./execution-core');
const { FactStoreExecutionLedger } = require('./execution-ledger');
const { FactStoreExecutionCheckpointStore } = require('./execution-checkpoint-store');
const { ManagedExecutionController, progressTargetArgs } = require('./managed-execution');
const {
  compareScreenshotFrames,
  screenshotFrameBytes,
} = require('./screenshot-frame-comparison');
const {
  DEFAULT_BUDGET: DEFAULT_PAGE_SUMMARY_BUDGET,
  flutterPageGeneration: sharedFlutterPageGeneration,
  summarizeUiObservation,
  uiElementsFromFlutterTree,
  uiElementsFromUiaXml,
} = require('./ui-observation-summary');
const supportedProtocolVersions = ['2025-06-18', '2024-11-05'];
const defaultProtocolVersion = supportedProtocolVersions[0];
const supportedTargets = [
  'Android native apps',
  'Android WebView/H5/CDP',
  'Flutter apps on Android and iOS',
  'iOS native apps via AiAppBridgeIOS + WebDriverAgent/XCUITest',
  'WKWebView',
  'desktop Web Bridge sessions',
];
const commandDomains = {
  core: 'status, tree, uia-tree, page-summary, capture-status, screenshot, logs, network, state, events',
  app: 'install-apk, clear-app-data, launch-*, freeze-app/thaw-app, permission-*, appops-set',
  action: 'tap, tap-text, tap-uia-text, input-text, swipe, keyevent, wait-text, keyboard-state, hide-keyboard',
  flutter: 'flutter-tree, flutter-nodes, flutter-action, tap/input/scroll Flutter controls',
  webview: 'h5-*, flutter-h5-*, webview-pages, webview-network, webview-console',
  ios: 'ios-devices, ios-doctor, ios-setup, ios runtime evidence, ios-uia-tree/tap/input/swipe, ios-h5-*, ios-flutter-*',
  web: 'web-session-start, web-sessions, web-status, web-dom, web-logs, web-network, web-state, web-events, web-command, web-click, web-input, web-wait, web-scroll',
  diagnostics: 'logcat',
  advanced: 'intent, batch, execution, forward, remove-forward',
};
const supportedTargetsText = `AI App Bridge supports ${supportedTargets.join('; ')}.`;
const commandDomainsText = `Command domains: ${Object.entries(commandDomains).map(([domain, summary]) => `${domain}(${summary})`).join('; ')}.`;
const discoveryText = 'The MCP product surface consists of capabilities for discovery and run for execution.';
const serverInstructions = [
  supportedTargetsText,
  commandDomainsText,
  discoveryText,
  'Prefer AI App Bridge over raw adb, devicectl, or browser-specific scripts when inspecting UI, text, WebView/WKWebView, logs, network, app install, launch, permissions, or app-level Web evidence.',
  'Always pass packageName for Android app-specific commands, or pass an explicit port. For iOS, pass bundleId plus deviceId when more than one iPhone is connected.',
  'For Web Bridge sessions, start the provider, connect the browser SDK, then pass sessionId and targetId when needed.',
  'Use freeze-app/thaw-app only as an optional stabilization control for dynamic or transient screens: thaw before reads/actions/captures, freeze after evidence capture only when it helps reasoning, and thaw before the next operation or before finishing so the app is not left frozen.',
].join(' ');
const mcpHelpText = `Usage: ai-app-bridge-mcp [--help]

${supportedTargetsText}

${commandDomainsText}

MCP product surface:
  AI App Bridge exposes only capabilities and run.

Discovery:
  1. Call capabilities with optional domain or command filters.
  2. Call run with a command name from capabilities.
  3. Put command-specific options in arguments.

Target ids:
  Android app commands require packageName or explicit port.
  iOS app commands use bundleId; add deviceId when multiple devices exist and wdaUrl for WDA actions.
  Web Bridge commands use sessionId; add targetId for multi-target pages.

Examples:
  capabilities { "domain": "webview", "includeOptions": true }
  run { "command": "screenshot", "packageName": "com.example.app" }
  run { "command": "web-session-start", "arguments": { "webPort": 18180 } }
`;
const iosProvider = new IOSBridgeProvider();
const webProvider = new WebBridgeProvider();
const executionCore = new ExecutionCore();
const PAGE_SUMMARY_ADB_TIMEOUT_MS = 10_000;
const PAGE_SUMMARY_UIA_CLEANUP_ADB_TIMEOUT_MS = 1_000;
const PAGE_SUMMARY_UIA_LOCK_TIMEOUT_MS = 5_000;
const MCP_SHUTDOWN_GRACE_MS = boundedShutdownGraceMs(
  process.env.AI_APP_BRIDGE_MCP_SHUTDOWN_GRACE_MS,
);
const mutationCommands = new Set([
  'install-apk', 'clear-app-data', 'freeze-app', 'thaw-app', 'launch-app',
  'launch-activity', 'launch-native-test', 'launch-flutter', 'permission-grant',
  'permission-revoke', 'permission-dialog', 'appops-set',
  'tap', 'tap-text', 'tap-uia-text', 'input-text', 'hide-keyboard', 'swipe', 'keyevent',
  'flutter-action', 'tap-flutter-text', 'input-flutter-text', 'scroll-flutter',
  'h5-eval', 'h5-click', 'h5-input', 'h5-scroll',
  'flutter-h5-eval', 'flutter-h5-click', 'flutter-h5-input', 'flutter-h5-scroll',
  'ios-setup', 'ios-install-app', 'ios-launch-app', 'ios-clear-app-data', 'ios-h5-eval', 'ios-flutter-action',
  'ios-tap', 'ios-input', 'ios-swipe',
  'web-session-start', 'web-command', 'web-click', 'web-input', 'web-scroll',
  'forward', 'remove-forward',
]);
const resumableScriptTargetKeys = Object.freeze([
  'serial', 'packageName', 'port',
  'deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'wdaUrl',
  'sessionId', 'targetId', 'webPort', 'runtimeEpoch',
]);
let sharedFactStore = null;
let sharedFactRecorder = null;
let sharedExecutionLedger = null;
let sharedExecutionController = null;
let sharedObservationCollector = null;
let factStoreCloseInstalled = false;
let internalActionSequence = 0;
const recordedResultFacts = new WeakSet();
const PAGE_SUMMARY_FAST_DEADLINE_MS = 900;
const PAGE_SUMMARY_FAST_MAX_DEADLINE_MS = 1_000;
const PAGE_SUMMARY_CAPTURE_TTL_MS = 2 * 60 * 1000;
const PAGE_SUMMARY_BACKGROUND_IDLE_MS = 120;
const PAGE_SUMMARY_MAX_ACTIVE_CAPTURE_BATCHES_PER_TARGET = 2;
const pageSummaryCaptures = new Map();
const pageSummaryCaptureStartsByScope = new Map();
const pageSummaryActiveCaptureBatchesByTarget = new Map();

let buffer = Buffer.alloc(0);
let responseFormat = null;
const activeMessages = new Set();
let stdinEnded = false;
let shutdownPromise = null;
let signalHandlersInstalled = false;
let signalShutdownStarted = false;
const serverShutdownController = new AbortController();

function startServer() {
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainMessages();
  });

  process.stdin.on('error', () => {});
  process.stdin.on('end', () => {
    stdinEnded = true;
    maybeShutdownAfterMessages();
  });
  installSignalHandlers();
}

function drainMessages() {
  while (true) {
    const parsed = readNextMessage(buffer);
    if (!parsed) {
      return;
    }
    buffer = parsed.remaining;
    setResponseFormat(parsed.format);
    const active = handleMessage(parsed.body).catch((error) => {
      writeLog(`unhandled message error: ${error.stack || error}`);
    }).finally(() => {
      activeMessages.delete(active);
      maybeShutdownAfterMessages();
    });
    activeMessages.add(active);
  }
}

function maybeShutdownAfterMessages() {
  if (!stdinEnded || activeMessages.size > 0) return;
  void shutdownSharedResources();
}

function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => beginSignalShutdown(signal));
  }
}

function beginSignalShutdown(signal) {
  if (signalShutdownStarted) {
    process.exit(0);
    return;
  }
  signalShutdownStarted = true;
  stdinEnded = true;
  process.stdin.pause();
  serverShutdownController.abort(new Error(`mcp_server_${String(signal || 'signal').toLowerCase()}`));

  let deadlineTimer = null;
  const deadline = new Promise((resolve) => {
    deadlineTimer = setTimeout(resolve, MCP_SHUTDOWN_GRACE_MS);
  });
  const graceful = Promise.allSettled([
    ...activeMessages,
    shutdownSharedResources(),
  ]);
  void Promise.race([graceful, deadline]).finally(() => {
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    process.exit(0);
  });
}

function boundedShutdownGraceMs(value) {
  const requested = Number(value);
  // UiAutomator2 teardown has to outlive the bounded remote session delete,
  // instrumentation force-stop, and ADB-forward cleanup. One second can exit
  // the MCP process midway and orphan the remote runtime or its forward.
  if (!Number.isFinite(requested) || requested <= 0) return 3_000;
  return Math.max(50, Math.min(Math.floor(requested), 5_000));
}

async function shutdownSharedResources() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    abortPageSummaryCaptures('mcp_server_shutdown');
    sharedExecutionController?.close('mcp_server_shutdown');
    sharedExecutionController = null;
    try {
      await sharedObservationCollector?.stop();
    } catch (_) {
      // Shutdown must continue so the cache and process are not left open.
    }
    sharedObservationCollector = null;
    try {
      // Leave the no-icon device helper running. Force-stopping it during
      // host shutdown can wedge OPPO adbd and block every later shell.
      await closeAllAndroidUia2Providers({ stopInstrumentation: false });
    } catch (_) {
      // Drop host session/forward handles without blocking remaining close.
    }
    try {
      sharedFactStore?.close();
    } catch (_) {
      // Best-effort close during EOF/signal teardown.
    }
    sharedFactStore = null;
    sharedFactRecorder = null;
    sharedExecutionLedger = null;
    await closeBridgeForwards();
  })();
  return shutdownPromise;
}

function readNextMessage(source) {
  const text = source.toString('utf8');
  if (/^Content-Length:/i.test(text)) {
    return readContentLengthMessage(source);
  }
  return readLineJsonMessage(source);
}

function readContentLengthMessage(source) {
  const delimiter = findHeaderDelimiter(source);
  const headerEnd = delimiter.index;
  if (headerEnd < 0) {
    return null;
  }
  const header = source.subarray(0, headerEnd).toString('utf8');
  const match = /^Content-Length:\s*(\d+)$/im.exec(header);
  if (!match) {
    return {
      body: source.subarray(headerEnd + delimiter.length).toString('utf8'),
      format: 'frame',
      remaining: Buffer.alloc(0),
    };
  }
  const contentLength = Number(match[1]);
  const messageStart = headerEnd + delimiter.length;
  const messageEnd = messageStart + contentLength;
  if (source.length < messageEnd) {
    return null;
  }
  return {
    body: source.subarray(messageStart, messageEnd).toString('utf8'),
    format: 'frame',
    remaining: source.subarray(messageEnd),
  };
}

function readLineJsonMessage(source) {
  const lfIndex = source.indexOf('\n');
  if (lfIndex < 0) {
    return null;
  }
  const lineEnd = lfIndex > 0 && source[lfIndex - 1] === 13 ? lfIndex - 1 : lfIndex;
  const body = source.subarray(0, lineEnd).toString('utf8');
  return {
    body,
    format: 'line',
    remaining: source.subarray(lfIndex + 1),
  };
}

function setResponseFormat(format) {
  if (!responseFormat) {
    responseFormat = format;
  }
}

function findHeaderDelimiter(source) {
  const crlfIndex = source.indexOf('\r\n\r\n');
  const lfIndex = source.indexOf('\n\n');
  if (crlfIndex < 0) {
    return { index: lfIndex, length: 2 };
  }
  if (lfIndex < 0 || crlfIndex < lfIndex) {
    return { index: crlfIndex, length: 4 };
  }
  return { index: lfIndex, length: 2 };
}

async function handleMessage(body) {
  let message;
  try {
    message = JSON.parse(body);
  } catch (error) {
    sendError(null, -32700, `Parse error: ${error.message}`);
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
    return;
  }

  try {
    if (message.method === 'initialize') {
      sendResult(message.id, {
        protocolVersion: negotiateProtocolVersion(message.params?.protocolVersion),
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'ai-app-bridge',
          title: 'AI App Bridge',
          version: packageInfo.version,
        },
        instructions: serverInstructions,
      });
      return;
    }

    if (message.method === 'ping') {
      sendResult(message.id, {});
      return;
    }

    if (message.method === 'tools/list') {
      sendResult(message.id, { tools: toolDefinitions() });
      return;
    }

    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments || {};
      const result = await callTool(name, args);
      sendResult(message.id, result);
      return;
    }

    sendError(message.id, -32601, `Method not found: ${message.method}`);
  } catch (error) {
    sendError(message.id, -32000, error.message || String(error));
  }
}

function negotiateProtocolVersion(requestedVersion) {
  if (supportedProtocolVersions.includes(requestedVersion)) {
    return requestedVersion;
  }
  return defaultProtocolVersion;
}

function toolDefinitions() {
  return compactToolDefinitions();
}

function compactToolDefinitions() {
  return [
    bridgeTool('capabilities', `List AI App Bridge capability domains and commands across Android, iOS, Flutter, WebView/H5/CDP, and Web Bridge targets. ${commandDomainsText}`, {
      domain: { type: 'string', description: 'Optional domain filter: core, app, action, flutter, webview, ios, web, diagnostics, or advanced.' },
      command: { type: 'string', description: 'Optional command name for detailed arguments, such as install-apk, launch-app, tree, input-text, webview-network, ios-setup, ios-tap, web-session-start, or web-command.' },
      includeOptions: { type: 'boolean', description: 'Include per-command argument names. Defaults to false to keep output compact.' },
    }),
    bridgeTool('run', 'Run an AI App Bridge command from capabilities. Pass packageName/port for Android app commands, bundleId/deviceId for iOS app commands, and sessionId/targetId for Web Bridge commands.', {
      command: { type: 'string', description: 'Canonical hyphenated command name from capabilities, such as status, install-apk, launch-app, input-text, webview-network, ios-doctor, ios-setup, ios-status, ios-tap, web-session-start, web-status, or web-command.' },
      packageName: { type: 'string', description: 'Target Android package for app-specific commands. Strongly recommended.' },
      serial: { type: 'string', description: 'ADB serial when multiple devices are connected.' },
      port: { type: 'number', description: 'Explicit bridge port when packageName discovery is not available.' },
      bundleId: { type: 'string', description: 'Target iOS app bundle identifier for ios-* commands.' },
      deviceId: { type: 'string', description: 'iOS devicectl identifier, UDID, serial number, or device name.' },
      sessionId: { type: 'string', description: 'Target Web Bridge SDK session id for web-* commands.' },
      targetId: { type: 'string', description: 'Optional Web Bridge target id for multi-target pages.' },
      iosHost: { type: 'string', description: 'iOS runtime host or CoreDevice tunnel IP.' },
      iosPort: { type: 'number', description: 'iOS runtime port when auto-discovery is unavailable.' },
      runtimeUrl: { type: 'string', description: 'Explicit iOS runtime base URL.' },
      wdaUrl: { type: 'string', description: 'WebDriverAgent base URL for iOS full-control commands.' },
      wdaSessionId: { type: 'string', description: 'Existing WebDriverAgent session id to reuse.' },
      wdaBundleId: { type: 'string', description: 'Unique WebDriverAgentRunner bundle id for signing.' },
      accessibilityId: { type: 'string', description: 'iOS accessibility identifier for element input.' },
      elementId: { type: 'string', description: 'Existing WDA element id for element input.' },
      requestId: { type: 'string', description: 'Optional idempotency key. Reusing it for the same target reuses the original result for a bounded time.' },
      captureMode: { type: 'string', enum: ['fast', 'full', 'decision', 'audit'], description: 'Page-summary capture depth. fast/decision returns ready semantic facts while slow channels continue; full/audit waits synchronously.' },
      strictCoherence: { type: 'boolean', description: 'Require page-summary full synchronous evidence. Equivalent to captureMode=full.' },
      maxCoreElements: { type: 'number', description: 'Maximum core interactive elements returned by page-summary.' },
      maxContentBlocks: { type: 'number', description: 'Maximum content blocks returned by page-summary.' },
      maxTextCharacters: { type: 'number', description: 'Maximum total text characters returned by page-summary.' },
      maxTextBlockCharacters: { type: 'number', description: 'Maximum characters returned in one page-summary text block.' },
      operationId: { type: 'string', description: 'Stable id for an observable Intent or Script operation.' },
      executionMode: { type: 'string', enum: ['managed', 'autonomous'], description: 'Observable operation mode for Intent or Script.' },
      operation: { type: 'string', enum: ['status', 'decide', 'pause', 'resume', 'cancel'], description: 'Execution control operation.' },
      afterSequence: { type: 'number', description: 'Return compact execution events after this sequence; pass the prior status eventCursor for incremental polling.' },
      decisionId: { type: 'string', description: 'Pending execution decision id.' },
      choiceId: { type: 'string', description: 'Selected choice for an execution decision.' },
      decision: { type: 'string', enum: ['choose', 'wait', 'cancel'], description: 'Decision control action when choiceId alone is not sufficient.' },
      reason: { type: 'string', description: 'Human-readable reason for a decision, pause, resume, or cancel action.' },
      payload: { type: 'object', description: 'Structured decision payload.', additionalProperties: true },
      resumeToken: { type: 'string', description: 'Single-use token returned for an interrupted operation that can be resumed.' },
      continuation: { type: 'object', description: 'Explicit Script plan or Intent input resubmitted for restart recovery.', additionalProperties: true },
      name: { type: 'string', description: 'Registered Intent name when command is intent.' },
      intent: { type: 'string', description: 'Alias for the registered Intent name.' },
      input: { type: 'object', description: 'Registered Intent input.', additionalProperties: true },
      feedback: { type: 'string', enum: ['auto', 'full'], description: 'Execution feedback depth: auto returns immediate mechanical feedback; full also waits for correlated UI evidence.' },
      verification: { type: 'string', enum: ['effect', 'dispatch'], description: 'Verdict depth. Ordinary commands default to effect; Script defaults to dispatch and expresses postconditions as explicit steps.' },
      observer: { type: 'string', enum: ['auto', 'off', 'on'], description: 'Background observation mode. auto is the default and does not retain a persistent observer; on explicitly enables persistent observation; off suppresses it.' },
      observerChannels: { type: 'array', items: { type: 'string' }, description: 'Persistent channels: status, logs, network, state, events, and device-log (device scope still requires explicit opt-in).' },
      history: { type: 'boolean', description: 'Read persisted facts through this existing evidence command instead of polling the live target.' },
      persisted: { type: 'boolean', description: 'Read the target app device-local mmap history. This is distinct from history=true, which reads the Host FactStore.' },
      includeActions: { type: 'boolean', description: 'For persisted events history, also return correlated execution records.' },
      factCursor: { type: 'string', description: 'Opaque cursor returned by a prior persisted history read.' },
      throughCursor: { type: 'string', description: 'Opaque upper-bound cursor that freezes a persisted fact query at one observation snapshot.' },
      waitMs: { type: 'number', description: 'For incremental Host FactStore reads, wait up to this many milliseconds for a new matching fact.' },
      factId: { type: 'string', description: 'Retrieve one exact host-persisted tree, screenshot, log, network, state, or event fact by the id returned in live feedback.' },
      runtimeEpoch: { type: 'string', description: 'Filter device-local persisted facts to one app runtime.' },
      actionId: { type: 'string', description: 'Filter device-local persisted facts to one correlated action.' },
      fromObservedAtMs: { type: 'number', description: 'Lower observation-time bound for device-local persisted facts.' },
      toObservedAtMs: { type: 'number', description: 'Upper observation-time bound for device-local persisted facts.' },
      deviceLogScope: { type: 'string', enum: ['device'], description: 'Explicitly opt in to bounded device-wide Android logcat collection. App logs remain collected from the in-app bridge by default.' },
      deviceLogBuffers: { type: 'array', items: { type: 'string' }, description: 'Device logcat buffers. main/system/crash are defaults; radio/security/kernel require explicit names.' },
      adb: { type: 'string', description: 'ADB executable path or command.' },
      arguments: {
        type: 'object',
        description: 'Command-specific arguments from capabilities. Example: {"apkPath":"app-debug.apk","allowDowngrade":true}.',
        additionalProperties: true,
      },
    }, ['command']),
  ];
}

function bridgeTool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: baseSchema(properties, required),
  };
}

function baseSchema(extraProperties = {}, extraRequired = []) {
  return {
    type: 'object',
    properties: {
      serial: { type: 'string', description: 'ADB serial. Optional when one device is connected.' },
      adb: { type: 'string', description: 'ADB executable path or command.' },
      port: { type: 'number', description: 'Raw bridge port override. Defaults to 18080; agents should prefer packageName when targeting a known app.' },
      packageName: { type: 'string', description: 'Target Android package name. Use this when default 18080 is unreachable or multiple bridge-enabled apps are installed; the provider discovers the app bridge port from package-private state.' },
      initialRoute: { type: 'string', description: 'Flutter initial route for launch_flutter.' },
      outFile: { type: 'string', description: 'Screenshot output path for screenshot.' },
      artifactDir: { type: 'string', description: 'Directory for generated default artifacts such as screenshots.' },
      sinceId: { type: 'number', description: 'Capture query lower bound by record id.' },
      sinceMs: { type: 'number', description: 'Capture query lower bound by timestamp milliseconds.' },
      limit: { type: 'number', description: 'Maximum capture records to return.' },
      requestId: { type: 'string', description: 'Optional bounded idempotency key for this target operation.' },
      feedback: { type: 'string', enum: ['auto', 'full'], description: 'Execution feedback depth: auto returns immediate mechanical feedback; full also waits for correlated UI evidence.' },
      verification: { type: 'string', enum: ['effect', 'dispatch'], description: 'Verdict depth. effect is the default; dispatch ignores inconclusive effect evidence.' },
      observer: { type: 'string', enum: ['auto', 'off', 'on'], description: 'Background observation mode. Only explicit on retains a persistent observer; auto and off do not.' },
      observerChannels: { type: 'array', items: { type: 'string' }, description: 'Persistent observation channels: status, logs, network, state, events, and device-log.' },
      history: { type: 'boolean', description: 'Read host-persisted facts instead of the live target for evidence commands.' },
      persisted: { type: 'boolean', description: 'Read device-local mmap facts instead of the live ring buffer. history=true continues to mean the Host FactStore.' },
      includeActions: { type: 'boolean', description: 'For persisted events history, also return correlated execution records.' },
      factCursor: { type: 'string', description: 'Opaque persisted-fact cursor from the previous page.' },
      throughCursor: { type: 'string', description: 'Opaque upper-bound cursor for a stable persisted-fact snapshot.' },
      factId: { type: 'string', description: 'Exact host FactStore evidence id returned by live feedback.' },
      captureId: { type: 'string', description: 'Page capture handle returned by a fast page-summary.' },
      fastCaptureDeadlineMs: { type: 'number', description: 'Fast page-summary foreground return budget. Clamped to 100-1000ms.' },
      runtimeEpoch: { type: 'string', description: 'Filter device-local persisted facts to one app runtime.' },
      actionId: { type: 'string', description: 'Filter device-local persisted facts to one correlated action.' },
      fromObservedAtMs: { type: 'number', description: 'Lower observation-time bound for device-local persisted facts.' },
      toObservedAtMs: { type: 'number', description: 'Upper observation-time bound for device-local persisted facts.' },
      deviceLogScope: { type: 'string', enum: ['device'], description: 'Explicitly opt in to bounded device-wide Android logcat collection. App logs remain collected from the in-app bridge by default.' },
      deviceLogBuffers: { type: 'array', items: { type: 'string' }, description: 'Device logcat buffers. main/system/crash are defaults; radio/security/kernel require explicit names.' },
      ...extraProperties,
    },
    required: extraRequired,
    additionalProperties: false,
  };
}

const commandDefinitions = [
  { command: 'status', domain: 'core', summary: 'Read bridge status, app/device metadata, capture counts, and Flutter summary.', targetApp: true, options: ['packageName', 'port', 'serial', 'full'] },
  { command: 'tree', domain: 'core', summary: 'Read the complete original Android View tree from the in-app bridge.', targetApp: true, options: ['packageName', 'port', 'serial'] },
  { command: 'uia-tree', domain: 'core', summary: 'Read the complete original UIAutomator XML for the current foreground window.', options: ['serial'] },
  { command: 'page-summary', domain: 'core', summary: 'Return a bounded semantic page summary. captureMode=fast (default) returns within a bounded deadline while slower raw evidence finishes in the background; full/audit waits for strict synchronous evidence.', options: ['serial', 'packageName', 'artifactDir', 'captureMode', 'strictCoherence', 'fastCaptureDeadlineMs', 'maxCoreElements', 'maxContentBlocks', 'maxTextCharacters', 'maxTextBlockCharacters'] },
  { command: 'capture-status', domain: 'core', summary: 'Read or briefly wait for background evidence channels from a fast page-summary capture.', options: ['captureId', 'waitMs'] },
  { command: 'screenshot', domain: 'core', summary: 'Capture a screenshot, with foreground package verification when packageName is supplied.', options: ['serial', 'packageName', 'outFile', 'artifactDir'] },
  { command: 'logs', domain: 'core', summary: 'Read in-app log records from the bridge.', targetApp: true, options: ['packageName', 'port', 'serial', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'network', domain: 'core', summary: 'Read in-app network records from the bridge.', targetApp: true, options: ['packageName', 'port', 'serial', 'compact', 'urlFilter', 'method', 'statusCode', 'noBodies', 'bodyMaxBytes', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'state', domain: 'core', summary: 'Read in-app state records from the bridge.', targetApp: true, options: ['packageName', 'port', 'serial', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'events', domain: 'core', summary: 'Read in-app event records from the bridge.', targetApp: true, options: ['packageName', 'port', 'serial', 'sinceId', 'sinceMs', 'limit', 'includeActions'] },
  { command: 'logcat', domain: 'diagnostics', summary: 'Read Android logcat with optional app pid, tag, level, and grep filters.', options: ['serial', 'packageName', 'pid', 'appPid', 'tag', 'level', 'grep', 'lines', 'since', 'follow', 'durationSec', 'clear'] },
  { command: 'install-apk', domain: 'app', summary: 'Start the built-in observable android.install_apk Intent. Handles OEM installer scans, persists evidence, and supports live decisions in every mode.', options: ['serial', 'packageName', 'apkPath', 'allowDowngrade', 'streaming', 'installTimeoutMs', 'installerTimeoutMs', 'decisionTimeoutMs', 'decisionHardTimeoutMs', 'intervalMs', 'decisionPolicy', 'executionMode', 'operationId', 'captureDecisionScreenshot'] },
  { command: 'clear-app-data', domain: 'app', summary: 'Clear target app local data through the bridge runtime.', targetApp: true, options: ['serial', 'packageName'] },
  { command: 'freeze-app', domain: 'app', summary: 'Optionally stop target app processes with SIGSTOP when dynamic UI needs stable evidence.', targetApp: true, options: ['serial', 'packageName', 'pid'] },
  { command: 'thaw-app', domain: 'app', summary: 'Resume target app processes with SIGCONT before reads, waits, captures, actions, or final handoff.', targetApp: true, options: ['serial', 'packageName', 'pid'] },
  { command: 'launch-app', domain: 'app', summary: 'Launch the target package LAUNCHER Activity and report launcher candidates.', targetApp: true, options: ['serial', 'packageName', 'activity', 'component', 'action', 'category', 'data', 'extra'] },
  { command: 'launch-activity', domain: 'app', summary: 'Launch an explicit Android Activity component with optional string extras.', targetApp: true, options: ['serial', 'packageName', 'activity', 'component', 'action', 'category', 'data', 'extra'] },
  { command: 'launch-native-test', domain: 'app', summary: 'Launch the debug native bridge test Activity.', targetApp: true, options: ['serial', 'packageName'] },
  { command: 'launch-flutter', domain: 'app', summary: 'Launch the Flutter Activity, optionally with an initial route.', targetApp: true, options: ['serial', 'packageName', 'initialRoute'] },
  { command: 'permission-state', domain: 'app', summary: 'Read Android runtime permission state.', targetApp: true, options: ['serial', 'packageName', 'permission'] },
  { command: 'permission-grant', domain: 'app', summary: 'Grant an Android runtime permission.', targetApp: true, options: ['serial', 'packageName', 'permission'] },
  { command: 'permission-revoke', domain: 'app', summary: 'Revoke an Android runtime permission.', targetApp: true, options: ['serial', 'packageName', 'permission'] },
  { command: 'permission-dialog', domain: 'app', summary: 'Tap a visible Android permission dialog allow button.', options: ['serial', 'targetText', 'buttonText', 'resourceId', 'attempts', 'intervalMs', 'exact'] },
  { command: 'appops-set', domain: 'app', summary: 'Set an Android app-op mode.', targetApp: true, options: ['serial', 'packageName', 'op', 'mode'] },
  { command: 'tap', domain: 'action', summary: 'Tap device coordinates through ADB.', options: ['serial', 'tapX', 'tapY'] },
  { command: 'tap-text', domain: 'action', summary: 'Tap a visible Android View node by text/contentDescription through the bridge tree.', targetApp: true, options: ['serial', 'packageName', 'targetText', 'noAutoHideKeyboard'] },
  { command: 'tap-uia-text', domain: 'action', summary: 'Tap a UIAutomator node by text without relying on the in-app tree.', options: ['serial', 'targetText', 'exact'] },
  { command: 'wait-text', domain: 'action', summary: 'Wait until text appears in bridge status/tree or UIAutomator output.', targetApp: true, options: ['serial', 'packageName', 'targetText', 'timeoutSec', 'requireText', 'absentText', 'requireActivity'] },
  { command: 'input-text', domain: 'action', summary: 'Set native Android text through the in-app bridge; use this for Chinese/Unicode.', targetApp: true, options: ['serial', 'packageName', 'text', 'tapX', 'tapY', 'hideKeyboard'] },
  { command: 'keyboard-state', domain: 'action', summary: 'Read Android soft keyboard visibility.', options: ['serial'] },
  { command: 'hide-keyboard', domain: 'action', summary: 'Hide the Android soft keyboard.', options: ['serial', 'force', 'intervalMs'] },
  { command: 'swipe', domain: 'action', summary: 'Swipe device coordinates through ADB.', options: ['serial', 'startX', 'startY', 'endX', 'endY', 'durationMs'] },
  { command: 'keyevent', domain: 'action', summary: 'Send an Android keyevent through ADB.', options: ['serial', 'keyCode'] },
  { command: 'flutter-tree', domain: 'flutter', summary: 'Read the latest Flutter layout snapshot.', targetApp: true, options: ['serial', 'packageName', 'port'] },
  { command: 'flutter-nodes', domain: 'flutter', summary: 'Read Flutter operable nodes.', targetApp: true, options: ['serial', 'packageName', 'port'] },
  { command: 'flutter-action', domain: 'flutter', summary: 'Dispatch a raw Flutter action payload.', targetApp: true, options: ['serial', 'packageName', 'payload'] },
  { command: 'tap-flutter-text', domain: 'flutter', summary: 'Tap a Flutter node by exact visible text; when text identifies more than one target, pass coreElements.key from a current page-summary element whose semanticHint is flutter_operable.', targetApp: true, options: ['serial', 'packageName', 'targetText', 'elementKey', 'occurrence'] },
  { command: 'input-flutter-text', domain: 'flutter', summary: 'Set Flutter TextField text through the Flutter action bridge.', targetApp: true, options: ['serial', 'packageName', 'text', 'tapX', 'tapY', 'hideKeyboard'] },
  { command: 'scroll-flutter', domain: 'flutter', summary: 'Scroll Flutter content by delta or until text is visible.', targetApp: true, options: ['serial', 'packageName', 'targetText', 'delta', 'maxSwipes'] },
  { command: 'h5-dom', domain: 'webview', summary: 'Read native Android WebView DOM.', targetApp: true, options: ['serial', 'packageName', 'port'] },
  { command: 'h5-eval', domain: 'webview', summary: 'Execute JavaScript in the current native Android WebView.', targetApp: true, options: ['serial', 'packageName', 'script'] },
  { command: 'h5-click', domain: 'webview', summary: 'Click a native WebView element by selector or text.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'exact'] },
  { command: 'h5-input', domain: 'webview', summary: 'Set text in a native WebView input.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'value', 'exact'] },
  { command: 'h5-wait', domain: 'webview', summary: 'Wait for native WebView text or selector.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'timeoutSec', 'intervalMs'] },
  { command: 'h5-scroll', domain: 'webview', summary: 'Scroll native WebView content or a DOM element into view.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'deltaX', 'deltaY'] },
  { command: 'flutter-h5-dom', domain: 'webview', summary: 'Read DOM through a Flutter H5 adapter.', targetApp: true, options: ['serial', 'packageName', 'port'] },
  { command: 'flutter-h5-eval', domain: 'webview', summary: 'Execute JavaScript through a Flutter H5 adapter.', targetApp: true, options: ['serial', 'packageName', 'script'] },
  { command: 'flutter-h5-click', domain: 'webview', summary: 'Click a Flutter H5 DOM element.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'exact'] },
  { command: 'flutter-h5-input', domain: 'webview', summary: 'Set text in a Flutter H5 input.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'value', 'exact'] },
  { command: 'flutter-h5-wait', domain: 'webview', summary: 'Wait for Flutter H5 text or selector.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'timeoutSec', 'intervalMs'] },
  { command: 'flutter-h5-scroll', domain: 'webview', summary: 'Scroll Flutter H5 content or a DOM element into view.', targetApp: true, options: ['serial', 'packageName', 'selector', 'targetText', 'deltaX', 'deltaY'] },
  { command: 'webview-pages', domain: 'webview', summary: 'List attachable Android WebView DevTools/CDP pages.', targetApp: true, options: ['serial', 'packageName', 'webviewPort', 'socketName', 'targetId', 'pageUrlFilter', 'keepForward'] },
  { command: 'webview-network', domain: 'webview', summary: 'Capture WebView Network events through CDP.', targetApp: true, options: ['serial', 'packageName', 'webviewPort', 'socketName', 'targetId', 'pageUrlFilter', 'urlFilter', 'durationMs', 'script', 'includeResponseBody', 'bodyMaxBytes', 'maxEvents'] },
  { command: 'webview-console', domain: 'webview', summary: 'Capture WebView console/log events through CDP.', targetApp: true, options: ['serial', 'packageName', 'webviewPort', 'socketName', 'targetId', 'pageUrlFilter', 'durationMs', 'script', 'maxEvents'] },
  { command: 'ios-doctor', domain: 'ios', summary: 'Check Xcode, connected iPhone, AiAppBridgeIOS runtime, and WebDriverAgent readiness.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'wdaUrl'] },
  { command: 'ios-setup', domain: 'ios', summary: 'Verify full-control iOS setup; can install/launch the app and start WDA when signing inputs are supplied.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'appPath', 'iosHost', 'iosPort', 'runtimeUrl', 'wdaUrl', 'wdaProjectPath', 'wdaBundleId', 'teamId', 'startWda'] },
  { command: 'ios-devices', domain: 'ios', summary: 'List iOS devices known to xcrun devicectl.', targetKind: 'ios-device', options: ['deviceId'] },
  { command: 'ios-install-app', domain: 'ios', summary: 'Install an iOS .app bundle through devicectl.', targetKind: 'ios-app', options: ['deviceId', 'appPath'] },
  { command: 'ios-launch-app', domain: 'ios', summary: 'Launch an iOS app by bundle identifier through devicectl.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'terminateExisting'] },
  { command: 'ios-clear-app-data', domain: 'ios', summary: 'Clear iOS runtime captures and segmented mmap facts without touching unrelated app data.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'runtimeEpoch'] },
  { command: 'ios-status', domain: 'ios', summary: 'Read AiAppBridgeIOS runtime status.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl'] },
  { command: 'ios-tree', domain: 'ios', summary: 'Read UIKit tree from the AiAppBridgeIOS runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl'] },
  { command: 'ios-logs', domain: 'ios', summary: 'Read in-app iOS log records.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'ios-network', domain: 'ios', summary: 'Read in-app iOS network records.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'ios-state', domain: 'ios', summary: 'Read in-app iOS state records.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'ios-events', domain: 'ios', summary: 'Read in-app iOS event records.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'sinceId', 'sinceMs', 'limit', 'includeActions'] },
  { command: 'ios-h5-dom', domain: 'ios', summary: 'Read WKWebView DOM from the AiAppBridgeIOS runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl'] },
  { command: 'ios-h5-eval', domain: 'ios', summary: 'Execute JavaScript in WKWebView through the AiAppBridgeIOS runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'script'] },
  { command: 'ios-flutter-tree', domain: 'ios', summary: 'Read Flutter iOS layout snapshot from the runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl'] },
  { command: 'ios-flutter-nodes', domain: 'ios', summary: 'Read Flutter iOS operable nodes from the runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl'] },
  { command: 'ios-flutter-action', domain: 'ios', summary: 'Dispatch a Flutter iOS action through the runtime.', targetKind: 'ios-app', options: ['deviceId', 'bundleId', 'iosHost', 'iosPort', 'runtimeUrl', 'payload'] },
  { command: 'ios-screenshot', domain: 'ios', summary: 'Capture an iOS device screenshot through devicectl.', targetKind: 'ios-device', options: ['deviceId', 'outFile', 'artifactDir', 'displayUniqueId'] },
  { command: 'ios-wda-status', domain: 'ios', summary: 'Check WebDriverAgent status.', targetKind: 'ios-device', options: ['wdaUrl'] },
  { command: 'ios-uia-tree', domain: 'ios', summary: 'Read the XCUITest/WebDriverAgent UI tree.', targetKind: 'ios-device', options: ['bundleId', 'wdaUrl', 'wdaSessionId'] },
  { command: 'ios-tap', domain: 'ios', summary: 'Tap iOS device coordinates through WebDriverAgent.', targetKind: 'ios-device', options: ['bundleId', 'wdaUrl', 'wdaSessionId', 'tapX', 'tapY'] },
  { command: 'ios-input', domain: 'ios', summary: 'Type text through WebDriverAgent, optionally tapping coordinates first.', targetKind: 'ios-device', options: ['bundleId', 'wdaUrl', 'wdaSessionId', 'text', 'tapX', 'tapY', 'accessibilityId', 'elementId', 'clearFirst'] },
  { command: 'ios-swipe', domain: 'ios', summary: 'Swipe through WebDriverAgent.', targetKind: 'ios-device', options: ['bundleId', 'wdaUrl', 'wdaSessionId', 'startX', 'startY', 'endX', 'endY', 'durationMs'] },
  { command: 'web-provider-status', domain: 'web', summary: 'Read desktop Web Bridge provider status.', options: [] },
  { command: 'web-session-start', domain: 'web', summary: 'Start the desktop Web Bridge WebSocket session server.', options: ['host', 'webPort', 'path', 'token'] },
  { command: 'web-connect-info', domain: 'web', summary: 'Read the Web Bridge endpoint and token for SDK clients.', options: [] },
  { command: 'web-sessions', domain: 'web', summary: 'List connected Web Bridge SDK sessions.', options: [] },
  { command: 'web-status', domain: 'web', summary: 'Read status and capture counts for a Web Bridge session.', targetKind: 'web-target', options: ['sessionId'] },
  { command: 'web-dom', domain: 'web', summary: 'Read or refresh a Web Bridge DOM snapshot.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'selector', 'refresh', 'timeoutMs'] },
  { command: 'web-logs', domain: 'web', summary: 'Read Web Bridge log records.', targetKind: 'web-target', options: ['sessionId', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'web-network', domain: 'web', summary: 'Read Web Bridge network records.', targetKind: 'web-target', options: ['sessionId', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'web-state', domain: 'web', summary: 'Read Web Bridge state records.', targetKind: 'web-target', options: ['sessionId', 'sinceId', 'sinceMs', 'limit'] },
  { command: 'web-events', domain: 'web', summary: 'Read Web Bridge event records.', targetKind: 'web-target', options: ['sessionId', 'sinceId', 'sinceMs', 'limit', 'includeActions'] },
  { command: 'web-command', domain: 'web', summary: 'Run a whitelisted command in a connected Web Bridge SDK session.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'name', 'arguments', 'timeoutMs'] },
  { command: 'web-click', domain: 'web', summary: 'Click a DOM element through the Web Bridge SDK command path.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'selector', 'targetText', 'timeoutMs'] },
  { command: 'web-input', domain: 'web', summary: 'Set text in a DOM input through the Web Bridge SDK command path.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'selector', 'value', 'timeoutMs'] },
  { command: 'web-wait', domain: 'web', summary: 'Wait for text or selector through the Web Bridge SDK command path.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'selector', 'targetText', 'timeoutMs'] },
  { command: 'web-scroll', domain: 'web', summary: 'Scroll a Web Bridge DOM target.', targetKind: 'web-target', options: ['sessionId', 'targetId', 'selector', 'deltaX', 'deltaY', 'timeoutMs'] },
  { command: 'forward', domain: 'advanced', summary: 'Create the ADB port forward for the bridge.', targetApp: true, options: ['serial', 'packageName', 'port'] },
  { command: 'remove-forward', domain: 'advanced', summary: 'Remove the ADB port forward for the bridge.', options: ['serial', 'port'] },
  { command: 'batch', domain: 'advanced', summary: 'Start an observable Script operation with bounded conditions, retries, optional probes, decision points, and a soft deadline; every mode reports and persists each step.', options: ['version', 'defaults', 'steps', 'stopOnError', 'verification', 'includeRaw', 'maxRawChars', 'maxDurationMs', 'executionMode', 'operationId'] },
  { command: 'intent', domain: 'advanced', summary: 'Start a registered observable Intent. android.ui_task runs the generic Agent-decided UI loop; every Intent supports progress, evidence, cancellation, and live intervention.', options: ['name', 'input', 'executionMode', 'operationId'] },
  { command: 'execution', domain: 'advanced', summary: 'Read compact progress or decide, pause, resume, or cancel any Intent or Script execution without entering the target action queue. Reuse eventCursor as afterSequence for incremental polling.', options: ['operation', 'operationId', 'afterSequence', 'waitMs', 'limit', 'decisionId', 'choiceId', 'decision', 'reason', 'payload', 'resumeToken', 'continuation'] },
];

const commandByName = new Map(commandDefinitions.map((definition) => [definition.command, definition]));

async function callTool(name, args) {
  if (name === 'capabilities') {
    return toolJson(capabilityPayload(args));
  }
  if (name === 'run') {
    return runGeneric(args);
  }
  return toolJson({
    ok: false,
    error: 'unknown_tool',
    tool: String(name || ''),
    message: 'Use capabilities to discover a command, then call run.',
  }, true);
}

function capabilityPayload(args = {}) {
  const includeOptions = Boolean(args.includeOptions);
  const requestedCommand = args.command ? normalizeCommandName(args.command) : '';
  if (requestedCommand) {
    const definition = commandByName.get(requestedCommand);
    return {
      ok: Boolean(definition),
      command: requestedCommand,
      ...(definition ? shapeCommandDefinition(definition, true) : { error: 'unknown_command' }),
    };
  }

  const requestedDomain = args.domain ? String(args.domain) : '';
  const domains = {};
  for (const definition of commandDefinitions) {
    if (requestedDomain && definition.domain !== requestedDomain) continue;
    if (!domains[definition.domain]) domains[definition.domain] = [];
    domains[definition.domain].push(shapeCommandDefinition(definition, includeOptions));
  }
  return {
    ok: true,
    surface: 'canonical',
    supportedTargets,
    commandDomains,
    usage: `${supportedTargetsText} ${discoveryText} Use run with one of these command names. Prefer packageName for Android app commands, bundleId/deviceId for iOS, and sessionId/targetId for Web Bridge sessions.`,
    domains,
  };
}

function shapeCommandDefinition(definition, includeOptions) {
  const options = [...(definition.options || [])];
  if (historyDescriptor(definition.command)) {
    if (!options.includes('history')) options.push('history');
    if (!options.includes('factCursor')) options.push('factCursor');
    if (!options.includes('factId')) options.push('factId');
    if (!options.includes('waitMs')) options.push('waitMs');
  }
  return {
    command: definition.command,
    summary: definition.summary,
    targetApp: Boolean(definition.targetApp),
    targetKind: definition.targetKind || (definition.targetApp ? 'android-app' : 'none'),
    ...(includeOptions ? { options } : {}),
  };
}

async function runGeneric(args = {}, dependencies = {}) {
  const command = normalizeCommandName(args.command);
  if (!commandByName.has(command)) {
    return toolText(`unknown command: ${args.command || ''}`, true);
  }
  const commandArgs = {
    ...(args.arguments && typeof args.arguments === 'object' ? args.arguments : {}),
  };
  for (const key of sharedRunArgKeys()) {
    if (args[key] !== undefined && commandArgs[key] === undefined) {
      commandArgs[key] = args[key];
    }
  }
  if (command === 'execution') {
    return runExecutionControl(commandArgs);
  }
  if (command === 'intent') {
    return runIntent(commandArgs);
  }
  if (command === 'batch') {
    const executionMode = normalizedExecutionMode(commandArgs.executionMode);
    if (!executionMode) {
      return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: commandArgs.executionMode }, true);
    }
    return startManagedBatch({ ...commandArgs, executionMode });
  }
  if (command === 'install-apk') {
    const executionMode = normalizedExecutionMode(commandArgs.executionMode);
    if (!executionMode) {
      return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: commandArgs.executionMode }, true);
    }
    return runIntent({
      name: 'android.install_apk',
      input: commandArgs,
      executionMode,
      operationId: commandArgs.operationId,
    });
  }
  return runBridgeChecked(command, commandArgs, dependencies);
}

function normalizeCommandName(value) {
  return String(value || '').trim();
}

function sharedRunArgKeys() {
  return [
    'adb',
    'serial',
    'port',
    'packageName',
    'artifactDir',
    'sessionId',
    'targetId',
    'webPort',
    'deviceId',
    'bundleId',
    'iosHost',
    'iosPort',
    'runtimeUrl',
    'wdaUrl',
    'wdaSessionId',
    'wdaProjectPath',
    'wdaBundleId',
    'accessibilityId',
    'elementId',
    'requestId',
    'operationId',
    'operation',
    'executionMode',
    'afterSequence',
    'decisionId',
    'choiceId',
    'decision',
    'reason',
    'payload',
    'resumeToken',
    'continuation',
    'name',
    'intent',
    'input',
    'waitMs',
    'limit',
    'feedback',
    'verification',
    'observer',
    'observerChannels',
    'history',
    'persisted',
    'includeActions',
    'factCursor',
    'throughCursor',
    'factId',
    'outFile',
    'captureId',
    'captureMode',
    'strictCoherence',
    'fastCaptureDeadlineMs',
    'maxCoreElements',
    'maxContentBlocks',
    'maxTextCharacters',
    'maxTextBlockCharacters',
    'runtimeEpoch',
    'actionId',
    'fromObservedAtMs',
    'toObservedAtMs',
    'deviceLogScope',
    'deviceLogBuffers',
    'teamId',
    'appPath',
    'xcodebuild',
    'devicectl',
  ];
}

async function runBridgeChecked(command, args = {}, dependencies = {}) {
  const rawTreeOptionError = validateRawTreeOptions(command, args);
  if (rawTreeOptionError) {
    return toolJson({
      ok: false,
      error: 'raw_tree_options_not_supported',
      message: rawTreeOptionError,
      command,
    }, true);
  }
  const feedbackMode = normalizedFeedbackMode(args.feedback);
  if (!feedbackMode) {
    return toolJson({ ok: false, error: 'invalid_feedback_mode', feedback: args.feedback }, true);
  }
  args = { ...args, feedback: feedbackMode };
  if (command === 'page-summary') {
    const requestedCaptureMode = args.captureMode;
    const captureMode = normalizedPageSummaryCaptureMode(requestedCaptureMode);
    if (!captureMode) {
      return toolJson({
        ok: false,
        error: 'invalid_page_summary_capture_mode',
        captureMode: requestedCaptureMode,
      }, true);
    }
    if (
      strictPageSummaryCoherence(args)
      && requestedCaptureMode !== undefined
      && requestedCaptureMode !== null
      && captureMode !== 'full'
    ) {
      return toolJson({
        ok: false,
        error: 'page_summary_capture_mode_conflict',
        captureMode,
        strictCoherence: true,
      }, true);
    }
    args = {
      ...args,
      captureMode: strictPageSummaryCoherence(args) ? 'full' : captureMode,
    };
  }
  const definition = commandByName.get(command);
  if (command === 'clear-app-data' && !args.packageName) {
    return toolText('clear-app-data: packageName is required in MCP mode so the command cannot clear a default package.', true);
  }
  if ((command === 'freeze-app' || command === 'thaw-app') && !args.packageName) {
    return toolText(`${command}: packageName is required in MCP mode so the command cannot signal a default package.`, true);
  }
  if (definition?.targetApp && !args.packageName && !args.port) {
    return toolText(`${command}: packageName or explicit port is required in MCP mode so the command cannot fall back to a default package.`, true);
  }
  const execution = dependencies.executionCore || executionCore;
  const rawRunner = dependencies.rawRunner || runRawCommand;
  let factRecorder = null;
  let factStoreInitializationError = null;
  try {
    if (Object.prototype.hasOwnProperty.call(dependencies, 'factRecorder')) {
      factRecorder = dependencies.factRecorder;
    } else if (typeof dependencies.factRecorderFactory === 'function') {
      factRecorder = dependencies.factRecorderFactory();
    } else if (!dependencies.rawRunner) {
      factRecorder = getSharedFactRecorder();
    }
  } catch (error) {
    factStoreInitializationError = {
      degraded: true,
      persistence: false,
      error: error.code || error.name || 'fact_store_initialization_failed',
      message: error.message || String(error),
    };
  }
  if (command === 'capture-status') {
    return toolCompactJson(await readPageSummaryCaptureStatus(args));
  }
  const historyRead = wantsFactHistory(args);
  if (historyRead) {
    if (factRecorder) {
      try {
        return toolResultForRaw(await readFactHistoryWithWait(factRecorder, command, args));
      } catch (error) {
        return toolJson({
          ok: false,
          error: error.code || 'fact_history_read_failed',
          message: error.message || String(error),
          command,
        }, true);
      }
    }
    return toolJson({
      ok: false,
      error: factStoreInitializationError ? 'fact_store_unavailable' : 'fact_store_disabled',
      command,
      ...(factStoreInitializationError ? { factStore: factStoreInitializationError } : {}),
    }, true);
  }
  const actionId = historyRead ? null : actionIdForInvocation(args);
  const tracksMutation = !historyRead && isMutationCommand(command, args);
  const persistenceWasAttempted = !dependencies.rawRunner
    || factStoreInitializationError !== null
    || factRecorder !== null;
  if (
    tracksMutation
    && persistenceWasAttempted
    && (!factRecorder || !factRecorderSupportsPersistence(factRecorder))
  ) {
    return mutationPersistenceRequiredResult({
      command,
      args,
      actionId,
      factRecorder,
      factStoreInitializationError,
    });
  }
  if (
    command === 'page-summary'
    && persistenceWasAttempted
    && (!factRecorder || !factRecorderSupportsPersistence(factRecorder))
  ) {
    return pageSummaryPersistenceRequiredResult({
      command,
      args,
      actionId,
      factRecorder,
      factStoreInitializationError,
    });
  }
  let observerSetupError = null;
  let observationCollector = null;
  let observerConfig = null;
  if (!historyRead) {
    try {
      observerConfig = observationConfiguration(args);
      // Page summaries and feedback probes already capture invocation-scoped
      // evidence. A persistent collector is an opt-in capability because it
      // keeps polling the device after the invocation has completed.
      if (observerConfig.mode === 'on') {
        observationCollector = Object.prototype.hasOwnProperty.call(dependencies, 'observationCollector')
          ? dependencies.observationCollector
          : (dependencies.rawRunner ? null : getSharedObservationCollector(factRecorder));
      } else {
        // auto observes only this invocation, but must still report an existing
        // explicit persistent observer truthfully. off uses the same non-
        // creating lookup so it can explicitly retire that target.
        observationCollector = Object.prototype.hasOwnProperty.call(dependencies, 'observationCollector')
          ? dependencies.observationCollector
          : (dependencies.rawRunner ? null : sharedObservationCollector);
      }
      if (observerConfig.mode === 'on' && !observationCollector) {
        throw new Error('observer=on requires an available persistent FactStore and ObservationCollector');
      }
    } catch (error) {
      observerSetupError = error.message || String(error);
    }
  }
  const observerArgs = {
    ...args,
    ...(observerConfig ? { observerChannels: observerConfig.channels } : {}),
  };
  const observation = observerSetupError
    ? { collector: null, registration: null, error: observerSetupError, config: observerConfig }
    : (observerConfig?.mode === 'off'
      ? await safeUnregisterObservation(observationCollector, command, observerArgs, observerConfig)
      : (observerConfig?.mode === 'auto'
        ? safeLookupObservation(observationCollector, command, observerArgs, observerConfig)
        : safeRegisterObservation(observationCollector, command, observerArgs, observerConfig)));
  const durableLedger = Object.prototype.hasOwnProperty.call(dependencies, 'executionLedger')
    ? dependencies.executionLedger
    : (!dependencies.rawRunner && tracksMutation && factRecorder && factRecorderSupportsPersistence(factRecorder)
      ? getSharedExecutionLedger(factRecorder)
      : null);
  const requestedAtMs = Date.now();
  if (tracksMutation) {
    markPageSummaryCapturesStale(targetFor(command, args).key, actionId, requestedAtMs);
    noteObservationAction(observation, actionId, { requestedAtMs });
  }
  let feedbackProbe = null;
  try {
    const result = await execution.execute(command, args, async (normalizedCommand, normalizedArgs) => {
      if (tracksMutation) {
        noteObservationAction(observation, actionId, { startedAtMs: Date.now() });
      }
      const runtimeArgs = tracksMutation
        ? { ...normalizedArgs, runtimeActionId: actionId }
        : normalizedArgs;
      const providerArgs = dependencies.executionContext
        ? { ...runtimeArgs, executionContext: dependencies.executionContext }
        : runtimeArgs;
      const providerRunner = normalizedCommand === 'page-summary'
        ? (_ignoredCommand, pageArgs) => captureAndroidPageSummary(
          pageArgs,
          rawRunner,
          dependencies.foregroundProbe
            || (!dependencies.rawRunner ? foregroundWindowForOptions : null),
          {
            progressContext: dependencies.executionContext || pageArgs.executionContext || null,
            factRecorder,
            actionId,
          },
        )
        : rawRunner;
      feedbackProbe = await runWithFeedbackProbe({
        command: normalizedCommand,
        args: providerArgs,
        runner: providerRunner,
      });
      return feedbackProbe.result;
    }, {
      mutation: tracksMutation,
      ledger: durableLedger,
    });
    if (command === 'page-summary' && result?.capture && !result.capture.mode) {
      result.capture.mode = args.captureMode;
    }
    if (result && typeof result === 'object' && result._feedback) {
      result._feedback.outcome = executionOutcome(result);
      if (feedbackProbe?.observation) {
        result._feedback.ui = feedbackProbe.observation;
        if (
          feedbackProbe.observation.semanticChanged === true
          && result._feedback.status !== 'verified'
          && result._feedback.status !== 'failed'
        ) {
          // A correlated UI transition proves an observable effect, not that
          // the caller's higher-level goal is satisfied.
          result._feedback.status = 'effect_observed';
        } else if (
          feedbackProbe.observation.inconclusive === true
          && result._feedback.status !== 'verified'
          && result._feedback.status !== 'failed'
        ) {
          result._feedback.status = 'inconclusive';
        }
      }
      result._feedback.verdict = executionCore.stepVerdict({
        isError: false,
        payload: result,
      }, { verification: args.verification });
    }
    const timings = completedActionTimings(result?._feedback?.timings, requestedAtMs);
    if (tracksMutation) noteObservationAction(observation, actionId, timings);
    let actionReference = null;
    if (factRecorder) {
      const factsAlreadyAttached = result && typeof result === 'object' && recordedResultFacts.has(result);
      if (!factsAlreadyAttached) {
        actionReference = attachRecordedFacts({
          factRecorder,
          command,
          args,
          result,
          historyRead,
          probeEvidence: feedbackProbe?.evidence || [],
          actionId,
          actionTimeline: actionTimelineFor(actionId, timings),
        });
        if (result && typeof result === 'object') recordedResultFacts.add(result);
      }
    }
    if (
      command === 'page-summary'
      && persistenceWasAttempted
      && !pageSummaryEvidencePersisted(result)
    ) {
      markPageSummaryEvidenceFailure(result);
      if (result?._feedback) {
        result._feedback.verdict = execution.stepVerdict({
          isError: true,
          payload: result,
        }, { verification: args.verification });
      }
    }
    if (result && typeof result === 'object') delete result._pageSummaryEvidence;
    if (result && typeof result === 'object' && result._feedback) {
      if (factStoreInitializationError) result._feedback.factStore = factStoreInitializationError;
      const observerStatus = compactObservationStatus(observation);
      if (observerStatus) result._feedback.observer = observerStatus;
    }
    if (command === 'page-summary') compactPageSummaryFeedback(result);
    return command === 'page-summary'
      ? toolCompactJson(result, result?.ok === false)
      : toolResultForRaw(result);
  } catch (error) {
    const timings = completedActionTimings(error._feedback?.timings, requestedAtMs);
    if (tracksMutation) noteObservationAction(observation, actionId, timings);
    let actionReference = null;
    if (factRecorder) {
      actionReference = safeRecordExecution(factRecorder, {
        command,
        args,
        error,
        feedback: error._feedback,
        actionId,
      });
      if (actionReference && error._feedback) {
        error._feedback.evidence.push(actionReference);
        error._feedback.factStore = compactFactStoreStatus(factRecorder);
      }
    }
    if (error._feedback) {
      error._feedback.verdict = executionCore.stepVerdict({
        isError: true,
        payload: { ok: false, _feedback: error._feedback },
      }, { verification: args.verification });
      if (factStoreInitializationError) error._feedback.factStore = factStoreInitializationError;
      const observerStatus = compactObservationStatus(observation);
      if (observerStatus) error._feedback.observer = observerStatus;
    }
    const errorMessage = error.message || String(error);
    const dispatchStatus = String(
      error.dispatch
        || error._feedback?.dispatch?.status
        || '',
    ).toLowerCase();
    const mutationDispatched = error.mutationDispatched === false
      || error._feedback?.dispatch?.mutationDispatched === false
      || dispatchStatus === 'not_dispatched'
      ? false
      : null;
    return toolJson({
      ok: false,
      error: error.code || errorMessage,
      ...(dispatchStatus ? { dispatch: dispatchStatus } : {}),
      ...(mutationDispatched === null ? {} : { mutationDispatched }),
      ...(error.code ? { message: errorMessage } : {}),
      ...(error.field ? { field: String(error.field) } : {}),
      ...(error.code === 'request_id_conflict' ? {
        requestId: error.requestId,
        command: error.command,
        existingFingerprint: error.existingFingerprint,
        fingerprint: error.fingerprint,
      } : {}),
      ...(error._feedback ? { _feedback: error._feedback } : {}),
    }, true);
  }
}

const RAW_TREE_SHAPING_OPTIONS = Object.freeze([
  'compact',
  'textFilter',
  'resourceIdFilter',
  'resourceFilter',
  'classFilter',
  'visibleOnly',
  'maxNodes',
  'maxDepth',
]);

function validateRawTreeOptions(command, args = {}) {
  if (command !== 'tree' && command !== 'uia-tree') return null;
  const shaping = RAW_TREE_SHAPING_OPTIONS.filter((key) => (
    Object.prototype.hasOwnProperty.call(args, key)
    && args[key] !== undefined
    && args[key] !== null
    && args[key] !== false
    && args[key] !== ''
  ));
  if (shaping.length === 0) return null;
  return `${command} always returns the complete original tree; use page-summary for a short semantic response. Unsupported options: ${shaping.join(', ')}`;
}

async function captureAndroidPageSummary(
  args = {},
  rawRunner = runRawCommand,
  foregroundProbe = null,
  captureContext = null,
) {
  const progressContext = captureContext?.progressContext || captureContext || null;
  const captureArgs = pageSummaryCaptureArgs(args);
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  if (args.captureMode === 'fast' && targetPackageName) {
    return captureConcurrentFastAndroidPageSummary({
      args,
      captureArgs,
      rawRunner,
      foregroundProbe,
      progressContext,
      factRecorder: captureContext?.factRecorder || null,
      actionId: captureContext?.actionId || args.requestId || null,
    });
  }

  if (!targetPackageName) {
    const uia = await captureUiaPageSummary(args, captureArgs, rawRunner);
    return applyPageSummarySurfacePolicy(uia, args, { routing: 'uia_tree' });
  }

  const firstTreeCapturedAtMs = Date.now();
  const flutterAttemptPromise = tryFlutterTree(rawRunner, captureArgs);
  const uiaTreeAttemptPromise = startPageEvidenceChannel(rawRunner, 'uia-tree', captureArgs);
  const firstUiaAttempt = await uiaTreeAttemptPromise;
  const visibleForeground = foregroundFromUiaTree(firstUiaAttempt.value, targetPackageName);
  emitPageSummaryProgress(progressContext, args, visibleForeground);

  const firstFlutter = await flutterAttemptPromise;
  const reusedUiaCapture = {
    firstScreenshotAttempted: false,
    firstFrameCapturedAtMs: Date.now(),
    firstTreeAttemptPromise: Promise.resolve(firstUiaAttempt),
    firstTreeCapturedAtMs,
  };
  if (visibleForeground && visibleForeground.packageName !== targetPackageName) {
    const visible = await captureUiaPageSummary(args, captureArgs, rawRunner, reusedUiaCapture);
    return applyPageSummarySurfacePolicy(visible, args, {
      routing: 'visible_uia_tree',
      probedForeground: visibleForeground,
    });
  }
  if (firstFlutter.available) {
    const flutter = await captureFlutterPageSummary({
      args,
      captureArgs,
      rawRunner,
      firstTree: firstFlutter.value,
      firstCapturedAtMs: firstTreeCapturedAtMs,
      probedForeground: visibleForeground,
    });
    return applyPageSummarySurfacePolicy(flutter, args, {
      routing: 'flutter_tree',
      probedForeground: visibleForeground,
    });
  }
  const uia = await captureUiaPageSummary(args, captureArgs, rawRunner, reusedUiaCapture);
  return applyPageSummarySurfacePolicy(uia, args, {
    routing: 'uia_tree',
    probedForeground: visibleForeground,
  });
}

async function captureConcurrentFastAndroidPageSummary({
  args,
  captureArgs,
  rawRunner,
  foregroundProbe,
  progressContext,
  factRecorder,
  actionId,
}) {
  pruneExpiredPageSummaryCaptures();
  const startedAtMs = Date.now();
  const deadlineMs = boundedFastCaptureDeadlineMs(args.fastCaptureDeadlineMs);
  const captureId = String(
    args.captureId
    || args.requestId
    || args.operationId
    || `page-summary-${process.pid}-${startedAtMs}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const targetKey = targetFor('page-summary', args).key;
  const startKey = pageSummaryCaptureStartKey(targetKey, captureId);
  const starting = pageSummaryCaptureStartsByScope.get(startKey);
  if (starting) {
    return clonePageSummaryCaptureResult(await starting.promise);
  }

  const activeBatches = activePageSummaryCaptureBatches(targetKey);
  if (activeBatches.length >= PAGE_SUMMARY_MAX_ACTIVE_CAPTURE_BATCHES_PER_TARGET) {
    const newest = [...activeBatches]
      .sort((left, right) => right.startedAtMs - left.startedAtMs)
      .at(0);
    if (newest && !newest.entry && newest.promise) {
      try {
        await newest.promise;
      } catch (_) {
        // A failed batch frees its slot in its own completion path. If it did
        // not register a handle, the caller below may start a replacement.
      }
    }
    if (newest?.entry) {
      return fastPageSummaryCaptureBackpressure({
        args,
        entry: newest.entry,
        deadlineMs,
      });
    }
  }

  // A later observation must capture a fresh semantic generation. Retire the
  // prior batch instead of presenting its eventually-ready tree as current.
  // Its already persisted facts remain queryable through the old handle.
  for (const batch of activeBatches) {
    if (batch.entry && !batch.entry.stale) {
      markPageSummaryCaptureStale(batch.entry, {
        reason: 'capture_superseded',
        actionId,
        timestampMs: startedAtMs,
      });
    }
  }

  const batch = {
    targetKey,
    captureId,
    startedAtMs,
    tracks: [],
    entry: null,
    promise: null,
  };
  addActivePageSummaryCaptureBatch(batch);
  batch.promise = startConcurrentFastAndroidPageSummary({
    args,
    captureArgs,
    rawRunner,
    foregroundProbe,
    progressContext,
    factRecorder,
    actionId,
    captureId,
    startedAtMs,
    deadlineMs,
    batch,
  });
  pageSummaryCaptureStartsByScope.set(startKey, batch);
  try {
    return clonePageSummaryCaptureResult(await batch.promise);
  } finally {
    if (pageSummaryCaptureStartsByScope.get(startKey) === batch) {
      pageSummaryCaptureStartsByScope.delete(startKey);
    }
    if (batch.tracks.length === 0) removeActivePageSummaryCaptureBatch(batch);
  }
}

async function startConcurrentFastAndroidPageSummary({
  args,
  captureArgs,
  rawRunner,
  foregroundProbe,
  progressContext,
  factRecorder,
  actionId,
  captureId,
  startedAtMs,
  deadlineMs,
  batch,
}) {
  const foregroundState = { settled: true, value: null };
  const foregroundPromise = Promise.resolve(null);
  const backgroundArgs = {
    ...captureArgs,
    adbSerialPriority: 'background',
    adbBackgroundIdleMs: PAGE_SUMMARY_BACKGROUND_IDLE_MS,
  };
  const tracks = [
    startTrackedNativePageEvidence(rawRunner, {
      ...captureArgs,
      ...pageSummaryBudget(args),
      includeRawTree: true,
    }, foregroundPromise),
    startTrackedPageEvidence(rawRunner, 'screenshot', backgroundArgs),
    startTrackedPageEvidence(rawRunner, 'uia-tree', backgroundArgs),
    startTrackedPageEvidence(rawRunner, 'flutter-tree', captureArgs),
    startTrackedPageEvidence(rawRunner, 'h5-dom', captureArgs),
  ];
  batch.tracks = tracks;
  Promise.allSettled(tracks.map((track) => track.promise))
    .then(() => removeActivePageSummaryCaptureBatch(batch));
  emitPageSummaryProgress(progressContext, args, null);
  await waitForFastPageSummaryReturnReadiness({
    tracks,
    foregroundState,
    foregroundPromise,
    args,
    deadlineMs,
  });

  // Freeze the return boundary once. A channel may finish while the compact
  // response and its FactStore descriptors are being assembled; treating that
  // late completion as initially ready would otherwise skip both the returned
  // evidence set and the background completion hook.
  const returnedTrackStates = new Map(tracks.map((track) => [track.channel, track.state]));
  const ready = new Map(tracks
    .filter((track) => returnedTrackStates.get(track.channel) === 'ready')
    .map((track) => [track.channel, track.value]));
  const screenshot = ready.get('screenshot') || null;
  const probedForeground = foregroundState.value;
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  const visibleForeground = firstAttributedForeground(
    screenshot?.foreground,
    probedForeground,
    foregroundFromUiaTree(ready.get('uia-tree'), targetPackageName),
  );
  const selected = selectFastSemanticChannel(ready, {
    foreground: visibleForeground,
    targetPackageName,
  });
  const attributedForeground = firstAttributedForeground(
    visibleForeground,
    selected?.channel === 'native-page-summary'
      ? foregroundFromNativePageSummary(selected.value, targetPackageName)
      : null,
    selected?.channel === 'flutter-tree' && targetPackageName && flutterTreeAvailable(selected.value)
      ? { ok: true, packageName: targetPackageName, source: 'flutter-tree' }
      : null,
  );
  const summary = selected
    ? fastSummaryForSemanticChannel({
      channel: selected.channel,
      value: selected.value,
      args,
      screenshot,
      probedForeground: attributedForeground,
      observedAtMs: Date.now(),
    })
    : fastUnavailablePageSummary({
      args,
      screenshot,
      probedForeground: attributedForeground,
      observedAtMs: Date.now(),
    });
  const generation = summary.generation || `capture:${captureId}`;
  const evidenceByChannel = new Map();
  for (const track of tracks.filter((candidate) => returnedTrackStates.get(candidate.channel) === 'ready')) {
    const descriptor = fastEvidenceDescriptor(track.channel, track.value, {
      captureId,
      generation: track.channel === 'screenshot'
        ? generation
        : fastEvidenceGeneration(track.channel, track.value),
      observedAtMs: summary.observedAtMs,
      coherent: track.channel === selected?.channel || track.channel === 'screenshot',
    });
    if (descriptor) evidenceByChannel.set(track.channel, descriptor);
  }
  const selectedEvidence = [];
  if (selected && evidenceByChannel.has(selected.channel)) {
    selectedEvidence.push(evidenceByChannel.get(selected.channel));
  }
  if (evidenceByChannel.has('screenshot')) selectedEvidence.push(evidenceByChannel.get('screenshot'));
  const supplementalEvidence = [...evidenceByChannel.entries()]
    .filter(([channel]) => channel !== selected?.channel && channel !== 'screenshot')
    .map(([, descriptor]) => descriptor);
  const capture = registerPageSummaryCapture({
    captureId,
    args,
    actionId,
    factRecorder,
    tracks,
    generation,
    selectedChannel: selected?.channel || null,
    startedAtMs,
    deadlineMs,
    returnedTrackStates,
    foreground: attributedForeground,
  });
  batch.entry = capture;
  const result = applyPageSummarySurfacePolicy({
    ...summary,
    capture: {
      id: captureId,
      captureHandle: captureId,
      mode: 'fast',
      deadlineMs,
      returnedAtMs: Date.now(),
      endpoint: selected?.channel === 'native-page-summary' ? '/v1/view/page-summary' : null,
      selectedSemanticChannel: selected?.channel || null,
      channels: compactPageSummaryCaptureChannels(capture),
    },
    _pageSummaryEvidence: selectedEvidence,
    _pageSummarySupplementalEvidence: supplementalEvidence,
  }, args, {
    routing: 'target_foreground_concurrent_fast',
    probedForeground: attributedForeground,
  });
  capture.resultCapture = result.capture;
  return result;
}

function activePageSummaryCaptureBatches(targetKey) {
  return [...(pageSummaryActiveCaptureBatchesByTarget.get(targetKey) || [])];
}

function pageSummaryCaptureStartKey(targetKey, captureId) {
  return `${targetKey}\u0000${captureId}`;
}

function addActivePageSummaryCaptureBatch(batch) {
  let batches = pageSummaryActiveCaptureBatchesByTarget.get(batch.targetKey);
  if (!batches) {
    batches = new Set();
    pageSummaryActiveCaptureBatchesByTarget.set(batch.targetKey, batches);
  }
  batches.add(batch);
}

function removeActivePageSummaryCaptureBatch(batch) {
  const batches = pageSummaryActiveCaptureBatchesByTarget.get(batch.targetKey);
  if (!batches) return;
  batches.delete(batch);
  if (batches.size === 0) pageSummaryActiveCaptureBatchesByTarget.delete(batch.targetKey);
}

function clonePageSummaryCaptureResult(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (seen.has(value)) return seen.get(value);
  const clone = Array.isArray(value) ? [] : {};
  seen.set(value, clone);
  for (const [key, item] of Object.entries(value)) {
    clone[key] = clonePageSummaryCaptureResult(item, seen);
  }
  return clone;
}

function fastPageSummaryCaptureBackpressure({ args, entry, deadlineMs }) {
  const summary = fastUnavailablePageSummary({
    args,
    screenshot: null,
    probedForeground: entry.foreground || null,
    observedAtMs: Date.now(),
  });
  summary.error = 'capture_supersession_backpressure';
  summary.decisionBlockReason = 'capture_supersession_backpressure';
  summary.message = `The prior capture batch is still draining; no third batch was started for this target.`;
  return applyPageSummarySurfacePolicy({
    ...summary,
    capture: {
      id: entry.captureId,
      captureHandle: entry.captureId,
      mode: 'fast',
      state: entry.state,
      deadlineMs,
      returnedAtMs: Date.now(),
      endpoint: null,
      selectedSemanticChannel: null,
      channels: compactPageSummaryCaptureChannels(entry),
      deferred: true,
      deferredReason: 'active_capture_batch_limit',
      activeBatchLimit: PAGE_SUMMARY_MAX_ACTIVE_CAPTURE_BATCHES_PER_TARGET,
    },
  }, args, {
    routing: 'target_foreground_capture_backpressure',
    probedForeground: entry.foreground || null,
  });
}

async function waitForFastPageSummaryReturnReadiness({
  tracks,
  foregroundState,
  foregroundPromise,
  args,
  deadlineMs,
}) {
  let timeout = null;
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timeout) clearTimeout(timeout);
      resolve();
    };
    const check = () => {
      if (finished) return;
      const uiaTrack = tracks.find((track) => track.channel === 'uia-tree');
      const uiaSettled = !uiaTrack || uiaTrack.state !== 'pending';
      if (!uiaSettled) return;

      const ready = new Map(tracks
        .filter((track) => track.state === 'ready')
        .map((track) => [track.channel, track.value]));
      const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
      const foreground = firstAttributedForeground(
        ready.get('screenshot')?.foreground,
        foregroundState.value,
        foregroundFromUiaTree(ready.get('uia-tree'), targetPackageName),
      );
      const selected = selectFastSemanticChannel(ready, {
        foreground,
        targetPackageName,
      });
      if (selected) finish();
    };

    timeout = setTimeout(finish, deadlineMs);
    foregroundPromise.then(check, check);
    for (const track of tracks) track.promise.then(check, check);
    check();
  });
}

function boundedFastCaptureDeadlineMs(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return PAGE_SUMMARY_FAST_DEADLINE_MS;
  return Math.max(100, Math.min(Math.floor(requested), PAGE_SUMMARY_FAST_MAX_DEADLINE_MS));
}

function startTrackedPageEvidence(rawRunner, channel, args) {
  const controller = new AbortController();
  const track = {
    channel,
    state: 'pending',
    value: null,
    failure: null,
    controller,
    promise: null,
  };
  track.promise = startPageEvidenceChannel(rawRunner, channel, {
    ...args,
    signal: controller.signal,
  }).then((attempt) => {
    track.failure = attempt.failure;
    track.value = attempt.value;
    track.state = pageEvidenceChannelReady(channel, attempt.value)
      ? 'ready'
      : (attempt.failure ? 'failed' : 'unavailable');
    return track;
  });
  return track;
}

function startTrackedNativePageEvidence(rawRunner, args, foregroundPromise) {
  const controller = new AbortController();
  const track = {
    channel: 'native-page-summary',
    state: 'pending',
    value: null,
    failure: null,
    controller,
    promise: null,
  };
  const capture = () => startPageEvidenceChannel(rawRunner, 'native-page-summary', {
    ...args,
    signal: controller.signal,
  });
  track.promise = capture().then(async (initialAttempt) => {
    let attempt = initialAttempt;
    const foreground = await foregroundPromise;
    if (
      pageEvidenceChannelReady('native-page-summary', attempt.value)
      && foregroundAttributionAvailable(foreground)
      && !nativePageSummaryMatchesForeground(attempt.value, foreground, args.packageName)
    ) {
      // A same-package Activity transition can complete between the compact
      // traversal and the foreground probe. Re-read once after attribution so
      // the fast path stays both current and cheap instead of binding the old
      // Activity tree to the new foreground surface.
      attempt = await capture();
    }
    track.failure = attempt.failure;
    track.value = attempt.value;
    track.state = pageEvidenceChannelReady('native-page-summary', attempt.value)
      ? 'ready'
      : (attempt.failure ? 'failed' : 'unavailable');
    return track;
  });
  return track;
}

function pageEvidenceChannelReady(channel, value) {
  if (channel === 'uia-tree') {
    try {
      return rawTreeValue(value).trim().length > 0;
    } catch (_) {
      return false;
    }
  }
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value.ok === false) return false;
  if (channel === 'native-page-summary') {
    return Array.isArray(value.elements)
      && typeof value.generation === 'string'
      && value.rawTree
      && typeof value.rawTree === 'object'
      && value.rawTree.ok !== false;
  }
  if (channel === 'screenshot') {
    return Boolean(value.path || value.outFile || value.content || value.bytes || value.frameHash || value.sha256);
  }
  if (channel === 'flutter-tree') return flutterTreeAvailable(value);
  if (channel === 'h5-dom') {
    return Boolean(
      value.dom
      && typeof value.dom === 'object'
      && uiElementsFromH5Dom(value.dom).elements.length > 0,
    );
  }
  return false;
}

function selectFastSemanticChannel(ready, {
  foreground = null,
  targetPackageName = null,
} = {}) {
  const requested = String(targetPackageName || '').trim();
  if (
    ready.has('uia-tree')
    && requested
    && foregroundAttributionAvailable(foreground)
    && foreground.packageName !== requested
  ) {
    return { channel: 'uia-tree', value: ready.get('uia-tree') };
  }
  for (const channel of ['flutter-tree', 'h5-dom', 'uia-tree', 'native-page-summary']) {
    if (!ready.has(channel)) continue;
    const value = ready.get(channel);
    if (channel === 'native-page-summary') {
      if (!nativePageSummarySemanticReady(value)) continue;
      if (!nativePageSummaryMatchesForeground(value, foreground, targetPackageName)) continue;
    }
    return { channel, value };
  }
  return null;
}

function nativePageSummaryMatchesForeground(value, foreground, targetPackageName = null) {
  if (!foregroundAttributionAvailable(foreground)) return true;
  const requestedPackage = String(targetPackageName || '').trim();
  const nativePackage = String(value?.app?.packageName || requestedPackage).trim();
  const foregroundPackage = String(foreground.packageName || '').trim();
  if (nativePackage && foregroundPackage && nativePackage !== foregroundPackage) return false;

  const nativeActivity = canonicalAndroidActivityName(value?.activity, nativePackage || requestedPackage);
  const foregroundActivity = canonicalAndroidActivityName(
    foreground.activity || foreground.component,
    foregroundPackage || requestedPackage,
  );
  return !nativeActivity || !foregroundActivity || nativeActivity === foregroundActivity;
}

function canonicalAndroidActivityName(value, packageName = '') {
  let activity = String(value || '').trim();
  let resolvedPackage = String(packageName || '').trim();
  if (!activity) return '';
  if (activity.includes('/')) {
    const separator = activity.indexOf('/');
    const componentPackage = activity.slice(0, separator).trim();
    if (componentPackage) resolvedPackage = componentPackage;
    activity = activity.slice(separator + 1).trim();
  }
  if (!activity) return '';
  if (activity.startsWith('.')) return `${resolvedPackage}${activity}`;
  if (!activity.includes('.') && resolvedPackage) return `${resolvedPackage}.${activity}`;
  return activity;
}

function nativePageSummarySemanticReady(value) {
  if (!value || !Array.isArray(value.elements)) return false;
  if (value.elements.length > 0) return true;
  if (value.requiresAccessibilityFallback === true) return false;
  if (value.accessibilityTraversalIncomplete === true) return false;
  const coverage = Number(value.semanticCoverage);
  if (Number.isFinite(coverage) && coverage <= 0) return false;
  const semanticNodeCount = Number(value.semanticNodeCount);
  if (Number.isFinite(semanticNodeCount) && semanticNodeCount <= 0) return false;
  // Older Bridge runtimes did not expose coverage metadata. Preserve their
  // empty-page behavior unless they explicitly report incomplete semantics.
  return true;
}

function fastSummaryForSemanticChannel({
  channel,
  value,
  args,
  screenshot,
  probedForeground,
  observedAtMs,
}) {
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  const foreground = firstAttributedForeground(
    screenshot?.foreground,
    probedForeground,
    channel === 'uia-tree' ? foregroundFromUiaTree(value, targetPackageName) : null,
    channel === 'native-page-summary'
      ? foregroundFromNativePageSummary(value, targetPackageName)
      : null,
  );
  let generation;
  let parsed;
  let source;
  let surface;
  if (channel === 'native-page-summary') {
    generation = value.generation;
    parsed = {
      elements: value.elements,
      totalNodeCount: Number(value.nodeCount) || value.elements.length,
      omittedElementCount: Number(value.omittedElementCount) || 0,
    };
    source = 'native-compact-runtime';
    surface = value.activity || foreground?.activity || 'native_foreground';
  } else if (channel === 'flutter-tree') {
    generation = flutterPageGeneration(value);
    parsed = uiElementsFromFlutterTree(value, { maxNodes: 10_000 });
    source = 'flutter-runtime';
    surface = foreground?.activity || foreground?.component || 'flutter_foreground';
  } else if (channel === 'uia-tree') {
    const xml = rawTreeValue(value);
    generation = pageGeneration(xml);
    parsed = uiElementsFromUiaXml(xml, { maxNodes: 10_000 });
    source = 'uiautomator';
    surface = foreground?.activity || foreground?.component || 'android_foreground';
  } else {
    generation = `sha256:${crypto.createHash('sha256').update(stableGenerationJson(value.dom)).digest('hex').slice(0, 24)}`;
    parsed = uiElementsFromH5Dom(value.dom);
    source = 'android-webview-dom';
    surface = value.dom?.url || foreground?.activity || 'android_webview';
  }
  const summary = summarizeUiObservation({
    generation,
    observedAtMs,
    foreground,
    page: {
      surface,
      state: 'stable',
      nodeCount: parsed.totalNodeCount,
    },
    elements: parsed.elements,
    omittedElementCount: parsed.omittedElementCount,
    changes: { coherent: true },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  return {
    ok: true,
    source,
    coherent: true,
    decisionReady: true,
    ...summary,
  };
}

function fastUnavailablePageSummary({ args, screenshot, probedForeground, observedAtMs }) {
  const foreground = screenshot?.foreground || probedForeground || null;
  return {
    ok: false,
    error: 'fast_semantic_source_pending',
    inconclusive: true,
    source: 'concurrent-fast-capture',
    coherent: false,
    decisionReady: false,
    decisionBlockReason: 'semantic_tree_pending',
    generation: null,
    observedAtMs,
    foreground,
    page: {
      surface: foreground?.activity || foreground?.component || String(args.packageName || 'android'),
      state: 'semantic_tree_pending',
      nodeCount: 0,
    },
    coreElements: [],
    contentPreview: [],
    omission: { coreElements: 0, contentBlocks: 0, textCharacters: 0 },
    changes: { coherent: false, reason: 'semantic_tree_pending' },
    evidence: { tree: null, screenshot: null },
  };
}

function uiElementsFromH5Dom(dom) {
  const elements = [];
  const stack = [dom];
  let totalNodeCount = 0;
  while (stack.length > 0 && totalNodeCount < 10_000) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    totalNodeCount += 1;
    const tag = String(node.tagName || node.tag || node.role || '').toLowerCase();
    const text = node.text || node.innerText || node.label || node.value || node.name || '';
    const interactive = Boolean(
      node.clickable
      || node.editable
      || node.href
      || ['button', 'input', 'textarea', 'select', 'a', 'checkbox', 'radio'].includes(tag),
    );
    if (text || interactive) {
      elements.push({
        key: `h5:${node.id || node.selector || totalNodeCount}`,
        text: String(text),
        role: node.role || tag || (interactive ? 'control' : 'text'),
        clickable: Boolean(node.clickable || node.href || ['button', 'a'].includes(tag)),
        editable: Boolean(node.editable || ['input', 'textarea'].includes(tag)),
        enabled: node.enabled !== false && node.disabled !== true,
        bounds: node.bounds || node.rect || null,
        resourceId: node.id || null,
        className: node.className || tag || null,
      });
    }
    for (const key of ['children', 'nodes', 'controls', 'elements']) {
      if (Array.isArray(node[key])) {
        for (let index = node[key].length - 1; index >= 0; index -= 1) stack.push(node[key][index]);
      }
    }
  }
  if (elements.length === 0 && dom.bodyText) {
    elements.push({
      key: 'h5:body',
      text: String(dom.bodyText),
      role: 'text',
      clickable: false,
      editable: false,
      enabled: true,
      bounds: null,
    });
  }
  return {
    elements,
    totalNodeCount,
    omittedElementCount: Math.max(0, totalNodeCount - elements.length),
  };
}

function fastEvidenceGeneration(channel, value) {
  if (channel === 'native-page-summary') return value.generation;
  if (channel === 'flutter-tree') return flutterPageGeneration(value);
  if (channel === 'uia-tree') return pageGeneration(rawTreeValue(value));
  if (channel === 'h5-dom') {
    return `sha256:${crypto.createHash('sha256').update(stableGenerationJson(value.dom)).digest('hex').slice(0, 24)}`;
  }
  return value.frameHash || value.sha256 || null;
}

function fastEvidenceDescriptor(channel, value, {
  captureId,
  generation,
  observedAtMs,
  coherent,
  stale = false,
}) {
  const metadata = {
    id: `${captureId}:${channel}:${generation || observedAtMs}`,
    generation: generation || null,
    coherent: Boolean(coherent) && !stale,
    stale: Boolean(stale),
    captureId,
    updatedAtMs: observedAtMs,
  };
  if (channel === 'native-page-summary') {
    return {
      command: 'tree',
      result: {
        ...value.rawTree,
        ...metadata,
        rawBytes: Buffer.byteLength(JSON.stringify(value.rawTree), 'utf8'),
      },
    };
  }
  if (channel === 'uia-tree') {
    const xml = rawTreeValue(value);
    return { command: 'uia-tree', result: rawTreeEvidenceResult(xml, metadata) };
  }
  if (channel === 'flutter-tree') {
    return { command: 'flutter-tree', result: rawFlutterTreeEvidenceResult(value, metadata) };
  }
  if (channel === 'h5-dom') {
    return {
      command: 'h5-dom',
      result: {
        ...value,
        ...metadata,
        rawBytes: Buffer.byteLength(JSON.stringify(value), 'utf8'),
      },
    };
  }
  if (channel === 'screenshot') {
    const evidence = [];
    appendScreenshotPageEvidence(evidence, value, {
      namespace: captureId,
      generation,
      coherent: Boolean(coherent) && !stale,
      observedAtMs,
    });
    if (evidence[0] && stale) evidence[0].result.stale = true;
    if (evidence[0]) evidence[0].result.captureId = captureId;
    return evidence[0] || null;
  }
  return null;
}

function registerPageSummaryCapture({
  captureId,
  args,
  actionId,
  factRecorder,
  tracks,
  generation,
  selectedChannel,
  startedAtMs,
  deadlineMs,
  returnedTrackStates,
  foreground = null,
}) {
  const existing = pageSummaryCaptures.get(captureId);
  if (existing) {
    for (const track of tracks) track.controller.abort(new Error('duplicate_capture_id'));
    return existing;
  }
  const entry = {
    captureId,
    args: { ...args },
    targetKey: targetFor('page-summary', args).key,
    actionId: actionId ? String(actionId) : captureId,
    factRecorder,
    generation,
    selectedChannel,
    startedAtMs,
    deadlineMs,
    foreground,
    tracks,
    returnedAtMs: Date.now(),
    updatedAtMs: Date.now(),
    expiresAtMs: Date.now() + PAGE_SUMMARY_CAPTURE_TTL_MS,
    state: 'pending',
    stale: false,
    staleReason: null,
    staleAtMs: null,
    staleByActionId: null,
    sequence: 0,
    channels: new Map(),
    resultCapture: null,
  };
  for (const track of tracks) {
    const returnedState = returnedTrackStates?.get(track.channel) || track.state;
    const channel = {
      name: track.channel,
      state: returnedState,
      reservationId: returnedState === 'pending'
        ? pageSummaryReservationId(captureId, track.channel)
        : null,
      factId: null,
      stream: null,
      stored: null,
      error: returnedState === 'pending' ? null : compactCaptureFailure(track.failure),
      controller: track.controller,
    };
    entry.channels.set(track.channel, channel);
    if (returnedState === 'pending') {
      track.promise.then(() => completeBackgroundPageEvidence(entry, track)).catch(() => {});
    }
  }
  pageSummaryCaptures.set(captureId, entry);
  recordPageSummaryCaptureLifecycle(entry, 'returned');
  updatePageSummaryCaptureState(entry);
  const timer = setTimeout(() => expirePageSummaryCapture(captureId), PAGE_SUMMARY_CAPTURE_TTL_MS);
  timer.unref?.();
  return entry;
}

function pageSummaryReservationId(captureId, channel) {
  const digest = crypto.createHash('sha256')
    .update(`${captureId}\u0000${channel}`)
    .digest('base64url')
    .slice(0, 20);
  return `reservation:${digest}`;
}

function compactCaptureFailure(failure) {
  if (!failure) return null;
  return {
    error: String(failure.error || 'capture_failed').slice(0, 120),
    message: String(failure.message || '').slice(0, 300),
  };
}

function pageSummaryStaleFailure(entry, completed = false) {
  if (entry.staleReason === 'capture_superseded') {
    return {
      error: 'capture_superseded',
      message: completed
        ? 'Evidence completed after a fresher observation superseded this capture.'
        : 'A fresher observation superseded this capture.',
    };
  }
  return {
    error: 'capture_stale',
    message: completed
      ? 'Evidence completed after a later target mutation.'
      : 'A later target mutation started.',
  };
}

async function completeBackgroundPageEvidence(entry, track) {
  const channel = entry.channels.get(track.channel);
  if (!channel || channel.state !== 'pending') return;
  entry.updatedAtMs = Date.now();
  if (track.state !== 'ready') {
    channel.state = entry.stale ? 'stale' : track.state;
    channel.reservationId = null;
    channel.error = entry.stale ? pageSummaryStaleFailure(entry) : compactCaptureFailure(track.failure);
    updatePageSummaryCaptureState(entry);
    return;
  }
  const descriptor = fastEvidenceDescriptor(track.channel, track.value, {
    captureId: entry.captureId,
    generation: track.channel === 'screenshot'
      ? entry.generation
      : fastEvidenceGeneration(track.channel, track.value),
    observedAtMs: Date.now(),
    coherent: false,
    stale: entry.stale,
  });
  const references = descriptor && entry.factRecorder
    ? safeRecordEvidence(
      entry.factRecorder,
      descriptor.command,
      entry.args,
      descriptor.result,
      { actionId: entry.actionId },
    )
    : [];
  const reference = references.find((candidate) => candidate?.factId && candidate.stored !== false) || null;
  channel.state = reference ? (entry.stale ? 'stale' : 'ready') : 'failed';
  channel.reservationId = null;
  channel.factId = reference?.factId || null;
  channel.stream = reference?.stream || descriptor?.command || null;
  channel.stored = reference ? reference.stored !== false : false;
  channel.error = reference
    ? (entry.stale ? pageSummaryStaleFailure(entry, true) : null)
    : {
    error: 'evidence_not_persisted',
    message: 'The channel completed but no immutable FactStore receipt was returned.',
  };
  updatePageSummaryCaptureState(entry);
}

function commitPageSummaryCaptureReferences(captureId, references, summaryReference) {
  const entry = pageSummaryCaptures.get(String(captureId || ''));
  if (!entry) return null;
  const available = Array.isArray(references) ? [...references] : [];
  for (const channel of entry.channels.values()) {
    if (channel.state !== 'ready' || channel.factId) continue;
    const expectedStreams = pageSummaryChannelStreams(channel.name);
    const index = available.findIndex((reference) => (
      reference?.factId
      && reference.stored !== false
      && expectedStreams.has(String(reference.stream || ''))
    ));
    if (index < 0) {
      channel.state = 'failed';
      channel.stored = false;
      channel.error = {
        error: 'evidence_not_persisted',
        message: 'The ready channel did not receive an immutable FactStore receipt.',
      };
      continue;
    }
    const [reference] = available.splice(index, 1);
    channel.factId = reference.factId;
    channel.stream = reference.stream;
    channel.stored = true;
    channel.reservationId = null;
  }
  entry.summaryFactId = summaryReference?.factId || null;
  entry.summaryStored = Boolean(summaryReference?.factId && summaryReference.stored !== false);
  entry.updatedAtMs = Date.now();
  updatePageSummaryCaptureState(entry);
  if (entry.resultCapture) {
    entry.resultCapture.channels = compactPageSummaryCaptureChannels(entry);
    entry.resultCapture.state = entry.state;
  }
  return entry;
}

function pageSummaryChannelStreams(channel) {
  if (channel === 'native-page-summary') return new Set(['tree']);
  return new Set([channel]);
}

function updatePageSummaryCaptureState(entry) {
  const values = [...entry.channels.values()];
  const pending = values.some((channel) => channel.state === 'pending');
  const awaitingPersistence = values.some((channel) => channel.state === 'ready' && !channel.factId);
  const ready = values.some((channel) => channel.state === 'ready' && channel.factId);
  const prior = entry.state;
  if (entry.stale) entry.state = 'stale';
  else if (pending || awaitingPersistence) entry.state = 'pending';
  else if (ready) entry.state = 'ready';
  else entry.state = 'failed';
  if (entry.resultCapture) {
    entry.resultCapture.state = entry.state;
    entry.resultCapture.channels = compactPageSummaryCaptureChannels(entry);
  }
  if (prior === 'pending' && entry.state !== 'pending') {
    recordPageSummaryCaptureLifecycle(entry, entry.state);
  }
}

function compactPageSummaryCaptureChannels(entry) {
  return Object.fromEntries([...entry.channels.entries()].map(([name, channel]) => [name, {
    state: channel.state,
    ...(channel.factId ? {
      factId: channel.factId,
      stream: channel.stream,
      stored: channel.stored !== false,
    } : {}),
    ...(channel.state === 'pending' && channel.reservationId
      ? { captureHandle: entry.captureId, reservationId: channel.reservationId }
      : {}),
    ...(channel.error ? { error: channel.error } : {}),
  }]));
}

function recordPageSummaryCaptureLifecycle(entry, state) {
  if (!entry.factRecorder || typeof entry.factRecorder.recordProgress !== 'function') return;
  entry.sequence += 1;
  try {
    entry.factRecorder.recordProgress({
      command: 'page-summary',
      args: entry.args,
      actionId: entry.actionId,
      event: {
        type: 'page-summary.capture.lifecycle',
        sequence: entry.sequence,
        captureId: entry.captureId,
        state,
        stale: entry.stale,
        staleReason: entry.staleReason,
        selectedSemanticChannel: entry.selectedChannel,
        channels: compactPageSummaryCaptureChannels(entry),
        timestampMs: Date.now(),
      },
    });
  } catch (_) {
    // Capture evidence remains authoritative even when advisory lifecycle
    // persistence is unavailable.
  }
}

async function readPageSummaryCaptureStatus(args = {}) {
  const captureId = String(args.captureId || '').trim();
  if (!captureId) {
    return { ok: false, error: 'capture_id_required', message: 'capture-status requires captureId.' };
  }
  pruneExpiredPageSummaryCaptures();
  let entry = pageSummaryCaptures.get(captureId);
  if (!entry) return { ok: false, error: 'capture_not_found', captureId };
  const waitMs = Math.max(0, Math.min(60_000, Number(args.waitMs) || 0));
  const revisionAtStart = entry.updatedAtMs;
  const deadline = Date.now() + waitMs;
  while (waitMs > 0 && entry.state === 'pending' && entry.updatedAtMs === revisionAtStart && Date.now() < deadline) {
    await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    entry = pageSummaryCaptures.get(captureId);
    if (!entry) return { ok: false, error: 'capture_expired', captureId };
  }
  return {
    ok: true,
    captureId,
    state: entry.state,
    stale: entry.stale,
    ...(entry.staleAtMs ? {
      staleReason: entry.staleReason || 'later_target_mutation',
      staleAtMs: entry.staleAtMs,
      staleByActionId: entry.staleByActionId,
    } : {}),
    selectedSemanticChannel: entry.selectedChannel,
    startedAtMs: entry.startedAtMs,
    returnedAtMs: entry.returnedAtMs,
    updatedAtMs: entry.updatedAtMs,
    expiresAtMs: entry.expiresAtMs,
    facts: {
      summary: entry.summaryFactId ? { factId: entry.summaryFactId, stored: entry.summaryStored } : null,
    },
    channels: compactPageSummaryCaptureChannels(entry),
  };
}

function markPageSummaryCapturesStale(targetKey, actionId, timestampMs = Date.now()) {
  for (const entry of pageSummaryCaptures.values()) {
    if (entry.targetKey !== targetKey || entry.state !== 'pending') continue;
    markPageSummaryCaptureStale(entry, {
      reason: 'later_target_mutation',
      actionId,
      timestampMs,
    });
  }
}

function markPageSummaryCaptureStale(entry, {
  reason = 'later_target_mutation',
  actionId = null,
  timestampMs = Date.now(),
} = {}) {
  if (!entry || entry.stale) return;
  entry.stale = true;
  entry.staleReason = reason;
  entry.staleAtMs = timestampMs;
  entry.staleByActionId = actionId ? String(actionId) : null;
  entry.updatedAtMs = timestampMs;
  for (const channel of entry.channels.values()) {
    if (channel.state !== 'pending') continue;
    channel.controller?.abort?.(new Error(reason));
    channel.error = pageSummaryStaleFailure(entry);
  }
  updatePageSummaryCaptureState(entry);
}

function abortPageSummaryCaptures(reason) {
  for (const batches of pageSummaryActiveCaptureBatchesByTarget.values()) {
    for (const batch of batches) {
      for (const track of batch.tracks) {
        if (track.state === 'pending') track.controller?.abort?.(new Error(reason));
      }
    }
  }
  for (const entry of pageSummaryCaptures.values()) {
    for (const channel of entry.channels.values()) {
      if (channel.state === 'pending') channel.controller?.abort?.(new Error(reason));
    }
  }
  pageSummaryCaptureStartsByScope.clear();
  pageSummaryActiveCaptureBatchesByTarget.clear();
  pageSummaryCaptures.clear();
}

function pruneExpiredPageSummaryCaptures() {
  const now = Date.now();
  for (const [captureId, entry] of pageSummaryCaptures.entries()) {
    if (entry.expiresAtMs <= now) expirePageSummaryCapture(captureId);
  }
}

function expirePageSummaryCapture(captureId) {
  const entry = pageSummaryCaptures.get(captureId);
  if (!entry) return;
  for (const channel of entry.channels.values()) {
    if (channel.state === 'pending') channel.controller?.abort?.(new Error('capture_ttl_expired'));
  }
  pageSummaryCaptures.delete(captureId);
}

async function captureNativeCompactPageSummary({
  args,
  captureArgs,
  rawRunner,
  probedForeground,
}) {
  const observedAtMs = Date.now();
  const [nativeAttempt, screenshotAttempt] = await Promise.all([
    capturePageEvidenceChannel(rawRunner, 'native-page-summary', {
      ...captureArgs,
      ...pageSummaryBudget(args),
      includeRawTree: true,
    }),
    capturePageEvidenceChannel(rawRunner, 'screenshot', captureArgs),
  ]);
  const native = nativeAttempt.value;
  if (
    !native
    || typeof native !== 'object'
    || native.ok !== true
    || !Array.isArray(native.elements)
    || typeof native.generation !== 'string'
    || !native.rawTree
    || typeof native.rawTree !== 'object'
    || native.rawTree.ok !== true
  ) {
    return { available: false, error: nativeAttempt.error || new Error('native compact page summary unavailable') };
  }

  const screenshot = screenshotAttempt.value;
  const foreground = screenshot?.foreground || probedForeground || null;
  const foregroundMatched = foregroundAttributionAvailable(foreground)
    && foreground.packageName === String(args.packageName);
  const frameCaptureComplete = Boolean(screenshot);
  const coherent = frameCaptureComplete && foregroundMatched;
  const reason = !frameCaptureComplete
    ? 'screenshot_capture_failed'
    : (!foregroundMatched ? 'foreground_changed_during_capture' : null);
  const summary = summarizeUiObservation({
    generation: native.generation,
    observedAtMs: Number(native.updatedAtMs) || observedAtMs,
    foreground,
    page: {
      surface: native.activity || foreground?.activity || 'native_foreground',
      state: coherent ? 'stable' : 'changed_during_capture',
      nodeCount: Number(native.nodeCount) || native.elements.length,
    },
    elements: native.elements,
    omittedElementCount: Number(native.omittedElementCount) || 0,
    changes: coherent ? { coherent: true } : {
      cause: 'capture',
      reason,
      coherent: false,
      frameCaptureComplete,
    },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  const namespace = pageSummaryEvidenceNamespace(args, observedAtMs);
  const compactNative = { ...native };
  delete compactNative.rawTree;
  const rawEvidence = [
    {
      command: 'tree',
      result: {
        ...native.rawTree,
        id: `${namespace}:${native.generation}:native-tree`,
        generation: native.generation,
        coherent,
        rawBytes: Buffer.byteLength(JSON.stringify(native.rawTree), 'utf8'),
        updatedAtMs: Number(native.updatedAtMs) || observedAtMs,
      },
    },
    {
      command: 'page-summary',
      result: {
        ...compactNative,
        id: `${namespace}:${native.generation}:native-compact`,
        coherent,
        updatedAtMs: Number(native.updatedAtMs) || observedAtMs,
      },
    },
  ];
  appendScreenshotPageEvidence(rawEvidence, screenshot, {
    namespace,
    generation: native.generation,
    coherent,
    observedAtMs,
  });
  return {
    available: true,
    result: {
      ok: true,
      source: 'native-compact-runtime',
      coherent,
      decisionReady: coherent,
      ...(!coherent && reason ? { decisionBlockReason: reason } : {}),
      capture: {
        mode: 'fast',
        endpoint: '/v1/view/page-summary',
        validation: 'single_device_traversal_single_frame',
        treeReads: 1,
        frameReads: 1,
        semanticChanged: false,
        failures: [nativeAttempt.failure, screenshotAttempt.failure].filter(Boolean),
      },
      ...summary,
      _pageSummaryEvidence: rawEvidence,
    },
  };
}

function emitPageSummaryProgress(progressContext, args, foreground) {
  if (!progressContext || typeof progressContext.emit !== 'function') return;
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  const attributionAvailable = foregroundAttributionAvailable(foreground);
  const foregroundPackageName = attributionAvailable ? foreground.packageName : null;
  const external = Boolean(
    targetPackageName
    && foregroundPackageName
    && foregroundPackageName !== targetPackageName,
  );
  const captureId = String(args.requestId || args.operationId || `page-summary-${Date.now()}`);
  const operationId = String(
    args.rootOperationId
    || progressContext.rootActionId
    || args.operationId
    || captureId,
  );
  const event = {
    type: 'intent.observation.progress',
    phase: 'observing',
    state: 'running',
    operationId,
    captureId,
    target: {
      ...(args.serial === undefined ? {} : { serial: String(args.serial) }),
      ...(targetPackageName ? { packageName: targetPackageName } : {}),
    },
    observation: {
      source: 'foreground-routing',
      observedAtMs: Date.now(),
      coherent: false,
      decisionReady: false,
      decisionBlockReason: attributionAvailable
        ? 'raw_evidence_pending'
        : 'foreground_attribution_unavailable',
      foreground: attributionAvailable ? {
        packageName: foreground.packageName,
        activity: foreground.activity || null,
        component: foreground.component || null,
      } : null,
      surface: {
        targetPackageName,
        foregroundPackageName,
        foregroundActivity: attributionAvailable ? foreground.activity || null : null,
        attributionAvailable,
        external,
        authorized: attributionAvailable && (!external || validExternalSurfaceLease(args)),
      },
      capture: {
        status: 'collecting_raw_evidence',
      },
      evidence: {
        tree: null,
        screenshot: null,
      },
    },
  };
  try {
    const pending = progressContext.emit(event);
    pending?.catch?.(() => {});
  } catch (_) {
    // Progress is advisory and persisted by the managed execution channel;
    // capture and its final fail-closed evidence remain authoritative.
  }
}

function startPageEvidenceChannel(rawRunner, channel, captureArgs) {
  return Promise.resolve()
    .then(() => rawRunner(channel, captureArgs))
    .then((value) => ({ value, failure: null, error: null }))
    .catch((error) => ({
      value: null,
      error,
      failure: {
        channel,
        error: String(error?.code || 'capture_failed').slice(0, 120),
        message: String(error?.message || error || 'capture failed').split(/\r?\n/, 1)[0].slice(0, 500),
      },
    }));
}

async function capturePageEvidenceChannel(rawRunner, channel, captureArgs) {
  return startPageEvidenceChannel(rawRunner, channel, captureArgs);
}

async function settleWithin(promise, timeoutMs) {
  let timeout = null;
  try {
    return await Promise.race([
      Promise.resolve(promise).then((value) => ({ settled: true, value })),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve({ settled: false, value: null }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function applyPageSummarySurfacePolicy(result, args, { routing, probedForeground } = {}) {
  if (!result || typeof result !== 'object') return result;
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  const treeForeground = targetPackageName
    ? firstAttributedForeground(
      probedForeground,
      foregroundFromObservedElements(result.coreElements, targetPackageName),
    )
    : probedForeground;
  const capturedAttributionAvailable = foregroundAttributionAvailable(result.foreground)
    || foregroundAttributionAvailable(treeForeground);
  const foreground = capturedAttributionAvailable
    ? (foregroundAttributionAvailable(result.foreground) ? result.foreground : treeForeground)
    : null;
  if (!foregroundAttributionAvailable(result.foreground) && foregroundAttributionAvailable(foreground)) {
    result.foreground = foreground;
  }
  const foregroundPackageName = foreground?.packageName || null;
  const external = Boolean(
    targetPackageName
    && foregroundPackageName
    && foregroundPackageName !== targetPackageName,
  );
  const authorized = capturedAttributionAvailable
    && (!external || validExternalSurfaceLease(args));
  result.surface = {
    targetPackageName,
    foregroundPackageName,
    foregroundActivity: foreground?.activity || null,
    attributionAvailable: capturedAttributionAvailable,
    external,
    authorized,
  };
  result.capture = {
    ...(result.capture && typeof result.capture === 'object' ? result.capture : {}),
    ...(routing ? { routing } : {}),
  };
  if (!capturedAttributionAvailable) {
    result.coherent = false;
    result.decisionReady = false;
    result.decisionBlockReason = result.decisionBlockReason || 'foreground_attribution_unavailable';
  } else if (result.coherent !== false && external && !authorized) {
    result.decisionReady = false;
    result.decisionBlockReason = 'external_foreground_unleased';
  }
  return result;
}

function foregroundAttributionAvailable(foreground) {
  return Boolean(
    foreground
    && typeof foreground === 'object'
    && foreground.ok !== false
    && typeof foreground.packageName === 'string'
    && foreground.packageName.length > 0,
  );
}

function firstAttributedForeground(...candidates) {
  return candidates.find((candidate) => foregroundAttributionAvailable(candidate)) || null;
}

function foregroundFromObservedElements(elements, targetPackageName) {
  const requested = String(targetPackageName || '').trim();
  if (!requested || !Array.isArray(elements)) return null;
  if (!elements.some((element) => element && element.packageName === requested)) return null;
  return {
    ok: true,
    packageName: requested,
    source: 'semantic-tree',
  };
}

function foregroundFromUiaTree(value, targetPackageName) {
  if (value == null) return null;
  let xml;
  try {
    xml = rawTreeValue(value);
  } catch (_) {
    return null;
  }
  if (!xml) return null;
  const requested = String(targetPackageName || '').trim();
  if (requested && xml.includes(`package="${requested}"`)) {
    return {
      ok: true,
      packageName: requested,
      source: 'uia-tree',
    };
  }
  const match = String(xml).match(/\bpackage="([^"]+)"/);
  if (!match || !match[1]) return null;
  return {
    ok: true,
    packageName: match[1],
    source: 'uia-tree',
  };
}

function foregroundFromNativePageSummary(value, targetPackageName) {
  const requested = String(targetPackageName || '').trim();
  const pkg = String(value?.app?.packageName || '').trim();
  if (!requested || !pkg || pkg !== requested) return null;
  return {
    ok: true,
    packageName: requested,
    source: 'native-page-summary',
  };
}

function validExternalSurfaceLease(args = {}) {
  const lease = args.externalSurfaceLease;
  if (!lease || typeof lease !== 'object' || Array.isArray(lease)) return false;
  const operationId = String(lease.operationId || '');
  const actionId = String(lease.actionId || '');
  if (!operationId || !actionId) return false;
  const rootOperationId = String(args.rootOperationId || '');
  return !rootOperationId || rootOperationId === operationId;
}

async function captureFlutterPageSummary({
  args,
  captureArgs,
  rawRunner,
  firstTree,
  firstCapturedAtMs,
  probedForeground = null,
}) {
  const firstGeneration = flutterPageGeneration(firstTree);
  const screenshotAttempt = await capturePageEvidenceChannel(rawRunner, 'screenshot', captureArgs);
  const screenshot = screenshotAttempt.value;
  const captureFailures = [screenshotAttempt.failure].filter(Boolean);
  const secondCapturedAtMs = Date.now();
  const secondFlutter = await tryFlutterTree(rawRunner, captureArgs);
  if (!secondFlutter.available && secondFlutter.error) {
    captureFailures.push({
      channel: 'flutter-tree',
      error: String(secondFlutter.error?.code || 'capture_failed').slice(0, 120),
      message: String(secondFlutter.error?.message || secondFlutter.error || 'capture failed')
        .split(/\r?\n/, 1)[0]
        .slice(0, 500),
    });
  }
  const secondTree = secondFlutter.available ? secondFlutter.value : null;
  const secondGeneration = secondTree ? flutterPageGeneration(secondTree) : null;
  const selectedTree = secondTree || firstTree;
  const selectedGeneration = secondGeneration || firstGeneration;
  const parsed = uiElementsFromFlutterTree(selectedTree, { maxNodes: 10_000 });
  const foreground = firstAttributedForeground(screenshot?.foreground, probedForeground);
  const foregroundPackage = foreground?.packageName || null;
  const foregroundMatched = foregroundAttributionAvailable(foreground)
    && foregroundPackage === String(args.packageName);
  const sourceStable = secondFlutter.available;
  const generationChanged = sourceStable && firstGeneration !== secondGeneration;
  const frameCaptureComplete = Boolean(screenshot);
  const coherent = frameCaptureComplete && sourceStable && !generationChanged && foregroundMatched;
  const reason = !frameCaptureComplete
    ? 'screenshot_capture_failed'
    : (!sourceStable
      ? 'tree_source_changed_during_capture'
      : (generationChanged
        ? 'capture_generation_changed'
        : (!foregroundMatched ? 'foreground_changed_during_capture' : null)));
  const observedAtMs = Date.now();
  const summary = summarizeUiObservation({
    generation: selectedGeneration,
    observedAtMs,
    foreground,
    page: {
      surface: foreground?.activity || foreground?.component || 'flutter_foreground',
      state: coherent ? 'stable' : 'changed_during_capture',
      nodeCount: parsed.totalNodeCount,
    },
    elements: parsed.elements,
    omittedElementCount: parsed.omittedElementCount,
    changes: coherent ? { coherent: true } : {
      cause: 'autonomous',
      reason,
      coherent: false,
      frameCaptureComplete,
      fromGeneration: firstGeneration,
      toGeneration: secondGeneration,
    },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  const namespace = pageSummaryEvidenceNamespace(args, observedAtMs);
  const rawEvidence = [];
  if (generationChanged) {
    rawEvidence.push({
      command: 'flutter-tree',
      result: rawFlutterTreeEvidenceResult(firstTree, {
        id: `${namespace}:${firstGeneration}:from-tree`,
        generation: firstGeneration,
        coherent: false,
        updatedAtMs: firstCapturedAtMs,
      }),
    });
  }
  rawEvidence.push({
    command: 'flutter-tree',
    result: rawFlutterTreeEvidenceResult(selectedTree, {
      id: `${namespace}:${selectedGeneration}:tree`,
      generation: selectedGeneration,
      coherent,
      updatedAtMs: secondTree ? secondCapturedAtMs : firstCapturedAtMs,
    }),
  });
  appendScreenshotPageEvidence(rawEvidence, screenshot, {
    namespace,
    generation: selectedGeneration,
    coherent,
    observedAtMs,
  });
  return {
    ok: true,
    source: 'flutter-runtime',
    coherent,
    decisionReady: coherent,
    ...(!coherent && reason ? { decisionBlockReason: reason } : {}),
    capture: {
      validation: 'double_tree_single_frame',
      treeReads: secondFlutter.available ? 2 : 1,
      frameReads: 1,
      semanticChanged: generationChanged,
      failures: captureFailures,
    },
    ...summary,
    _pageSummaryEvidence: rawEvidence,
  };
}

async function captureUiaPageSummary(args, captureArgs, rawRunner, initialCapture = null) {
  if (strictPageSummaryCoherence(args)) {
    return captureStrictUiaPageSummary(args, captureArgs, rawRunner, initialCapture);
  }
  return captureFastUiaPageSummary(args, captureArgs, rawRunner, initialCapture);
}

async function captureFastUiaPageSummary(args, captureArgs, rawRunner, initialCapture = null) {
  // UIAutomator starts a short-lived instrumentation process for every dump.
  // On real OEM devices that process dominates page-summary latency. Bracket a
  // single semantic tree with two cheaper screen frames instead: identical
  // frames prove that the visible surface did not render-change while the tree
  // was captured. If a frame moved, pay for a second tree only then: stable
  // semantics remain decision-ready while true semantic drift is explicit.
  const firstFrameCapturedAtMs = initialCapture?.firstFrameCapturedAtMs || Date.now();
  const firstScreenshotAttempt = initialCapture?.firstScreenshotAttempted
    ? {
      value: initialCapture.firstScreenshot || null,
      failure: initialCapture.firstScreenshotFailure || null,
    }
    : await capturePageEvidenceChannel(rawRunner, 'screenshot', captureArgs);
  const firstScreenshot = firstScreenshotAttempt.value;
  const captureFailures = [firstScreenshotAttempt.failure].filter(Boolean);
  // Snapshot the bytes before UIAutomator runs. Providers normally allocate
  // unique artifacts, but an explicit output path may be reused and
  // overwritten by the closing frame.
  const firstFrameBytes = screenshotFrameBytes(firstScreenshot);
  const firstRenderGeneration = screenshotGeneration(firstScreenshot, firstFrameBytes);
  const firstTreeCapturedAtMs = initialCapture?.firstTreeCapturedAtMs || Date.now();
  const firstTreeAttempt = initialCapture?.firstTreeAttemptPromise
    ? await initialCapture.firstTreeAttemptPromise
    : await startPageEvidenceChannel(rawRunner, 'uia-tree', captureArgs);
  if (firstTreeAttempt.failure) {
    captureFailures.push(firstTreeAttempt.failure);
    return captureUiaTreeFailurePageSummary({
      args,
      firstScreenshot,
      firstFrameCapturedAtMs,
      captureFailures,
    });
  }
  const firstRaw = rawTreeValue(firstTreeAttempt.value);
  const firstGeneration = pageGeneration(firstRaw);
  const firstParsed = uiElementsFromUiaXml(firstRaw, { maxNodes: 10_000 });
  // A failed first frame already makes this generation non-coherent. Return
  // the independently captured tree instead of spending another full ADB
  // timeout on a frame retry; the Intent can immediately request a fresh
  // observation if it still needs a complete screenshot pair.
  const secondScreenshotAttempt = firstScreenshot
    ? await capturePageEvidenceChannel(rawRunner, 'screenshot', captureArgs)
    : { value: null, failure: null, error: null, skipped: true };
  if (secondScreenshotAttempt.failure) captureFailures.push(secondScreenshotAttempt.failure);
  const screenshot = secondScreenshotAttempt.value || firstScreenshot;
  const frameCaptureComplete = Boolean(firstScreenshot && secondScreenshotAttempt.value);
  const renderFrameBytes = screenshotFrameBytes(screenshot);
  const renderGeneration = screenshotGeneration(screenshot, renderFrameBytes);
  const renderComparison = await compareScreenshotFrames(firstFrameBytes, renderFrameBytes);
  const renderChanged = renderComparison.comparable
    ? renderComparison.changed
    : (firstRenderGeneration !== null
      && renderGeneration !== null
      && firstRenderGeneration !== renderGeneration);
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  const treeForeground = firstAttributedForeground(
    foregroundFromUiaTree(firstRaw, targetPackageName),
    foregroundFromObservedElements(firstParsed.elements, targetPackageName),
  );
  const firstForeground = firstAttributedForeground(firstScreenshot?.foreground, treeForeground);
  const foreground = firstAttributedForeground(screenshot?.foreground, firstForeground, treeForeground);
  const firstForegroundAttributed = foregroundAttributionAvailable(firstForeground);
  const foregroundAttributed = foregroundAttributionAvailable(foreground);
  const foregroundStable = firstForegroundAttributed
    && foregroundAttributed
    && pageSummaryForegroundKey(firstForeground) === pageSummaryForegroundKey(foreground);
  let selectedRaw = firstRaw;
  let selectedGeneration = firstGeneration;
  let selectedTreeCapturedAtMs = firstTreeCapturedAtMs;
  let treeReads = 1;
  let semanticConfirmed = false;
  const foregroundComparable = firstForegroundAttributed && foregroundAttributed;
  if (renderChanged || (foregroundComparable && !foregroundStable)) {
    selectedTreeCapturedAtMs = Date.now();
    selectedRaw = rawTreeValue(await rawRunner('uia-tree', captureArgs));
    selectedGeneration = pageGeneration(selectedRaw);
    treeReads += 1;
    semanticConfirmed = true;
  }
  const semanticChanged = firstGeneration !== selectedGeneration;
  const parsed = selectedRaw === firstRaw
    ? firstParsed
    : uiElementsFromUiaXml(selectedRaw, { maxNodes: 10_000 });
  const treePackages = new Set(parsed.elements.map((element) => element.packageName).filter(Boolean));
  const firstForegroundMatched = pageSummaryForegroundMatchesTree(firstForeground, treePackages, true);
  const foregroundMatched = pageSummaryForegroundMatchesTree(foreground, treePackages, true);
  const coherent = frameCaptureComplete
    && !semanticChanged
    && firstForegroundMatched
    && foregroundMatched
    && foregroundStable;
  const attributionUnavailable = !firstForegroundAttributed || !foregroundAttributed;
  const reason = !frameCaptureComplete
    ? 'screenshot_capture_failed'
    : (attributionUnavailable
      ? 'foreground_attribution_unavailable'
      : (semanticChanged
        ? 'capture_generation_changed'
        : ((!firstForegroundMatched || !foregroundMatched || !foregroundStable)
          ? 'foreground_changed_during_capture'
          : (renderChanged ? 'render_changed_semantics_stable' : null))));
  const observedAtMs = Date.now();
  const summary = summarizeUiObservation({
    generation: selectedGeneration,
    observedAtMs,
    foreground,
    page: {
      surface: foreground?.activity || foreground?.component || 'android_foreground',
      state: coherent ? 'stable' : 'changed_during_capture',
      nodeCount: parsed.totalNodeCount,
    },
    elements: parsed.elements,
    omittedElementCount: parsed.omittedElementCount,
    changes: reason ? {
      cause: 'autonomous',
      reason,
      coherent,
      renderChanged,
      semanticChanged,
      frameCaptureComplete,
      fromGeneration: firstGeneration,
      toGeneration: selectedGeneration,
      fromRenderGeneration: firstRenderGeneration,
      toRenderGeneration: renderGeneration,
    } : { coherent: true },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  const namespace = pageSummaryEvidenceNamespace(args, observedAtMs);
  const rawEvidence = [];
  if (renderChanged || !coherent) {
    appendScreenshotPageEvidence(rawEvidence, firstScreenshot, {
      namespace: `${namespace}:from-frame`,
      generation: firstGeneration,
      coherent,
      observedAtMs: firstFrameCapturedAtMs,
    });
  }
  if (semanticChanged) {
    rawEvidence.push({
      command: 'uia-tree',
      result: rawTreeEvidenceResult(firstRaw, {
        id: `${namespace}:${firstGeneration}:from-tree`,
        generation: firstGeneration,
        coherent: false,
        updatedAtMs: firstTreeCapturedAtMs,
      }),
    });
  }
  rawEvidence.push({
    command: 'uia-tree',
    result: rawTreeEvidenceResult(selectedRaw, {
      id: `${namespace}:${selectedGeneration}:tree`,
      generation: selectedGeneration,
      coherent,
      updatedAtMs: selectedTreeCapturedAtMs,
    }),
  });
  appendScreenshotPageEvidence(rawEvidence, screenshot, {
    namespace,
    generation: selectedGeneration,
    coherent,
    observedAtMs,
  });
  return {
    ok: true,
    source: 'uiautomator',
    coherent,
    decisionReady: coherent,
    ...(!coherent && reason ? { decisionBlockReason: reason } : {}),
    capture: {
      validation: semanticConfirmed
        ? 'screenshot_bracket_semantic_confirmation'
        : 'screenshot_bracket',
      treeReads,
      frameReads: firstScreenshot ? 2 : 1,
      renderChanged,
      renderComparison,
      semanticChanged,
      foregroundStable,
      failures: captureFailures,
    },
    ...summary,
    _pageSummaryEvidence: rawEvidence,
  };
}

function captureUiaTreeFailurePageSummary({
  args,
  firstScreenshot,
  firstFrameCapturedAtMs,
  captureFailures,
}) {
  const observedAtMs = Date.now();
  const generation = screenshotGeneration(firstScreenshot)
    || pageGeneration(`tree-unavailable:${observedAtMs}`);
  const foreground = firstScreenshot?.foreground || null;
  const summary = summarizeUiObservation({
    generation,
    observedAtMs,
    foreground,
    page: {
      surface: foreground?.activity || foreground?.component || 'android_foreground',
      state: 'evidence_partial',
      nodeCount: null,
    },
    elements: [],
    omittedElementCount: 0,
    changes: {
      cause: 'capture_failure',
      reason: 'tree_capture_failed',
      coherent: false,
      frameCaptureComplete: Boolean(firstScreenshot),
    },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  const namespace = pageSummaryEvidenceNamespace(args, observedAtMs);
  const rawEvidence = [];
  appendScreenshotPageEvidence(rawEvidence, firstScreenshot, {
    namespace,
    generation,
    coherent: false,
    observedAtMs: firstFrameCapturedAtMs || observedAtMs,
  });
  return {
    ok: true,
    source: 'uiautomator',
    coherent: false,
    decisionReady: false,
    decisionBlockReason: 'tree_capture_failed',
    capture: {
      validation: 'partial_channels',
      treeReads: 1,
      frameReads: 1,
      renderChanged: null,
      semanticChanged: null,
      foregroundStable: null,
      failures: captureFailures,
    },
    ...summary,
    _pageSummaryEvidence: rawEvidence,
  };
}

async function captureStrictUiaPageSummary(args, captureArgs, rawRunner, initialCapture = null) {
  const targetPackageName = hasExplicitAndroidPackage(args) ? String(args.packageName) : null;
  let firstCapturedAtMs = initialCapture?.firstTreeCapturedAtMs || Date.now();
  let firstRaw = null;
  if (initialCapture?.firstTreeAttemptPromise) {
    const firstTreeAttempt = await initialCapture.firstTreeAttemptPromise;
    if (!firstTreeAttempt.failure && firstTreeAttempt.value != null) {
      firstRaw = rawTreeValue(firstTreeAttempt.value);
    }
  }
  if (firstRaw == null) {
    firstCapturedAtMs = Date.now();
    firstRaw = rawTreeValue(await rawRunner('uia-tree', captureArgs));
  }
  const firstGeneration = pageGeneration(firstRaw);
  const screenshotAttempt = await capturePageEvidenceChannel(rawRunner, 'screenshot', captureArgs);
  const screenshot = screenshotAttempt.value;
  const captureFailures = [screenshotAttempt.failure].filter(Boolean);
  const secondCapturedAtMs = Date.now();
  const secondRaw = rawTreeValue(await rawRunner('uia-tree', captureArgs));
  const secondGeneration = pageGeneration(secondRaw);
  const parsed = uiElementsFromUiaXml(secondRaw, { maxNodes: 10_000 });
  const foreground = firstAttributedForeground(
    screenshot?.foreground,
    foregroundFromUiaTree(secondRaw, targetPackageName),
  );
  const foregroundPackage = foreground?.packageName || null;
  const foregroundAttributed = foregroundAttributionAvailable(foreground);
  const treePackages = new Set(parsed.elements.map((element) => element.packageName).filter(Boolean));
  const foregroundMatched = foregroundAttributed
    && (treePackages.size === 0 || treePackages.has(foregroundPackage));
  const generationChanged = firstGeneration !== secondGeneration;
  const frameCaptureComplete = Boolean(screenshot);
  const coherent = frameCaptureComplete && !generationChanged && foregroundMatched;
  const reason = !frameCaptureComplete
    ? 'screenshot_capture_failed'
    : (!foregroundAttributed
      ? 'foreground_attribution_unavailable'
      : (generationChanged
        ? 'capture_generation_changed'
        : (!foregroundMatched ? 'foreground_changed_during_capture' : null)));
  const observedAtMs = Date.now();
  const summary = summarizeUiObservation({
    generation: secondGeneration,
    observedAtMs,
    foreground,
    page: {
      surface: foreground?.activity || foreground?.component || 'android_foreground',
      state: coherent ? 'stable' : 'changed_during_capture',
      nodeCount: parsed.totalNodeCount,
    },
    elements: parsed.elements,
    omittedElementCount: parsed.omittedElementCount,
    changes: coherent ? { coherent: true } : {
      cause: 'autonomous',
      reason,
      coherent: false,
      frameCaptureComplete,
      fromGeneration: firstGeneration,
      toGeneration: secondGeneration,
    },
    evidence: { tree: null, screenshot: null },
  }, pageSummaryBudget(args));
  const namespace = pageSummaryEvidenceNamespace(args, observedAtMs);
  const selectedTree = rawTreeEvidenceResult(secondRaw, {
    id: `${namespace}:${secondGeneration}:tree`,
    generation: secondGeneration,
    coherent,
    updatedAtMs: secondCapturedAtMs,
  });
  const rawEvidence = [];
  if (generationChanged) {
    rawEvidence.push({
      command: 'uia-tree',
      result: rawTreeEvidenceResult(firstRaw, {
        id: `${namespace}:${firstGeneration}:from-tree`,
        generation: firstGeneration,
        coherent: false,
        updatedAtMs: firstCapturedAtMs,
      }),
    });
  }
  rawEvidence.push({ command: 'uia-tree', result: selectedTree });
  appendScreenshotPageEvidence(rawEvidence, screenshot, {
    namespace,
    generation: secondGeneration,
    coherent,
    observedAtMs,
  });
  return {
    ok: true,
    source: 'uiautomator',
    coherent,
    decisionReady: coherent,
    ...(!coherent && reason ? { decisionBlockReason: reason } : {}),
    capture: {
      validation: 'double_tree',
      treeReads: 2,
      frameReads: 1,
      renderChanged: null,
      foregroundStable: foregroundMatched,
      failures: captureFailures,
    },
    ...summary,
    _pageSummaryEvidence: rawEvidence,
  };
}

function strictPageSummaryCoherence(args = {}) {
  const value = args.strictCoherence;
  return value === true || String(value || '').trim().toLowerCase() === 'true';
}

function screenshotGeneration(screenshot, frameBytes = null) {
  if (!screenshot || typeof screenshot !== 'object') return null;
  if (Buffer.isBuffer(frameBytes)) {
    return `sha256:${crypto.createHash('sha256').update(frameBytes).digest('hex').slice(0, 24)}`;
  }
  const inline = screenshot.content?.dataBase64 || screenshot.dataBase64;
  if (typeof inline === 'string' && inline.length > 0) {
    return `sha256:${crypto.createHash('sha256').update(Buffer.from(inline, 'base64')).digest('hex').slice(0, 24)}`;
  }
  if (typeof screenshot.path === 'string' && screenshot.path.length > 0) {
    try {
      return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(screenshot.path)).digest('hex').slice(0, 24)}`;
    } catch (_) {
      // Provider tests and remote providers may expose metadata without a
      // host-readable file. Fall through to a stable metadata fingerprint.
    }
  }
  const metadata = {
    width: screenshot.width ?? null,
    height: screenshot.height ?? null,
    foreground: screenshot.foreground ?? null,
    frameHash: screenshot.frameHash ?? screenshot.sha256 ?? null,
  };
  return `sha256:${crypto.createHash('sha256').update(stableGenerationJson(metadata)).digest('hex').slice(0, 24)}`;
}

function pageSummaryForegroundMatchesTree(foreground, treePackages, requireAttribution = false) {
  const packageName = foreground?.packageName;
  if (requireAttribution && !foregroundAttributionAvailable(foreground)) return false;
  return !packageName || treePackages.size === 0 || treePackages.has(packageName);
}

function pageSummaryForegroundKey(foreground) {
  if (!foreground || typeof foreground !== 'object') return null;
  return [
    foreground.packageName || '',
    foreground.activity || foreground.component || '',
  ].join('/');
}

function hasExplicitAndroidPackage(args = {}) {
  return args.packageName !== undefined
    && args.packageName !== null
    && String(args.packageName).trim().length > 0;
}

async function tryFlutterTree(rawRunner, captureArgs) {
  try {
    const value = await rawRunner('flutter-tree', captureArgs);
    return flutterTreeAvailable(value)
      ? { available: true, value }
      : { available: false, value: null };
  } catch (error) {
    return { available: false, value: null, error };
  }
}

function flutterTreeAvailable(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)) return false;
  const operable = value.operable;
  const semantics = value.semantics;
  return Boolean(
    operable && typeof operable === 'object' && operable.ok === true && Array.isArray(operable.nodes)
  ) || Boolean(
    semantics && typeof semantics === 'object' && semantics.ok === true
      && semantics.root && typeof semantics.root === 'object'
  );
}

function flutterPageGeneration(tree) {
  return sharedFlutterPageGeneration(tree);
}

function stableGenerationJson(value) {
  if (value === null || value === undefined) return JSON.stringify(value ?? null);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableGenerationJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => !/^(?:updated|observed|captured|timestamp|created)AtMs$/i.test(key))
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableGenerationJson(value[key])}`).join(',')}}`;
}

function rawFlutterTreeEvidenceResult(tree, metadata) {
  return {
    ...tree,
    rawBytes: Buffer.byteLength(JSON.stringify(tree), 'utf8'),
    ...metadata,
  };
}

function appendScreenshotPageEvidence(rawEvidence, screenshot, {
  namespace,
  generation,
  coherent,
  observedAtMs,
}) {
  if (!screenshot || typeof screenshot !== 'object' || !screenshot.path) return;
  rawEvidence.push({
    command: 'screenshot',
    result: {
      ...screenshot,
      id: screenshot.id || `${namespace}:${generation}:screenshot`,
      generation,
      coherent,
      updatedAtMs: screenshot.updatedAtMs || observedAtMs,
    },
  });
}

function pageSummaryCaptureArgs(args = {}) {
  const capture = { ...args };
  for (const key of [
    ...RAW_TREE_SHAPING_OPTIONS,
    'maxCoreElements',
    'maxContentBlocks',
    'maxTextCharacters',
    'maxTextBlockCharacters',
    'captureMode',
    'strictCoherence',
    'externalSurfaceLease',
    'history',
    'persisted',
    'factCursor',
    'throughCursor',
    'factId',
    'waitMs',
  ]) delete capture[key];
  const requestedAdbTimeoutMs = Number(capture.adbTimeoutMs);
  capture.adbTimeoutMs = Math.min(
    Number.isFinite(requestedAdbTimeoutMs) && requestedAdbTimeoutMs > 0
      ? requestedAdbTimeoutMs
      : PAGE_SUMMARY_ADB_TIMEOUT_MS,
    PAGE_SUMMARY_ADB_TIMEOUT_MS,
  );
  capture.uiaAttempts = 1;
  capture.uiaCleanupAdbTimeoutMs = PAGE_SUMMARY_UIA_CLEANUP_ADB_TIMEOUT_MS;
  capture.uiaLockTimeoutMs = PAGE_SUMMARY_UIA_LOCK_TIMEOUT_MS;
  // A page summary is observation-only. A slow or wedged evidence source must
  // fail closed instead of kicking the shared device transport, which would
  // invalidate every ADB forward and warm provider session on the serial.
  capture.adbTimeoutRecovery = false;
  // dumpsys window * shares the OPPO adbd with tree/screenshot reads and can
  // wedge the serial; page-summary must not issue it.
  capture.skipDumpsysForegroundProbe = true;
  return capture;
}

function pageSummaryBudget(args = {}) {
  return {
    maxCoreElements: args.maxCoreElements ?? DEFAULT_PAGE_SUMMARY_BUDGET.maxCoreElements,
    maxContentBlocks: args.maxContentBlocks ?? DEFAULT_PAGE_SUMMARY_BUDGET.maxContentBlocks,
    maxTextCharacters: args.maxTextCharacters ?? DEFAULT_PAGE_SUMMARY_BUDGET.maxTextCharacters,
    maxTextBlockCharacters: args.maxTextBlockCharacters ?? DEFAULT_PAGE_SUMMARY_BUDGET.maxTextBlockCharacters,
  };
}

function rawTreeValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.value === 'string') return value.value;
  const error = new Error('uia-tree did not return raw XML');
  error.code = 'raw_uia_tree_unavailable';
  throw error;
}

function rawTreeEvidenceResult(xml, metadata) {
  return {
    ok: true,
    value: String(xml),
    rawBytes: Buffer.byteLength(String(xml), 'utf8'),
    ...metadata,
  };
}

function pageGeneration(xml) {
  return `sha256:${crypto.createHash('sha256').update(String(xml)).digest('hex').slice(0, 24)}`;
}

function pageSummaryEvidenceNamespace(args, observedAtMs) {
  return String(args.requestId || args.operationId || `page-summary-${observedAtMs}`);
}

async function readFactHistoryWithWait(factRecorder, command, args = {}) {
  const requestedWaitMs = Number(args.waitMs || 0);
  const waitMs = Number.isFinite(requestedWaitMs)
    ? Math.max(0, Math.min(60_000, requestedWaitMs))
    : 0;
  const startedAtMs = Date.now();
  let queryArgs = { ...args };
  let result = factRecorder.readHistory(command, queryArgs);
  const canWait = waitMs > 0
    && !args.factId
    && !args.throughCursor
    && result?.ok === true
    && result.count === 0;
  if (!canWait) return result;

  const deadlineMs = startedAtMs + waitMs;
  while (Date.now() < deadlineMs) {
    const cursor = result?._factStore?.cursor;
    if (cursor) queryArgs = { ...queryArgs, factCursor: cursor };
    await delay(Math.min(25, Math.max(1, deadlineMs - Date.now())));
    result = factRecorder.readHistory(command, queryArgs);
    if (result?.ok !== true || result.count > 0) break;
  }
  const waitedMs = Math.max(0, Date.now() - startedAtMs);
  return {
    ...result,
    _factStore: {
      ...(result?._factStore || {}),
      waitedMs,
      timedOut: result?.ok === true && result.count === 0,
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mutationPersistenceRequiredResult({
  command,
  args,
  actionId,
  factRecorder,
  factStoreInitializationError,
}) {
  const timestampMs = Date.now();
  const factStore = factStoreInitializationError
    || compactFactStoreStatus(factRecorder)
    || { degraded: true, persistence: false, error: 'fact_store_unavailable' };
  const target = executionTargetSummary(args);
  const mode = String(args.verification || 'effect').toLowerCase() === 'dispatch'
    ? 'dispatch'
    : 'effect';
  return toolJson({
    ok: false,
    error: 'fact_store_persistence_required',
    message: 'Mutating operations require the segmented mmap FactStore; no target action was dispatched.',
    operationId: actionId,
    _feedback: {
      status: 'failed',
      target,
      dispatch: {
        command,
        requestId: args.requestId ?? null,
        serializedByTarget: true,
        durable: false,
        attempted: false,
      },
      timings: {
        requestedAtMs: timestampMs,
        startedAtMs: timestampMs,
        completedAtMs: timestampMs,
        queueWaitMs: 0,
        durationMs: 0,
      },
      evidence: [],
      facts: {
        ok: false,
        operationId: actionId,
        references: { tree: null, screenshot: null, all: [], action: null },
      },
      factStore,
      verdict: {
        status: 'failed',
        passed: false,
        mode,
        layers: {
          dispatch: { status: 'failed', transport: null },
          effect: { status: 'not_evaluated' },
          goal: { status: 'not_evaluated' },
        },
      },
    },
  }, true);
}

function pageSummaryPersistenceRequiredResult({
  command,
  args,
  actionId,
  factRecorder,
  factStoreInitializationError,
}) {
  const timestampMs = Date.now();
  const factStore = factStoreInitializationError
    || compactFactStoreStatus(factRecorder)
    || { degraded: true, persistence: false, error: 'fact_store_unavailable' };
  return toolJson({
    ok: false,
    error: 'page_summary_persistence_required',
    message: 'page-summary requires the segmented mmap FactStore so its complete raw tree and screenshot remain queryable.',
    operationId: actionId,
    _feedback: {
      status: 'inconclusive',
      target: executionTargetSummary(args),
      dispatch: {
        command,
        requestId: args.requestId ?? null,
        serializedByTarget: true,
        durable: false,
        attempted: false,
      },
      timings: {
        requestedAtMs: timestampMs,
        startedAtMs: timestampMs,
        completedAtMs: timestampMs,
        queueWaitMs: 0,
        durationMs: 0,
      },
      evidence: [],
      facts: {
        ok: false,
        operationId: actionId,
        references: { tree: null, screenshot: null, all: [], action: null },
      },
      factStore,
      verdict: {
        status: 'inconclusive',
        passed: false,
        mode: String(args.verification || 'effect').toLowerCase() === 'dispatch' ? 'dispatch' : 'effect',
        layers: {
          dispatch: { status: 'not_evaluated', transport: null },
          effect: { status: 'not_evaluated' },
          goal: { status: 'not_evaluated' },
        },
      },
    },
  }, true);
}

function factRecorderSupportsPersistence(factRecorder) {
  try {
    return factRecorder.status()?.persistence !== false;
  } catch (_) {
    return false;
  }
}

function actionIdForInvocation(args = {}) {
  if (args.rootOperationId !== undefined && args.rootOperationId !== null) return String(args.rootOperationId);
  if (args.rootActionId !== undefined && args.rootActionId !== null) return String(args.rootActionId);
  if (args.requestId !== undefined && args.requestId !== null) return String(args.requestId);
  internalActionSequence += 1;
  return `mcp-action-${process.pid}-${Date.now()}-${internalActionSequence}`;
}

function isMutationCommand(command, args = {}) {
  return mutationCommands.has(command)
    || (command === 'logcat' && (args.clear === true || args.clear === 'true'));
}

function completedActionTimings(timings, requestedAtMs) {
  if (timings && typeof timings === 'object') return { ...timings };
  const completedAtMs = Date.now();
  return {
    requestedAtMs,
    startedAtMs: requestedAtMs,
    completedAtMs,
    queueWaitMs: 0,
    durationMs: Math.max(0, completedAtMs - requestedAtMs),
  };
}

function actionTimelineFor(actionId, timings) {
  if (actionId === undefined || actionId === null || !timings) return [];
  return [{
    actionId: String(actionId),
    requestedAtMs: timings.requestedAtMs ?? null,
    startedAtMs: timings.startedAtMs ?? null,
    completedAtMs: timings.completedAtMs ?? null,
  }];
}

function wantsFactHistory(args = {}) {
  // Device-local mmap history flows through the existing provider command so
  // the target runtime can scan its own store. Host history remains the
  // default meaning of history=true/factCursor/factId.
  if (args.persisted === true || args.persisted === 'true') return false;
  return args.history === true
    || args.history === 'true'
    || args.factCursor !== undefined
    || args.factId !== undefined;
}

function attachRecordedFacts({
  factRecorder,
  command,
  args,
  result,
  historyRead,
  probeEvidence = [],
  actionId,
  actionTimeline = [],
}) {
  const feedback = result && typeof result === 'object' && !Buffer.isBuffer(result)
    ? result._feedback
    : null;
  const embeddedEvidence = result && Array.isArray(result._pageSummaryEvidence)
    ? result._pageSummaryEvidence
    : [];
  const supplementalEvidence = result && Array.isArray(result._pageSummarySupplementalEvidence)
    ? result._pageSummarySupplementalEvidence
    : [];
  if (result && typeof result === 'object') delete result._pageSummaryEvidence;
  if (result && typeof result === 'object') delete result._pageSummarySupplementalEvidence;
  if (command === 'page-summary' && !historyRead) {
    return attachRecordedPageSummaryFacts({
      factRecorder,
      args,
      result,
      feedback,
      embeddedEvidence,
      supplementalEvidence,
      probeEvidence,
      actionId,
      actionTimeline,
    });
  }
  const evidence = [];
  if (!historyRead) {
    for (const captured of embeddedEvidence) {
      evidence.push(...safeRecordEvidence(
        factRecorder,
        captured.command,
        args,
        captured.result,
        { actionId, actionTimeline },
      ));
    }
    if (command === 'page-summary') attachPageSummaryEvidence(result, evidence);
    evidence.push(...safeRecordEvidence(
      factRecorder,
      command,
      args,
      result,
      { actionId, actionTimeline },
    ));
  }
  for (const captured of probeEvidence) {
    evidence.push(...safeRecordEvidence(
      factRecorder,
      captured.command,
      args,
      captured.result,
      { actionId, actionTimeline },
    ));
  }
  const actionReference = safeRecordExecution(factRecorder, {
    command,
    args,
    result,
    feedback,
    actionId,
  });
  if (!feedback) return actionReference;
  feedback.evidence.push(...evidence);
  if (actionReference) feedback.evidence.push(actionReference);
  attachFeedbackFactContext(feedback, {
    command,
    args,
    evidence,
    actionReference,
    actionId,
    actionTimeline,
    result,
  });
  feedback.factStore = compactFactStoreStatus(factRecorder);
  return actionReference;
}

function attachRecordedPageSummaryFacts({
  factRecorder,
  args,
  result,
  feedback,
  embeddedEvidence,
  supplementalEvidence,
  probeEvidence,
  actionId,
  actionTimeline,
}) {
  const observationFacts = safeRecordObservation(factRecorder, {
    command: 'page-summary',
    args,
    operationId: actionId,
    generation: result?.generation,
    observedAtMs: result?.observedAtMs,
    coherent: result?.coherent !== false,
    decisionReady: result?.decisionReady !== false,
    decisionBlockReason: result?.decisionBlockReason,
    evidence: embeddedEvidence,
  });
  const rawReferences = Array.isArray(observationFacts?.references?.all)
    ? observationFacts.references.all
    : [];
  const supplementalReferences = [];
  for (const captured of supplementalEvidence) {
    supplementalReferences.push(...safeRecordEvidence(
      factRecorder,
      captured.command,
      args,
      captured.result,
      { actionId, actionTimeline },
    ));
  }
  attachPageSummaryEvidence(result, rawReferences);
  const rawEvidenceComplete = pageSummaryEvidencePersisted(result);
  if (!rawEvidenceComplete) markPageSummaryEvidenceFailure(result);

  // Persist the bounded summary and execution only after raw evidence
  // receipts have established the final outcome. Otherwise a partial capture
  // can return inconclusive while its durable execution fact incorrectly says
  // completed/ok=true.
  const summaryEvidence = safeRecordEvidence(
    factRecorder,
    'page-summary',
    args,
    pageSummaryFactRecord(result),
    { actionId, actionTimeline },
  );
  const summaryReference = summaryEvidence.find((reference) => (
    reference?.factId
    && reference.stream === 'page-summary'
    && reference.stored !== false
  )) || null;
  if (!summaryReference) {
    markPageSummaryEvidenceFailure(result);
  }
  if (summaryReference) {
    result.evidence = {
      ...(result.evidence || {}),
      summary: compactPageFactReference(summaryReference),
    };
  }
  const captureEntry = result?.capture?.deferred === true
    ? pageSummaryCaptures.get(String(result?.capture?.id || '')) || null
    : commitPageSummaryCaptureReferences(
      result?.capture?.id,
      [...rawReferences, ...supplementalReferences],
      summaryReference,
    );
  if (captureEntry && result?.capture) {
    result.capture.state = captureEntry.state;
    result.capture.channels = compactPageSummaryCaptureChannels(captureEntry);
  }
  const probeReferences = [];
  for (const captured of probeEvidence) {
    probeReferences.push(...safeRecordEvidence(
      factRecorder,
      captured.command,
      args,
      captured.result,
      { actionId, actionTimeline },
    ));
  }
  if (feedback) {
    feedback.evidence.push(...summaryEvidence, ...rawReferences, ...supplementalReferences, ...probeReferences);
    feedback.facts = compactPageObservationFacts(observationFacts, {
      summaryReference,
      complete: rawEvidenceComplete && Boolean(summaryReference),
    });
    feedback.factStore = compactFactStoreStatus(factRecorder);
  }
  const actionReference = safeRecordExecution(factRecorder, {
    command: 'page-summary',
    args,
    result,
    feedback,
    actionId,
  });
  if (feedback && actionReference) feedback.evidence.push(actionReference);
  return actionReference;
}

function pageSummaryFactRecord(result) {
  if (!result || typeof result !== 'object') return result;
  const summary = {};
  for (const key of [
    'ok', 'source', 'schemaVersion', 'generation', 'observedAtMs', 'foreground',
    'page', 'coreElements', 'contentPreview', 'omission', 'changes', 'coherent',
    'decisionReady', 'decisionBlockReason', 'surface', 'capture',
  ]) {
    if (result[key] !== undefined) summary[key] = result[key];
  }
  return summary;
}

function compactPageObservationFacts(facts, { summaryReference = null, complete = false } = {}) {
  if (!facts || typeof facts !== 'object') {
    return {
      ok: false,
      persisted: Boolean(summaryReference?.factId && summaryReference.stored !== false),
      coherent: false,
      decisionReady: false,
      decisionBlockReason: 'observation_not_persisted',
      references: {
        summary: compactPageFactReference(summaryReference),
        tree: null,
        screenshot: null,
      },
      queryRange: null,
      queries: {
        timeline: null,
        logs: null,
        network: null,
        state: null,
        deviceLogs: null,
      },
    };
  }
  const summaryPersisted = Boolean(summaryReference?.factId && summaryReference.stored !== false);
  const decisionReady = complete === true && facts.decisionReady === true;
  return {
    ok: complete === true && facts.ok === true,
    ...(complete === true ? {} : { persisted: summaryPersisted }),
    operationId: facts.operationId ?? null,
    targetId: facts.targetId ?? null,
    appId: facts.appId ?? null,
    generation: facts.generation ?? null,
    timestampMs: facts.timestampMs ?? null,
    coherent: facts.coherent !== false,
    decisionReady,
    ...(!decisionReady ? {
      decisionBlockReason: facts.decisionBlockReason || 'observation_evidence_unavailable',
    } : {}),
    references: {
      ...(complete === true ? {} : { summary: compactPageFactReference(summaryReference) }),
      tree: compactPageFactReference(facts.references?.tree),
      screenshot: compactPageFactReference(facts.references?.screenshot),
    },
    queryRange: compactPageFactQueryRange(facts.queryRange),
    queries: {
      tree: compactPageFactQuery(facts.queries?.tree),
      screenshot: compactPageFactQuery(facts.queries?.screenshot),
      timeline: compactPageFactQuery(facts.queries?.timeline),
      logs: compactPageFactQuery(facts.queries?.logs),
      network: compactPageFactQuery(facts.queries?.network),
      state: compactPageFactQuery(facts.queries?.state),
      deviceLogs: compactPageFactQuery(facts.queries?.deviceLogs),
    },
    ...(Array.isArray(facts.warnings) && facts.warnings.length > 0
      ? { warnings: facts.warnings.slice(0, 8).map((warning) => String(warning).slice(0, 300)) }
      : {}),
  };
}

function compactPageFactQueryRange(range) {
  if (!range || typeof range !== 'object') return null;
  return {
    actionId: range.actionId ?? null,
    fromObservedAtMs: range.fromObservedAtMs ?? null,
    toObservedAtMs: range.toObservedAtMs ?? null,
    partitions: Array.isArray(range.partitions) ? range.partitions.slice(0, 16) : [],
    throughGlobalSeq: range.throughGlobalSeq ?? null,
  };
}

function compactPageFactQuery(query) {
  if (!query || typeof query !== 'object') return null;
  const compact = {};
  for (const key of [
    'command', 'includeActions', 'history', 'actionId', 'fromObservedAtMs',
    'toObservedAtMs', 'factId', 'factCursor', 'throughCursor', 'serial',
    'packageName', 'port', 'deviceId', 'bundleId', 'runtimeUrl', 'sessionId',
    'targetId',
  ]) {
    if (query[key] !== undefined) compact[key] = query[key];
  }
  return compact;
}

function factQueryTarget(target = {}) {
  const keys = target.kind === 'ios'
    ? ['deviceId', 'bundleId', 'runtimeUrl']
    : (target.kind === 'web'
      ? ['sessionId', 'targetId']
      : ['serial', 'packageName', 'port']);
  return Object.fromEntries(keys
    .filter((key) => target[key] !== undefined && target[key] !== null && String(target[key]) !== '')
    .map((key) => [key, target[key]]));
}

function attachPageSummaryEvidence(result, references) {
  if (!result || typeof result !== 'object') return;
  const tree = references.filter((reference) => (
    reference?.stream === 'tree'
    || reference?.stream === 'uia-tree'
    || reference?.stream === 'flutter-tree'
    || reference?.stream === 'h5-dom'
  )).at(-1) || null;
  const screenshot = references.filter((reference) => (
    String(reference?.stream || '').includes('screenshot')
  )).at(-1) || null;
  if (!tree && !screenshot) return;
  result.evidence = {
    tree: compactPageFactReference(tree),
    screenshot: compactPageFactReference(screenshot),
  };
}

function compactPageFactReference(reference) {
  if (!reference) return null;
  return {
    factId: reference.factId,
    stream: reference.stream,
    stored: reference.stored !== false,
  };
}

function attachFeedbackFactContext(feedback, {
  command,
  args,
  evidence,
  actionReference,
  actionId,
  actionTimeline,
  result,
}) {
  if (!feedback || typeof feedback !== 'object') return;
  const treeReferences = evidence.filter((reference) => (
    reference?.stream === 'tree'
    || reference?.stream === 'uia-tree'
    || reference?.stream === 'flutter-tree'
    || reference?.stream === 'ios-tree'
    || reference?.stream === 'ios-uia-tree'
    || reference?.stream === 'ios-flutter-tree'
    || reference?.stream === 'web-dom'
  ));
  const screenshotReferences = evidence.filter((reference) => String(reference?.stream || '').includes('screenshot'));
  const tree = treeReferences.at(-1) || null;
  const screenshot = screenshotReferences.at(-1) || null;
  const timings = actionTimeline.at(-1) || {};
  const generation = feedback.ui?.snapshot?.generation || result?.generation || null;
  const targetScope = factQueryTarget(targetFor(command, args || {}));
  const scoped = {
    ...targetScope,
    history: true,
    actionId: actionId === undefined || actionId === null ? null : String(actionId),
    fromObservedAtMs: timings.requestedAtMs ?? null,
    toObservedAtMs: timings.completedAtMs ?? null,
  };
  const persistedReferences = [...evidence, actionReference].filter(Boolean);
  const requiredReferencesPresent = command === 'page-summary'
    ? Boolean(tree && screenshot)
    : persistedReferences.length > 0;
  const persisted = requiredReferencesPresent
    && persistedReferences.every((reference) => reference.stored !== false);
  const coherent = command === 'page-summary' ? result?.coherent !== false : true;
  const decisionReady = persisted && coherent;
  feedback.facts = {
    ok: persisted,
    operationId: scoped.actionId,
    generation,
    timestampMs: timings.completedAtMs ?? Date.now(),
    coherent,
    decisionReady,
    ...(!decisionReady ? {
      decisionBlockReason: !coherent
        ? 'observation_generation_incoherent'
        : 'observation_evidence_unavailable',
    } : {}),
    references: {
      tree,
      screenshot,
      all: evidence,
      action: actionReference || null,
    },
    queryRange: {
      actionId: scoped.actionId,
      fromObservedAtMs: scoped.fromObservedAtMs,
      toObservedAtMs: scoped.toObservedAtMs,
    },
    queries: {
      tree: tree ? {
        command: tree.stream,
        ...targetScope,
        history: true,
        factId: tree.factId,
      } : null,
      screenshot: screenshot ? {
        command: screenshot.stream,
        ...targetScope,
        history: true,
        factId: screenshot.factId,
      } : null,
      timeline: { command: 'events', includeActions: true, ...scoped },
      logs: { command: 'logs', ...scoped },
      network: { command: 'network', ...scoped },
      state: { command: 'state', ...scoped },
      deviceLogs: { command: 'logcat', ...scoped },
    },
  };
  if (feedback.ui?.snapshot?.page?.evidence) {
    feedback.ui.snapshot.page.evidence.tree = tree;
    feedback.ui.snapshot.page.evidence.screenshot = screenshot;
    feedback.ui.snapshot.page.evidence.query = feedback.facts.queries;
  }
}

function pageSummaryEvidencePersisted(result) {
  const evidence = result?.evidence;
  const treePersisted = Boolean(
    evidence?.tree?.factId
    && evidence.tree.stored !== false
  );
  if (result?.capture?.mode === 'fast') return treePersisted;
  return Boolean(
    treePersisted
    && evidence?.screenshot?.factId
    && evidence.screenshot.stored !== false
  );
}

function markPageSummaryEvidenceFailure(result) {
  if (!result || typeof result !== 'object') return;
  result.ok = false;
  result.error = 'page_summary_evidence_not_persisted';
  result.inconclusive = true;
  result.decisionReady = false;
  result.message = 'The short page summary was captured, but its complete raw tree or screenshot fact was not persisted.';
  if (result._feedback && typeof result._feedback === 'object') {
    result._feedback.status = 'inconclusive';
    result._feedback.outcome = executionOutcome(result);
    if (result._feedback.facts) {
      result._feedback.facts.ok = false;
      result._feedback.facts.decisionReady = false;
      result._feedback.facts.decisionBlockReason = 'observation_evidence_unavailable';
    }
  }
}

function compactPageSummaryFeedback(result) {
  if (!result || typeof result !== 'object' || !result._feedback) return;
  const feedback = result._feedback;
  result._feedback = {
    status: feedback.status,
    timings: feedback.timings,
    facts: feedback.facts,
    verdict: feedback.verdict,
    ...(feedback.observer ? { observer: feedback.observer } : {}),
    ...(feedback.idempotency ? { idempotency: feedback.idempotency } : {}),
  };
}

function safeRegisterObservation(collector, command, args, config = null) {
  if (!collector) return { collector: null, registration: null, error: null, config };
  try {
    const registration = collector.register(command, args);
    if (!registration || registration.ignored) {
      return { collector, registration: null, error: null, config };
    }
    return { collector, registration, error: null, config };
  } catch (error) {
    return {
      collector,
      registration: null,
      error: error.message || String(error),
      config,
    };
  }
}

function safeLookupObservation(collector, command, args, config = null) {
  if (!collector || typeof collector.lookup !== 'function') {
    return { collector: collector || null, registration: null, lookup: null, error: null, config };
  }
  try {
    const target = collector.lookup(command, args);
    return {
      collector,
      registration: null,
      lookup: target ? { target } : null,
      error: null,
      config,
    };
  } catch (error) {
    return {
      collector,
      registration: null,
      lookup: null,
      error: error.message || String(error),
      config,
    };
  }
}

async function safeUnregisterObservation(collector, command, args, config = null) {
  if (!collector) {
    return { collector: null, registration: null, unregistration: null, error: null, config };
  }
  if (typeof collector.unregister !== 'function') {
    return {
      collector,
      registration: null,
      unregistration: null,
      error: 'persistent observer does not support target removal',
      config,
    };
  }
  try {
    const unregistration = await collector.unregister(command, args);
    return { collector, registration: null, unregistration, error: null, config };
  } catch (error) {
    return {
      collector,
      registration: null,
      unregistration: null,
      error: error.message || String(error),
      config,
    };
  }
}

function noteObservationAction(observation, actionId, timings = {}) {
  const target = observation.registration?.target || observation.lookup?.target || null;
  if (!observation.collector || !target || actionId === undefined || actionId === null) {
    return;
  }
  try {
    observation.collector.noteAction(target, actionId, timings);
  } catch (error) {
    observation.error ||= error.message || String(error);
  }
}

function compactObservationStatus(observation) {
  if (observation.error) {
    return {
      running: false,
      degraded: true,
      error: observation.error,
      ...(observation.config ? {
        mode: observation.config.mode,
        channels: observation.config.channels,
      } : {}),
    };
  }
  if (!observation.collector) {
    return observation.config?.explicit
      ? { running: false, degraded: false, mode: observation.config.mode, channels: observation.config.channels }
      : null;
  }
  try {
    const observedTarget = observation.registration?.target
      || observation.lookup?.target
      || observation.unregistration?.target
      || null;
    if (!observedTarget) {
      return observation.config?.explicit
        ? {
          running: false,
          degraded: false,
          mode: observation.config.mode,
          channels: observation.config.channels,
          ...(observation.unregistration ? {
            unregistered: observation.unregistration.unregistered === true,
          } : {}),
        }
        : null;
    }
    const status = observation.collector.status();
    const key = observedTarget?.key || null;
    const target = Array.isArray(status.targets)
      ? status.targets.find((candidate) => key && candidate.key === key)
      : null;
    return {
      running: Boolean(status.running && target),
      mode: observation.config?.mode || 'auto',
      channels: target?.channels || observedTarget?.channels || observation.config?.channels || [],
      targetCount: Number(status.targetCount || 0),
      maxTargets: Number(status.maxTargets || 0),
      inactiveTargetTtlMs: Number(status.inactiveTargetTtlMs || 0),
      targetEvictions: Number(status.targetEvictions || 0),
      targetExpirations: Number(status.targetExpirations || 0),
      ...(observation.unregistration ? {
        unregistered: observation.unregistration.unregistered === true,
      } : {}),
      ...(target ? {
        target: {
          key: target.key,
          runtimeEpoch: target.runtimeEpoch ?? null,
          failureCount: Number(target.failureCount || 0),
          lastError: target.lastError ?? null,
          lastSuccessAtMs: target.lastSuccessAtMs ?? null,
          ...(target.deviceLog ? { deviceLog: target.deviceLog } : {}),
        },
      } : {}),
      ...(status.dropped ? { dropped: status.dropped } : {}),
    };
  } catch (error) {
    return { running: false, degraded: true, error: error.message || String(error) };
  }
}

function observationConfiguration(args = {}) {
  const explicit = args.observer !== undefined || args.observerChannels !== undefined;
  const rawMode = args.observer ?? process.env.AI_APP_BRIDGE_OBSERVER ?? 'auto';
  const mode = String(rawMode).trim().toLowerCase();
  if (!['auto', 'off', 'on'].includes(mode)) {
    throw new TypeError('observer must be auto, off, or on');
  }
  const rawChannels = args.observerChannels
    ?? process.env.AI_APP_BRIDGE_OBSERVER_CHANNELS
    ?? ['status', 'logs', 'network', 'state', 'events'];
  const requested = Array.isArray(rawChannels) ? rawChannels : String(rawChannels).split(',');
  const allowed = new Set(['status', 'logs', 'network', 'state', 'events', 'device-log']);
  const channels = [];
  for (const item of requested) {
    const value = String(item).trim().toLowerCase();
    if (!value) continue;
    const channel = value;
    if (!allowed.has(channel)) throw new TypeError(`unknown observer channel: ${item}`);
    if (!channels.includes(channel)) channels.push(channel);
  }
  return { mode, channels, explicit };
}

function executionOutcome(result) {
  if (!result || typeof result !== 'object' || Buffer.isBuffer(result)) {
    return { resultType: Buffer.isBuffer(result) ? 'buffer' : typeof result };
  }
  const outcome = {};
  for (const key of [
    'ok', 'error', 'action', 'source', 'transport', 'target', 'matched', 'activity',
    'component', 'windowType', 'x', 'y', 'handledDown', 'handledUp', 'verified',
    'inconclusive',
  ]) {
    if (result[key] !== undefined) outcome[key] = result[key];
  }
  return outcome;
}

function safeRecordEvidence(factRecorder, command, args, result, context) {
  try {
    return factRecorder.recordEvidence(command, args, result, context);
  } catch (error) {
    return [{ partition: 'index', stored: false, warning: `fact_evidence_write_failed:${error.message}` }];
  }
}

function safeRecordObservation(factRecorder, input) {
  if (!factRecorder || typeof factRecorder.recordObservation !== 'function') {
    return {
      ok: false,
      operationId: input?.operationId ?? null,
      generation: input?.generation ?? null,
      timestampMs: input?.observedAtMs ?? Date.now(),
      coherent: input?.coherent !== false,
      decisionReady: false,
      decisionBlockReason: 'observation_not_persisted',
      references: { tree: null, screenshot: null, all: [] },
      queryRange: null,
      queries: {},
      warnings: ['recordObservation:unavailable'],
    };
  }
  try {
    return factRecorder.recordObservation(input);
  } catch (error) {
    return {
      ok: false,
      operationId: input?.operationId ?? null,
      generation: input?.generation ?? null,
      timestampMs: input?.observedAtMs ?? Date.now(),
      coherent: input?.coherent !== false,
      decisionReady: false,
      decisionBlockReason: 'observation_not_persisted',
      references: { tree: null, screenshot: null, all: [] },
      queryRange: null,
      queries: {},
      warnings: [`recordObservation:${error.message || String(error)}`],
    };
  }
}

function safeRecordExecution(factRecorder, input) {
  try {
    const recorded = factRecorder.recordExecution(input);
    return {
      factId: recorded.factId,
      partition: 'action',
      stream: recorded.stream || 'execution',
      globalSeq: recorded.globalSeq,
      stored: recorded.stored,
      actionId: recorded.actionId,
      runtimeEpoch: recorded.runtimeEpoch,
      ...(recorded.deduplicated ? { deduplicated: true } : {}),
    };
  } catch (error) {
    return { partition: 'action', stored: false, warning: `fact_action_write_failed:${error.message}` };
  }
}

function compactFactStoreStatus(factRecorder) {
  try {
    const status = factRecorder.status();
    return {
      adapter: status.adapter,
      persistence: status.persistence,
      degraded: status.degraded,
      profile: status.profile,
      profileSelection: status.profileSelection,
      budgetBytes: status.budgetBytes,
      totalBytes: status.storage?.totalBytes,
      overQuota: status.storage?.overQuota,
      mmap: {
        enabled: status.adapter === 'segmented-mmap',
        implementation: 'segmented',
        bytes: status.storage?.mmapBytes || 0,
        budgetBytes: status.storage?.mmapBudgetBytes ?? status.budgetBytes ?? 0,
        overQuota: Boolean(status.storage?.overQuota),
        quotaScope: status.storage?.mmapQuotaScope || 'host-segmented-mmap',
      },
      ...(status.adapter === 'segmented-mmap' ? {
        projection: {
          adapter: status.index?.adapter,
          bytes: status.storage?.projectionBytes,
          budgetBytes: status.storage?.projectionBudgetBytes,
          overQuota: status.storage?.projectionOverQuota,
          quotaScope: status.storage?.projectionQuotaScope,
          mode: status.projectionFallback?.mode || 'sqlite',
          cleanupPending: Boolean(status.projectionFallback?.cleanupPending),
          independentFromMmap: status.storage?.independentBudgets,
          canEvictMmap: Boolean(status.storage?.crossStoreEviction),
        },
      } : {}),
    };
  } catch (error) {
    return { degraded: true, persistence: false, error: error.message };
  }
}

function getSharedFactRecorder() {
  if (sharedFactRecorder) return sharedFactRecorder;
  const storePath = process.env.AI_APP_BRIDGE_FACT_STORE_PATH;
  const profile = process.env.AI_APP_BRIDGE_FACT_STORE_PROFILE || 'auto';
  sharedFactStore = createFactStore({
    profile,
    ...(storePath ? { directory: storePath } : {}),
  });
  sharedFactRecorder = new FactRecorder({ store: sharedFactStore });
  if (!factStoreCloseInstalled) {
    factStoreCloseInstalled = true;
    process.once('exit', () => {
      try {
        const stopping = sharedObservationCollector?.stop();
        stopping?.catch?.(() => {});
      } catch (_) {
        // Process shutdown must not be blocked by observer cleanup.
      }
      try {
        sharedFactStore?.close();
      } catch (_) {
        // Process shutdown must not be blocked by FactStore cleanup.
      }
    });
  }
  return sharedFactRecorder;
}

function getSharedExecutionLedger(factRecorder) {
  if (sharedExecutionLedger) return sharedExecutionLedger;
  sharedExecutionLedger = new FactStoreExecutionLedger({ store: factRecorder.store });
  return sharedExecutionLedger;
}

function getSharedExecutionController() {
  if (sharedExecutionController) return sharedExecutionController;
  const recorder = getSharedFactRecorder();
  if (!factRecorderSupportsPersistence(recorder)) {
    const error = new Error('Intent and Script operations require the segmented mmap FactStore');
    error.code = 'fact_store_persistence_required';
    error.factStore = compactFactStoreStatus(recorder);
    throw error;
  }
  sharedExecutionController = new ManagedExecutionController({
    checkpointStore: new FactStoreExecutionCheckpointStore({ factStore: recorder.store }),
    recordProgress: (record) => {
      if (!recorder || typeof recorder.recordProgress !== 'function') return null;
      return recorder.recordProgress(record);
    },
    recordObservation: (observation) => {
      if (!recorder || typeof recorder.recordObservation !== 'function') {
        return { ok: false, error: 'fact_observation_sink_unavailable' };
      }
      return recorder.recordObservation(observation);
    },
  });
  return sharedExecutionController;
}

function getSharedObservationCollector(factRecorder) {
  if (!factRecorder) return null;
  if (sharedObservationCollector) return sharedObservationCollector;
  sharedObservationCollector = new ObservationCollector({
    rawRunner: runRawCommand,
    recordEvidence: (command, args, result, context) => {
      safeRecordEvidence(factRecorder, command, args, result, context);
    },
    recordDeviceLog: (args, batch, context) => {
      try {
        factRecorder.recordDeviceLog(args, batch, context);
      } catch (_) {
        // Background persistence must never fail a foreground command.
      }
    },
  });
  sharedObservationCollector.start();
  return sharedObservationCollector;
}

async function runRawCommand(command, args = {}) {
  const definition = commandByName.get(command);
  if (definition?.domain === 'ios') return iosProvider.run(command, args);
  if (definition?.domain === 'web') return webProvider.run(command, args);
  return executeCommand(command, {
    ...args,
    shutdownSignal: serverShutdownController.signal,
  });
}

async function executeScriptPlan(args = {}, runner = runBridgeChecked, context = {}) {
  const executor = new BatchExecutor({
    execute: runner,
    classify: (value, commandArgs = {}) => {
      const command = normalizeCommandName(value);
      return {
        command,
        known: commandByName.has(command),
        nested: command === 'batch',
        mutation: isMutationCommand(command, commandArgs),
      };
    },
    executionCore,
    sharedArgumentKeys: sharedRunArgKeys(),
    summarize: summarizeToolPayload,
    createBatchId: generatedBatchId,
  });
  const outcome = await executor.run(args, context);
  return toolJson(outcome.payload, outcome.isError);
}

async function runIntent(args = {}, dependencies = {}) {
  const name = normalizeIntentName(args.name || args.intent);
  if (!name) return toolJson({ ok: false, error: 'intent_name_required' }, true);
  const input = intentInputArgs(args);
  const executionMode = normalizedExecutionMode(args.executionMode ?? 'managed');
  if (!executionMode) {
    return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: args.executionMode }, true);
  }
  const operationArgs = {
    ...input,
    executionMode,
    operationId: args.operationId || input.operationId,
  };
  if (name === 'android.install_apk') return startManagedInstall(operationArgs, dependencies);
  if (name === 'android.ui_task') return startManagedUiTask(operationArgs, dependencies);
  return toolJson({ ok: false, error: 'unknown_intent', intent: name }, true);
}

async function startManagedUiTask(args = {}, dependencies = {}) {
  const executionMode = normalizedExecutionMode(args.executionMode ?? 'managed');
  if (!executionMode) {
    return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: args.executionMode }, true);
  }
  if (executionMode !== 'managed') {
    return toolJson({
      ok: false,
      error: 'ui_task_autonomous_policy_required',
      message: 'android.ui_task keeps semantic judgment with the Agent. Use managed mode, or use an explicitly authorized Script for autonomous execution.',
    }, true);
  }
  const managedArgs = mergeDefaultTargetArgs(args);
  const operationId = String(args.operationId || args.requestId || '').trim();
  try {
    normalizeUiTaskInput({
      ...managedArgs,
      operationId: operationId || 'generated-by-execution-controller',
    });
  } catch (error) {
    return toolJson({
      ok: false,
      error: error.code || error.message || 'invalid_ui_task_input',
      message: error.message || String(error),
    }, true);
  }

  let controller;
  try {
    controller = dependencies.executionController || getSharedExecutionController();
  } catch (error) {
    return executionControllerUnavailableResult(error, operationId);
  }
  const uiTaskArgs = { ...managedArgs, operationId };
  delete uiTaskArgs.executionMode;
  const snapshot = controller.start({
    operationId,
    kind: 'intent',
    name: 'android.ui_task',
    command: 'intent',
    args: managedArgs,
    target: executionTargetSummary(managedArgs),
    metadata: { planRevision: 1, intent: 'android.ui_task', executionMode },
    run: managedUiTaskRun(uiTaskArgs, dependencies),
  });
  return toolJson(snapshot);
}

function managedUiTaskRun(uiTaskArgs, dependencies = {}) {
  return async (sessionContext) => {
    const invoke = async (command, commandArgs) => {
      const toolResult = dependencies.runner
        ? await dependencies.runner(command, commandArgs, sessionContext)
        : await runBridgeChecked(command, commandArgs, { executionContext: sessionContext });
      const payload = parseToolJson(toolResult);
      if (toolResult?.isError === true) payload._toolError = true;
      return payload;
    };
    const result = await executeAndroidUiTaskIntent({
      input: {
        ...uiTaskArgs,
        operationId: sessionContext.rootActionId,
        planRevision: sessionContext.planRevision,
      },
      observe: ({ command, arguments: commandArgs }) => invoke(command, commandArgs),
      perform: ({ command, arguments: commandArgs }) => invoke(command, commandArgs),
      emit: sessionContext.emit,
      requestDecision: sessionContext.requestDecision,
      checkpoint: sessionContext.checkpoint,
      safePoint: sessionContext.safePoint,
      recordObservation: sessionContext.recordObservation,
      requireDecisionFacts: sessionContext.decisionFactsRequired,
      signal: sessionContext.signal,
    });
    return {
      state: result.execution?.status || managedTerminalState(result),
      result,
    };
  };
}

async function startManagedInstall(args = {}, dependencies = {}) {
  let controller;
  try {
    controller = dependencies.executionController || getSharedExecutionController();
  } catch (error) {
    return executionControllerUnavailableResult(error, args.operationId || args.requestId);
  }
  const managedArgs = mergeDefaultTargetArgs(args);
  const operationId = args.operationId || args.requestId;
  const installArgs = { ...args };
  const executionMode = normalizedExecutionMode(args.executionMode ?? 'managed');
  if (!executionMode) {
    return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: args.executionMode }, true);
  }
  delete installArgs.executionMode;
  delete installArgs.operationId;
  const snapshot = controller.start({
    operationId,
    kind: 'intent',
    name: 'android.install_apk',
    command: 'install-apk',
    args: managedArgs,
    target: executionTargetSummary(managedArgs),
    metadata: { planRevision: 1, intent: 'android.install_apk', executionMode },
    run: async (sessionContext) => {
      // The operation id indexes the whole Intent timeline. The provider
      // request id is a distinct, deterministic idempotency key for the one
      // mutating install dispatch inside that Intent. Reusing the root id here
      // lets execution progress/checkpoint facts collide with a durable
      // provider retry after restart and can falsely report request_ambiguous.
      const providerRequestId = executionCore.deriveStepRequestId(
        sessionContext.rootActionId,
        'intent_android_install_apk_transport',
      );
      const runtimeArgs = {
        ...installArgs,
        requestId: providerRequestId,
        rootOperationId: sessionContext.rootActionId,
        rootActionId: sessionContext.rootActionId,
        decisionPolicy: installArgs.decisionPolicy
          || (executionMode === 'autonomous' ? 'trusted-auto' : 'agent'),
      };
      const toolResult = dependencies.runner
        ? await dependencies.runner('install-apk', runtimeArgs, sessionContext)
        : await runBridgeChecked('install-apk', runtimeArgs, { executionContext: sessionContext });
      const payload = parseToolJson(toolResult);
      return {
        state: payload.execution?.status || managedTerminalState(payload),
        result: payload,
      };
    },
  });
  return toolJson(snapshot);
}

async function startManagedBatch(args = {}, dependencies = {}) {
  let controller;
  try {
    controller = dependencies.executionController || getSharedExecutionController();
  } catch (error) {
    return executionControllerUnavailableResult(error, args.operationId || args.requestId);
  }
  const operationId = args.operationId || args.requestId;
  const managedArgs = mergeDefaultTargetArgs(args);
  const batchArgs = { ...args };
  const executionMode = normalizedExecutionMode(args.executionMode ?? 'managed');
  if (!executionMode) {
    return toolJson({ ok: false, error: 'invalid_execution_mode', executionMode: args.executionMode }, true);
  }
  const targetPlan = resolveManagedScriptTarget(managedArgs, { enforceRoot: true });
  if (targetPlan.ok === false) {
    return toolJson({
      ...targetPlan,
      ...(operationId === undefined || operationId === null
        ? {}
        : { operationId: String(operationId) }),
    }, true);
  }
  delete batchArgs.executionMode;
  delete batchArgs.operationId;
  const snapshot = controller.start({
    operationId,
    kind: 'script',
    name: 'batch',
    command: 'batch',
    args: managedArgs,
    target: targetPlan.target,
    metadata: { planRevision: Number(args.planRevision || 1), executionMode },
    run: managedBatchRun(batchArgs, dependencies),
  });
  return toolJson(snapshot);
}

function managedBatchRun(batchArgs, dependencies = {}, { continuation = false } = {}) {
  return async (sessionContext) => {
    const stepRunner = async (command, stepArgs) => {
      const executionContext = scriptStepExecutionContext(sessionContext, command, stepArgs);
      return dependencies.runner
        ? dependencies.runner(command, stepArgs, executionContext)
        : runBridgeChecked(command, stepArgs, { executionContext });
    };
    const recipeContext = continuation
      ? Object.fromEntries(Object.entries(sessionContext).filter(([key]) => key !== 'recovery'))
      : sessionContext;
    const toolResult = await executeScriptPlan(batchArgs, stepRunner, recipeContext);
    const payload = parseToolJson(toolResult);
    return {
      state: managedTerminalState(payload),
      result: payload,
    };
  };
}

function scriptStepExecutionContext(sessionContext, command, stepArgs = {}) {
  const stepActionId = stepArgs.stepActionId === undefined || stepArgs.stepActionId === null
    ? null
    : String(stepArgs.stepActionId);
  const rootActionId = String(
    stepArgs.rootOperationId
    || stepArgs.rootActionId
    || sessionContext.rootActionId,
  );
  return Object.freeze({
    ...sessionContext,
    rootActionId,
    stepActionId,
    emit: (event = {}) => sessionContext.emit({
      ...event,
      rootActionId,
      ...(event.stepActionId || !stepActionId ? {} : { stepActionId }),
    }),
    checkpoint: (checkpoint = {}) => sessionContext.checkpoint({
      ...checkpoint,
      ...(checkpoint.stepActionId || !stepActionId ? {} : { stepActionId }),
    }),
    ...(typeof sessionContext.recordObservation === 'function' ? {
      recordObservation: (observation = {}) => sessionContext.recordObservation({
        ...observation,
        command,
        args: progressTargetArgs(stepArgs),
        target: executionTargetSummary(stepArgs),
      }),
    } : {}),
  });
}

async function runExecutionControl(args = {}, dependencies = {}) {
  let controller;
  try {
    controller = dependencies.executionController || getSharedExecutionController();
  } catch (error) {
    return executionControllerUnavailableResult(error, args.operationId);
  }
  let controlOptions = {};
  const operation = String(args.operation || args.action || 'status').trim().toLowerCase();
  if (operation === 'resume') {
    const current = await controller.control({
      operation: 'status',
      operationId: args.operationId,
      afterSequence: 0,
      limit: 1,
      waitMs: 0,
    });
    if (current.ok === false) return toolJson(current, true);
    if (current.state === 'interrupted') {
      const prepared = prepareExecutionContinuation(current, args, dependencies);
      if (prepared.error) return toolJson(prepared, true);
      controlOptions = { continuation: prepared.continuation };
    }
  }
  const result = await controller.control(args, controlOptions);
  const transportResult = operation === 'status'
    ? compactExecutionStatus(result, {
      afterSequence: args.afterSequence ?? args.cursor ?? 0,
      incrementalRequested: args.afterSequence !== undefined || args.cursor !== undefined,
    })
    : result;
  return toolJson(transportResult, transportResult.ok === false);
}

const EXECUTION_STATUS_MAX_CORE_ELEMENTS = 32;
const EXECUTION_STATUS_MAX_CONTENT_BLOCKS = 12;
const EXECUTION_STATUS_DEFAULT_EVENT_LIMIT = 12;
const EXECUTION_STATUS_INCREMENTAL_EVENT_LIMIT = 32;

/**
 * Bound the MCP representation without changing the durable in-process
 * session. A decision is kept complete enough for the Agent to act, while
 * event history carries only pointers to the same evidence instead of
 * serializing the current page two additional times.
 */
function compactExecutionStatus(status, {
  afterSequence = 0,
  incrementalRequested = false,
} = {}) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return status;
  const cursor = nonNegativeExecutionSequence(afterSequence);
  const rawEvents = Array.isArray(status.events) ? status.events : [];
  const eventLimit = incrementalRequested
    ? EXECUTION_STATUS_INCREMENTAL_EVENT_LIMIT
    : EXECUTION_STATUS_DEFAULT_EVENT_LIMIT;
  const selectedEvents = incrementalRequested
    ? rawEvents.slice(0, eventLimit)
    : rawEvents.slice(-eventLimit);
  const events = selectedEvents.map(compactExecutionEvent);
  const eventHistoryOmitted = Math.max(0, rawEvents.length - selectedEvents.length);
  const eventCursor = events.length > 0
    ? nonNegativeExecutionSequence(events.at(-1)?.sequence)
    : cursor;
  const pending = status.pendingDecision && typeof status.pendingDecision === 'object'
    ? status.pendingDecision
    : null;
  const pendingSequence = executionDecisionSequence(pending?.decisionId);
  const pendingAlreadyDelivered = pending !== null
    && cursor > 0
    && pendingSequence !== null
    && cursor >= pendingSequence;
  return {
    ...status,
    statusFormat: 'compact-v1',
    events,
    eventCursor,
    ...(eventHistoryOmitted > 0 ? { eventHistoryOmitted } : {}),
    hasMore: status.hasMore === true || (incrementalRequested && eventHistoryOmitted > 0),
    pendingDecision: pending === null
      ? null
      : (pendingAlreadyDelivered
        ? compactUnchangedPendingDecision(pending)
        : compactPendingDecision(pending)),
  };
}

function compactExecutionEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const compact = {};
  for (const [key, value] of Object.entries(event)) {
    if (key === 'observation') {
      compact.observation = compactExecutionObservationReference(value);
    } else if (key === 'evidence') {
      compact.evidence = compactExecutionEvidenceReference(value);
    } else if (key === 'facts') {
      compact.facts = compactExecutionDecisionFacts(value, { includeQueries: false });
    } else if (key === 'decision') {
      compact.decision = compactExecutionDecisionReference(value);
    } else if (key === 'result') {
      compact.result = compactExecutionResultSummary(value);
    } else {
      compact[key] = boundedExecutionTransportValue(value, 0);
    }
  }
  return compact;
}

function compactPendingDecision(pending) {
  return compactDefinedExecutionFields({
    decisionId: boundedExecutionText(pending.decisionId, 512),
    reason: boundedExecutionText(pending.reason, 500),
    choices: compactExecutionChoices(pending.choices),
    evidence: compactExecutionDecisionEvidence(pending.evidence),
    facts: compactExecutionDecisionFacts(pending.facts, { includeQueries: false }),
    metrics: boundedExecutionTransportValue(pending.metrics, 0),
    requestedAtMs: finiteExecutionNumber(pending.requestedAtMs),
    timeoutMs: finiteExecutionNumber(pending.timeoutMs),
    hardTimeoutMs: finiteExecutionNumber(pending.hardTimeoutMs),
    hardDeadlineAtMs: finiteExecutionNumber(pending.hardDeadlineAtMs),
    responseOverdueAtMs: finiteExecutionNumber(pending.responseOverdueAtMs),
  });
}

function compactUnchangedPendingDecision(pending) {
  return compactDefinedExecutionFields({
    decisionId: boundedExecutionText(pending.decisionId, 512),
    reason: boundedExecutionText(pending.reason, 500),
    unchanged: true,
    facts: compactExecutionDecisionFacts(pending.facts, { includeQueries: false }),
    requestedAtMs: finiteExecutionNumber(pending.requestedAtMs),
    hardDeadlineAtMs: finiteExecutionNumber(pending.hardDeadlineAtMs),
    responseOverdueAtMs: finiteExecutionNumber(pending.responseOverdueAtMs),
  });
}

function compactExecutionDecisionReference(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
    return boundedExecutionTransportValue(decision, 0);
  }
  return compactDefinedExecutionFields({
    decisionId: boundedExecutionText(decision.decisionId, 512),
    reason: boundedExecutionText(decision.reason, 500),
    choices: compactExecutionChoices(decision.choices),
    evidence: compactExecutionEvidenceReference(decision.evidence),
    facts: compactExecutionDecisionFacts(decision.facts, { includeQueries: false }),
    requestedAtMs: finiteExecutionNumber(decision.requestedAtMs),
    timeoutMs: finiteExecutionNumber(decision.timeoutMs),
    hardTimeoutMs: finiteExecutionNumber(decision.hardTimeoutMs),
    hardDeadlineAtMs: finiteExecutionNumber(decision.hardDeadlineAtMs),
  });
}

function compactExecutionChoices(choices) {
  if (!Array.isArray(choices)) return undefined;
  return choices.slice(0, 32).map((choice, index) => {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
      return { id: boundedExecutionText(choice ?? `choice_${index + 1}`, 160) };
    }
    return compactDefinedExecutionFields({
      id: boundedExecutionText(choice.id ?? `choice_${index + 1}`, 160),
      label: boundedExecutionText(choice.label, 240),
      description: boundedExecutionText(choice.description, 700),
    });
  });
}

function compactExecutionDecisionEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return boundedExecutionTransportValue(evidence, 0);
  }
  const compact = {};
  for (const [key, value] of Object.entries(evidence).slice(0, 32)) {
    if (key === 'page') compact.page = compactExecutionDecisionPage(value);
    else compact[key] = boundedExecutionTransportValue(value, 0);
  }
  return compact;
}

function compactExecutionDecisionPage(page) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) {
    return boundedExecutionTransportValue(page, 0);
  }
  return compactDefinedExecutionFields({
    schemaVersion: finiteExecutionNumber(page.schemaVersion),
    source: boundedExecutionText(page.source, 120),
    generation: boundedExecutionText(page.generation, 512),
    observedAtMs: finiteExecutionNumber(page.observedAtMs),
    coherent: typeof page.coherent === 'boolean' ? page.coherent : undefined,
    decisionReady: typeof page.decisionReady === 'boolean' ? page.decisionReady : undefined,
    inconclusive: page.inconclusive === true ? true : undefined,
    decisionBlockReason: boundedExecutionText(page.decisionBlockReason, 500),
    foreground: boundedExecutionTransportValue(page.foreground, 0),
    surface: boundedExecutionTransportValue(page.surface, 0),
    page: boundedExecutionTransportValue(page.page, 0),
    coreElements: Array.isArray(page.coreElements)
      ? page.coreElements.slice(0, EXECUTION_STATUS_MAX_CORE_ELEMENTS).map(compactExecutionCoreElement)
      : [],
    contentPreview: Array.isArray(page.contentPreview)
      ? page.contentPreview.slice(0, EXECUTION_STATUS_MAX_CONTENT_BLOCKS).map(compactExecutionContentBlock)
      : [],
    omission: boundedExecutionTransportValue(page.omission, 0),
    changes: boundedExecutionTransportValue(page.changes, 0),
    capture: boundedExecutionTransportValue(page.capture, 0),
    evidence: compactExecutionFactReferences(page.evidence),
  });
}

function compactExecutionCoreElement(element) {
  if (!element || typeof element !== 'object' || Array.isArray(element)) return null;
  if (element.kind === 'omitted') return boundedExecutionTransportValue(element, 0);
  return compactDefinedExecutionFields({
    kind: boundedExecutionText(element.kind, 64),
    id: boundedExecutionText(element.id, 240),
    key: boundedExecutionText(element.key, 512),
    label: boundedExecutionText(element.label, 180),
    role: boundedExecutionText(element.role, 80),
    actionable: typeof element.actionable === 'boolean' ? element.actionable : undefined,
    enabled: typeof element.enabled === 'boolean' ? element.enabled : undefined,
    resourceId: boundedExecutionText(element.resourceId, 320),
    bounds: compactExecutionBounds(element.bounds),
    semanticHint: boundedExecutionText(element.semanticHint, 120),
    semanticConfidence: boundedExecutionText(element.semanticConfidence, 80),
    secure: element.secure === true ? true : undefined,
  });
}

function compactExecutionContentBlock(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  if (block.kind === 'omitted') return boundedExecutionTransportValue(block, 0);
  return compactDefinedExecutionFields({
    kind: boundedExecutionText(block.kind, 64),
    key: boundedExecutionText(block.key, 512),
    role: boundedExecutionText(block.role, 80),
    text: boundedExecutionText(block.text, 200),
    count: finiteExecutionNumber(block.count),
    characterCount: finiteExecutionNumber(block.characterCount),
    originalCharacterCount: finiteExecutionNumber(block.originalCharacterCount),
    truncated: block.truncated === true ? true : undefined,
    bounds: compactExecutionBounds(block.bounds),
  });
}

function compactExecutionDecisionFacts(facts, { includeQueries }) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return undefined;
  const queries = includeQueries && facts.queries && typeof facts.queries === 'object'
    ? Object.fromEntries(Object.entries(facts.queries).slice(0, 8).map(([name, query]) => [
      boundedExecutionText(name, 80),
      compactExecutionFactQuery(query),
    ]))
    : undefined;
  return compactDefinedExecutionFields({
    ok: typeof facts.ok === 'boolean' ? facts.ok : undefined,
    persisted: typeof facts.persisted === 'boolean' ? facts.persisted : undefined,
    coherent: typeof facts.coherent === 'boolean' ? facts.coherent : undefined,
    decisionReady: typeof facts.decisionReady === 'boolean' ? facts.decisionReady : undefined,
    decisionBlockReason: boundedExecutionText(facts.decisionBlockReason, 500),
    operationId: boundedExecutionText(facts.operationId, 512),
    targetId: boundedExecutionText(facts.targetId, 512),
    appId: boundedExecutionText(facts.appId, 512),
    generation: boundedExecutionText(facts.generation, 512),
    timestampMs: finiteExecutionNumber(facts.timestampMs),
    references: compactExecutionFactReferences(facts.references),
    queryRange: boundedExecutionTransportValue(facts.queryRange, 0),
    queries,
    warnings: Array.isArray(facts.warnings)
      ? facts.warnings.slice(0, 8).map((warning) => boundedExecutionText(warning, 240))
      : undefined,
  });
}

function compactExecutionFactReferences(references) {
  if (!references || typeof references !== 'object' || Array.isArray(references)) return undefined;
  const compact = {};
  for (const [name, reference] of Object.entries(references).slice(0, 32)) {
    if (Array.isArray(reference)) {
      compact[boundedExecutionText(name, 80)] = reference
        .slice(0, 32)
        .map(compactExecutionFactReference)
        .filter(Boolean);
    } else {
      compact[boundedExecutionText(name, 80)] = compactExecutionFactReference(reference);
    }
  }
  return compact;
}

function compactExecutionFactReference(reference) {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return null;
  return compactDefinedExecutionFields({
    factId: boundedExecutionText(reference.factId, 512),
    stream: boundedExecutionText(reference.stream, 120),
    partition: boundedExecutionText(reference.partition, 120),
    runtimeEpoch: boundedExecutionText(reference.runtimeEpoch, 240),
    actionId: boundedExecutionText(reference.actionId, 512),
    globalSeq: finiteExecutionNumber(reference.globalSeq),
    stored: typeof reference.stored === 'boolean' ? reference.stored : undefined,
  });
}

function compactExecutionFactQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return null;
  const compact = {};
  for (const key of [
    'command', 'factId', 'actionId', 'factCursor', 'throughCursor', 'serial',
    'packageName', 'deviceId', 'bundleId', 'runtimeUrl', 'sessionId', 'targetId',
  ]) {
    if (query[key] !== undefined && query[key] !== null) {
      compact[key] = boundedExecutionText(query[key], key.includes('Cursor') ? 160 : 320);
    }
  }
  for (const key of ['fromObservedAtMs', 'toObservedAtMs', 'port']) {
    if (Number.isFinite(Number(query[key]))) compact[key] = Number(query[key]);
  }
  for (const key of ['history', 'includeActions']) {
    if (typeof query[key] === 'boolean') compact[key] = query[key];
  }
  return compact;
}

function compactExecutionObservationReference(observation) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
    return boundedExecutionTransportValue(observation, 0);
  }
  const page = observation.page && typeof observation.page === 'object'
    ? observation.page
    : observation;
  return compactDefinedExecutionFields({
    generation: boundedExecutionText(observation.generation ?? page.generation, 512),
    observedAtMs: finiteExecutionNumber(observation.observedAtMs ?? page.observedAtMs),
    coherent: typeof observation.coherent === 'boolean' ? observation.coherent : undefined,
    decisionReady: typeof observation.decisionReady === 'boolean' ? observation.decisionReady : undefined,
    decisionBlockReason: boundedExecutionText(observation.decisionBlockReason, 500),
    foreground: boundedExecutionTransportValue(page.foreground, 0),
    page: boundedExecutionTransportValue(page.page, 0),
    evidence: compactExecutionFactReferences(page.evidence),
    facts: compactExecutionDecisionFacts(observation.facts, { includeQueries: false }),
  });
}

function compactExecutionEvidenceReference(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return boundedExecutionTransportValue(evidence, 0);
  }
  const page = evidence.page && typeof evidence.page === 'object' ? evidence.page : null;
  return compactDefinedExecutionFields({
    goal: boundedExecutionText(evidence.goal, 1_000),
    iteration: finiteExecutionNumber(evidence.iteration),
    generation: boundedExecutionText(page?.generation ?? evidence.generation, 512),
    references: compactExecutionFactReferences(page?.evidence ?? evidence.references),
  });
}

function compactExecutionResultSummary(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return boundedExecutionTransportValue(result, 0);
  }
  const summary = {};
  for (const key of ['ok', 'status', 'state', 'reason', 'error']) {
    if (result[key] !== undefined) summary[key] = boundedExecutionTransportValue(result[key], 0);
  }
  for (const key of [
    'passed', 'failed', 'inconclusive', 'ambiguous', 'skipped', 'requiredFailed',
    'optionalFailed', 'stepCount', 'durationMs',
  ]) {
    if (Number.isFinite(Number(result[key]))) summary[key] = Number(result[key]);
  }
  return summary;
}

function compactExecutionBounds(bounds) {
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) return undefined;
  const keys = ['left', 'top', 'right', 'bottom'];
  if (!keys.every((key) => Number.isFinite(Number(bounds[key])))) return undefined;
  return Object.fromEntries(keys.map((key) => [key, Number(bounds[key])]));
}

function boundedExecutionTransportValue(value, depth) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return boundedExecutionText(value, 500);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value)) return { type: 'buffer', byteLength: value.length };
  if (depth >= 4) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((entry) => boundedExecutionTransportValue(entry, depth + 1));
  }
  if (typeof value !== 'object') return boundedExecutionText(value, 500);
  return Object.fromEntries(Object.entries(value).slice(0, 32)
    .filter(([, entry]) => typeof entry !== 'function' && typeof entry !== 'symbol')
    .map(([key, entry]) => [
      boundedExecutionText(key, 120),
      boundedExecutionTransportValue(entry, depth + 1),
    ]));
}

function compactDefinedExecutionFields(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function boundedExecutionText(value, maxLength) {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function finiteExecutionNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function nonNegativeExecutionSequence(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function executionDecisionSequence(decisionId) {
  const match = /\/decision\/(\d+)$/.exec(String(decisionId || ''));
  if (!match) return null;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
}

function prepareExecutionContinuation(status, args, dependencies = {}) {
  const operationId = String(status.operationId || args.operationId || '');
  if (!String(args.resumeToken || '').trim()) {
    return { ok: false, error: 'resume_token_required', operationId };
  }
  if (!args.continuation || typeof args.continuation !== 'object' || Array.isArray(args.continuation)) {
    return { ok: false, error: 'resume_continuation_required', operationId };
  }
  const planRevision = Number(status.planRevision || 1) + 1;
  const executionMode = normalizedExecutionMode(status.executionMode) || 'managed';

  if (status.kind === 'script' && status.name === 'batch') {
    const batchArgs = { ...args.continuation };
    if (!Array.isArray(batchArgs.steps) || batchArgs.steps.length === 0) {
      return { ok: false, error: 'execution_resume_script_steps_required', operationId };
    }
    const managedArgs = mergeDefaultTargetArgs(batchArgs);
    const rootTarget = managedScriptRootTarget(managedArgs);
    const rootMismatch = rootTarget
      ? resumeTargetMismatch(status.target, rootTarget)
      : null;
    if (rootMismatch) {
      return { ok: false, error: 'execution_resume_target_mismatch', operationId, ...rootMismatch };
    }
    const targetPlan = resolveManagedScriptTarget(managedArgs);
    if (targetPlan.ok === false) {
      if (!rootTarget) {
        const missingPlanTarget = resumeTargetMismatch(status.target, null);
        if (missingPlanTarget) {
          return {
            ok: false,
            error: 'execution_resume_target_mismatch',
            operationId,
            ...missingPlanTarget,
          };
        }
      }
      return { ...targetPlan, operationId };
    }
    if (!rootTarget) {
      const planMismatch = resumeTargetMismatch(status.target, targetPlan.target);
      if (planMismatch) {
        return { ok: false, error: 'execution_resume_target_mismatch', operationId, ...planMismatch };
      }
    }
    for (const stepTarget of targetPlan.stepTargets) {
      if (!stepTarget.target) continue;
      const stepMismatch = resumeTargetMismatch(status.target, stepTarget.target);
      if (stepMismatch) {
        return {
          ok: false,
          error: 'execution_resume_target_mismatch',
          operationId,
          stepId: stepTarget.stepId,
          ...stepMismatch,
        };
      }
    }
    delete batchArgs.executionMode;
    delete batchArgs.operationId;
    delete batchArgs.planRevision;
    return {
      continuation: {
        args: managedArgs,
        metadata: { executionMode, planRevision },
        run: managedBatchRun(batchArgs, dependencies, { continuation: true }),
      },
    };
  }

  if (status.kind === 'intent' && status.name === 'android.ui_task') {
    const managedArgs = mergeDefaultTargetArgs(args.continuation);
    const mismatch = resumeTargetMismatch(status.target, executionTargetSummary(managedArgs));
    if (mismatch) return { ok: false, error: 'execution_resume_target_mismatch', operationId, ...mismatch };
    const uiTaskArgs = { ...managedArgs, operationId };
    delete uiTaskArgs.executionMode;
    delete uiTaskArgs.planRevision;
    try {
      normalizeUiTaskInput({ ...uiTaskArgs, planRevision });
    } catch (error) {
      return {
        ok: false,
        error: error.code || error.message || 'invalid_ui_task_input',
        message: error.message || String(error),
        operationId,
      };
    }
    return {
      continuation: {
        args: managedArgs,
        metadata: { executionMode: 'managed', planRevision },
        run: managedUiTaskRun(uiTaskArgs, dependencies),
      },
    };
  }

  return {
    ok: false,
    error: 'execution_resume_continuation_unsupported',
    operationId,
    kind: status.kind,
    name: status.name,
  };
}

function resumeTargetMismatch(expectedTarget, actualTarget) {
  const expected = nonEmptyTarget(expectedTarget);
  const actual = nonEmptyTarget(actualTarget);
  const keys = [...new Set([
    ...resumableScriptTargetKeys,
    ...Object.keys(expected || {}),
    ...Object.keys(actual || {}),
  ])];
  for (const key of keys) {
    const expectedValue = expected?.[key];
    const actualValue = actual?.[key];
    const expectedPresent = targetValuePresent(expectedValue);
    const actualPresent = targetValuePresent(actualValue);
    if (expectedPresent !== actualPresent
      || (expectedPresent && String(actualValue) !== String(expectedValue))) {
      return {
        key,
        expected: expectedPresent ? expectedValue : null,
        actual: actualPresent ? actualValue : null,
      };
    }
  }
  return null;
}

function resolveManagedScriptTarget(managedArgs, { enforceRoot = false } = {}) {
  const steps = Array.isArray(managedArgs.steps) ? managedArgs.steps : [];
  const stepTargets = [];
  let target = null;
  let targetStepId = null;
  for (const step of steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step) || step.decision !== undefined) continue;
    const stepTarget = managedScriptProviderStepTarget(managedArgs, step);
    if (stepTarget.ok === false) return stepTarget;
    stepTargets.push(stepTarget);
    if (!stepTarget.target) continue;
    if (!target) {
      target = stepTarget.target;
      targetStepId = stepTarget.stepId;
      continue;
    }
    const mismatch = resumeTargetMismatch(target, stepTarget.target);
    if (mismatch) {
      return {
        ok: false,
        error: 'managed_script_multiple_targets',
        firstStepId: targetStepId,
        stepId: stepTarget.stepId,
        ...mismatch,
      };
    }
  }

  const rootTarget = managedScriptRootTarget(managedArgs);
  if (enforceRoot && rootTarget && target) {
    const mismatch = resumeTargetMismatch(rootTarget, target);
    if (mismatch) {
      return {
        ok: false,
        error: 'managed_script_multiple_targets',
        firstStepId: 'defaults',
        stepId: targetStepId,
        ...mismatch,
      };
    }
  }
  return {
    ok: true,
    target: target || rootTarget || null,
    stepTargets,
  };
}

function managedScriptProviderStepTarget(managedArgs, step) {
  const command = normalizeCommandName(step.command);
  const definition = commandByName.get(command);
  const stepId = String(step.id || '');
  // Unknown and nested commands are rejected by BatchExecutor before provider
  // dispatch. Do not replace its more specific validation with target policy.
  if (!definition || command === 'batch') return { ok: true, stepId, target: null };
  const stepArgs = managedScriptStepArguments(managedArgs, step);
  const mutation = isMutationCommand(command, stepArgs);
  const target = canonicalManagedScriptTarget(command, stepArgs);
  if (!target) {
    if (!mutation && !providerCommandRequiresExplicitTarget(definition)) {
      return { ok: true, stepId, target: null };
    }
    return {
      ok: false,
      error: 'managed_script_target_required',
      stepId,
      command,
      reason: mutation
        ? 'targetless_mutation_not_resumable'
        : 'provider_target_not_explicit',
    };
  }
  return { ok: true, stepId, target };
}

function providerCommandRequiresExplicitTarget(definition) {
  if (!definition || typeof definition !== 'object') return false;
  if (definition.targetApp) return true;
  return definition.targetKind === 'ios-app' || definition.targetKind === 'web-target';
}

function managedScriptStepArguments(managedArgs, step) {
  const defaults = managedArgs.defaults && typeof managedArgs.defaults === 'object' && !Array.isArray(managedArgs.defaults)
    ? managedArgs.defaults
    : {};
  const stepArguments = step?.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
    ? step.arguments
    : {};
  const effective = { ...defaults };
  for (const key of resumableScriptTargetKeys) {
    if (effective[key] === undefined && managedArgs[key] !== undefined) effective[key] = managedArgs[key];
  }
  Object.assign(effective, stepArguments);
  for (const key of resumableScriptTargetKeys) {
    if (step?.[key] !== undefined) effective[key] = step[key];
  }
  return effective;
}

function managedScriptRootTarget(managedArgs) {
  const rootArgs = managedScriptStepArguments(managedArgs, null);
  const explicit = explicitManagedScriptTarget(rootArgs);
  if (!explicit) return null;
  let command = 'status';
  if (targetValuePresent(explicit.sessionId)
    || targetValuePresent(explicit.targetId)
    || targetValuePresent(explicit.webPort)) {
    command = 'web-status';
  } else if (targetValuePresent(explicit.deviceId)
    || targetValuePresent(explicit.bundleId)
    || targetValuePresent(explicit.runtimeUrl)
    || targetValuePresent(explicit.wdaUrl)
    || targetValuePresent(explicit.iosHost)
    || targetValuePresent(explicit.iosPort)) {
    command = 'ios-status';
  }
  return canonicalManagedScriptTarget(command, rootArgs);
}

function canonicalManagedScriptTarget(command, args) {
  const explicit = explicitManagedScriptTarget(args);
  if (!explicit) return null;
  const canonical = explicitManagedScriptTarget(targetFor(command, args));
  if (canonicalTargetAnchored(command, canonical)) {
    // Canonicalization contributes defaults such as Web targetId=main, but an
    // execution-resume lock must also retain every transport/runtime endpoint
    // the caller explicitly selected. Otherwise a continuation could keep the
    // same app id while silently switching WDA/runtime hosts after a restart.
    return { ...explicit, ...canonical };
  }
  return explicit;
}

function canonicalTargetAnchored(command, target) {
  if (!target) return false;
  if (String(command).startsWith('web-')) return targetValuePresent(target.sessionId);
  if (String(command).startsWith('ios-')) {
    return targetValuePresent(target.deviceId)
      || targetValuePresent(target.bundleId)
      || targetValuePresent(target.runtimeUrl);
  }
  return targetValuePresent(target.serial)
    || targetValuePresent(target.packageName)
    || targetValuePresent(target.port);
}

function explicitManagedScriptTarget(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const target = {};
  for (const key of resumableScriptTargetKeys) {
    if (!targetValuePresent(args[key])) continue;
    const value = String(key).endsWith('Url')
      ? String(args[key]).replace(/\/+$/, '')
      : args[key];
    if (targetValuePresent(value)) target[key] = value;
  }
  return Object.keys(target).length > 0 ? target : null;
}

function nonEmptyTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => targetValuePresent(entry)));
  return Object.keys(target).length > 0 ? target : null;
}

function targetValuePresent(value) {
  return value !== undefined && value !== null && String(value) !== '';
}

function executionControllerUnavailableResult(error, operationId) {
  return toolJson({
    ok: false,
    error: error?.code || 'execution_controller_unavailable',
    message: error?.message || String(error),
    ...(operationId === undefined || operationId === null ? {} : { operationId: String(operationId) }),
    ...(error?.factStore ? { factStore: error.factStore } : {}),
  }, true);
}

function normalizedExecutionMode(value) {
  const mode = String(value || 'managed').trim().toLowerCase();
  return mode === 'managed' || mode === 'autonomous' ? mode : null;
}

function normalizedFeedbackMode(value) {
  const mode = String(value || 'auto').trim().toLowerCase();
  return mode === 'auto' || mode === 'full' ? mode : null;
}

function normalizedPageSummaryCaptureMode(value) {
  if (value === undefined || value === null) return 'fast';
  const mode = String(value).trim().toLowerCase();
  if (mode === 'fast' || mode === 'decision') return 'fast';
  if (mode === 'full' || mode === 'audit') return 'full';
  return null;
}

function normalizeIntentName(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/-/g, '_');
  if (normalized === 'install_apk' || normalized === 'android.install_apk') return 'android.install_apk';
  if (normalized === 'ui_task' || normalized === 'android.ui_task') return 'android.ui_task';
  return normalized;
}

function intentInputArgs(args = {}) {
  const input = args.input && typeof args.input === 'object' && !Array.isArray(args.input)
    ? { ...args.input }
    : {};
  for (const key of [
    'adb', 'serial', 'port', 'packageName', 'artifactDir', 'requestId',
    'observer', 'observerChannels', 'feedback', 'verification',
    'goal', 'allowedCommands', 'pageSummary', 'pollIntervalMs', 'progressHeartbeatMs',
    'decisionTimeoutMs', 'decisionHardTimeoutMs', 'limits', 'maxDurationMs',
    'maxActions', 'maxObservations', 'maxReplans',
  ]) {
    if (input[key] === undefined && args[key] !== undefined) input[key] = args[key];
  }
  return input;
}

function managedTerminalState(payload) {
  if (payload?.ok === true) return 'completed';
  if (Number(payload?.ambiguous) > 0) return 'ambiguous';
  if (Number(payload?.inconclusive) > 0 && Number(payload?.failed || 0) === 0) return 'inconclusive';
  return 'failed';
}

function executionTargetSummary(args = {}) {
  const keys = ['serial', 'packageName', 'port', 'deviceId', 'bundleId', 'sessionId', 'targetId'];
  const target = Object.fromEntries(keys
    .filter((key) => args[key] !== undefined)
    .map((key) => [key, args[key]]));
  return Object.keys(target).length > 0 ? target : null;
}

function mergeDefaultTargetArgs(args = {}) {
  const merged = { ...args };
  const defaults = args.defaults && typeof args.defaults === 'object' && !Array.isArray(args.defaults)
    ? args.defaults
    : {};
  for (const key of ['serial', 'packageName', 'port', 'deviceId', 'bundleId', 'sessionId', 'targetId']) {
    if (merged[key] === undefined && defaults[key] !== undefined) merged[key] = defaults[key];
  }
  return merged;
}

function parseToolJson(toolResult) {
  const text = String(toolResult?.content?.[0]?.text || '');
  try {
    return JSON.parse(text);
  } catch (_) {
    return { ok: false, error: 'managed_execution_invalid_result', raw: truncateText(text, 500) };
  }
}

function toolResultForRaw(result) {
  if (typeof result === 'string') return toolText(result);
  if (Buffer.isBuffer(result)) return toolText(result.toString('utf8'));
  if (result === undefined) return toolText('ok');
  return toolJson(result, Boolean(result && typeof result === 'object' && result.ok === false));
}

function summarizeToolPayload(parsed) {
  const payload = parsed.payload;
  if (!payload || typeof payload !== 'object') {
    return { text: truncateText(parsed.text, 500) };
  }
  const summary = {
    ok: payload.ok,
    error: payload.error || null,
  };
  if (payload.packageName) summary.packageName = payload.packageName;
  if (payload.bundleId) summary.bundleId = payload.bundleId;
  if (payload.endpoint) summary.endpoint = payload.endpoint;
  if (payload.wdaUrl) summary.wdaUrl = payload.wdaUrl;
  if (payload.device?.identifier) summary.deviceId = payload.device.identifier;
  if (payload.selectedDevice?.identifier) summary.deviceId = payload.selectedDevice.identifier;
  if (payload.sessionId) summary.sessionId = payload.sessionId;
  if (payload.targetId) summary.targetId = payload.targetId;
  if (payload.session?.sessionId) summary.sessionId = payload.session.sessionId;
  if (payload.app?.packageName) summary.app = payload.app.packageName;
  if (payload.activity) summary.activity = payload.activity;
  if (payload.component) summary.component = payload.component;
  if (payload.transport) summary.transport = payload.transport;
  if (payload.source) summary.source = payload.source;
  if (payload.path) summary.path = payload.path;
  if (payload.debugBridge) {
    summary.bridge = {
      version: payload.debugBridge.version,
      port: payload.debugBridge.port,
    };
  }
  if (payload.count !== undefined) summary.count = payload.count;
  if (payload.sessionCount !== undefined) summary.sessionCount = payload.sessionCount;
  if (payload.nodeCount !== undefined) summary.nodeCount = payload.nodeCount;
  if (Array.isArray(payload.items)) summary.items = payload.items.length;
  if (payload.values && typeof payload.values === 'object') {
    summary.values = Object.keys(payload.values).length;
  }
  if (payload.counts) summary.counts = payload.counts;
  if (Array.isArray(payload.requests)) summary.requests = payload.requests.length;
  if (Array.isArray(payload.console)) summary.console = payload.console.length;
  if (payload.flutter?.layout?.operable) {
    summary.flutterOperable = {
      ok: payload.flutter.layout.operable.ok,
      count: payload.flutter.layout.operable.count,
    };
  }
  if (payload.result && typeof payload.result === 'object') {
    summary.result = {
      ok: payload.result.ok,
      error: payload.result.error || null,
      value: truncateText(payload.result.value, 200),
      bodyText: truncateText(payload.result.bodyText, 200),
    };
  }
  return summary;
}

function truncateText(value, maxChars) {
  if (value === undefined || value === null) return value;
  const text = String(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}...`;
}

function generatedBatchId() {
  return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toolText(text, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
    isError,
  };
}

function toolJson(value, isError = false) {
  return toolText(JSON.stringify(value, null, 2), isError);
}

function toolCompactJson(value, isError = false) {
  return toolText(JSON.stringify(value), isError);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (responseFormat === 'line') {
    process.stdout.write(`${body.toString('utf8')}\n`);
    return;
  }
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function writeLog(text) {
  process.stderr.write(`${text}\n`);
}

if (require.main === module) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(`${mcpHelpText}\n`);
    process.exit(0);
  }
  startServer();
}

module.exports = {
  boundedShutdownGraceMs,
  commandDomains,
  mcpHelpText,
  readNextMessage,
  executeScriptPlan,
  runGeneric,
  runBridgeChecked,
  runExecutionControl,
  runIntent,
  runRawCommand,
  startManagedUiTask,
  startManagedInstall,
  startManagedBatch,
  startServer,
  supportedTargets,
};
