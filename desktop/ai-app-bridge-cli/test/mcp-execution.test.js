const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const sharp = require('sharp');

const {
  executeScriptPlan,
  runBridgeChecked,
  runExecutionControl,
  runIntent,
  startManagedUiTask,
  startManagedInstall,
  startManagedBatch,
} = require('../bin/mcp-server');
const {
  ExecutionCore,
  operationFingerprint,
  targetFor,
} = require('../bin/execution-core');
const {
  FactStoreExecutionCheckpointStore,
  MemoryExecutionCheckpointStore,
} = require('../bin/execution-checkpoint-store');
const { FactStoreExecutionLedger } = require('../bin/execution-ledger');
const { FactRecorder } = require('../bin/fact-recorder');
const { ExecutionRecipe } = require('../bin/execution-recipe');
const { ExecutionSessionManager } = require('../bin/execution-session');
const { ManagedExecutionController } = require('../bin/managed-execution');
const { createTemporarySegmentedStore } = require('../test-support/segmented-store');
const { executeCommand, keyevent, tap } = require('../bin/ai-app-bridge');

function payloadOf(result) {
  return JSON.parse(result.content[0].text);
}

function createFactStoreCache(t, budgetBytes = 1024 * 1024) {
  return createTemporarySegmentedStore(t, {
    prefix: 'ai-app-bridge-mcp-execution-',
    budgetBytes,
  });
}

function createScreenshotFixture(t, name, bytes = Buffer.from('fake-png-bytes')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-mcp-screenshot-'));
  const screenshotPath = path.join(directory, name);
  fs.writeFileSync(screenshotPath, bytes);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return screenshotPath;
}

async function createPngScreenshotFixture(t, name, {
  width = 320,
  height = 640,
  statusColor = '#202124',
  bodyColor = '#f8f9fa',
  accentColor = '#1a73e8',
  accent = null,
  compressionLevel = 6,
} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-mcp-png-'));
  const screenshotPath = path.join(directory, name);
  const statusHeight = Math.max(1, Math.round(height * 0.05));
  const accentMarkup = accent
    ? `<rect x="${accent.x}" y="${accent.y}" width="${accent.width}" height="${accent.height}" fill="${accentColor}" />`
    : '';
  const svg = Buffer.from([
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
    `<rect width="${width}" height="${height}" fill="${bodyColor}" />`,
    `<rect width="${width}" height="${statusHeight}" fill="${statusColor}" />`,
    accentMarkup,
    '</svg>',
  ].join(''));
  await sharp(svg).png({ compressionLevel }).toFile(screenshotPath);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return screenshotPath;
}

test('managed batch returns immediately, exposes step progress, and uses direct execution control', async () => {
  const persisted = [];
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    recordProgress: (record) => persisted.push(record),
  });
  const started = payloadOf(await startManagedBatch({
    operationId: 'managed-batch-1',
    executionMode: 'managed',
    version: 1,
    verification: 'dispatch',
    defaults: { serial: 'device-1', packageName: 'com.example.app' },
    steps: [
      { id: 'observe', command: 'status' },
      { id: 'act', command: 'tap', arguments: { tapX: 1, tapY: 2 } },
    ],
  }, {
    executionController: controller,
    runner: async (command) => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, command }) }],
      isError: false,
    }),
  }));

  assert.equal(started.operationId, 'managed-batch-1');
  assert.equal(started.state, 'running');
  await waitUntilForTest(async () => {
    const status = payloadOf(await runExecutionControl({
      operation: 'status',
      operationId: 'managed-batch-1',
    }, { executionController: controller }));
    return status.terminal;
  });
  const completed = payloadOf(await runExecutionControl({
    operation: 'status',
    operationId: 'managed-batch-1',
  }, { executionController: controller }));
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.result.steps.map((step) => step.status), ['passed', 'passed']);
  assert(completed.events.some((event) => event.type === 'script.step.started' && event.stepId === 'act'));
  assert(completed.events.some((event) => event.type === 'script.step.completed' && event.stepId === 'act'));
  assert(persisted.some((record) => record.event.type === 'script.completed'));
  assert(persisted.every((record) => record.rootActionId === 'managed-batch-1'));
});

test('MCP execution status compacts decision evidence and does not resend it after the event cursor', async (t) => {
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
  });
  t.after(() => controller.close());
  const coreElements = Array.from({ length: 32 }, (_, index) => ({
    kind: 'element',
    key: `control-${index}`,
    label: `Control ${index} ${'x'.repeat(220)}`,
    role: 'button',
    actionable: true,
    enabled: true,
    bounds: { left: index, top: index + 1, right: index + 100, bottom: index + 41 },
    semanticHint: 'flutter_operable',
    unused: null,
  }));
  const contentPreview = Array.from({ length: 12 }, (_, index) => ({
    kind: 'text',
    key: `text-${index}`,
    role: 'text',
    text: `Paragraph ${index} ${'y'.repeat(300)}`,
    count: 1,
    characterCount: 314,
    unused: null,
  }));
  const references = {
    summary: { factId: 'aibf1.summary-large', stream: 'page-summary', partition: 'ui', stored: true },
    tree: { factId: 'aibf1.tree-large', stream: 'uia-tree', partition: 'ui', stored: true },
    screenshot: { factId: 'aibf1.shot-large', stream: 'screenshot', partition: 'ui', stored: true },
    native: { factId: 'aibf1.native-large', stream: 'native-tree', partition: 'ui', stored: true },
    uia: { factId: 'aibf1.uia-large', stream: 'uia-tree', partition: 'ui', stored: true },
    flutter: { factId: 'aibf1.flutter-large', stream: 'flutter-tree', partition: 'ui', stored: true },
    h5: { factId: 'aibf1.h5-large', stream: 'h5-dom', partition: 'ui', stored: true },
    all: [
      { factId: 'aibf1.native-large', stream: 'native-tree', stored: true },
      { factId: 'aibf1.uia-large', stream: 'uia-tree', stored: true },
      { factId: 'aibf1.flutter-large', stream: 'flutter-tree', stored: true },
      { factId: 'aibf1.h5-large', stream: 'h5-dom', stored: true },
      { factId: 'aibf1.shot-large', stream: 'screenshot', stored: true },
    ],
  };
  controller.start({
    operationId: 'compact-status-decision',
    kind: 'intent',
    name: 'android.ui_task',
    command: 'intent',
    run: async ({ emit, requestDecision }) => {
      for (let index = 0; index < 40; index += 1) {
        emit({
          type: 'intent.observation.heartbeat',
          phase: 'observing',
          state: 'running',
          generation: `history-${index}`,
          metrics: { iterations: index + 1, observations: index + 1 },
        });
      }
      await requestDecision({
        reason: 'ui_task_next_step',
        choices: [
          { id: 'act', label: 'Perform UI action', description: 'Choose the next target action.' },
          { id: 'finish', label: 'Finish goal', description: 'Finish only when the goal is visibly satisfied.' },
        ],
        evidence: {
          goal: 'Complete a complex settings flow',
          page: {
            schemaVersion: 1,
            generation: 'large-page-1',
            foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
            page: { surface: '.MainActivity', state: 'stable' },
            coreElements,
            contentPreview,
            omission: { omitted: false },
            evidence: references,
          },
          iteration: 1,
        },
        facts: {
          ok: true,
          operationId: 'compact-status-decision',
          appId: 'com.example.app',
          generation: 'large-page-1',
          coherent: true,
          decisionReady: true,
          references,
          queries: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
            `stream-${index}`,
            { command: 'events', factCursor: `cursor-${index}-${'z'.repeat(1_900)}`, history: true },
          ])),
        },
      });
      return { state: 'completed', result: { ok: true } };
    },
  });

  await waitUntilForTest(async () => Boolean((await controller.control({
    operationId: 'compact-status-decision',
  })).pendingDecision));
  const rawStatus = await controller.control({ operationId: 'compact-status-decision' });
  assert.equal(Buffer.byteLength(JSON.stringify(rawStatus), 'utf8') > 50_000, true);

  const first = payloadOf(await runExecutionControl({
    operation: 'status',
    operationId: 'compact-status-decision',
  }, { executionController: controller }));
  const firstBytes = Buffer.byteLength(JSON.stringify(first), 'utf8');
  assert(firstBytes < 24_000, `expected compact status under 24000 bytes, received ${firstBytes}`);
  assert.equal(first.pendingDecision.evidence.page.coreElements.length, 32);
  assert.equal(first.pendingDecision.evidence.page.contentPreview.length, 12);
  assert.equal(first.pendingDecision.facts.references.tree.factId, 'aibf1.tree-large');
  assert.equal(first.pendingDecision.facts.references.screenshot.factId, 'aibf1.shot-large');
  assert.equal(first.pendingDecision.facts.references.native.factId, 'aibf1.native-large');
  assert.equal(first.pendingDecision.facts.references.uia.factId, 'aibf1.uia-large');
  assert.equal(first.pendingDecision.facts.references.flutter.factId, 'aibf1.flutter-large');
  assert.equal(first.pendingDecision.facts.references.h5.factId, 'aibf1.h5-large');
  assert.equal(first.pendingDecision.evidence.page.evidence.screenshot.factId, 'aibf1.shot-large');
  assert.equal(Object.hasOwn(first.pendingDecision.facts, 'queries'), false);
  assert.equal(first.events.length, 12);
  assert.equal(first.eventHistoryOmitted > 0, true);
  assert.equal(Number.isSafeInteger(first.eventCursor), true);
  assert.equal(first.events.some((event) => JSON.stringify(event).includes('cursor-0-')), false);

  const incremental = payloadOf(await runExecutionControl({
    operation: 'status',
    operationId: 'compact-status-decision',
    afterSequence: first.eventCursor,
  }, { executionController: controller }));
  assert.equal(incremental.events.length, 0);
  assert.equal(incremental.pendingDecision.unchanged, true);
  assert.equal(incremental.pendingDecision.decisionId, first.pendingDecision.decisionId);
  assert.equal(Object.hasOwn(incremental.pendingDecision, 'evidence'), false);
  const incrementalBytes = Buffer.byteLength(JSON.stringify(incremental), 'utf8');
  assert.equal(incrementalBytes < 3_000, true);
});

test('MCP execution resume runs an explicitly resubmitted Script continuation as a new plan revision', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'mcp-script-resume-token',
  });
  first.start({
    operationId: 'mcp-recovered-script',
    kind: 'script',
    name: 'batch',
    command: 'batch',
    target: { serial: 'device-1', packageName: 'com.example.app' },
    metadata: { executionMode: 'managed', planRevision: 1 },
    run: async ({ checkpoint }) => {
      checkpoint({
        nextStepIndex: 1,
        completedStepId: 'old-observe',
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntilForTest(() => checkpointStore.loadAll()[0]?.executionCursor?.nextStepIndex === 1);

  const controller = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'mcp-script-resume-token',
  });
  const interrupted = await controller.control({ operationId: 'mcp-recovered-script' });
  assert.equal(interrupted.state, 'interrupted');

  const missingTarget = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-recovered-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      steps: [{ id: 'new-observe', command: 'status' }],
    },
  }, { executionController: controller }));
  assert.deepEqual(missingTarget, {
    ok: false,
    error: 'execution_resume_target_mismatch',
    operationId: 'mcp-recovered-script',
    key: 'serial',
    expected: 'device-1',
    actual: null,
  });

  const mismatched = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-recovered-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      defaults: { serial: 'device-1', packageName: 'com.other.app' },
      steps: [{ id: 'new-observe', command: 'status' }],
    },
  }, { executionController: controller }));
  assert.deepEqual(mismatched, {
    ok: false,
    error: 'execution_resume_target_mismatch',
    operationId: 'mcp-recovered-script',
    key: 'packageName',
    expected: 'com.example.app',
    actual: 'com.other.app',
  });

  const stepMismatched = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-recovered-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      defaults: { serial: 'device-1', packageName: 'com.example.app' },
      steps: [{
        id: 'cross-target',
        command: 'status',
        arguments: { packageName: 'com.other.app' },
      }],
    },
  }, { executionController: controller }));
  assert.deepEqual(stepMismatched, {
    ok: false,
    error: 'execution_resume_target_mismatch',
    operationId: 'mcp-recovered-script',
    stepId: 'cross-target',
    key: 'packageName',
    expected: 'com.example.app',
    actual: 'com.other.app',
  });

  let dispatchedArgs;
  const resumed = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-recovered-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      defaults: { serial: 'device-1', packageName: 'com.example.app' },
      steps: [{ id: 'new-observe', command: 'status' }],
    },
  }, {
    executionController: controller,
    runner: async (_command, args) => {
      dispatchedArgs = args;
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
        isError: false,
      };
    },
  }));
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.planRevision, 2);
  await waitUntilForTest(async () => (await controller.control({ operationId: 'mcp-recovered-script' })).terminal);
  const completed = await controller.control({ operationId: 'mcp-recovered-script' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.planRevision, 2);
  assert.equal(completed.result.steps[0].id, 'new-observe');
  assert.equal(dispatchedArgs.planRevision, 2);
  assert.equal(
    dispatchedArgs.requestId,
    new ExecutionCore().deriveStepRequestId('mcp-recovered-script', 'revision_2_new-observe'),
  );
});

test('MCP execution restart locks a Script target declared only by provider steps', async (t) => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'step-only-script-resume-token',
  });
  t.after(() => first.close());

  const started = payloadOf(await startManagedBatch({
    operationId: 'mcp-step-only-target-script',
    executionMode: 'managed',
    verification: 'dispatch',
    steps: [
      {
        id: 'observe-original-target',
        command: 'status',
        arguments: { serial: 'device-1', packageName: 'app.A' },
      },
      {
        id: 'hold-safe-checkpoint',
        decision: {
          reason: 'hold_for_restart',
          choices: [{ id: 'continue', label: 'Continue' }],
        },
      },
    ],
  }, {
    executionController: first,
    runner: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      isError: false,
    }),
  }));
  assert.equal(started.state, 'running');
  assert.deepEqual(started.target, { serial: 'device-1', packageName: 'app.A' });
  await waitUntilForTest(() => checkpointStore.loadAll()[0]?.state === 'waiting_for_decision');
  assert.deepEqual(checkpointStore.loadAll()[0].target, {
    serial: 'device-1',
    packageName: 'app.A',
  });

  const restored = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'step-only-script-resume-token',
  });
  t.after(() => restored.close());
  const interrupted = await restored.control({
    operation: 'status',
    operationId: 'mcp-step-only-target-script',
  });
  assert.equal(interrupted.state, 'interrupted');

  const crossTarget = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-step-only-target-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      steps: [{
        id: 'observe-different-target',
        command: 'status',
        arguments: { serial: 'device-2', packageName: 'app.B' },
      }],
    },
  }, {
    executionController: restored,
    runner: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      isError: false,
    }),
  }));

  assert.deepEqual(crossTarget, {
    ok: false,
    error: 'execution_resume_target_mismatch',
    operationId: 'mcp-step-only-target-script',
    key: 'serial',
    expected: 'device-1',
    actual: 'device-2',
  });

  const sameTarget = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-step-only-target-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      steps: [{
        id: 'observe-original-target-again',
        command: 'status',
        arguments: { serial: 'device-1', packageName: 'app.A' },
      }],
    },
  }, {
    executionController: restored,
    runner: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      isError: false,
    }),
  }));
  assert.equal(sameTarget.state, 'running');
  assert.equal(sameTarget.planRevision, 2);
  await waitUntilForTest(async () => (await restored.control({
    operationId: 'mcp-step-only-target-script',
  })).terminal);
  assert.equal((await restored.control({
    operationId: 'mcp-step-only-target-script',
  })).state, 'completed');
});

test('MCP execution restart keeps explicit iOS endpoints in the Script target lock', async (t) => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'ios-endpoint-resume-token',
  });
  t.after(() => first.close());

  const originalTarget = {
    bundleId: 'com.example.ios',
    iosHost: '127.0.0.1',
    iosPort: 18090,
    wdaUrl: 'http://127.0.0.1:8100/',
  };
  const started = payloadOf(await startManagedBatch({
    operationId: 'mcp-ios-endpoint-script',
    executionMode: 'managed',
    verification: 'dispatch',
    steps: [
      {
        id: 'tap-original-endpoint',
        command: 'ios-tap',
        arguments: { ...originalTarget, tapX: 1, tapY: 2 },
      },
      {
        id: 'hold-safe-checkpoint',
        decision: {
          reason: 'hold_for_restart',
          choices: [{ id: 'continue', label: 'Continue' }],
        },
      },
    ],
  }, {
    executionController: first,
    runner: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      isError: false,
    }),
  }));
  assert.deepEqual(started.target, {
    bundleId: 'com.example.ios',
    iosHost: '127.0.0.1',
    iosPort: 18090,
    wdaUrl: 'http://127.0.0.1:8100',
  });
  await waitUntilForTest(() => checkpointStore.loadAll()[0]?.state === 'waiting_for_decision');

  const restored = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'ios-endpoint-resume-token',
  });
  t.after(() => restored.close());
  const interrupted = await restored.control({ operationId: 'mcp-ios-endpoint-script' });
  assert.equal(interrupted.state, 'interrupted');

  for (const [key, actual] of [
    ['iosHost', '127.0.0.2'],
    ['iosPort', 18091],
    ['wdaUrl', 'http://127.0.0.1:8200'],
  ]) {
    const continuationTarget = { ...originalTarget, wdaUrl: 'http://127.0.0.1:8100' };
    continuationTarget[key] = actual;
    const rejected = payloadOf(await runExecutionControl({
      operation: 'resume',
      operationId: 'mcp-ios-endpoint-script',
      resumeToken: interrupted.recovery.resumeToken,
      continuation: {
        verification: 'dispatch',
        steps: [{
          id: `tap-changed-${key}`,
          command: 'ios-tap',
          arguments: { ...continuationTarget, tapX: 3, tapY: 4 },
        }],
      },
    }, { executionController: restored }));
    assert.equal(rejected.error, 'execution_resume_target_mismatch');
    assert.equal(rejected.key, key);
    assert.equal(rejected.expected, started.target[key]);
    assert.equal(rejected.actual, actual);
  }
});

test('MCP execution fails closed when an old targetless checkpoint resumes with a target', async (t) => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'old-targetless-resume-token',
  });
  t.after(() => first.close());
  first.start({
    operationId: 'mcp-old-targetless-script',
    kind: 'script',
    name: 'batch',
    command: 'batch',
    target: null,
    metadata: { executionMode: 'managed', planRevision: 1 },
    run: async ({ checkpoint }) => {
      checkpoint({
        nextStepIndex: 0,
        phase: 'script_started',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntilForTest(() => checkpointStore.loadAll()[0]?.executionCursor?.resumable === true);

  const restored = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'old-targetless-resume-token',
  });
  t.after(() => restored.close());
  const interrupted = await restored.control({ operationId: 'mcp-old-targetless-script' });
  assert.equal(interrupted.state, 'interrupted');

  const result = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-old-targetless-script',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      verification: 'dispatch',
      steps: [{
        id: 'new-target',
        command: 'status',
        arguments: { serial: 'device-2', packageName: 'app.B' },
      }],
    },
  }, { executionController: restored }));
  assert.deepEqual(result, {
    ok: false,
    error: 'execution_resume_target_mismatch',
    operationId: 'mcp-old-targetless-script',
    key: 'serial',
    expected: null,
    actual: 'device-2',
  });
});

test('managed Script target policy rejects multiple or unresolved provider targets but keeps targetless reads', async () => {
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
  });
  const runner = async () => ({
    content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
    isError: false,
  });

  const multiple = payloadOf(await startManagedBatch({
    operationId: 'managed-script-multiple-targets',
    executionMode: 'managed',
    steps: [
      {
        id: 'app-a',
        command: 'status',
        arguments: { serial: 'device-1', packageName: 'app.A' },
      },
      {
        id: 'app-b',
        command: 'status',
        arguments: { serial: 'device-1', packageName: 'app.B' },
      },
    ],
  }, { executionController: controller, runner }));
  assert.deepEqual(multiple, {
    ok: false,
    error: 'managed_script_multiple_targets',
    firstStepId: 'app-a',
    stepId: 'app-b',
    key: 'packageName',
    expected: 'app.A',
    actual: 'app.B',
    operationId: 'managed-script-multiple-targets',
  });

  const unresolvedMutation = payloadOf(await startManagedBatch({
    operationId: 'managed-script-unresolved-mutation-target',
    executionMode: 'managed',
    steps: [{ id: 'tap', command: 'tap', arguments: { tapX: 1, tapY: 2 } }],
  }, { executionController: controller, runner }));
  assert.deepEqual(unresolvedMutation, {
    ok: false,
    error: 'managed_script_target_required',
    stepId: 'tap',
    command: 'tap',
    reason: 'targetless_mutation_not_resumable',
    operationId: 'managed-script-unresolved-mutation-target',
  });

  const targetlessRead = payloadOf(await startManagedBatch({
    operationId: 'managed-script-targetless-read',
    executionMode: 'managed',
    steps: [{ id: 'provider', command: 'web-provider-status' }],
  }, { executionController: controller, runner }));
  assert.equal(targetlessRead.state, 'running');
  assert.equal(targetlessRead.target, undefined);
  await waitUntilForTest(async () => (await controller.control({
    operationId: 'managed-script-targetless-read',
  })).terminal);
  assert.equal((await controller.control({
    operationId: 'managed-script-targetless-read',
  })).state, 'completed');

  const targetlessIosDevices = payloadOf(await startManagedBatch({
    operationId: 'managed-script-targetless-ios-devices',
    executionMode: 'managed',
    steps: [{ id: 'devices', command: 'ios-devices' }],
  }, { executionController: controller, runner }));
  assert.equal(targetlessIosDevices.state, 'running');
  assert.equal(targetlessIosDevices.target, undefined);
  await waitUntilForTest(async () => (await controller.control({
    operationId: 'managed-script-targetless-ios-devices',
  })).terminal);
  assert.equal((await controller.control({
    operationId: 'managed-script-targetless-ios-devices',
  })).state, 'completed');
});

test('MCP execution resume rebuilds android.ui_task from an explicit target-locked continuation', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'mcp-ui-resume-token',
  });
  first.start({
    operationId: 'mcp-recovered-ui-task',
    kind: 'intent',
    name: 'android.ui_task',
    command: 'intent',
    target: { serial: 'device-1', packageName: 'com.example.app' },
    metadata: { executionMode: 'managed', planRevision: 1 },
    run: async ({ checkpoint }) => {
      checkpoint({
        actionIndex: 1,
        phase: 'action_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntilForTest(() => checkpointStore.loadAll()[0]?.executionCursor?.phase === 'action_completed');

  const controller = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'mcp-ui-resume-token',
  });
  const interrupted = await controller.control({ operationId: 'mcp-recovered-ui-task' });
  const requestIds = [];
  const actionIds = [];
  let page = 1;
  const resumed = payloadOf(await runExecutionControl({
    operation: 'resume',
    operationId: 'mcp-recovered-ui-task',
    resumeToken: interrupted.recovery.resumeToken,
    continuation: {
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '根据当前页面继续并完成',
      postActionSettleMs: 0,
    },
  }, {
    executionController: controller,
    runner: async (command, args) => {
      if (command === 'tap') {
        actionIds.push(args.requestId);
        page = 2;
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'tap' }) }],
          isError: false,
        };
      }
      assert.equal(command, 'page-summary');
      requestIds.push(args.requestId);
      const facts = {
        ok: true,
        generation: `resume-page-${page}`,
        timestampMs: 100,
        coherent: true,
        decisionReady: true,
        references: {
          tree: { factId: 'aibf1.resume-tree', stored: true },
          screenshot: { factId: 'aibf1.resume-shot', stored: true },
          all: [
            { factId: 'aibf1.resume-tree', stored: true },
            { factId: 'aibf1.resume-shot', stored: true },
          ],
        },
      };
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: true,
          source: 'uiautomator',
          generation: facts.generation,
          observedAtMs: facts.timestampMs,
          coherent: true,
          decisionReady: true,
          foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
          page: { surface: '.MainActivity', state: 'stable' },
          coreElements: [{ key: 'done', label: page === 1 ? '继续' : '完成', role: 'button', actionable: true }],
          contentPreview: [],
          omission: { omitted: false },
          evidence: { tree: facts.references.tree, screenshot: facts.references.screenshot },
          _feedback: { facts },
        }) }],
        isError: false,
      };
    },
  }));
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.planRevision, 2);

  await waitUntilForTest(async () => Boolean((await controller.control({
    operationId: 'mcp-recovered-ui-task',
  })).pendingDecision));
  const firstDecision = await controller.control({ operationId: 'mcp-recovered-ui-task' });
  assert.equal((await controller.control({
    operation: 'decide',
    operationId: 'mcp-recovered-ui-task',
    decisionId: firstDecision.pendingDecision.decisionId,
    choiceId: 'act',
    payload: { command: 'tap', arguments: { tapX: 10, tapY: 20 } },
  })).ok, true);
  await waitUntilForTest(async () => (await controller.control({
    operationId: 'mcp-recovered-ui-task',
  })).pendingDecision?.facts?.generation === 'resume-page-2');
  const waiting = await controller.control({ operationId: 'mcp-recovered-ui-task' });
  assert.equal((await controller.control({
    operation: 'decide',
    operationId: 'mcp-recovered-ui-task',
    decisionId: waiting.pendingDecision.decisionId,
    choiceId: 'finish',
    payload: { reason: 'goal_observed' },
  })).ok, true);
  await waitUntilForTest(async () => (await controller.control({ operationId: 'mcp-recovered-ui-task' })).terminal);
  const completed = await controller.control({ operationId: 'mcp-recovered-ui-task' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.planRevision, 2);
  assert.deepEqual(requestIds, [
    'mcp-recovered-ui-task/revision/2/observation/1',
    'mcp-recovered-ui-task/revision/2/observation/2',
  ]);
  assert.deepEqual(actionIds, ['mcp-recovered-ui-task/revision/2/action/1']);
});

test('managed batch passes one operation runtime into long Script steps', async () => {
  const observations = [];
  const persisted = [];
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    recordProgress: (record) => persisted.push(record),
    recordObservation: (observation) => {
      observations.push(observation);
      return {
        ok: true,
        operationId: observation.operationId,
        generation: observation.generation,
        references: {
          tree: { factId: 'aibf1.script-tree', stored: true },
          screenshot: null,
          action: null,
          all: [{ factId: 'aibf1.script-tree', stored: true }],
        },
      };
    },
  });
  let receivedContext;
  let receivedArgs;
  const started = payloadOf(await startManagedBatch({
    operationId: 'managed-script-context-1',
    executionMode: 'managed',
    version: 1,
    verification: 'dispatch',
    defaults: { serial: 'device-1', packageName: 'com.example.app' },
    steps: [{ id: 'observe', command: 'status' }],
  }, {
    executionController: controller,
    runner: async (_command, args, executionContext) => {
      receivedArgs = args;
      receivedContext = executionContext;
      const facts = await executionContext.recordObservation({
        generation: 'page-1',
        observedAtMs: 500,
        evidence: [{ command: 'uia-tree', result: { ok: true, id: 'tree-1' } }],
      });
      executionContext.emit({ type: 'intent.observation.persisted', facts });
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: true,
          _feedback: { status: 'verified', facts },
        }) }],
        isError: false,
      };
    },
  }));

  assert.equal(started.state, 'running');
  await waitUntilForTest(async () => (await controller.control({ operationId: 'managed-script-context-1' })).terminal);
  const completed = await controller.control({ operationId: 'managed-script-context-1' });
  assert.equal(completed.state, 'completed');
  assert.equal(receivedContext.rootActionId, 'managed-script-context-1');
  assert.equal(receivedContext.decisionFactsRequired, true);
  assert.equal(typeof receivedContext.recordObservation, 'function');
  assert.equal(typeof receivedContext.requestDecision, 'function');
  assert.equal(receivedArgs.requestId, 'managed-script-context-1/step/cmV2aXNpb25fMV9vYnNlcnZl');
  assert.equal(receivedArgs.rootOperationId, 'managed-script-context-1');
  assert.equal(observations[0].operationId, 'managed-script-context-1');
  assert(persisted.some((record) => (
    record.event.type === 'intent.observation.persisted'
    && record.stepActionId === receivedArgs.stepActionId
  )));
  assert.equal(completed.result.steps[0].facts.references.tree.factId, 'aibf1.script-tree');
});

test('install-apk enters the canonical Intent decision channel', async () => {
  const persisted = [];
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    recordProgress: (record) => persisted.push(record),
  });
  let dispatched;
  const started = payloadOf(await startManagedInstall({
    operationId: 'managed-install-1',
    executionMode: 'managed',
    serial: 'device-1',
    packageName: 'com.example.app',
    apkPath: '/tmp/app.apk',
  }, {
    executionController: controller,
    runner: async (command, args, context) => {
      dispatched = { command, args };
      context.emit({
        type: 'intent.observation.changed',
        phase: 'observing',
        state: 'running',
        observation: { surface: 'scanner' },
      });
      const decision = await context.requestDecision({
        reason: 'installer_confirmation_required',
        choices: [{ id: 'install', label: 'Install' }, { id: 'wait', label: 'Wait' }],
      });
      context.emit({ type: 'intent.action.completed', choiceId: decision.choiceId });
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: true,
          action: 'install-apk',
          execution: { status: 'completed', reason: 'install_verified' },
        }) }],
        isError: false,
      };
    },
  }));

  assert.equal(started.state, 'running');
  await waitUntilForTest(async () => (
    await controller.control({ operationId: 'managed-install-1' })
  ).pendingDecision !== null);
  const waiting = await controller.control({ operationId: 'managed-install-1' });
  assert.equal(waiting.pendingDecision.reason, 'installer_confirmation_required');
  assert.equal((await controller.control({
    operation: 'decide',
    operationId: 'managed-install-1',
    decisionId: waiting.pendingDecision.decisionId,
    choiceId: 'install',
  })).ok, true);
  await waitUntilForTest(async () => (await controller.control({ operationId: 'managed-install-1' })).terminal);
  const completed = await controller.control({ operationId: 'managed-install-1' });
  assert.equal(completed.state, 'completed');
  assert.equal(dispatched.command, 'install-apk');
  assert.match(dispatched.args.requestId, /^managed-install-1\/step\//);
  assert.notEqual(dispatched.args.requestId, 'managed-install-1');
  assert.equal(dispatched.args.rootOperationId, 'managed-install-1');
  assert.equal(dispatched.args.decisionPolicy, 'agent');
  assert(persisted.some((record) => record.event.type === 'decision.required'));
  assert(persisted.some((record) => record.event.type === 'intent.action.completed'));
});

test('managed install keeps the root operation id separate from the provider idempotency key', async (t) => {
  const store = createFactStoreCache(t);
  const recorder = new FactRecorder({ store });
  const ledger = new FactStoreExecutionLedger({ store });
  const operationId = 'managed-install-root-collision';
  const baseProviderArgs = {
    serial: 'device-1',
    packageName: 'com.example.app',
    apkPath: '/tmp/app.apk',
    decisionPolicy: 'agent',
    feedback: 'auto',
    requestId: operationId,
  };
  const staleRootRequest = {
    command: 'install-apk',
    requestId: operationId,
    fingerprint: operationFingerprint('install-apk', baseProviderArgs),
    target: targetFor('install-apk', baseProviderArgs),
  };
  ledger.prepare(staleRootRequest);
  ledger.markDispatching(staleRootRequest);

  const controller = new ManagedExecutionController({
    checkpointStore: new FactStoreExecutionCheckpointStore({ factStore: store }),
    recordProgress: (record) => recorder.recordProgress(record),
    recordObservation: (observation) => recorder.recordObservation(observation),
  });
  const executionCore = new ExecutionCore();
  let providerDispatches = 0;
  let providerArgs = null;
  const started = payloadOf(await startManagedInstall({
    operationId,
    executionMode: 'managed',
    serial: 'device-1',
    packageName: 'com.example.app',
    apkPath: '/tmp/app.apk',
  }, {
    executionController: controller,
    runner: (command, args, executionContext) => runBridgeChecked(command, args, {
      executionContext,
      executionCore,
      factRecorder: recorder,
      executionLedger: ledger,
      observationCollector: null,
      rawRunner: async (_providerCommand, argsForProvider) => {
        providerDispatches += 1;
        providerArgs = argsForProvider;
        return {
          ok: true,
          action: 'install-apk',
          execution: { status: 'completed', reason: 'install_verified' },
        };
      },
    }),
  }));

  assert.equal(started.state, 'running');
  await waitUntilForTest(async () => (await controller.control({ operationId })).terminal);
  const completed = await controller.control({ operationId });
  assert.equal(completed.state, 'completed');
  assert.equal(providerDispatches, 1);
  assert.notEqual(providerArgs.requestId, operationId);
  assert.match(providerArgs.requestId, /^managed-install-root-collision\/step\//);
  assert.equal(providerArgs.rootOperationId, operationId);
});

test('generic intent registry routes android.install_apk and rejects unknown intents', async () => {
  const calls = [];
  const controller = new ManagedExecutionController({ sessions: new ExecutionSessionManager() });
  const started = payloadOf(await runIntent({
    name: 'android.install_apk',
    executionMode: 'autonomous',
    operationId: 'autonomous-install-1',
    serial: 'device-1',
    packageName: 'com.example.app',
    input: { apkPath: '/tmp/app.apk' },
  }, {
    executionController: controller,
    runner: async (command, args, context) => {
      calls.push({ command, args });
      context.emit({ type: 'intent.observation.changed', state: 'running' });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false };
    },
  }));
  assert.equal(started.operationId, 'autonomous-install-1');
  assert.equal(started.executionMode, 'autonomous');
  assert.equal(started.terminal, false);
  await waitUntilForTest(async () => (await controller.control({ operationId: 'autonomous-install-1' })).terminal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'install-apk');
  assert.equal(calls[0].args.apkPath, '/tmp/app.apk');
  assert.equal(calls[0].args.serial, 'device-1');
  assert.equal(calls[0].args.packageName, 'com.example.app');
  assert.equal(calls[0].args.decisionPolicy, 'trusted-auto');
  assert.equal(typeof calls[0].args.requestId, 'string');

  assert.deepEqual(payloadOf(await runIntent({
    name: 'android.install_apk',
    executionMode: 'sync',
    input: { apkPath: '/tmp/app.apk' },
  })), {
    ok: false,
    error: 'invalid_execution_mode',
    executionMode: 'sync',
  });
  assert.deepEqual(payloadOf(await runIntent({ name: 'unknown.intent' })), {
    ok: false,
    error: 'unknown_intent',
    intent: 'unknown.intent',
  });
});

test('generic intent registry runs android.ui_task through Agent decisions and canonical commands', async () => {
  const calls = [];
  let generation = 1;
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    recordObservation: () => { assert.fail('page-summary facts must be reused without a duplicate write'); },
  });
  const runner = async (command, args) => {
    calls.push({ command, args });
    if (command === 'page-summary') {
      const facts = {
        ok: true,
        operationId: 'managed-ui-task-1',
        generation: `page-${generation}`,
        timestampMs: generation * 100,
        coherent: true,
        decisionReady: true,
        references: {
          tree: { factId: `aibf1.tree-${generation}`, partition: 'ui', stream: 'uia-tree', stored: true },
          screenshot: { factId: `aibf1.shot-${generation}`, partition: 'ui', stream: 'screenshot', stored: true },
          all: [],
        },
      };
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: true,
          source: 'uiautomator',
          generation: facts.generation,
          observedAtMs: facts.timestampMs,
          coherent: true,
          decisionReady: true,
          foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
          page: { surface: '.MainActivity', state: 'stable' },
          coreElements: [{ key: 'next', label: generation === 1 ? '下一页' : '完成', role: 'button', actionable: true }],
          contentPreview: [],
          omission: { omitted: false },
          evidence: { tree: facts.references.tree, screenshot: facts.references.screenshot },
          _feedback: { facts },
        }) }],
        isError: false,
      };
    }
    assert.equal(command, 'tap');
    generation = 2;
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'tap' }) }],
      isError: false,
    };
  };

  const started = payloadOf(await runIntent({
    name: 'android.ui_task',
    executionMode: 'managed',
    operationId: 'managed-ui-task-1',
    serial: 'device-1',
    packageName: 'com.example.app',
    input: { goal: '完成两页流程', observer: 'off', observerChannels: ['events'] },
  }, { executionController: controller, runner }));
  assert.equal(started.state, 'running');

  await waitUntilForTest(async () => Boolean((await controller.control({ operationId: 'managed-ui-task-1' })).pendingDecision));
  const first = await controller.control({ operationId: 'managed-ui-task-1' });
  assert.equal(first.pendingDecision.reason, 'ui_task_next_step');
  assert.equal(first.pendingDecision.facts.references.tree.factId, 'aibf1.tree-1');
  assert.deepEqual(first.pendingDecision.choices.map((choice) => choice.id), [
    'act', 'wait', 'finish', 'inconclusive', 'fail',
  ]);
  assert.equal((await controller.control({
    operation: 'decide',
    operationId: 'managed-ui-task-1',
    decisionId: first.pendingDecision.decisionId,
    choiceId: 'act',
    payload: { command: 'tap', arguments: { tapX: 100, tapY: 200 } },
  })).ok, true);

  await waitUntilForTest(async () => {
    const status = await controller.control({ operationId: 'managed-ui-task-1' });
    return status.pendingDecision?.facts?.generation === 'page-2';
  });
  const second = await controller.control({ operationId: 'managed-ui-task-1' });
  assert.equal((await controller.control({
    operation: 'decide',
    operationId: 'managed-ui-task-1',
    decisionId: second.pendingDecision.decisionId,
    choiceId: 'finish',
    payload: { reason: 'goal_observed' },
  })).ok, true);

  await waitUntilForTest(async () => (await controller.control({ operationId: 'managed-ui-task-1' })).terminal);
  const completed = await controller.control({ operationId: 'managed-ui-task-1' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.result.execution.reason, 'goal_observed');
  assert.deepEqual(calls.map((call) => call.command), ['page-summary', 'tap', 'page-summary']);
  assert.equal(calls.every((call) => call.args.observer === 'off'), true);
  assert.equal(calls.every((call) => JSON.stringify(call.args.observerChannels) === '["events"]'), true);
  assert.equal(calls[1].args.serial, 'device-1');
  assert.equal(calls[1].args.packageName, 'com.example.app');
  assert.equal(calls[1].args.rootOperationId, 'managed-ui-task-1');

  assert.deepEqual(payloadOf(await startManagedUiTask({
    operationId: 'autonomous-ui-task-1',
    executionMode: 'autonomous',
    serial: 'device-1',
    packageName: 'com.example.app',
    goal: '不允许隐式策略',
  })), {
    ok: false,
    error: 'ui_task_autonomous_policy_required',
    message: 'android.ui_task keeps semantic judgment with the Agent. Use managed mode, or use an explicitly authorized Script for autonomous execution.',
  });
});

test('managed android.ui_task keeps an isError partial page observable until complete facts arrive', async () => {
  const calls = [];
  let observation = 0;
  const operationId = 'managed-ui-task-partial-1';
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    recordObservation: () => { assert.fail('page-summary facts must be reused without a duplicate write'); },
  });
  const runner = async (command, args) => {
    calls.push({ command, args });
    assert.equal(command, 'page-summary');
    observation += 1;
    if (observation === 1) {
      const summary = {
        factId: 'aibf1.summary-partial-managed',
        partition: 'ui',
        stream: 'page-summary',
        stored: true,
      };
      const tree = {
        factId: 'aibf1.tree-partial-managed',
        partition: 'ui',
        stream: 'uia-tree',
        stored: true,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: false,
          inconclusive: true,
          error: 'page_summary_evidence_not_persisted',
          source: 'uiautomator',
          generation: 'page-partial-managed',
          observedAtMs: 100,
          coherent: false,
          decisionReady: false,
          decisionBlockReason: 'screenshot_capture_failed',
          foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
          page: { surface: '.MainActivity', state: 'evidence_partial' },
          coreElements: [{ key: 'scan', label: '扫描中', role: 'text', actionable: false }],
          contentPreview: [],
          omission: { omitted: false },
          evidence: { tree, screenshot: null },
          _feedback: {
            facts: {
              ok: false,
              persisted: true,
              operationId,
              generation: 'page-partial-managed',
              timestampMs: 100,
              coherent: false,
              decisionReady: false,
              decisionBlockReason: 'screenshot_capture_failed',
              references: { summary, tree, screenshot: null },
              queryRange: { actionId: operationId, throughGlobalSeq: 10 },
              queries: { timeline: { command: 'events', history: true, actionId: operationId } },
            },
          },
        }) }],
        isError: true,
      };
    }
    const facts = {
      ok: true,
      operationId,
      generation: 'page-stable-managed',
      timestampMs: 200,
      coherent: true,
      decisionReady: true,
      references: {
        tree: { factId: 'aibf1.tree-stable-managed', partition: 'ui', stream: 'uia-tree', stored: true },
        screenshot: { factId: 'aibf1.shot-stable-managed', partition: 'ui', stream: 'screenshot', stored: true },
        all: [],
      },
    };
    return {
      content: [{ type: 'text', text: JSON.stringify({
        ok: true,
        source: 'uiautomator',
        generation: facts.generation,
        observedAtMs: facts.timestampMs,
        coherent: true,
        decisionReady: true,
        foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
        page: { surface: '.MainActivity', state: 'stable' },
        coreElements: [{ key: 'continue', label: '继续', role: 'button', actionable: true }],
        contentPreview: [],
        omission: { omitted: false },
        evidence: { tree: facts.references.tree, screenshot: facts.references.screenshot },
        _feedback: { facts },
      }) }],
      isError: false,
    };
  };

  const started = payloadOf(await runIntent({
    name: 'android.ui_task',
    executionMode: 'managed',
    operationId,
    serial: 'device-1',
    packageName: 'com.example.app',
    input: { goal: '等待扫描完成', pollIntervalMs: 10 },
  }, { executionController: controller, runner }));
  assert.equal(started.state, 'running');

  await waitUntilForTest(async () => Boolean((await controller.control({ operationId })).pendingDecision));
  const waiting = await controller.control({ operationId });
  assert.equal(observation, 2);
  assert.equal(waiting.pendingDecision.facts.generation, 'page-stable-managed');
  assert.equal(waiting.events.some((event) => event.type === 'intent.observation.failed'), false);
  const partialEvent = waiting.events.find((event) => (
    event.type === 'intent.observation.changed'
    && event.observation?.generation === 'page-partial-managed'
  ));
  assert(partialEvent, 'managed progress must expose the partial page to an active Agent listener');
  const partialPersisted = waiting.events.find((event) => (
    event.type === 'intent.observation.persisted'
    && event.facts?.references?.summary?.factId === 'aibf1.summary-partial-managed'
  ));
  assert.equal(partialPersisted?.state, 'degraded');

  assert.equal((await controller.control({
    operation: 'decide',
    operationId,
    decisionId: waiting.pendingDecision.decisionId,
    choiceId: 'finish',
    payload: { reason: 'stable_page_observed' },
  })).ok, true);
  await waitUntilForTest(async () => (await controller.control({ operationId })).terminal);
  assert.equal((await controller.control({ operationId })).state, 'completed');
  assert.deepEqual(calls.map((call) => call.command), ['page-summary', 'page-summary']);
});

test('managed UI task tolerates one transient foreground probe failure before dispatching a surface-bound keyevent', async () => {
  const operationId = 'managed-ui-task-transient-surface-probe-1';
  const targetPackageName = 'org.localsend.localsend_app.debug';
  const externalForeground = {
    ok: true,
    packageName: 'com.oplus.safecenter',
    activity: 'com.oplus.safecenter.privacy.view.password.AppUnlockPasswordActivity',
    component: 'com.oplus.safecenter/com.oplus.safecenter.privacy.view.password.AppUnlockPasswordActivity',
  };
  const controller = new ManagedExecutionController({ sessions: new ExecutionSessionManager() });
  let stage = 'target';
  let generation = 0;
  let foregroundProbeCalls = 0;
  let keyeventDispatches = 0;
  const foregroundProbeStrategies = [];
  const runner = async (command, args) => {
    if (command === 'page-summary') {
      generation += 1;
      const foreground = stage === 'external'
        ? externalForeground
        : {
          ok: true,
          packageName: targetPackageName,
          activity: 'com.example.MainActivity',
          component: `${targetPackageName}/com.example.MainActivity`,
        };
      const pageGeneration = `surface-page-${generation}`;
      const facts = {
        ok: true,
        operationId,
        targetId: `android:["device-1","${targetPackageName}"]`,
        appId: targetPackageName,
        generation: pageGeneration,
        timestampMs: generation * 100,
        coherent: true,
        decisionReady: true,
        references: {
          tree: { factId: `aibf1.surface-tree-${generation}`, partition: 'ui', stream: 'uia-tree', stored: true },
          screenshot: { factId: `aibf1.surface-shot-${generation}`, partition: 'ui', stream: 'screenshot', stored: true },
          all: [],
        },
      };
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ok: true,
          source: 'uiautomator',
          generation: pageGeneration,
          observedAtMs: facts.timestampMs,
          coherent: true,
          decisionReady: true,
          foreground,
          surface: {
            targetPackageName,
            foregroundPackageName: foreground.packageName,
            foregroundActivity: foreground.activity,
            external: foreground.packageName !== targetPackageName,
            authorized: true,
          },
          page: { surface: foreground.activity, state: 'stable' },
          coreElements: [],
          contentPreview: [],
          omission: { omitted: false },
          evidence: { tree: facts.references.tree, screenshot: facts.references.screenshot },
          _feedback: { facts },
        }) }],
        isError: false,
      };
    }
    if (command === 'tap') {
      stage = 'external';
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'tap' }) }],
        isError: false,
      };
    }
    assert.equal(command, 'keyevent');
    assert.equal(args.expectedForegroundPackageName, externalForeground.packageName);
    assert.equal(args.expectedForegroundActivity, externalForeground.activity);
    assert.equal(args.expectedForegroundComponent, externalForeground.component);
    const result = await keyevent(
      {
        explicitPackageName: true,
        packageName: targetPackageName,
        serial: 'device-1',
      },
      Number(args.keyCode),
      args,
      {
        foregroundWindow: async (context, probe) => {
          foregroundProbeCalls += 1;
          assert.equal(context.adbTimeoutMs, 1_000);
          foregroundProbeStrategies.push(probe.commandArgs.join(' '));
          if (foregroundProbeCalls === 1) {
            return {
              ok: false,
              error: 'foreground_probe_failed',
              message: 'adb timed out after 15000ms: adb -s device-1 shell dumpsys window',
            };
          }
          return externalForeground;
        },
        adb: async () => {
          keyeventDispatches += 1;
          stage = 'target';
        },
      },
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: result.ok === false,
    };
  };

  const started = payloadOf(await startManagedUiTask({
    operationId,
    executionMode: 'managed',
    serial: 'device-1',
    packageName: targetPackageName,
    goal: 'open and dismiss a system surface',
    postActionSettleMs: 0,
    pollIntervalMs: 10,
    maxDurationMs: 1_000,
    allowedCommands: ['tap', 'keyevent'],
  }, { executionController: controller, runner }));
  assert.equal(started.state, 'running');

  await waitUntilForTest(async () => Boolean((await controller.control({ operationId })).pendingDecision));
  const first = await controller.control({ operationId });
  assert.equal((await controller.control({
    operation: 'decide',
    operationId,
    decisionId: first.pendingDecision.decisionId,
    choiceId: 'act',
    payload: { command: 'tap', arguments: { tapX: 20, tapY: 30 } },
  })).ok, true);

  await waitUntilForTest(async () => {
    const status = await controller.control({ operationId });
    return status.pendingDecision?.facts?.generation === 'surface-page-2';
  });
  const external = await controller.control({ operationId });
  assert.equal((await controller.control({
    operation: 'decide',
    operationId,
    decisionId: external.pendingDecision.decisionId,
    choiceId: 'act',
    payload: { command: 'keyevent', arguments: { keyCode: 4 } },
  })).ok, true);

  await waitUntilForTest(async () => {
    const status = await controller.control({ operationId });
    return status.events.some((event) => (
      event.actionIndex === 2
      && (event.type === 'intent.action.completed' || event.type === 'intent.action.failed')
    ));
  });
  const afterKeyevent = await controller.control({ operationId });
  await controller.control({ operation: 'cancel', operationId, reason: 'test_complete' });
  await waitUntilForTest(async () => (await controller.control({ operationId })).terminal);

  const secondAction = afterKeyevent.events.find((event) => (
    event.actionIndex === 2
    && (event.type === 'intent.action.completed' || event.type === 'intent.action.failed')
  ));
  assert.equal(secondAction.type, 'intent.action.completed');
  assert.equal(foregroundProbeCalls, 2);
  assert.deepEqual(foregroundProbeStrategies, [
    'shell dumpsys window displays',
    'shell dumpsys window windows',
  ]);
  assert.equal(keyeventDispatches, 1);
});

async function waitUntilForTest(predicate, timeoutMs = 1_000) {
  const startedAtMs = Date.now();
  while (Date.now() - startedAtMs < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitUntilForTest timed out');
}

test('MCP execution uses the in-process target actor and normalizes accepted argument spellings', async () => {
  const executionCore = new ExecutionCore();
  const calls = [];
  const dependencies = {
    executionCore,
    rawRunner: async (command, args) => {
      calls.push({ command, args });
      return { ok: true, action: command, x: args.tapX, y: args.tapY };
    },
  };
  const args = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'mcp-tap-1',
    x: 0,
    y: 0,
  };

  const first = payloadOf(await runBridgeChecked('tap', args, dependencies));
  const duplicate = payloadOf(await runBridgeChecked('tap', args, dependencies));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.tapX, 0);
  assert.equal(calls[0].args.tapY, 0);
  assert.equal(first._feedback.status, 'completed');
  assert.equal(first._feedback.target.serial, 'android-1');
  assert.deepEqual(first._feedback.verdict.layers, {
    dispatch: { status: 'completed', transport: null },
    effect: { status: 'completed' },
    goal: { status: 'not_evaluated' },
  });
  assert.deepEqual(first._feedback.outcome, {
    ok: true,
    action: 'tap',
    x: 0,
    y: 0,
  });
  assert.deepEqual(duplicate, first);
});

test('MCP rejects attempts to suppress the execution feedback channel', async () => {
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'feedback-off-mcp-1',
    feedback: 'off',
    tapX: 1,
    tapY: 2,
  }, {
    factRecorder: null,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  });

  assert.deepEqual(payloadOf(result), {
    ok: false,
    error: 'invalid_feedback_mode',
    feedback: 'off',
  });
});

test('MCP returns an explicit conflict when a requestId is reused for another operation', async () => {
  const executionCore = new ExecutionCore();
  const dependencies = {
    executionCore,
    factRecorder: null,
    rawRunner: async (command) => ({ ok: true, action: command }),
  };
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'mcp-conflict-1',
  };

  await runBridgeChecked('tap', { ...base, tapX: 1, tapY: 2 }, dependencies);
  const conflict = await runBridgeChecked('swipe', {
    ...base,
    startX: 1,
    startY: 2,
    endX: 3,
    endY: 4,
  }, dependencies);

  const payload = payloadOf(conflict);
  assert.equal(conflict.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'request_id_conflict');
  assert.equal(payload.requestId, 'mcp-conflict-1');
  assert.match(payload.message, /already used/);
});

test('batch derives stable requestIds so one root requestId cannot collapse distinct steps', async () => {
  const executionCore = new ExecutionCore();
  const calls = [];
  const dependencies = {
    executionCore,
    factRecorder: null,
    observationCollector: null,
    rawRunner: async (command) => {
      calls.push(command);
      return { ok: true, action: command };
    },
  };
  const batch = {
    requestId: 'batch-root-1',
    verification: 'dispatch',
    defaults: { serial: 'android-1', packageName: 'com.example.app' },
    includeRaw: true,
    steps: [
      { id: 'first-tap', command: 'tap', arguments: { tapX: 1, tapY: 2 } },
      { id: 'then-swipe', command: 'swipe', arguments: { startX: 1, startY: 2, endX: 3, endY: 4 } },
    ],
  };
  const runner = (command, args) => runBridgeChecked(command, args, dependencies);

  const first = payloadOf(await executeScriptPlan(batch, runner));
  const duplicate = payloadOf(await executeScriptPlan(batch, runner));

  assert.deepEqual(calls, ['tap', 'swipe']);
  assert.deepEqual(first.steps.map((step) => step.result.action), ['tap', 'swipe']);
  const requestIds = first.steps.map((step) => step.result._feedback.dispatch.requestId);
  const fingerprints = first.steps.map((step) => (
    step.result._feedback.dispatch.idempotencyFingerprint
  ));
  assert.equal(new Set(requestIds).size, 2);
  assert.equal(new Set(fingerprints).size, 2);
  assert.deepEqual(
    duplicate.steps.map((step) => step.result._feedback.dispatch.requestId),
    requestIds,
  );
  assert.deepEqual(
    duplicate.steps.map((step) => step.result._feedback.dispatch.idempotencyFingerprint),
    fingerprints,
  );
  assert.deepEqual(duplicate.steps.map((step) => step.result.action), ['tap', 'swipe']);
});

test('every Script step execution is queryable through the root operation timeline', async (t) => {
  const cache = createFactStoreCache(t);
  const recorder = new FactRecorder({ store: cache, now: () => 20_000 });
  const executionCore = new ExecutionCore();
  const dependencies = {
    executionCore,
    factRecorder: recorder,
    observationCollector: null,
    rawRunner: async (command) => ({ ok: true, action: command }),
  };
  const rootOperationId = 'script-root-query-1';
  const result = payloadOf(await executeScriptPlan({
    operationId: rootOperationId,
    version: 1,
    verification: 'dispatch',
    defaults: { serial: 'android-1', packageName: 'com.example.app' },
    steps: [
      { id: 'tap', command: 'tap', arguments: { tapX: 1, tapY: 2 } },
      { id: 'swipe', command: 'swipe', arguments: { startX: 1, startY: 2, endX: 3, endY: 4 } },
    ],
  }, (command, args) => runBridgeChecked(command, args, dependencies), {
    rootOperationId,
    planRevision: 3,
  }));

  assert.equal(result.ok, true);
  const history = recorder.readHistory('events', {
    serial: 'android-1',
    packageName: 'com.example.app',
    includeActions: true,
    rootActionId: rootOperationId,
  });
  const executions = history.items.filter((item) => item.kind === 'execution');
  assert.deepEqual(executions.map((item) => item.command), ['tap', 'swipe']);
  assert(executions.every((item) => item._fact.actionId === rootOperationId));
  assert.equal(new Set(executions.map((item) => item.args.stepActionId)).size, 2);
  assert.equal(new Set(executions.map((item) => item.args.requestId)).size, 2);
});

test('batch retry reports a conflict when one derived step changes its operation', async () => {
  const executionCore = new ExecutionCore();
  let dispatches = 0;
  const dependencies = {
    executionCore,
    factRecorder: null,
    observationCollector: null,
    rawRunner: async () => ({ ok: true, dispatch: ++dispatches }),
  };
  const runner = (command, args) => runBridgeChecked(command, args, dependencies);
  const base = {
    requestId: 'batch-change-1',
    defaults: { serial: 'android-1', packageName: 'com.example.app' },
  };

  await executeScriptPlan({
    ...base,
    steps: [{ id: 'tap', command: 'tap', arguments: { tapX: 1, tapY: 2 } }],
  }, runner);
  const changed = payloadOf(await executeScriptPlan({
    ...base,
    steps: [{ id: 'tap', command: 'tap', arguments: { tapX: 3, tapY: 4 } }],
  }, runner));

  assert.equal(dispatches, 1);
  assert.equal(changed.ok, false);
  assert.equal(changed.failed, 1);
  assert.equal(changed.steps[0].error, 'request_id_conflict');
});

test('effect batch stops when a dispatched step is only completed, not effect-verified', async () => {
  const calls = [];
  const result = payloadOf(await executeScriptPlan({
    verification: 'effect',
    defaults: { port: 18080 },
    steps: [
      { id: 'tap', command: 'tap' },
      { id: 'tree', command: 'tree' },
    ],
  }, async (command) => {
    calls.push(command);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ ok: true, _feedback: { status: 'completed' } }),
      }],
      isError: false,
    };
  }));

  assert.deepEqual(calls, ['tap']);
  assert.deepEqual(result.steps.map((step) => step.status), ['inconclusive', 'skipped']);
  assert.equal(result.inconclusive, 1);
  assert.equal(result.passed, 0);
});

test('MCP execution preserves an empty input value for clearing a field', async () => {
  let received;
  const result = await runBridgeChecked('input-text', {
    serial: 'android-1',
    packageName: 'com.example.app',
    text: '',
  }, {
    executionCore: new ExecutionCore(),
    rawRunner: async (_command, args) => {
      received = args;
      return { ok: true, textLength: args.text.length };
    },
  });

  assert.equal(received.text, '');
  assert.equal(payloadOf(result).textLength, 0);
});

test('full feedback reports a correlated semantic UI change with persisted page evidence, not goal verification', async (t) => {
  let eventReads = 0;
  const factRecorder = new FactRecorder({ store: createFactStoreCache(t), now: () => 35_000 });
  const screenshotPath = createScreenshotFixture(t, 'semantic-change.png');
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    feedback: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'tap') return { ok: true, handledDown: true, handledUp: true };
      if (command === 'events') {
        eventReads += 1;
        return eventReads === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 1,
                category: 'ui',
                name: 'ui.changed',
                data: { semanticChanged: true, renderChanged: false },
              }],
            };
      }
      if (command === 'tree') {
        return {
          ok: true,
          activity: 'MainActivity',
          nodes: [{ text: '新页面', className: 'android.widget.TextView' }],
        };
      }
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      return { ok: true };
    },
  });

  const payload = payloadOf(result);
  assert.equal(payload._feedback.ui.semanticChanged, true);
  assert.equal(payload._feedback.status, 'effect_observed');
  assert.equal(payload._feedback.verdict.layers.goal.status, 'not_evaluated');
  assert.match(payload._feedback.facts.references.tree.factId, /^aibf1\./);
  assert.match(payload._feedback.facts.references.screenshot.factId, /^aibf1\./);
  assert.equal(payload._feedback.ui.snapshot.page.contentPreview[0].text, '新页面');
});

test('full feedback never promotes a failed action even if the UI also changed', async () => {
  let eventReads = 0;
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    feedback: 'full',
  }, {
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'tap') return { ok: false, error: 'tap_rejected' };
      if (command === 'events') {
        eventReads += 1;
        return eventReads === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 1,
                category: 'ui',
                name: 'ui.changed',
                data: { semanticChanged: true },
              }],
            };
      }
      return { ok: true };
    },
  });

  const payload = payloadOf(result);
  assert.equal(payload.ok, false);
  assert.equal(payload._feedback.ui.semanticChanged, true);
  assert.equal(payload._feedback.status, 'failed');
});

test('full feedback exposes exact FactStore ids for the coherent page tree and screenshot', async (t) => {
  const cache = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store: cache, now: () => 40_000 });
  const screenshotPath = createScreenshotFixture(t, 'page-1.png');
  const args = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'tap-fact-page-1',
    feedback: 'full',
  };
  const rawRunner = async (command) => {
    if (command === 'tap') return { ok: true, action: 'tap' };
    if (command === 'events') return { ok: true, items: [] };
    if (command === 'tree') {
      return {
        ok: true,
        activity: 'MainActivity',
        nodes: [
          { text: '首页', className: 'android.widget.TextView' },
          { text: '继续', className: 'android.widget.Button', clickable: true, bounds: { left: 10, top: 20, right: 200, bottom: 100 } },
        ],
      };
    }
    if (command === 'screenshot') return { ok: true, path: screenshotPath, width: 1080, height: 2400 };
    throw new Error(`unexpected command ${command}`);
  };
  const result = await runBridgeChecked('tap', args, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner,
  });
  const payload = payloadOf(result);

  assert.equal(payload._feedback.ui.snapshot.coherent, true);
  assert.match(payload._feedback.facts.references.tree.factId, /^aibf1\./);
  assert.match(payload._feedback.facts.references.screenshot.factId, /^aibf1\./);
  assert.match(payload._feedback.facts.references.action.factId, /^aibf1\./);
  assert.equal(
    payload._feedback.ui.snapshot.page.evidence.tree.factId,
    payload._feedback.facts.references.tree.factId,
  );
  assert.equal(payload._feedback.facts.queries.timeline.actionId, 'tap-fact-page-1');

  const exact = payloadOf(await runBridgeChecked('tree', {
    serial: 'android-1',
    packageName: 'com.example.app',
    factId: payload._feedback.facts.references.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact history must not call the live provider'); },
  }));
  assert.equal(exact.ok, true);
  assert.equal(exact.count, 1);
  assert.equal(exact.items[0].nodes[1].text, '继续');
});

test('MCP execution returns structured failed feedback when an in-process runner throws', async () => {
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 1,
    tapY: 2,
  }, {
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('device unavailable'); },
  });

  const payload = payloadOf(result);
  assert.equal(result.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'device unavailable');
  assert.equal(payload._feedback.status, 'failed');
});

test('MCP keeps a definite Android tap pre-dispatch failure safe to retry', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store });
  const executionLedger = new FactStoreExecutionLedger({ store });
  const missingAdb = path.join(
    os.tmpdir(),
    `ai-app-bridge-missing-adb-${process.pid}-${Date.now()}`,
  );
  assert.equal(fs.existsSync(missingAdb), false);
  const args = {
    adb: missingAdb,
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'android-tap-definite-pre-dispatch-1',
    tapX: 84,
    tapY: 228,
  };
  const foreground = {
    ok: true,
    packageName: 'com.android.systemui',
    activity: 'com.android.systemui.ConfirmActivity',
    component: 'com.android.systemui/.ConfirmActivity',
  };
  let adbAttempts = 0;
  const executionCore = new ExecutionCore();
  const androidTapRunner = (runAdb) => async (command, receivedArgs) => {
    assert.equal(command, 'tap');
    return tap(
      {
        explicitPackageName: true,
        packageName: receivedArgs.packageName,
        serial: receivedArgs.serial,
      },
      receivedArgs.tapX,
      receivedArgs.tapY,
      receivedArgs,
      {
        foregroundWindow: async () => foreground,
        bridgePost: async () => ({ ok: true, leased: true }),
        adb: runAdb,
      },
    );
  };

  const rejected = payloadOf(await runBridgeChecked('tap', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore,
    // This is the production Android provider seam. The nonexistent binary
    // makes child-process creation fail before `adb shell input tap` can run.
    rawRunner: executeCommand,
  }));

  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'ENOENT');
  assert.equal(rejected.dispatch, 'not_dispatched');
  assert.equal(rejected.mutationDispatched, false);
  assert.equal(rejected._feedback.status, 'failed');
  assert.equal(rejected._feedback.dispatch.status, 'not_dispatched');
  assert.equal(rejected._feedback.verdict.layers.dispatch.status, 'not_dispatched');

  const retried = payloadOf(await runBridgeChecked('tap', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    // The settled in-memory idempotency entry must not pin a definite
    // pre-dispatch error; the same requestId is safe to retry immediately.
    executionCore,
    rawRunner: androidTapRunner(async () => {
      adbAttempts += 1;
    }),
  }));

  assert.equal(retried.ok, true);
  assert.equal(retried.transport, 'adb');
  assert.equal(adbAttempts, 1);

  const restartArgs = {
    ...args,
    requestId: 'android-tap-definite-pre-dispatch-restart-1',
  };
  const rejectedBeforeRestart = payloadOf(await runBridgeChecked('tap', restartArgs, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: executeCommand,
  }));
  assert.equal(rejectedBeforeRestart.dispatch, 'not_dispatched');

  const retriedAfterRestart = payloadOf(await runBridgeChecked('tap', restartArgs, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: androidTapRunner(async () => {
      adbAttempts += 1;
    }),
  }));
  assert.equal(retriedAfterRestart.ok, true);
  assert.equal(adbAttempts, 2);
});

test('MCP does not report an unresolved tap-uia-text target as a dispatched ambiguity', async (t) => {
  if (process.platform === 'win32') {
    t.skip('the deterministic fake adb transport in this regression is POSIX-only');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-uia-predispatch-'));
  const adbPath = path.join(directory, 'adb');
  const adbLogPath = path.join(directory, 'adb.log');
  fs.writeFileSync(adbPath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(adbLogPath)}, \`${'${args.join(\' \')}'}\\n\`);`,
    "if (args.includes('exec-out') && args.includes('cat')) {",
    "  process.stdout.write('<?xml version=\"1.0\"?><hierarchy><node text=\"首页\" content-desc=\"首页\" bounds=\"[0,0][100,100]\" /></hierarchy>');",
    "}",
    '',
  ].join('\n'));
  fs.chmodSync(adbPath, 0o755);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store });
  const executionLedger = new FactStoreExecutionLedger({ store });
  const args = {
    adb: adbPath,
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'script-open-search-1',
    targetText: '搜索',
    observer: 'off',
  };
  const result = payloadOf(await runBridgeChecked('tap-uia-text', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: executeCommand,
  }));

  assert.equal(result.ok, false);
  assert.equal(result.error, 'uia_removed');
  assert.equal(result.dispatch, 'not_dispatched');
  assert.equal(result.mutationDispatched, false);
  assert.equal(result._feedback.status, 'failed');
  assert.equal(result._feedback.dispatch.status, 'not_dispatched');
  assert.equal(executionLedger.lookup({
    command: 'tap-uia-text',
    requestId: args.requestId,
    fingerprint: operationFingerprint('tap-uia-text', args),
    target: targetFor('tap-uia-text', args),
  }).state, 'not_dispatched');
  assert.equal(fs.existsSync(adbLogPath), false);
});

test('MCP keeps a missing tap-uia-text target argument before the durable dispatch boundary', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store });
  const executionLedger = new FactStoreExecutionLedger({ store });
  const args = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'script-open-search-missing-target-1',
    observer: 'off',
  };
  const result = payloadOf(await runBridgeChecked('tap-uia-text', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: executeCommand,
  }));

  assert.equal(result.ok, false);
  assert.equal(result.error, 'required_argument_missing');
  assert.equal(result.field, 'targetText');
  assert.equal(result.dispatch, 'not_dispatched');
  assert.equal(result.mutationDispatched, false);
  assert.equal(result._feedback.status, 'failed');
  assert.equal(executionLedger.lookup({
    command: 'tap-uia-text',
    requestId: args.requestId,
    fingerprint: operationFingerprint('tap-uia-text', args),
    target: targetFor('tap-uia-text', args),
  }).state, 'not_dispatched');
});

test('MCP keeps an Android tap failure after possible ADB dispatch ambiguous', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store });
  const executionLedger = new FactStoreExecutionLedger({ store });
  const args = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'android-tap-post-dispatch-unknown-1',
    tapX: 84,
    tapY: 228,
    expectedForegroundPackageName: 'com.android.systemui',
    expectedForegroundActivity: 'com.android.systemui.ConfirmActivity',
  };
  const foreground = {
    ok: true,
    packageName: 'com.android.systemui',
    activity: 'com.android.systemui.ConfirmActivity',
    component: 'com.android.systemui/.ConfirmActivity',
  };
  let adbDispatches = 0;
  const rawRunner = async (command, receivedArgs) => {
    assert.equal(command, 'tap');
    return tap(
      {
        explicitPackageName: true,
        packageName: receivedArgs.packageName,
        serial: receivedArgs.serial,
      },
      receivedArgs.tapX,
      receivedArgs.tapY,
      receivedArgs,
      {
        foregroundWindow: async () => foreground,
        bridgePost: async () => ({ ok: true, leased: true }),
        adb: async () => {
          adbDispatches += 1;
          const error = new Error('adb response was lost after mutation dispatch');
          error.code = 'adb_response_lost';
          throw error;
        },
      },
    );
  };

  const ambiguous = payloadOf(await runBridgeChecked('tap', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner,
  }));
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'request_ambiguous');
  assert.equal(ambiguous._feedback.status, 'ambiguous');

  const retry = payloadOf(await runBridgeChecked('tap', args, {
    factRecorder,
    executionLedger,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner,
  }));
  assert.equal(retry.error, 'request_ambiguous');
  assert.equal(adbDispatches, 1);
});

test('MCP blocks a mutation before dispatch when FactStore initialization fails', async () => {
  let operationCalls = 0;
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 4,
    tapY: 8,
  }, {
    executionCore: new ExecutionCore(),
    factRecorderFactory: () => {
      const error = new Error('segmented FactStore native binding is unavailable');
      error.code = 'segmented_native_unavailable';
      throw error;
    },
    rawRunner: async () => {
      operationCalls += 1;
      return { ok: true, action: 'tap' };
    },
  });

  const payload = payloadOf(result);
  assert.equal(operationCalls, 0);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'fact_store_persistence_required');
  assert.equal(payload._feedback.dispatch.attempted, false);
  assert.equal(payload._feedback.verdict.layers.goal.status, 'not_evaluated');
  assert.equal(payload._feedback.factStore.persistence, false);
  assert.equal(payload._feedback.factStore.degraded, true);
  assert.equal(payload._feedback.factStore.error, 'segmented_native_unavailable');
});

test('low-disk disabled persistence blocks a mutation before dispatch', async () => {
  let operationCalls = 0;
  const disabledStore = {
    record() {
      return { receipt: { ok: false, stored: false, error: 'fact_store_disabled' } };
    },
    read() {
      return { ok: false, error: 'fact_store_disabled', items: [], count: 0 };
    },
    status() {
      return {
        ok: true,
        adapter: 'segmented-mmap-disabled',
        persistence: false,
        degraded: true,
        profile: 'off-low-disk',
        budgetBytes: 0,
      };
    },
  };
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'low-disk-tap-1',
    tapX: 4,
    tapY: 8,
  }, {
    factRecorder: new FactRecorder({ store: disabledStore }),
    executionCore: new ExecutionCore(),
    rawRunner: async () => {
      operationCalls += 1;
      return { ok: true, action: 'tap' };
    },
  });

  const payload = payloadOf(result);
  assert.equal(operationCalls, 0);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'fact_store_persistence_required');
  assert.equal(payload._feedback.dispatch.attempted, false);
  assert.equal(payload._feedback.dispatch.durable, false);
  assert.equal(payload._feedback.factStore.persistence, false);
  assert.equal(payload._feedback.factStore.profile, 'off-low-disk');
});

test('page-summary refuses to capture when its raw evidence cannot be persisted', async () => {
  let providerCalls = 0;
  const disabledStore = {
    record() {
      return { receipt: { ok: false, stored: false, error: 'fact_store_disabled' } };
    },
    read() {
      return { ok: false, error: 'fact_store_disabled', items: [], count: 0 };
    },
    status() {
      return {
        ok: true,
        adapter: 'segmented-mmap-disabled',
        persistence: false,
        degraded: true,
        profile: 'off-low-disk',
        budgetBytes: 0,
      };
    },
  };
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example.app',
  }, {
    factRecorder: new FactRecorder({ store: disabledStore }),
    executionCore: new ExecutionCore(),
    rawRunner: async () => {
      providerCalls += 1;
      return '<hierarchy />';
    },
  });
  const payload = payloadOf(result);

  assert.equal(providerCalls, 0);
  assert.equal(result.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'page_summary_persistence_required');
  assert.equal(payload._feedback.dispatch.attempted, false);
  assert.equal(payload._feedback.facts.ok, false);
  assert.equal(payload._feedback.factStore.persistence, false);
});

test('page-summary never reports success when raw tree or screenshot fact references are missing', async () => {
  const emptyRecorder = {
    recordEvidence: () => [],
    recordExecution: () => ({
      factId: 'aibf1.execution',
      globalSeq: 1,
      stored: true,
      stream: 'execution',
      actionId: 'page-summary-missing-facts',
      runtimeEpoch: 'runtime-1',
    }),
    status: () => ({
      ok: true,
      adapter: 'segmented-mmap',
      persistence: true,
      degraded: false,
      profile: '64mb',
    }),
  };
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'page-summary-missing-facts',
  }, {
    factRecorder: emptyRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'uia-tree') {
        return '<hierarchy><node text="首页" class="android.widget.TextView" bounds="[0,0][1080,2400]" /></hierarchy>';
      }
      return {
        ok: true,
        path: '/tmp/missing-fact.png',
        foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
      };
    },
  });
  const payload = payloadOf(result);

  assert.equal(result.isError, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'page_summary_evidence_not_persisted');
  assert.equal(payload.inconclusive, true);
  assert.equal(payload._feedback.status, 'inconclusive');
  assert.equal(payload._feedback.facts.ok, false);
  assert.equal(payload._feedback.facts.references.tree, null);
  assert.equal(payload._feedback.facts.references.screenshot, null);
});

test('MCP execution persists evidence and exposes its action fact in feedback', async (t) => {
  const cache = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store: cache, now: () => 20_000 });
  const result = await runBridgeChecked('events', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'events-1',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({
      ok: true,
      items: [{ id: 1, category: 'ui', name: 'ui.changed' }],
    }),
  });

  const payload = payloadOf(result);
  assert.equal(cache.read({ partitions: ['state-event'] }).count, 1);
  assert.equal(cache.read({ partitions: ['action'] }).count, 1);
  assert.equal(payload._feedback.evidence.some((item) => item.partition === 'state-event'), true);
  assert.equal(payload._feedback.evidence.some((item) => item.partition === 'action'), true);
  assert.equal(payload._feedback.factStore.persistence, true);
  assert.equal(payload._feedback.factStore.degraded, false);
  assert.deepEqual(payload._feedback.factStore.profileSelection, { mode: 'explicit' });
  assert.equal(payload._feedback.factStore.mmap.enabled, true);
  assert.equal(payload._feedback.factStore.mmap.bytes > 0, true);
});

test('canonical MCP wraps and persists a raw UI tree without losing mandatory feedback', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store });
  const xml = '<hierarchy><node text="Install" clickable="true" /></hierarchy>';
  const result = await runBridgeChecked('uia-tree', {
    serial: 'android-1',
    requestId: 'raw-tree-1',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => xml,
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.value, xml);
  assert.equal(payload._feedback.dispatch.command, 'uia-tree');
  const treeReference = payload._feedback.evidence.find((item) => item.stream === 'uia-tree');
  assert.match(treeReference.factId, /^aibf1\./);
  const exact = factRecorder.readHistory('uia-tree', {
    serial: 'android-1',
    factId: treeReference.factId,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.items[0].value, xml);
});

test('raw tree commands reject compact shaping because page-summary is a separate command', async () => {
  let liveCalls = 0;
  for (const command of ['tree', 'uia-tree']) {
    const result = await runBridgeChecked(command, {
      serial: 'android-1',
      packageName: 'com.example.app',
      compact: true,
    }, {
      executionCore: new ExecutionCore(),
      rawRunner: async () => {
        liveCalls += 1;
        return command === 'tree' ? { ok: true, nodes: [] } : '<hierarchy />';
      },
    });
    const payload = payloadOf(result);

    assert.equal(result.isError, true);
    assert.equal(payload.ok, false);
    assert.equal(payload.error, 'raw_tree_options_not_supported');
    assert.match(payload.message, /page-summary/);
  }
  assert.equal(liveCalls, 0);
});

test('page-summary returns a bounded semantic view while exact raw tree and screenshot remain persisted', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 50_000 });
  const screenshotPath = createScreenshotFixture(t, 'news-page.png');
  const paragraphs = Array.from({ length: 30 }, (_, index) => (
    `<node text="第${index + 1}段${'正文'.repeat(30)}" class="android.widget.TextView" package="com.example.news" clickable="false" enabled="true" bounds="[20,${200 + index * 60}][1060,${250 + index * 60}]" />`
  )).join('');
  const xml = [
    '<hierarchy rotation="0">',
    '<node class="android.widget.FrameLayout" package="com.example.news" bounds="[0,0][1080,2400]">',
    '<node text="返回" resource-id="com.example.news:id/back" class="android.widget.Button" package="com.example.news" clickable="true" enabled="true" bounds="[0,0][160,160]" />',
    paragraphs,
    '<node text="分享" resource-id="com.example.news:id/share" class="android.widget.Button" package="com.example.news" clickable="true" enabled="true" bounds="[860,2200][1060,2380]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  const calls = [];
  const executionCore = new ExecutionCore();
  const dependencies = {
    factRecorder,
    executionCore,
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          width: 1080,
          height: 2400,
          foreground: {
            packageName: 'com.example.news',
            activity: '.ArticleActivity',
          },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  };
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example.news',
    requestId: 'page-summary-1',
    captureMode: 'full',
  }, dependencies);
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'uiautomator');
  assert.equal(payload.coherent, true);
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'screenshot']);
  assert.deepEqual(payload.coreElements.map((element) => element.label), ['返回', '分享']);
  assert.equal(payload.contentPreview.some((item) => item.kind === 'omitted'), true);
  assert.equal(JSON.stringify(payload).includes(paragraphs), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, '_pageSummaryEvidence'), false);
  assert.match(payload.evidence.tree.factId, /^aibf1\./);
  assert.match(payload.evidence.screenshot.factId, /^aibf1\./);
  assert.equal(payload._feedback.facts.generation, payload.generation);

  const replay = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example.news',
    requestId: 'page-summary-1',
    captureMode: 'full',
  }, dependencies));
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'screenshot']);
  assert.equal(replay.evidence.tree.factId, payload.evidence.tree.factId);
  assert.equal(replay.evidence.screenshot.factId, payload.evidence.screenshot.factId);
  assert.equal(replay._feedback.facts.references.tree.factId, payload.evidence.tree.factId);

  calls.length = 0;
  const fullFeedback = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example.news',
    requestId: 'page-summary-full-1',
    captureMode: 'full',
    feedback: 'full',
  }, dependencies));
  assert.equal(fullFeedback.ok, true);
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'screenshot']);

  const exactTree = payloadOf(await runBridgeChecked('uia-tree', {
    serial: 'android-1',
    packageName: 'com.example.news',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact tree history must not call the live provider'); },
  }));
  assert.equal(exactTree.items[0].value, xml);

  const exactScreenshot = payloadOf(await runBridgeChecked('screenshot', {
    serial: 'android-1',
    packageName: 'com.example.news',
    factId: payload.evidence.screenshot.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact screenshot history must not call the live provider'); },
  }));
  assert.equal(exactScreenshot.items[0].path, screenshotPath);
  assert.deepEqual(
    Buffer.from(exactScreenshot.items[0].content.dataBase64, 'base64'),
    Buffer.from('fake-png-bytes'),
  );
});

test('page-summary fast capture brackets one expensive UIA dump with cheap frames', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_000 });
  const screenshotPath = createScreenshotFixture(t, 'fast-stable-page.png');
  const xml = [
    '<hierarchy rotation="0">',
    '<node class="android.widget.FrameLayout" package="com.example.fast" bounds="[0,0][1080,2400]">',
    '<node text="Ready" resource-id="com.example.fast:id/ready" class="android.widget.TextView" package="com.example.fast" enabled="true" bounds="[20,200][1060,300]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  const calls = [];
  let simulatedProviderCostMs = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-fast',
    packageName: 'com.example.fast',
    requestId: 'page-summary-fast-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') {
        simulatedProviderCostMs += 5;
        return null;
      }
      if (command === 'uia-tree') {
        simulatedProviderCostMs += 2_000;
        return xml;
      }
      if (command === 'screenshot') {
        simulatedProviderCostMs += 350;
        return {
          ok: true,
          path: screenshotPath,
          width: 1080,
          height: 2400,
          foreground: { packageName: 'com.example.fast', activity: '.FastActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.coherent, true);
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'screenshot']);
  assert.ok(
    simulatedProviderCostMs <= 3_000,
    `page-summary simulated provider cost was ${simulatedProviderCostMs}ms`,
  );
  assert.equal(payload.capture.validation, 'screenshot_bracket');
  assert.equal(payload.capture.treeReads, 1);
  assert.equal(payload.capture.frameReads, 2);
  assert.match(payload.evidence.tree.factId, /^aibf1\./);
  assert.match(payload.evidence.screenshot.factId, /^aibf1\./);

  const exactTree = payloadOf(await runBridgeChecked('uia-tree', {
    serial: 'android-fast',
    packageName: 'com.example.fast',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('history only'); },
  }));
  assert.equal(exactTree.items[0].value, xml);
});

test('page-summary fast capture starts every evidence channel and selects the ready native traversal', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_100 });
  const screenshotPath = createScreenshotFixture(t, 'native-compact-page.png');
  const rawTree = {
    ok: true,
    activity: 'org.wikipedia.page.PageActivity',
    root: {
      nodeId: 1,
      className: 'android.widget.FrameLayout',
      children: [{
        nodeId: 2,
        className: 'android.widget.Button',
        text: 'Search Wikipedia',
        clickable: true,
        bounds: { left: 20, top: 100, right: 520, bottom: 220 },
      }],
    },
    windows: [],
    nodeCount: 2,
    windowCount: 1,
    updatedAtMs: 50_000,
  };
  const nativeCompact = {
    ok: true,
    source: 'native-compact-runtime',
    schemaVersion: 1,
    generation: 'sha256:native-generation-1',
    activity: 'org.wikipedia.page.PageActivity',
    app: { packageName: 'org.wikipedia' },
    elements: [{
      id: 'native-0-0/1',
      key: 'native:0:0/1:id/search',
      label: 'Search Wikipedia',
      text: 'Search Wikipedia',
      resourceId: 'org.wikipedia:id/search',
      className: 'android.widget.Button',
      role: 'button',
      enabled: true,
      clickable: true,
      actionable: true,
      secure: false,
      viewportVisibility: 'visible',
      bounds: { left: 20, top: 100, right: 520, bottom: 220 },
    }],
    nodeCount: 2,
    omittedElementCount: 0,
    windowCount: 1,
    updatedAtMs: 50_000,
    rawTree,
  };
  const calls = [];
  const startedAtMs = Date.now();
  const result = await runBridgeChecked('page-summary', {
    serial: 'oppo-native-fast',
    packageName: 'org.wikipedia',
    requestId: 'page-summary-native-fast-1',
    captureMode: 'fast',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'org.wikipedia',
      activity: 'org.wikipedia.page.PageActivity',
    }),
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') return null;
      if (command === 'native-page-summary') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return nativeCompact;
      }
      if (command === 'screenshot') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return {
          ok: true,
          path: screenshotPath,
          width: 1080,
          height: 2400,
          foreground: {
            packageName: 'org.wikipedia',
            activity: 'org.wikipedia.page.PageActivity',
          },
        };
      }
      throw new Error(`${command} unavailable in this native-only fixture`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'native-compact-runtime');
  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, true);
  assert.deepEqual(calls, ['native-page-summary', 'screenshot', 'uia-tree', 'flutter-tree', 'h5-dom']);
  assert.ok(Date.now() - startedAtMs < 150, 'attributed native semantics should not wait for the screenshot');
  assert.deepEqual(payload.coreElements.map((element) => element.label), ['Search Wikipedia']);
  assert.equal(payload.capture.mode, 'fast');
  assert.equal(payload.capture.endpoint, '/v1/view/page-summary');
  assert.equal(payload.capture.selectedSemanticChannel, 'native-page-summary');
  assert.equal(payload.capture.channels['native-page-summary'].state, 'ready');
  assert.equal(payload.capture.channels.screenshot.state, 'pending');
  assert.equal(payload.evidence.tree.stream, 'tree');
  assert.equal(payload.evidence.screenshot, null);
  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 8 * 1024);
  assert.equal(JSON.stringify(payload).includes('rawTree'), false);

  let captureStatus = null;
  for (let revision = 0; revision < 5; revision += 1) {
    captureStatus = payloadOf(await runBridgeChecked('capture-status', {
      captureId: payload.capture.captureHandle,
      waitMs: 1000,
    }, {
      factRecorder,
      executionCore: new ExecutionCore(),
    }));
    if (captureStatus.state !== 'pending') break;
  }
  assert.equal(captureStatus.channels.screenshot.state, 'ready');
  assert.match(captureStatus.channels.screenshot.factId, /^aibf1\./);

  const history = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'oppo-native-fast',
    packageName: 'org.wikipedia',
    history: true,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { assert.fail('history must not call the live provider'); },
  }));
  assert.equal(history.items.some((item) => item.source === 'native-compact-runtime'), true);
});

test('page-summary ignores system-bar and sparse animation drift between valid PNG frames', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_250 });
  const firstScreenshotPath = await createPngScreenshotFixture(t, 'system-bar-before.png', {
    width: 1080,
    height: 2414,
    statusColor: '#202124',
    compressionLevel: 1,
  });
  const secondScreenshotPath = await createPngScreenshotFixture(t, 'system-bar-after.png', {
    width: 1080,
    height: 2414,
    statusColor: '#9c27b0',
    accent: { x: 516, y: 1200, width: 24, height: 24 },
    compressionLevel: 9,
  });
  const xml = '<hierarchy><node text="Ready" class="android.widget.TextView" package="com.example.stable" bounds="[0,200][1080,2200]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-system-bar-drift',
    packageName: 'com.example.stable',
    requestId: 'page-summary-system-bar-drift-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return xml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          width: 1080,
          height: 2414,
          foreground: { packageName: 'com.example.stable', activity: '.StableActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, true);
  assert.equal(payload.capture.renderChanged, false);
  assert.equal(payload.capture.renderComparison.method, 'content_pixels');
  assert.equal(payload.capture.treeReads, 1);
  assert.equal(treeReads, 1, 'non-semantic frame noise must not pay for another UIAutomator dump');
});

test('page-summary confirms a compact dialog that changes less than the old frame threshold', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_300 });
  const firstScreenshotPath = await createPngScreenshotFixture(t, 'compact-dialog-before.png', {
    width: 1080,
    height: 2400,
    bodyColor: '#f8f9fa',
  });
  const secondScreenshotPath = await createPngScreenshotFixture(t, 'compact-dialog-after.png', {
    width: 1080,
    height: 2400,
    bodyColor: '#f8f9fa',
    accentColor: '#101010',
    accent: { x: 380, y: 1080, width: 320, height: 120 },
  });
  const firstXml = '<hierarchy><node text="Ready" class="android.widget.TextView" package="com.example.dialog" bounds="[0,200][1080,2200]" /></hierarchy>';
  const secondXml = '<hierarchy><node text="Allow access" class="android.widget.Button" package="com.example.dialog" clickable="true" bounds="[380,1080][700,1200]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-compact-dialog',
    packageName: 'com.example.dialog',
    requestId: 'page-summary-compact-dialog-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return treeReads === 1 ? firstXml : secondXml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          width: 1080,
          height: 2400,
          foreground: { packageName: 'com.example.dialog', activity: '.DialogActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.renderComparison.method, 'content_pixels');
  assert.ok(payload.capture.renderComparison.changedPixelRatio < 0.025);
  assert.equal(payload.capture.semanticChanged, true);
  assert.equal(payload.capture.treeReads, 2);
  assert.equal(treeReads, 2, 'a compact semantic overlay must trigger a confirming UIAutomator dump');
  assert.equal(payload.decisionReady, false);
});

test('page-summary confirms UIA semantics when the main PNG content changes', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_350 });
  const firstScreenshotPath = await createPngScreenshotFixture(t, 'body-before.png', {
    bodyColor: '#f8f9fa',
  });
  const secondScreenshotPath = await createPngScreenshotFixture(t, 'body-after.png', {
    bodyColor: '#263238',
  });
  const firstXml = '<hierarchy><node text="Loading" class="android.widget.TextView" package="com.example.changed" bounds="[0,100][320,600]" /></hierarchy>';
  const secondXml = '<hierarchy><node text="Continue" class="android.widget.Button" package="com.example.changed" clickable="true" bounds="[0,100][320,600]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-body-drift',
    packageName: 'com.example.changed',
    requestId: 'page-summary-body-drift-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return treeReads === 1 ? firstXml : secondXml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          width: 320,
          height: 640,
          foreground: { packageName: 'com.example.changed', activity: '.ChangedActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.renderComparison.method, 'content_pixels');
  assert.equal(payload.capture.semanticChanged, true);
  assert.equal(payload.capture.treeReads, 2);
  assert.equal(treeReads, 2, 'a main-surface transition must still pay for semantic confirmation');
  assert.equal(payload.decisionReady, false);
});

test('page-summary compares the captured first frame when a provider reuses its output path', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_400 });
  const firstSource = await createPngScreenshotFixture(t, 'shared-body-before.png', {
    bodyColor: '#ffffff',
  });
  const secondSource = await createPngScreenshotFixture(t, 'shared-body-after.png', {
    bodyColor: '#212121',
  });
  const sharedPath = createScreenshotFixture(t, 'shared-output.png', Buffer.alloc(0));
  const firstXml = '<hierarchy><node text="Loading" class="android.widget.TextView" package="com.example.shared" bounds="[0,100][320,600]" /></hierarchy>';
  const secondXml = '<hierarchy><node text="Continue" class="android.widget.Button" package="com.example.shared" clickable="true" bounds="[0,100][320,600]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-shared-screenshot-path',
    packageName: 'com.example.shared',
    requestId: 'page-summary-shared-screenshot-path-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return treeReads === 1 ? firstXml : secondXml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        fs.copyFileSync(screenshotReads === 1 ? firstSource : secondSource, sharedPath);
        return {
          ok: true,
          path: sharedPath,
          width: 320,
          height: 640,
          foreground: { packageName: 'com.example.shared', activity: '.SharedActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.treeReads, 2);
  assert.equal(treeReads, 2);
});

test('page-summary safely falls back to exact bytes when a screenshot cannot be decoded', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_450 });
  const firstScreenshotPath = createScreenshotFixture(t, 'invalid-before.png', Buffer.from('not-a-png-before'));
  const secondScreenshotPath = createScreenshotFixture(t, 'invalid-after.png', Buffer.from('not-a-png-after'));
  const xml = '<hierarchy><node text="Ready" class="android.widget.TextView" package="com.example.invalid" bounds="[0,0][100,100]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-invalid-frame',
    packageName: 'com.example.invalid',
    requestId: 'page-summary-invalid-frame-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return xml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          foreground: { packageName: 'com.example.invalid', activity: '.InvalidActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.renderComparison.method, 'exact_fallback');
  assert.equal(payload.capture.renderComparison.reason, 'image_decode_failed');
  assert.equal(payload.capture.treeReads, 2);
  assert.equal(treeReads, 2, 'undecodable unequal frames must fail safe and confirm semantics');
});

test('page-summary fast capture records animation and confirms stable semantics before allowing a decision', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_500 });
  const firstScreenshotPath = createScreenshotFixture(t, 'render-before.png', Buffer.from('frame-before'));
  const secondScreenshotPath = createScreenshotFixture(t, 'render-after.png', Buffer.from('frame-after'));
  const xml = '<hierarchy><node text="Loading" class="android.widget.TextView" package="com.example.dynamic" bounds="[0,0][100,100]" /></hierarchy>';
  let screenshotReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-dynamic',
    packageName: 'com.example.dynamic',
    requestId: 'page-summary-render-drift-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          foreground: { packageName: 'com.example.dynamic', activity: '.DynamicActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, true);
  assert.equal(payload.changes.cause, 'autonomous');
  assert.equal(payload.changes.reason, 'render_changed_semantics_stable');
  assert.equal(payload.capture.validation, 'screenshot_bracket_semantic_confirmation');
  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.semanticChanged, false);
  assert.equal(payload.capture.treeReads, 2);
  assert.match(payload.evidence.screenshot.factId, /^aibf1\./);

  const screenshotHistory = payloadOf(await runBridgeChecked('screenshot', {
    serial: 'android-dynamic',
    packageName: 'com.example.dynamic',
    history: true,
    actionId: 'page-summary-render-drift-1',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('history only'); },
  }));
  assert.equal(screenshotHistory.count, 2);
  assert.deepEqual(
    screenshotHistory.items.map((item) => item.path),
    [firstScreenshotPath, secondScreenshotPath],
  );
});

test('page-summary fast capture blocks a decision when render drift also changes UIA semantics', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 51_750 });
  const firstScreenshotPath = createScreenshotFixture(t, 'semantic-before.png', Buffer.from('semantic-frame-before'));
  const secondScreenshotPath = createScreenshotFixture(t, 'semantic-after.png', Buffer.from('semantic-frame-after'));
  const firstXml = '<hierarchy><node text="Loading" class="android.widget.TextView" package="com.example.dynamic" bounds="[0,0][100,100]" /></hierarchy>';
  const secondXml = '<hierarchy><node text="Continue" class="android.widget.Button" package="com.example.dynamic" clickable="true" bounds="[0,0][100,100]" /></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-semantic-drift',
    packageName: 'com.example.dynamic',
    requestId: 'page-summary-semantic-drift-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') {
        treeReads += 1;
        return treeReads === 1 ? firstXml : secondXml;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        return {
          ok: true,
          path: screenshotReads === 1 ? firstScreenshotPath : secondScreenshotPath,
          foreground: { packageName: 'com.example.dynamic', activity: '.DynamicActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.changes.reason, 'capture_generation_changed');
  assert.equal(payload.capture.renderChanged, true);
  assert.equal(payload.capture.semanticChanged, true);
  assert.equal(payload.capture.treeReads, 2);
  assert.deepEqual(payload.coreElements.map((element) => element.label), ['Continue']);

  const exactTree = payloadOf(await runBridgeChecked('uia-tree', {
    serial: 'android-semantic-drift',
    packageName: 'com.example.dynamic',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('history only'); },
  }));
  assert.equal(exactTree.items[0].value, secondXml);
});

test('page-summary prefers a correlated Flutter tree and keeps the complete tree queryable', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 52_000 });
  const originalRecordObservation = factRecorder.recordObservation.bind(factRecorder);
  const observationInputs = [];
  factRecorder.recordObservation = (input) => {
    observationInputs.push(input);
    return originalRecordObservation(input);
  };
  const screenshotPath = createScreenshotFixture(t, 'localsend-flutter-page.png');
  const flutterTree = (updatedAtMs) => ({
    widgetInspector: {
      description: 'LocalSendRoot',
      children: [{ description: 'MaterialApp' }],
    },
    widgetDump: {
      ok: true,
      text: `full-flutter-tree-marker:${'diagnostic '.repeat(2_000)}`,
      length: 22_025,
      truncated: false,
    },
    semantics: {
      ok: true,
      nodeCount: 3,
      root: {
        nodeId: 1,
        label: 'LocalSend',
        role: 'SemanticsRole.header',
        actions: [],
        rect: { left: 0, top: 0, right: 360, bottom: 64 },
        children: [{
          nodeId: 2,
          label: '接收',
          role: 'SemanticsRole.button',
          actions: ['tap'],
          rect: { left: 20, top: 100, right: 160, bottom: 156 },
        }],
      },
    },
    operable: {
      ok: true,
      nodes: [{
        id: 7,
        widgetType: 'Text',
        text: '接收',
        actions: ['tap'],
        bounds: { left: 20, top: 100, right: 160, bottom: 156 },
        tap: { bounds: { left: 20, top: 92, right: 180, bottom: 164 } },
      }],
      count: 1,
      visitedCount: 214,
      textCount: 18,
      actionCount: 1,
      truncated: false,
      viewport: {
        devicePixelRatio: 3,
        logicalWidth: 360,
        logicalHeight: 800,
        physicalWidth: 1080,
        physicalHeight: 2400,
      },
      updatedAtMs,
    },
  });
  const firstTree = flutterTree(1_000);
  const secondTree = flutterTree(2_000);
  const calls = [];
  let flutterReads = 0;
  const dependencies = {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'org.localsend.localsend_app.debug',
      activity: '.MainActivity',
    }),
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') {
        flutterReads += 1;
        return flutterReads === 1 ? firstTree : secondTree;
      }
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          width: 1080,
          height: 2400,
          foreground: {
            packageName: 'org.localsend.localsend_app.debug',
            activity: '.MainActivity',
          },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  };

  const result = await runBridgeChecked('page-summary', {
    serial: 'oppo-1',
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'page-summary-flutter-1',
    captureMode: 'full',
  }, dependencies);
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'flutter-runtime');
  assert.equal(payload.coherent, true);
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'flutter-tree']);
  assert.deepEqual(payload.coreElements.map((element) => element.label), ['接收']);
  assert.equal(JSON.stringify(payload).includes('full-flutter-tree-marker'), false);
  const responseBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  assert.ok(responseBytes < 8 * 1024, `page-summary response was ${responseBytes} bytes`);
  const toolResponseBytes = Buffer.byteLength(result.content[0].text, 'utf8');
  assert.ok(toolResponseBytes < 7 * 1024, `page-summary tool response was ${toolResponseBytes} bytes`);
  assert.equal(payload.evidence.tree.stream, 'flutter-tree');
  assert.match(payload.evidence.tree.factId, /^aibf1\./);
  assert.equal(observationInputs.length, 1);
  assert.equal(observationInputs[0].operationId, 'page-summary-flutter-1');
  assert.deepEqual(
    observationInputs[0].evidence.map((item) => item.command),
    ['flutter-tree', 'screenshot'],
  );
  assert.equal(payload._feedback.facts.operationId, 'page-summary-flutter-1');
  assert.equal(payload._feedback.facts.targetId, 'android:["oppo-1","org.localsend.localsend_app.debug"]');
  assert.equal(payload._feedback.facts.appId, 'org.localsend.localsend_app.debug');
  assert.equal(payload._feedback.facts.generation, payload.generation);
  assert.equal(payload._feedback.facts.timestampMs, payload.observedAtMs);
  assert.equal(payload._feedback.facts.references.tree.factId, payload.evidence.tree.factId);
  assert.equal(payload._feedback.facts.references.screenshot.factId, payload.evidence.screenshot.factId);
  for (const query of Object.values(payload._feedback.facts.queries)) {
    assert.equal(query.serial, 'oppo-1');
    assert.equal(query.packageName, 'org.localsend.localsend_app.debug');
  }
  assert.deepEqual(payload._feedback.facts.queryRange.partitions, [
    'action', 'ui', 'network', 'app-log', 'state-event', 'device-log',
  ]);
  assert.equal(payload._feedback.facts.queryRange.throughGlobalSeq > 0, true);
  for (const stream of ['timeline', 'logs', 'network', 'state', 'deviceLogs']) {
    assert.equal(typeof payload._feedback.facts.queries[stream].throughCursor, 'string');
  }
  for (const duplicate of ['dispatch', 'evidence', 'outcome', 'factStore']) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload._feedback, duplicate), false);
  }
  assert.equal(payload._feedback.facts.coherent, true);
  assert.equal(payload._feedback.facts.decisionReady, true);

  const replay = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'oppo-1',
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'page-summary-flutter-1',
    captureMode: 'full',
  }, dependencies));
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'flutter-tree']);
  assert.equal(observationInputs.length, 1);
  assert.equal(replay.evidence.tree.factId, payload.evidence.tree.factId);
  assert.deepEqual(replay._feedback.facts, payload._feedback.facts);
  assert.ok(Buffer.byteLength(JSON.stringify(replay), 'utf8') < 8 * 1024);

  const exactTree = payloadOf(await runBridgeChecked('flutter-tree', {
    serial: 'oppo-1',
    packageName: 'org.localsend.localsend_app.debug',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact Flutter tree history must not call the live provider'); },
  }));
  assert.equal(exactTree.ok, true);
  assert.deepEqual(exactTree.items[0].operable, secondTree.operable);
  assert.deepEqual(exactTree.items[0].semantics, secondTree.semantics);
  assert.equal(exactTree.items[0].widgetDump.text, secondTree.widgetDump.text);
});

test('page-summary persists a Flutter tree and reports inconclusive partial evidence when screenshot capture fails', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 52_500 });
  const tree = {
    semantics: { ok: false, error: 'no_root_semantics_node' },
    operable: {
      ok: true,
      nodes: [{
        id: 1,
        widgetType: 'Text',
        text: '接收',
        actions: ['tap'],
        bounds: { left: 20, top: 100, right: 160, bottom: 156 },
      }],
      count: 1,
      truncated: false,
      updatedAtMs: 1_000,
    },
  };
  let flutterReads = 0;
  let screenshotReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'oppo-partial-flutter',
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'page-summary-flutter-partial-evidence-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => ({
      ok: true,
      packageName: 'org.localsend.localsend_app.debug',
      activity: '.MainActivity',
    }),
    rawRunner: async (command) => {
      if (command === 'flutter-tree') {
        flutterReads += 1;
        return tree;
      }
      if (command === 'screenshot') {
        screenshotReads += 1;
        const error = new Error('adb screenshot timed out after 15000ms');
        error.code = 'adb_timeout';
        throw error;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(flutterReads, 2, 'both Flutter tree reads must remain independent of screenshot failure');
  assert.equal(screenshotReads, 1);
  assert.deepEqual({
    ok: payload.ok,
    inconclusive: payload.inconclusive,
    decisionReady: payload.decisionReady,
    treeStream: payload.evidence?.tree?.stream ?? null,
    treeStored: payload.evidence?.tree?.stored ?? null,
    screenshot: payload.evidence?.screenshot ?? null,
    feedbackStatus: payload._feedback?.status ?? null,
    feedbackTreeFactId: payload._feedback?.facts?.references?.tree?.factId ?? null,
  }, {
    ok: false,
    inconclusive: true,
    decisionReady: false,
    treeStream: 'flutter-tree',
    treeStored: true,
    screenshot: null,
    feedbackStatus: 'inconclusive',
    feedbackTreeFactId: payload.evidence?.tree?.factId,
  });

  const exactTree = payloadOf(await runBridgeChecked('flutter-tree', {
    serial: 'oppo-partial-flutter',
    packageName: 'org.localsend.localsend_app.debug',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact Flutter tree history must not call the live provider'); },
  }));
  assert.equal(exactTree.ok, true);
  assert.deepEqual(exactTree.items[0].operable, tree.operable);
});

test('page-summary persists a Flutter capture but blocks decisions when the screenshot belongs to another package', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_000 });
  const screenshotPath = createScreenshotFixture(t, 'flutter-source-mismatch.png');
  const tree = {
    semantics: { ok: false, error: 'no_root_semantics_node' },
    operable: {
      ok: true,
      nodes: [{
        id: 1,
        widgetType: 'Text',
        text: '发送',
        actions: ['tap'],
        bounds: { left: 10, top: 20, right: 110, bottom: 70 },
      }],
      visitedCount: 40,
      viewport: { devicePixelRatio: 3 },
      updatedAtMs: 1_000,
    },
  };
  const calls = [];
  const result = await runBridgeChecked('page-summary', {
    serial: 'oppo-1',
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'page-summary-flutter-mismatch-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') return tree;
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          foreground: { packageName: 'com.android.packageinstaller', activity: '.InstallActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.changes.reason, 'foreground_changed_during_capture');
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'flutter-tree']);
  assert.equal(payload.evidence.tree.stream, 'flutter-tree');
  assert.equal(payload._feedback.facts.ok, true);
  assert.equal(payload._feedback.facts.coherent, false);
  assert.equal(payload._feedback.facts.decisionReady, false);
  assert.equal(payload._feedback.facts.decisionBlockReason, 'foreground_changed_during_capture');
});

test('page-summary selects the visible UIA tree when Flutter also returned a tree', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_500 });
  const screenshotPath = createScreenshotFixture(t, 'authorized-system-surface.png');
  const xml = [
    '<hierarchy rotation="0">',
    '<node index="0" text="" class="android.widget.FrameLayout" package="com.android.permissioncontroller" bounds="[0,0][1080,2400]">',
    '<node index="0" text="Allow" resource-id="com.android.permissioncontroller:id/permission_allow_button" class="android.widget.Button" package="com.android.permissioncontroller" clickable="true" enabled="true" bounds="[100,1800][980,1960]"/>',
    '</node>',
    '</hierarchy>',
  ].join('');
  const calls = [];
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-system-surface',
    packageName: 'com.example.app',
    requestId: 'page-summary-authorized-system-surface-1',
    captureMode: 'full',
    externalSurfaceLease: {
      operationId: 'managed-ui-task-1',
      actionId: 'managed-ui-task-1/action/1',
    },
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => {
      throw new Error('page-summary must not guess Flutter vs UIA from dumpsys');
    },
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') {
        return {
          operable: {
            ok: true,
            nodes: [{
              id: 1,
              widgetType: 'Text',
              text: 'Background Flutter',
              actions: ['tap'],
              bounds: { left: 0, top: 0, right: 10, bottom: 10 },
            }],
          },
        };
      }
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        return { ok: true, path: screenshotPath };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'uiautomator');
  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, true);
  assert.equal(payload.surface.targetPackageName, 'com.example.app');
  assert.equal(payload.surface.foregroundPackageName, 'com.android.permissioncontroller');
  assert.equal(payload.surface.external, true);
  assert.equal(payload.surface.authorized, true);
  assert.equal(payload.capture.routing, 'visible_uia_tree');
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'screenshot']);
  assert.equal(payload.evidence.tree.stream, 'uia-tree');
  assert.equal(payload._feedback.facts.decisionReady, true);
});

test('page-summary exposes an unrelated external foreground but does not make it decision-ready', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_600 });
  const screenshotPath = createScreenshotFixture(t, 'unleased-external-surface.png');
  const foreground = { ok: true, packageName: 'com.example.unrelated', activity: '.MainActivity' };
  const xml = '<hierarchy><node text="Unrelated" package="com.example.unrelated" class="android.widget.TextView" bounds="[0,0][1080,2400]"/></hierarchy>';
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-unleased-surface',
    packageName: 'com.example.app',
    requestId: 'page-summary-unleased-surface-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => foreground,
    rawRunner: async (command) => {
      if (command === 'flutter-tree') {
        return {
          operable: {
            ok: true,
            nodes: [{
              id: 1,
              widgetType: 'Text',
              text: 'Background Flutter',
              actions: ['tap'],
            }],
          },
        };
      }
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') return { ok: true, path: screenshotPath };
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.coherent, true);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.decisionBlockReason, 'external_foreground_unleased');
  assert.equal(payload.surface.external, true);
  assert.equal(payload.surface.authorized, false);
  assert.equal(payload._feedback.facts.coherent, true);
  assert.equal(payload._feedback.facts.decisionReady, false);
  assert.equal(payload._feedback.facts.decisionBlockReason, 'external_foreground_unleased');
});

test('page-summary starts tree capture without a dumpsys routing probe and attributes the visible UIA package', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_700 });
  const screenshotPath = createScreenshotFixture(t, 'foreground-probe-stalled.png');
  const xml = [
    '<hierarchy rotation="0">',
    '<node index="0" text="Password verification" class="android.widget.FrameLayout" package="com.example.system" bounds="[0,0][1080,2400]">',
    '<node index="0" text="Cancel" class="android.widget.Button" package="com.example.system" clickable="true" enabled="true" bounds="[20,1800][500,1960]"/>',
    '</node>',
    '</hierarchy>',
  ].join('');
  let releaseForegroundProbe;
  const stalledForegroundProbe = new Promise((resolve) => {
    releaseForegroundProbe = resolve;
  });
  let markRawCaptureStarted;
  const rawCaptureStarted = new Promise((resolve) => {
    markRawCaptureStarted = resolve;
  });
  const calls = [];
  const pending = runBridgeChecked('page-summary', {
    serial: 'android-stalled-foreground-probe',
    packageName: 'com.example.app',
    requestId: 'page-summary-stalled-foreground-probe-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => stalledForegroundProbe,
    rawRunner: async (command) => {
      calls.push(command);
      markRawCaptureStarted();
      if (command === 'flutter-tree') return null;
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          foreground: {
            ok: false,
            error: 'foreground_probe_failed',
            message: 'foreground attribution unavailable',
          },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });

  const captureOutcome = await Promise.race([
    rawCaptureStarted.then(() => 'started'),
    new Promise((resolve) => setTimeout(() => resolve('blocked'), 250)),
  ]);
  releaseForegroundProbe({
    ok: false,
    error: 'foreground_probe_failed',
    message: 'transient foreground probe timeout',
  });
  const payload = payloadOf(await pending);

  assert.equal(
    captureOutcome,
    'started',
    'tree and screenshot capture must not wait for a dumpsys foreground probe',
  );
  assert(calls.includes('screenshot'));
  assert(calls.includes('uia-tree'));
  assert(calls.includes('flutter-tree'));
  assert.equal(
    calls.filter((command) => command === 'uia-tree').length,
    1,
    'a second UIA dump cannot recover missing foreground attribution and only doubles observation latency',
  );
  assert.equal(payload.surface.foregroundPackageName, 'com.example.system');
  assert.equal(payload.surface.external, true);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.decisionBlockReason, 'external_foreground_unleased');
  assert.equal(payload._feedback.facts.decisionReady, false);
  assert(payload.evidence.tree?.factId);
  assert(payload.evidence.screenshot?.factId);
});

test('page-summary emits a target-bound non-decision surface progress event before full raw evidence completes', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_800 });
  const screenshotPath = createScreenshotFixture(t, 'page-summary-progress-before-evidence.png');
  const foreground = {
    ok: true,
    packageName: 'com.example.system',
    activity: '.ConfirmActivity',
    component: 'com.example.system/.ConfirmActivity',
  };
  let releaseFirstScreenshot;
  const firstScreenshotBlocked = new Promise((resolve) => {
    releaseFirstScreenshot = resolve;
  });
  let screenshotReads = 0;
  const progressEvents = [];
  const pending = runBridgeChecked('page-summary', {
    serial: 'android-progress-device',
    packageName: 'com.example.app',
    requestId: 'page-summary-progress-1',
    captureMode: 'full',
    rootOperationId: 'managed-progress-operation',
    externalSurfaceLease: {
      operationId: 'managed-progress-operation',
      actionId: 'managed-progress-operation/action/1',
    },
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    executionContext: {
      emit: (event) => progressEvents.push(event),
    },
    foregroundProbe: async () => foreground,
    rawRunner: async (command) => {
      if (command === 'screenshot') {
        screenshotReads += 1;
        if (screenshotReads === 1) await firstScreenshotBlocked;
        return { ok: false, path: screenshotPath, foreground };
      }
      if (command === 'uia-tree') {
        return '<hierarchy><node text="Confirm" package="com.example.system" class="android.widget.Button" clickable="true" bounds="[20,100][400,220]"/></hierarchy>';
      }
      throw new Error(`unexpected command ${command}`);
    },
  });

  const progressBeforeEvidence = await Promise.race([
    (async () => {
      const deadline = Date.now() + 200;
      while (Date.now() < deadline) {
        const progress = progressEvents.find((event) => event.type === 'intent.observation.progress');
        if (progress) return progress;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return null;
    })(),
    new Promise((resolve) => setTimeout(() => resolve(null), 250)),
  ]);
  releaseFirstScreenshot();
  const payload = payloadOf(await pending);

  assert(progressBeforeEvidence, 'surface progress must be observable while full tree/screenshot evidence is still pending');
  assert.equal(progressBeforeEvidence.captureId, 'page-summary-progress-1');
  assert.equal(progressBeforeEvidence.operationId, 'managed-progress-operation');
  assert.deepEqual(progressBeforeEvidence.target, {
    serial: 'android-progress-device',
    packageName: 'com.example.app',
  });
  assert.equal(progressBeforeEvidence.observation.decisionReady, false);
  assert.equal(progressBeforeEvidence.observation.decisionBlockReason, 'raw_evidence_pending');
  assert.equal(progressBeforeEvidence.observation.surface.foregroundPackageName, 'com.example.system');
  assert.equal(progressBeforeEvidence.observation.surface.external, true);
  assert.equal(progressBeforeEvidence.observation.capture.status, 'collecting_raw_evidence');
  assert.equal(payload.decisionReady, true);
  assert(payload.evidence.tree?.factId);
  assert(payload.evidence.screenshot?.factId);
});

test('page-summary persists a raw tree and reports partial evidence when screenshot capture fails', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_900 });
  const foreground = {
    ok: true,
    packageName: 'com.example.system',
    activity: '.SlowSecurityActivity',
    component: 'com.example.system/.SlowSecurityActivity',
  };
  const xml = '<hierarchy><node text="Cancel" package="com.example.system" class="android.widget.Button" clickable="true" bounds="[20,100][400,220]"/></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-partial-evidence',
    packageName: 'com.example.app',
    requestId: 'page-summary-partial-evidence-1',
    captureMode: 'full',
    rootOperationId: 'page-summary-partial-evidence-1',
    externalSurfaceLease: {
      operationId: 'page-summary-partial-evidence-1',
      actionId: 'page-summary-partial-evidence-1/action/1',
    },
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => foreground,
    rawRunner: async (command) => {
      if (command === 'screenshot') {
        screenshotReads += 1;
        const error = new Error('adb screenshot timed out after 15000ms');
        error.code = 'adb_timeout';
        throw error;
      }
      if (command === 'uia-tree') {
        treeReads += 1;
        return xml;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(treeReads, 1, 'an independent raw tree channel must still run after screenshot failure');
  assert.equal(screenshotReads >= 1, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.inconclusive, true);
  assert.equal(payload.error, 'page_summary_evidence_not_persisted');
  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.evidence.tree.stream, 'uia-tree');
  assert(payload.evidence.tree.factId);
  assert.equal(payload.evidence.screenshot, null);
  assert.equal(payload.decisionBlockReason, 'screenshot_capture_failed');
  assert.equal(payload._feedback.facts.references.tree.factId, payload.evidence.tree.factId);
  assert.equal(payload._feedback.facts.references.screenshot, null);
  assert.equal(payload._feedback.facts.persisted, true);
  assert.equal(payload._feedback.facts.references.summary.stream, 'page-summary');
  assert(payload._feedback.facts.references.summary.factId);
  assert.equal(payload.capture.failures.some((failure) => failure.channel === 'screenshot'), true);
});

test('external page-summary starts UIA while its first screenshot is stalled and never retries a failed frame', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_925 });
  const foreground = {
    ok: true,
    packageName: 'com.example.system',
    activity: '.SecurityActivity',
    component: 'com.example.system/.SecurityActivity',
  };
  const xml = '<hierarchy><node text="Allow" package="com.example.system" class="android.widget.Button" clickable="true" bounds="[20,100][400,220]"/></hierarchy>';
  let releaseScreenshot;
  const screenshotBlocked = new Promise((resolve) => { releaseScreenshot = resolve; });
  let markTreeStarted;
  const treeStarted = new Promise((resolve) => { markTreeStarted = resolve; });
  let screenshotReads = 0;
  let treeReads = 0;
  const pending = runBridgeChecked('page-summary', {
    serial: 'android-concurrent-partial-evidence',
    packageName: 'com.example.app',
    requestId: 'page-summary-concurrent-partial-evidence-1',
    captureMode: 'full',
    rootOperationId: 'page-summary-concurrent-partial-evidence-1',
    externalSurfaceLease: {
      operationId: 'page-summary-concurrent-partial-evidence-1',
      actionId: 'page-summary-concurrent-partial-evidence-1/action/1',
    },
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => foreground,
    rawRunner: async (command) => {
      if (command === 'screenshot') {
        screenshotReads += 1;
        await screenshotBlocked;
        const error = new Error('adb screenshot timed out');
        error.code = 'adb_timeout';
        throw error;
      }
      if (command === 'uia-tree') {
        treeReads += 1;
        markTreeStarted();
        return xml;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });

  const treeStartedBeforeFrameReleased = await Promise.race([
    treeStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100)),
  ]);
  releaseScreenshot();
  const payload = payloadOf(await pending);

  assert.equal(treeStartedBeforeFrameReleased, true);
  assert.equal(treeReads, 1);
  assert.equal(screenshotReads, 1, 'a failed first frame must not consume another full ADB timeout');
  assert.equal(payload.inconclusive, true);
  assert(payload.evidence.tree.factId);
  assert.equal(payload.evidence.screenshot, null);
});

test('page-summary persists a raw screenshot when the independent UIA tree channel fails', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_940 });
  const screenshotPath = createScreenshotFixture(t, 'partial-screenshot-only.png');
  const foreground = {
    ok: true,
    packageName: 'com.example.system',
    activity: '.SecurityActivity',
    component: 'com.example.system/.SecurityActivity',
  };
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-partial-screenshot',
    packageName: 'com.example.app',
    requestId: 'page-summary-partial-screenshot-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    foregroundProbe: async () => foreground,
    rawRunner: async (command) => {
      if (command === 'screenshot') {
        screenshotReads += 1;
        return { ok: true, path: screenshotPath, foreground };
      }
      if (command === 'uia-tree') {
        treeReads += 1;
        const error = new Error('uiautomator did not become idle');
        error.code = 'adb_timeout';
        throw error;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(screenshotReads, 1);
  assert.equal(treeReads, 1);
  assert.equal(payload.ok, false);
  assert.equal(payload.inconclusive, true);
  assert.equal(payload.error, 'page_summary_evidence_not_persisted');
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.decisionBlockReason, 'tree_capture_failed');
  assert.equal(payload.evidence.tree, null);
  assert.equal(payload.evidence.screenshot.stream, 'screenshot');
  assert(payload.evidence.screenshot.factId);
  assert.equal(payload.capture.failures.some((failure) => failure.channel === 'uia-tree'), true);

  const history = payloadOf(await runBridgeChecked('events', {
    serial: 'android-partial-screenshot',
    packageName: 'com.example.app',
    history: true,
    includeActions: true,
    actionId: 'page-summary-partial-screenshot-1',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('history must not call the live provider'); },
  }));
  const execution = history.items.find((item) => (
    item.kind === 'execution' && item.command === 'page-summary'
  ));
  assert.equal(execution.status, 'inconclusive');
  assert.equal(execution.result.ok, false);
});

test('strict page-summary preserves its double-tree evidence when screenshot capture fails', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_950 });
  const xml = '<hierarchy><node text="Continue" package="com.example.system" class="android.widget.Button" clickable="true" bounds="[20,100][400,220]"/></hierarchy>';
  let screenshotReads = 0;
  let treeReads = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-strict-partial-evidence',
    requestId: 'page-summary-strict-partial-evidence-1',
    strictCoherence: true,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'screenshot') {
        screenshotReads += 1;
        const error = new Error('adb screenshot timed out after 15000ms');
        error.code = 'adb_timeout';
        throw error;
      }
      if (command === 'uia-tree') {
        treeReads += 1;
        return xml;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(treeReads, 2, 'strict capture must finish both independent tree reads');
  assert.equal(screenshotReads, 1);
  assert.equal(payload.ok, false);
  assert.equal(payload.inconclusive, true);
  assert.equal(payload.error, 'page_summary_evidence_not_persisted');
  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.evidence.tree.stream, 'uia-tree');
  assert(payload.evidence.tree.factId);
  assert.equal(payload.evidence.screenshot, null);
  assert.equal(payload.decisionBlockReason, 'screenshot_capture_failed');
  assert.equal(payload.capture.validation, 'double_tree');
  assert.equal(payload.capture.failures.some((failure) => failure.channel === 'screenshot'), true);
});

test('page-summary gives one UIA observation a bounded transport and retry budget', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 53_975 });
  const screenshotPath = createScreenshotFixture(t, 'bounded-page-summary.png');
  const xml = '<hierarchy><node text="Ready" package="com.example.system" class="android.widget.TextView" bounds="[20,100][400,220]"/></hierarchy>';
  let uiaArgs = null;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-bounded-page-summary',
    requestId: 'page-summary-bounded-capture-1',
    captureMode: 'full',
    adbTimeoutMs: 60_000,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command, args) => {
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          foreground: { packageName: 'com.example.system', activity: '.MainActivity' },
        };
      }
      if (command === 'uia-tree') {
        uiaArgs = args;
        return xml;
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert(uiaArgs);
  assert.equal(uiaArgs.uiaAttempts, 1);
  assert.equal(uiaArgs.adbTimeoutMs > 0 && uiaArgs.adbTimeoutMs <= 10_000, true);
  assert.equal(uiaArgs.uiaCleanupAdbTimeoutMs > 0 && uiaArgs.uiaCleanupAdbTimeoutMs <= 1_000, true);
  assert.equal(uiaArgs.uiaLockTimeoutMs > 0 && uiaArgs.uiaLockTimeoutMs <= 5_000, true);
});

test('page-summary never mixes UIA into a Flutter capture when the Flutter source disappears mid-capture', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 54_000 });
  const screenshotPath = createScreenshotFixture(t, 'flutter-source-loss.png');
  const tree = {
    operable: {
      ok: true,
      nodes: [{
        id: 1,
        widgetType: 'Text',
        text: '设置',
        actions: ['tap'],
        bounds: { left: 20, top: 30, right: 100, bottom: 70 },
      }],
      visitedCount: 30,
      viewport: { devicePixelRatio: 3 },
      updatedAtMs: 1_000,
    },
  };
  let flutterReads = 0;
  const calls = [];
  const result = await runBridgeChecked('page-summary', {
    serial: 'oppo-1',
    packageName: 'org.localsend.localsend_app.debug',
    requestId: 'page-summary-flutter-source-loss-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      calls.push(command);
      if (command === 'flutter-tree') {
        flutterReads += 1;
        return flutterReads === 1 ? tree : null;
      }
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          foreground: {
            packageName: 'org.localsend.localsend_app.debug',
            activity: '.MainActivity',
          },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'flutter-runtime');
  assert.equal(payload.coherent, false);
  assert.equal(payload.decisionReady, false);
  assert.equal(payload.changes.reason, 'tree_source_changed_during_capture');
  assert.deepEqual(calls, ['flutter-tree', 'uia-tree', 'screenshot', 'flutter-tree']);
  assert.equal(payload.evidence.tree.stream, 'flutter-tree');
  assert.equal(payload._feedback.facts.decisionReady, false);
});

test('page-summary keeps a short response while a multi-segment raw tree remains byte-exact', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 55_000 });
  const screenshotPath = createScreenshotFixture(t, 'large-reader-page.png');
  const denseText = 'x'.repeat(600 * 1024);
  const xml = [
    '<hierarchy rotation="0">',
    '<node class="android.widget.FrameLayout" package="com.example.reader" bounds="[0,0][1080,2400]">',
    `<node text="${denseText}" class="android.widget.TextView" package="com.example.reader" enabled="true" bounds="[20,200][1060,2200]" />`,
    '<node text="下一页" resource-id="com.example.reader:id/next" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[820,2200][1060,2380]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-large-tree',
    packageName: 'com.example.reader',
    requestId: 'page-summary-large-tree-1',
    captureMode: 'full',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        return {
          ok: true,
          path: screenshotPath,
          width: 1080,
          height: 2400,
          foreground: { packageName: 'com.example.reader', activity: '.ReaderActivity' },
        };
      }
      throw new Error(`unexpected command ${command}`);
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.coreElements.some((element) => element.label === '下一页'), true);
  const summaryBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  assert.ok(summaryBytes < 16 * 1024, `page-summary response was ${summaryBytes} bytes`);
  assert.match(payload.evidence.tree.factId, /^aibf1\./);

  const exactTree = payloadOf(await runBridgeChecked('uia-tree', {
    serial: 'android-large-tree',
    packageName: 'com.example.reader',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('exact tree history must not call the live provider'); },
  }));
  assert.equal(exactTree.ok, true);
  assert.equal(Buffer.byteLength(exactTree.items[0].value, 'utf8'), Buffer.byteLength(xml, 'utf8'));
  assert.equal(exactTree.items[0].value, xml);
});

test('page-summary reports autonomous capture drift and preserves the selected raw generation', async (t) => {
  const store = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store, now: () => 60_000 });
  const screenshotPath = createScreenshotFixture(t, 'drift.png');
  const firstXml = '<hierarchy><node text="扫描中" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
  const secondXml = '<hierarchy><node text="检测结果" class="android.widget.TextView" package="com.example" bounds="[0,0][100,100]" /></hierarchy>';
  let treeReadCount = 0;
  const result = await runBridgeChecked('page-summary', {
    serial: 'android-1',
    packageName: 'com.example',
    strictCoherence: true,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (command) => {
      if (command === 'uia-tree') {
        treeReadCount += 1;
        return treeReadCount === 1 ? firstXml : secondXml;
      }
      return {
        ok: true,
        path: screenshotPath,
        foreground: { packageName: 'com.example', activity: '.ScanActivity' },
      };
    },
  });
  const payload = payloadOf(result);

  assert.equal(payload.coherent, false);
  assert.equal(payload.changes.cause, 'autonomous');
  assert.equal(payload.changes.reason, 'capture_generation_changed');
  assert.deepEqual(payload.contentPreview.filter((item) => item.kind === 'text').map((item) => item.text), ['检测结果']);
  const exactTree = payloadOf(await runBridgeChecked('uia-tree', {
    serial: 'android-1',
    packageName: 'com.example',
    factId: payload.evidence.tree.factId,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { throw new Error('history only'); },
  }));
  assert.equal(exactTree.items[0].value, secondXml);
});

test('MCP existing evidence commands can read persisted history without calling the live provider', async (t) => {
  const cache = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store: cache, now: () => 30_000 });
  const args = { serial: 'android-1', packageName: 'com.example.app' };
  factRecorder.recordEvidence('network', args, {
    ok: true,
    items: [{ id: 1, method: 'GET', url: 'https://example.test' }],
  });
  let liveCalls = 0;

  const result = await runBridgeChecked('network', {
    ...args,
    history: true,
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => { liveCalls += 1; return { ok: true, items: [] }; },
  });

  const payload = payloadOf(result);
  assert.equal(liveCalls, 0);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].url, 'https://example.test/');
  assert.equal(payload._factStore.history, true);
});

test('Host history reads bypass a blocked same-target mutation queue', async () => {
  const executionCore = new ExecutionCore();
  let release;
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  const blocked = executionCore.execute('clear-app-data', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, () => new Promise((resolve) => {
    release = resolve;
    started();
  }));
  await running;

  const history = await Promise.race([
    runBridgeChecked('events', {
      serial: 'device-1',
      packageName: 'com.example.app',
      history: true,
      includeActions: true,
    }, {
      executionCore,
      rawRunner: async () => { throw new Error('live provider must not run'); },
      factRecorder: {
        readHistory: () => ({ ok: true, type: 'events', items: [{ kind: 'execution-progress' }] }),
      },
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('history read queued behind mutation')), 100)),
  ]);
  assert.equal(payloadOf(history).items[0].kind, 'execution-progress');
  release({ ok: true });
  await blocked;
});

test('MCP device-local persisted history bypasses Host history interception', async (t) => {
  const cache = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store: cache, now: () => 31_000 });
  let providerArgs = null;

  const result = await runBridgeChecked('events', {
    serial: 'android-1',
    packageName: 'com.example.app',
    persisted: true,
    factCursor: 'device-page-2',
    runtimeEpoch: 'runtime-2',
  }, {
    factRecorder,
    executionCore: new ExecutionCore(),
    rawRunner: async (_command, args) => {
      providerArgs = args;
      return {
        ok: true,
        source: 'device-fact-store',
        factCursor: 'device-page-3',
        hasMore: true,
        items: [{ id: 7, category: 'ui', name: 'dialog.opened' }],
      };
    },
  });

  const payload = payloadOf(result);
  assert.equal(providerArgs.persisted, true);
  assert.equal(providerArgs.factCursor, 'device-page-2');
  assert.equal(providerArgs.runtimeEpoch, 'runtime-2');
  assert.equal(payload.source, 'device-fact-store');
  assert.equal(payload.factCursor, 'device-page-3');
});

test('MCP auto mode does not create a persistent observer registration', async () => {
  let registrations = 0;
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 10,
    tapY: 20,
    observer: 'auto',
  }, {
    factRecorder: null,
    observationCollector: {
      register() { registrations += 1; },
      status() { return { running: true, targets: [] }; },
    },
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  });

  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.equal(registrations, 0);
  assert.deepEqual(payload._feedback.observer, {
    running: false,
    degraded: false,
    mode: 'auto',
    channels: ['status', 'logs', 'network', 'state', 'events'],
  });
});

test('MCP observer=on registers a persistent observer, links the action, and reports compact observer health', async () => {
  const calls = [];
  const target = {
    kind: 'android',
    key: 'android:["android-1","com.example.app"]',
    serial: 'android-1',
    packageName: 'com.example.app',
  };
  const observationCollector = {
    register(command, args) {
      calls.push({ type: 'register', command, args });
      return { registered: true, target };
    },
    noteAction(receivedTarget, actionId) {
      calls.push({ type: 'noteAction', target: receivedTarget, actionId });
      return true;
    },
    status() {
      return {
        running: true,
        targetCount: 1,
        maxTargets: 32,
        inactiveTargetTtlMs: 1_800_000,
        targetEvictions: 0,
        targetExpirations: 0,
        targets: [{
          ...target,
          runtimeEpoch: 'runtime-1',
          failureCount: 0,
          lastError: null,
          lastSuccessAtMs: 40_000,
          deviceLog: { enabled: true, running: true, buffers: ['main', 'system', 'crash'] },
        }],
        dropped: { deviceLogLines: 0, deviceLogBytes: 0, deviceLogBatches: 0 },
      };
    },
  };

  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 10,
    tapY: 20,
    requestId: 'observer-action-1',
    observer: 'on',
  }, {
    factRecorder: null,
    observationCollector,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  });

  const payload = payloadOf(result);
  assert.equal(calls[0].type, 'register');
  assert.equal(calls[1].type, 'noteAction');
  assert.equal(calls[1].actionId, 'observer-action-1');
  assert.deepEqual(calls[1].target, target);
  assert.deepEqual(payload._feedback.observer, {
    running: true,
    mode: 'on',
    channels: ['status', 'logs', 'network', 'state', 'events'],
    targetCount: 1,
    maxTargets: 32,
    inactiveTargetTtlMs: 1_800_000,
    targetEvictions: 0,
    targetExpirations: 0,
    target: {
      key: target.key,
      runtimeEpoch: 'runtime-1',
      failureCount: 0,
      lastError: null,
      lastSuccessAtMs: 40_000,
      deviceLog: { enabled: true, running: true, buffers: ['main', 'system', 'crash'] },
    },
    dropped: { deviceLogLines: 0, deviceLogBytes: 0, deviceLogBatches: 0 },
  });
});

test('MCP pre-registers a mutation and carries one generated action id through completed timings', async (t) => {
  const cache = createFactStoreCache(t);
  const factRecorder = new FactRecorder({ store: cache, now: () => 20_000 });
  const calls = [];
  const target = {
    kind: 'android',
    key: 'android:["android-1","com.example.app"]',
    serial: 'android-1',
    packageName: 'com.example.app',
  };
  const observationCollector = {
    register() {
      calls.push({ type: 'register' });
      return { registered: true, target };
    },
    noteAction(receivedTarget, actionId, timings) {
      calls.push({ type: 'noteAction', target: receivedTarget, actionId, timings });
      return true;
    },
    status() {
      return { running: true, targetCount: 1, targets: [target] };
    },
  };
  const executionTimes = [995, 1_000, 1_005, 1_010];
  const executionCore = new ExecutionCore({ now: () => executionTimes.shift() });

  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 10,
    tapY: 20,
    observer: 'on',
  }, {
    factRecorder,
    observationCollector,
    executionCore,
    rawRunner: async (_command, receivedArgs) => {
      calls.push({ type: 'runner', receivedArgs });
      return { ok: true, action: 'tap' };
    },
  });

  const payload = payloadOf(result);
  const notes = calls.filter((call) => call.type === 'noteAction');
  assert.equal(calls[0].type, 'register');
  assert.equal(calls[1].type, 'noteAction');
  assert.equal(calls[2].type, 'noteAction');
  assert.equal(calls[3].type, 'runner');
  assert.equal(notes.length, 3);
  assert.match(notes[0].actionId, /^mcp-action-/);
  assert.equal(notes[1].actionId, notes[0].actionId);
  assert.equal(notes[2].actionId, notes[0].actionId);
  assert.equal(Number.isSafeInteger(notes[1].timings.startedAtMs), true);
  assert.deepEqual(notes[2].timings, payload._feedback.timings);
  assert.equal(notes[2].timings.requestedAtMs, 1_000);
  assert.equal(notes[2].timings.startedAtMs, 1_005);
  assert.equal(notes[2].timings.completedAtMs, 1_010);
  assert.equal(calls[3].receivedArgs.requestId, undefined);
  assert.equal(calls[3].receivedArgs.runtimeActionId, notes[0].actionId);
  assert.equal(cache.read({ partitions: ['action'] }).items[0].actionId, notes[0].actionId);
  cache.close();
});

test('MCP treats observer failures as degraded feedback without failing the primary command', async () => {
  const observationCollector = {
    register() { throw new Error('observer unavailable'); },
    noteAction() { throw new Error('should not be called'); },
    status() { throw new Error('status unavailable'); },
  };

  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 1,
    tapY: 2,
    observer: 'on',
  }, {
    factRecorder: null,
    observationCollector,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  });

  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload._feedback.observer, {
    running: false,
    degraded: true,
    error: 'observer unavailable',
    mode: 'on',
    channels: ['status', 'logs', 'network', 'state', 'events'],
  });
});

test('MCP observer=off removes an existing target without entering dispatch arguments', async () => {
  let registrations = 0;
  let unregistrations = 0;
  let receivedArgs;
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 1,
    tapY: 2,
    observer: 'off',
    observerChannels: ['events'],
  }, {
    factRecorder: null,
    observationCollector: {
      register() { registrations += 1; },
      async unregister() {
        unregistrations += 1;
        return { unregistered: false, target: null, reason: 'not_registered' };
      },
      status() { return { running: true, targets: [] }; },
    },
    executionCore: new ExecutionCore(),
    rawRunner: async (_command, args) => {
      receivedArgs = args;
      return { ok: true, action: 'tap' };
    },
  });

  const payload = payloadOf(result);
  assert.equal(registrations, 0);
  assert.equal(unregistrations, 1);
  assert.equal(receivedArgs.observer, undefined);
  assert.equal(receivedArgs.observerChannels, undefined);
  assert.deepEqual(payload._feedback.observer, {
    running: false,
    degraded: false,
    mode: 'off',
    channels: ['events'],
    unregistered: false,
  });
});

test('MCP observer lifecycle keeps explicit on through auto and truly removes it on off', async () => {
  const target = {
    kind: 'android',
    key: 'android:["android-1","com.example.app"]',
    serial: 'android-1',
    packageName: 'com.example.app',
    channels: ['status', 'events'],
  };
  let activeTarget = null;
  let registrations = 0;
  let unregistrations = 0;
  const collector = {
    register() {
      registrations += 1;
      activeTarget = target;
      return { registered: true, target };
    },
    lookup() {
      return activeTarget;
    },
    async unregister() {
      unregistrations += 1;
      const removed = activeTarget;
      activeTarget = null;
      return removed
        ? { unregistered: true, target: removed }
        : { unregistered: false, target: null, reason: 'not_registered' };
    },
    noteAction() { return true; },
    status() {
      return {
        running: true,
        targetCount: activeTarget ? 1 : 0,
        maxTargets: 32,
        inactiveTargetTtlMs: 1_800_000,
        targetEvictions: 0,
        targetExpirations: 0,
        targets: activeTarget ? [activeTarget] : [],
      };
    },
  };
  const dependencies = {
    factRecorder: null,
    observationCollector: collector,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  };
  const baseArgs = {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 1,
    tapY: 2,
  };

  const on = payloadOf(await runBridgeChecked('tap', {
    ...baseArgs,
    requestId: 'observer-lifecycle-on',
    observer: 'on',
    observerChannels: ['status', 'events'],
  }, dependencies));
  assert.equal(on._feedback.observer.running, true);
  assert.equal(registrations, 1);

  const auto = payloadOf(await runBridgeChecked('tap', {
    ...baseArgs,
    requestId: 'observer-lifecycle-auto',
    observer: 'auto',
  }, dependencies));
  assert.equal(auto._feedback.observer.running, true);
  assert.equal(auto._feedback.observer.mode, 'auto');
  assert.deepEqual(auto._feedback.observer.channels, ['status', 'events']);
  assert.equal(registrations, 1);
  assert.equal(unregistrations, 0);

  const off = payloadOf(await runBridgeChecked('tap', {
    ...baseArgs,
    requestId: 'observer-lifecycle-off',
    observer: 'off',
  }, dependencies));
  assert.equal(off._feedback.observer.running, false);
  assert.equal(off._feedback.observer.unregistered, true);
  assert.equal(off._feedback.observer.targetCount, 0);
  assert.deepEqual(off._feedback.observer.channels, ['status', 'events']);
  assert.equal(registrations, 1);
  assert.equal(unregistrations, 1);
  assert.equal(activeTarget, null);
});

test('MCP observer=on reports a capability failure without blocking the primary operation', async () => {
  const result = await runBridgeChecked('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    tapX: 1,
    tapY: 2,
    observer: 'on',
  }, {
    factRecorder: null,
    observationCollector: null,
    executionCore: new ExecutionCore(),
    rawRunner: async () => ({ ok: true, action: 'tap' }),
  });

  const payload = payloadOf(result);
  assert.equal(payload.ok, true);
  assert.equal(payload._feedback.observer.degraded, true);
  assert.equal(payload._feedback.observer.mode, 'on');
  assert.match(payload._feedback.observer.error, /requires an available persistent FactStore/);
});

test('an agent can query a drift fact, pause autonomous Script, and prevent the next mutation', async (t) => {
  const store = createFactStoreCache(t);
  const recorder = new FactRecorder({ store, now: () => 40_000 });
  const controller = new ManagedExecutionController({
    recordProgress: (record) => recorder.recordProgress(record),
    recordObservation: (observation) => recorder.recordObservation(observation),
  });
  const recipe = new ExecutionRecipe();
  let releasePlanning;
  const planning = new Promise((resolve) => {
    releasePlanning = resolve;
  });
  const dispatches = [];
  const operationId = 'agent-monitored-autonomous-script';
  const target = { serial: 'device-1', packageName: 'com.example.app' };

  controller.start({
    operationId,
    kind: 'script',
    command: 'batch',
    args: target,
    metadata: { executionMode: 'autonomous', planRevision: 1 },
    run: async (context) => {
      await planning;
      return recipe.run({
        version: 1,
        steps: [{ id: 'submit', command: 'tap' }],
      }, async ({ step }) => {
        dispatches.push(step.id);
        return {
          status: 'passed',
          value: { ok: true },
          result: { id: step.id, command: step.command, status: 'passed', ok: true },
        };
      }, context);
    },
  });

  recorder.recordEvidence('uia-tree', target, {
    ok: true,
    generation: 'page-drift-2',
    nodes: [{ text: 'Unexpected dialog', clickable: true }],
  }, { actionId: operationId });
  const facts = recorder.readHistory('uia-tree', {
    ...target,
    history: true,
    actionId: operationId,
    limit: 100,
  });
  const drift = facts.items.find((fact) => fact.generation === 'page-drift-2');
  assert.equal(drift?._fact.actionId, operationId);

  const pause = await controller.control({
    operation: 'pause',
    operationId,
    reason: 'agent_judged_observed_generation_unexpected',
  });
  assert.equal(pause.state, 'pausing');
  releasePlanning();
  await waitUntilForTest(async () => (
    await controller.control({ operationId })
  ).state === 'paused');
  assert.deepEqual(dispatches, []);

  await controller.control({
    operation: 'cancel',
    operationId,
    reason: 'agent_replan_required',
  });
  await waitUntilForTest(async () => (
    await controller.control({ operationId })
  ).terminal);
  const cancelled = await controller.control({ operationId });
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(dispatches, []);
});

test('an agent can long-poll the existing events history command for new FactStore evidence', async (t) => {
  const store = createFactStoreCache(t);
  const recorder = new FactRecorder({ store });
  const target = { serial: 'device-1', packageName: 'com.example.app' };
  const operationId = 'agent-listen-operation';
  const initial = recorder.readHistory('events', {
    ...target,
    history: true,
    actionId: operationId,
  });
  const pending = runBridgeChecked('events', {
    ...target,
    history: true,
    actionId: operationId,
    factCursor: initial._factStore.cursor,
    waitMs: 500,
  }, {
    factRecorder: recorder,
    executionCore: new ExecutionCore(),
    rawRunner: async () => {
      throw new Error('a Host history listener must not call the live provider');
    },
  });

  const timer = setTimeout(() => {
    recorder.recordEvidence('events', target, {
      ok: true,
      items: [{
        id: 1,
        category: 'ui',
        name: 'ui.changed',
        generation: 'page-listened-2',
      }],
    }, { actionId: operationId });
  }, 20);
  t.after(() => clearTimeout(timer));

  const payload = payloadOf(await pending);
  assert.equal(payload.ok, true);
  assert.equal(payload.count, 1);
  assert.equal(payload.items[0].generation, 'page-listened-2');
  assert.equal(payload.items[0]._fact.actionId, operationId);
  assert.equal(payload._factStore.timedOut, false);
  assert.equal(payload._factStore.waitedMs > 0, true);
});
