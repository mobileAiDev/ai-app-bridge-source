const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { FactRecorder } = require('../bin/fact-recorder');
const { createSegmentedFactStore } = require('../bin/fact-store');
const { createTemporarySegmentedStore } = require('../test-support/segmented-store');

function createCache(t, budgetBytes = 2 * 1024 * 1024) {
  return createTemporarySegmentedStore(t, {
    prefix: 'ai-app-bridge-fact-recorder-',
    budgetBytes,
  });
}

function createRecorder(t) {
  const cache = createCache(t);
  return { cache, recorder: new FactRecorder({ store: cache, now: () => 10_000 }) };
}

function createSegmentedRecorder(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-progress-mmap-')));
  const segmentSize = 4_096;
  const store = createSegmentedFactStore({
    directory,
    profile: '64mb',
    budgetBytes: segmentSize * 24,
    segmentSize,
    partitionQuotas: Array(8).fill(segmentSize * 2),
  });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { store, recorder: new FactRecorder({ store, now: () => 10_000 }) };
}

function createScreenshotFixture(t, name = 'screen.png', bytes = Buffer.from('fake-png-bytes')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-screenshot-fact-'));
  const screenshotPath = path.join(directory, name);
  fs.writeFileSync(screenshotPath, bytes);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { screenshotPath, bytes };
}

test('records an execution without persisting input, script, or payload contents', (t) => {
  const { cache, recorder } = createRecorder(t);
  const recorded = recorder.recordExecution({
    command: 'input-text',
    args: {
      serial: 'device-1',
      packageName: 'com.example.app',
      requestId: 'action-1',
      text: 'super secret input',
      script: 'document.cookie',
      payload: '{"password":"secret"}',
      arguments: { selector: '#field', value: 'nested secret input' },
      tapX: 0,
      tapY: 0,
    },
    result: { ok: true, action: 'input-text', text: 'super secret input' },
    feedback: { status: 'completed' },
  });

  assert.equal(recorded.ok, true);
  const facts = cache.read({ partitions: ['action'], targetKey: recorded.targetKey }).items;
  assert.equal(facts.length, 1);
  const serialized = JSON.stringify(facts[0]);
  assert.doesNotMatch(serialized, /super secret input|nested secret input|document\.cookie|password.*secret/);
  assert.equal(facts[0].payload.args.textLength, 18);
  assert.equal(facts[0].payload.args.scriptLength, 15);
  assert.equal(facts[0].payload.args.arguments.valueLength, 19);
  assert.equal(facts[0].payload.args.tapX, 0);
  assert.equal(facts[0].actionId, 'action-1');
});

test('ingests live evidence into bounded semantic partitions', (t) => {
  const { cache, recorder } = createRecorder(t);
  const base = { serial: 'device-1', packageName: 'com.example.app' };

  recorder.recordEvidence('network', base, {
    ok: true,
    items: [{ id: 1, timestampMs: 9000, method: 'GET', url: 'https://example.test' }],
  });
  recorder.recordEvidence('logs', base, {
    ok: true,
    items: [{ id: 2, timestampMs: 9001, level: 'info', message: 'ready' }],
  });
  recorder.recordEvidence('events', base, {
    ok: true,
    items: [
      { id: 3, timestampMs: 9002, category: 'ui', name: 'ui.changed' },
      { id: 4, timestampMs: 9003, category: 'app', name: 'checkout' },
    ],
  });

  assert.equal(cache.read({ partitions: ['network'] }).count, 1);
  assert.equal(cache.read({ partitions: ['app-log'] }).count, 1);
  // High-frequency UI events use their own event quota and must never evict
  // complete trees/screenshots from the UI snapshot partition.
  assert.equal(cache.read({ partitions: ['ui'] }).count, 0);
  assert.equal(cache.read({ partitions: ['state-event'] }).count, 2);
});

test('screenshot fact remains byte-exact after the original artifact is deleted', (t) => {
  const { cache, recorder } = createRecorder(t);
  const screenshotBytes = Buffer.alloc(600 * 1024, 0xa5);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(screenshotBytes, 0);
  const fixture = createScreenshotFixture(t, 'durable.png', screenshotBytes);
  const [reference] = recorder.recordEvidence('screenshot', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, {
    ok: true,
    id: 'durable-screen-1',
    path: fixture.screenshotPath,
    mimeType: 'image/png',
    width: 1080,
    height: 2400,
  });
  fs.unlinkSync(fixture.screenshotPath);

  const exact = recorder.readHistory('screenshot', {
    serial: 'device-1',
    packageName: 'com.example.app',
    factId: reference.factId,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.count, 1);
  assert.equal(exact.items[0].content.encoding, 'base64');
  assert.equal(exact.items[0].content.mimeType, 'image/png');
  assert.equal(exact.items[0].content.byteLength, fixture.bytes.length);
  assert.deepEqual(Buffer.from(exact.items[0].content.dataBase64, 'base64'), fixture.bytes);
  assert.match(exact.items[0].content.sha256, /^[0-9a-f]{64}$/);
  assert.equal(cache.read({ partitions: ['ui'] }).count, 1);
});

test('canonical target identity cannot be overwritten by provider metadata', (t) => {
  const { cache, recorder } = createRecorder(t);
  recorder.recordEvidence('logs', {
    serial: 'device-locked',
    packageName: 'com.example.locked',
  }, {
    ok: true,
    app: {
      packageName: 'com.example.wrong',
      serial: 'wrong-device',
      model: 'provider-model',
    },
    items: [{ id: 1, level: 'info', message: 'identity check' }],
  });

  const fact = cache.read({ partitions: ['app-log'] }).items[0];
  assert.equal(fact.app.packageName, 'com.example.locked');
  assert.equal(fact.app.serial, 'device-locked');
  assert.equal(fact.app.model, 'provider-model');
});

test('reads persisted history through existing evidence command shapes and opaque cursors', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  recorder.recordEvidence('events', args, {
    ok: true,
    items: [
      { id: 1, category: 'ui', name: 'dialog.opened' },
      { id: 2, category: 'app', name: 'checkout' },
    ],
  });

  const first = recorder.readHistory('events', { ...args, limit: 1 });
  assert.equal(first.ok, true);
  assert.equal(first.type, 'events');
  assert.equal(first.items.length, 1);
  assert.equal(first._factStore.history, true);
  assert.equal(typeof first._factStore.cursor, 'string');

  const second = recorder.readHistory('events', {
    ...args,
    limit: 10,
    factCursor: first._factStore.cursor,
  });
  assert.equal(second.items.length, 1);
  assert.notEqual(second.items[0].name, first.items[0].name);
});

test('evidence receipts expose stable fact ids that retrieve the exact tree and screenshot', (t) => {
  const { recorder } = createRecorder(t);
  const { screenshotPath } = createScreenshotFixture(t, 'login.png');
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const context = { actionId: 'login-flow-1' };
  const tree = recorder.recordEvidence('uia-tree', args, {
    ok: true,
    source: 'uiautomator',
    generation: 'page-7',
    nodes: [{ text: '登录', clickable: true, bounds: { left: 10, top: 20, right: 200, bottom: 100 } }],
  }, context)[0];
  const screenshot = recorder.recordEvidence('screenshot', args, {
    ok: true,
    generation: 'page-7',
    path: screenshotPath,
    width: 1080,
    height: 2400,
  }, context)[0];

  assert.match(tree.factId, /^aibf1\./);
  assert.match(screenshot.factId, /^aibf1\./);
  assert.equal(tree.stream, 'uia-tree');
  assert.equal(screenshot.stream, 'screenshot');
  assert.equal(tree.actionId, 'login-flow-1');

  const exactTree = recorder.readHistory('uia-tree', { ...args, factId: tree.factId });
  assert.equal(exactTree.ok, true);
  assert.equal(exactTree.count, 1);
  assert.equal(exactTree.items[0]._fact.factId, tree.factId);
  assert.equal(exactTree.items[0].generation, 'page-7');
  assert.equal(exactTree.items[0].nodes[0].text, '登录');

  const wrongStream = recorder.readHistory('screenshot', { ...args, factId: tree.factId });
  assert.equal(wrongStream.ok, false);
  assert.equal(wrongStream.error, 'fact_id_scope_mismatch');
});

test('uia-tree fact retrieval preserves ordinary XML metadata and redacts only secure input contents', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const xml = [
    '<hierarchy rotation="0">',
    '<node class="android.widget.TextView" text="Public label" password="false" clickable="false" />',
    '<node class="android.widget.EditText" text="real-password-secret" content-desc="private password" password="true" clickable="true" />',
    '</hierarchy>',
  ].join('');
  const [reference] = recorder.recordEvidence('uia-tree', args, {
    ok: true,
    source: 'uiautomator',
    value: xml,
    rawBytes: Buffer.byteLength(xml, 'utf8'),
  });

  const exact = recorder.readHistory('uia-tree', { ...args, factId: reference.factId });
  const persistedXml = exact.items[0].value;
  const expectedXml = [
    '<hierarchy rotation="0">',
    '<node class="android.widget.TextView" text="Public label" password="false" clickable="false" />',
    '<node class="android.widget.EditText" text="[REDACTED]" content-desc="[REDACTED]" password="true" clickable="true" />',
    '</hierarchy>',
  ].join('');

  assert.equal(exact.ok, true);
  assert.equal(persistedXml, expectedXml);
  assert.doesNotMatch(persistedXml, /real-password-secret|private password/);
});

test('records one observation generation as a decision-ready FactStore context', (t) => {
  const { recorder } = createRecorder(t);
  const { screenshotPath } = createScreenshotFixture(t, 'g7.png');
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const facts = recorder.recordObservation({
    command: 'install-apk',
    args,
    operationId: 'install-flow-7',
    generation: 'sha256:g7',
    observedAtMs: 9_990,
    evidence: [
      {
        command: 'uia-tree',
        result: { ok: true, id: 'tree-g7', generation: 'sha256:g7', nodes: [{ text: '继续安装' }] },
      },
      {
        command: 'screenshot',
        result: { ok: true, id: 'screen-g7', generation: 'sha256:g7', path: screenshotPath },
      },
    ],
  });

  assert.equal(facts.ok, true);
  assert.equal(facts.operationId, 'install-flow-7');
  assert.equal(facts.targetId.length > 0, true);
  assert.equal(facts.appId, 'com.example.app');
  assert.equal(facts.generation, 'sha256:g7');
  assert.equal(facts.timestampMs, 9_990);
  assert.match(facts.references.tree.factId, /^aibf1\./);
  assert.match(facts.references.screenshot.factId, /^aibf1\./);
  assert.equal(facts.queryRange.actionId, 'install-flow-7');
  assert.equal(facts.queryRange.fromObservedAtMs, 9_990);
  assert.equal(facts.queryRange.toObservedAtMs, 9_990);
  assert.equal(facts.queries.tree.factId, facts.references.tree.factId);
  assert.equal(facts.queries.screenshot.factId, facts.references.screenshot.factId);
  for (const query of Object.values(facts.queries)) {
    assert.equal(query.serial, 'device-1');
    assert.equal(query.packageName, 'com.example.app');
  }
  assert.equal(facts.queries.timeline.command, 'events');
  assert.equal(facts.queries.timeline.includeActions, true);
  assert.equal(typeof facts.queries.timeline.throughCursor, 'string');
  assert.equal(facts.queries.logs.command, 'logs');
  assert.equal(facts.queries.network.command, 'network');

  const repeated = recorder.recordObservation({
    command: 'install-apk',
    args,
    operationId: 'install-flow-7',
    generation: 'sha256:g7',
    observedAtMs: 10_100,
    evidence: [
      {
        command: 'uia-tree',
        result: { ok: true, id: 'tree-g7', generation: 'sha256:g7', nodes: [{ text: '继续安装' }] },
      },
      {
        command: 'screenshot',
        result: { ok: true, id: 'screen-g7', generation: 'sha256:g7', path: screenshotPath },
      },
    ],
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.references.tree.factId, facts.references.tree.factId);
  assert.equal(repeated.references.screenshot.factId, facts.references.screenshot.factId);
  assert.equal(typeof repeated.queries.timeline.factCursor, 'string');
});

test('persists distinct state-item observations even when the UI generation is unavailable', (t) => {
  const { recorder, cache } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const operationId = 'install-without-ui-generation';

  const first = recorder.recordObservation({
    command: 'install-apk',
    args,
    operationId,
    generation: null,
    observedAtMs: 10_000,
    evidence: [{
      command: 'state',
      result: {
        ok: true,
        items: [{
          id: 'install-observation:10_000:starting',
          timestampMs: 10_000,
          category: 'execution',
          name: 'android.install.observation',
          process: { dispatch: 'starting' },
        }],
      },
    }],
  });
  const second = recorder.recordObservation({
    command: 'install-apk',
    args,
    operationId,
    generation: null,
    observedAtMs: 10_500,
    evidence: [{
      command: 'state',
      result: {
        ok: true,
        items: [{
          id: 'install-observation:10_500:in_progress',
          timestampMs: 10_500,
          category: 'execution',
          name: 'android.install.observation',
          process: { dispatch: 'in_progress' },
        }],
      },
    }],
  });

  assert.notEqual(second.references.all[0].factId, first.references.all[0].factId);
  const persisted = cache.read({
    partitions: ['state-event'],
    actionId: operationId,
  });
  assert.equal(persisted.count, 2);
  assert.deepEqual(
    persisted.items.map((item) => item.payload.record.process.dispatch),
    ['starting', 'in_progress'],
  );
});

test('classifies flutter-tree as the queryable tree for a decision-ready observation', (t) => {
  const { recorder } = createRecorder(t);
  const { screenshotPath } = createScreenshotFixture(t, 'flutter-page.png');
  const args = { serial: 'device-1', packageName: 'com.example.flutter' };
  const facts = recorder.recordObservation({
    command: 'page-summary',
    args,
    operationId: 'flutter-page-1',
    generation: 'sha256:flutter-page-1',
    observedAtMs: 10_000,
    coherent: true,
    evidence: [
      {
        command: 'flutter-tree',
        result: {
          id: 'flutter-tree-1',
          generation: 'sha256:flutter-page-1',
          coherent: true,
          operable: { ok: true, nodes: [{ text: '发送', actions: ['tap'] }] },
        },
      },
      {
        command: 'screenshot',
        result: {
          id: 'flutter-screen-1',
          generation: 'sha256:flutter-page-1',
          coherent: true,
          path: screenshotPath,
        },
      },
    ],
  });

  assert.equal(facts.ok, true);
  assert.equal(facts.coherent, true);
  assert.equal(facts.decisionReady, true);
  assert.equal(facts.references.tree.stream, 'flutter-tree');
  assert.equal(facts.queries.tree.command, 'flutter-tree');
  const exact = recorder.readHistory('flutter-tree', {
    ...args,
    factId: facts.references.tree.factId,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.items[0].operable.nodes[0].text, '发送');
});

test('persists mixed-generation UI evidence for diagnosis but never marks it decision-ready', (t) => {
  const { recorder } = createRecorder(t);
  const { screenshotPath } = createScreenshotFixture(t, 'page-2.png');
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const facts = recorder.recordObservation({
    command: 'tap',
    args,
    operationId: 'mixed-ui-1',
    generation: 'page-2',
    observedAtMs: 10_000,
    coherent: false,
    evidence: [
      {
        command: 'uia-tree',
        result: { ok: true, id: 'tree-page-1', generation: 'page-1', coherent: false, nodes: [] },
      },
      {
        command: 'screenshot',
        result: { ok: true, id: 'screen-page-2', generation: 'page-2', coherent: false, path: screenshotPath },
      },
    ],
  });

  assert.equal(facts.ok, true);
  assert.equal(facts.coherent, false);
  assert.equal(facts.decisionReady, false);
  assert.equal(facts.decisionBlockReason, 'observation_generation_incoherent');
  assert.match(facts.references.tree.factId, /^aibf1\./);
  assert.match(facts.references.screenshot.factId, /^aibf1\./);
});

test('generated fact queries are bounded by both time and the observation snapshot cursor', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  recorder.recordEvidence('state', args, {
    ok: true,
    items: [{ id: 'before', timestampMs: 9_000, category: 'app', name: 'before' }],
  });
  recorder.recordObservation({
    command: 'status',
    args,
    operationId: 'bounded-query-1',
    generation: 'page-1',
    observedAtMs: 9_500,
    evidence: [{
      command: 'state',
      result: { ok: true, items: [{ id: 'first', timestampMs: 9_500, category: 'app', name: 'first' }] },
    }],
  });
  recorder.recordEvidence('state', args, {
    ok: true,
    items: [{ id: 'inside', timestampMs: 9_700, category: 'app', name: 'inside' }],
  }, { actionId: 'bounded-query-1' });
  const snapshot = recorder.recordObservation({
    command: 'status',
    args,
    operationId: 'bounded-query-1',
    generation: 'page-2',
    observedAtMs: 10_000,
    evidence: [{
      command: 'state',
      result: { ok: true, items: [{ id: 'at-snapshot', timestampMs: 10_000, category: 'app', name: 'at-snapshot' }] },
    }],
  });
  recorder.recordEvidence('state', args, {
    ok: true,
    items: [
      { id: 'late-old-time', timestampMs: 9_900, category: 'app', name: 'late-old-time' },
      { id: 'after', timestampMs: 11_000, category: 'app', name: 'after' },
    ],
  }, { actionId: 'bounded-query-1' });

  const history = recorder.readHistory(snapshot.queries.state.command, {
    ...args,
    ...snapshot.queries.state,
  });
  assert.equal(history.ok, true);
  assert.deepEqual(history.items.map((item) => item.name), ['inside', 'at-snapshot']);
});

test('optionally reads persisted execution records through the existing events history command', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  recorder.recordExecution({
    command: 'tap-text',
    args: { ...args, requestId: 'tap-checkout', targetText: 'Checkout' },
    result: { ok: true, action: 'tap-text', matched: { className: 'Button' } },
    feedback: { status: 'completed' },
  });

  const withoutActions = recorder.readHistory('events', { ...args, limit: 10 });
  assert.equal(withoutActions.items.length, 0);

  const withActions = recorder.readHistory('events', {
    ...args,
    limit: 10,
    includeActions: true,
  });
  assert.equal(withActions.items.length, 1);
  assert.equal(withActions.items[0].kind, 'execution');
  assert.equal(withActions.items[0].command, 'tap-text');
  assert.equal(withActions.items[0].status, 'completed');
  assert.equal(withActions.items[0]._fact.actionId, 'tap-checkout');
});

test('records bounded execution progress in the action partition with root and step correlation', (t) => {
  const { cache, recorder } = createRecorder(t);
  const progress = {
    sequence: 4,
    timestampMs: 9_950,
    type: 'decision.required',
    phase: 'waiting_for_decision',
    state: 'waiting_for_decision',
    reason: 'installer_confirmation_required',
    action: {
      targetText: 'Install',
      text: 'typed input must not be persisted',
    },
    payload: '{"password":"progress-secret"}',
    credentials: { accessToken: 'progress-token-secret' },
  };

  const recorded = recorder.recordProgress({
    command: 'install-apk',
    args: { serial: 'device-1', packageName: 'com.example.app' },
    rootActionId: 'install-root-1',
    stepActionId: 'confirm-install',
    planRevision: 2,
    event: progress,
  });
  const duplicate = recorder.recordProgress({
    command: 'install-apk',
    args: { serial: 'device-1', packageName: 'com.example.app' },
    rootActionId: 'install-root-1',
    stepActionId: 'confirm-install',
    planRevision: 2,
    event: progress,
  });

  assert.equal(recorded.ok, true);
  assert.equal(recorded.partition, 'action');
  assert.equal(recorded.actionId, 'install-root-1');
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.globalSeq, recorded.globalSeq);

  const facts = cache.read({ partitions: ['action'], actionId: 'install-root-1' }).items;
  assert.equal(facts.length, 1);
  assert.equal(facts[0].payload.kind, 'execution-progress');
  assert.equal(facts[0].payload.command, 'install-apk');
  assert.equal(facts[0].payload.rootActionId, 'install-root-1');
  assert.equal(facts[0].payload.stepActionId, 'confirm-install');
  assert.equal(facts[0].payload.planRevision, 2);
  assert.equal(facts[0].payload.event.type, 'decision.required');
  assert.equal(facts[0].payload.event.action.targetText, 'Install');
  assert.equal(facts[0].payload.event.action.textLength, 33);
  assert.equal(facts[0].payload.event.payloadLength, 30);
  assert.equal(facts[0].payload.event.credentials, '[REDACTED]');
  assert.equal(facts[0].timestamps.occurredAtMs, 9_950);
  assert.equal(facts[0].timestamps.observedAtMs, 10_000);
  assert.doesNotMatch(
    JSON.stringify(facts[0]),
    /typed input must not be persisted|progress-secret|progress-token-secret/,
  );
});

test('events history returns execution progress when actions are included', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  recorder.recordEvidence('events', args, {
    ok: true,
    items: [{ id: 1, category: 'ui', name: 'dialog.opened' }],
  }, { actionId: 'flow-root-1' });
  recorder.recordProgress({
    command: 'install-apk',
    args,
    rootActionId: 'flow-root-1',
    event: { sequence: 1, type: 'intent.waiting', phase: 'waiting', state: 'waiting' },
  });
  recorder.recordExecution({
    command: 'install-apk',
    args,
    actionId: 'flow-root-1',
    result: { ok: true },
  });

  const withoutActions = recorder.readHistory('events', { ...args, limit: 10 });
  assert.deepEqual(withoutActions.items.map((item) => item.name), ['dialog.opened']);

  const withActions = recorder.readHistory('events', {
    ...args,
    includeActions: true,
    limit: 10,
  });
  assert.deepEqual(
    withActions.items.map((item) => item.kind || item.name),
    ['dialog.opened', 'execution-progress', 'execution'],
  );
  assert.equal(withActions.items[1].event.type, 'intent.waiting');
  assert.equal(withActions.items[1]._fact.actionId, 'flow-root-1');
});

test('events history filters correlated facts by actionId or rootActionId aliases', (t) => {
  const { recorder } = createRecorder(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  for (const rootActionId of ['flow-root-a', 'flow-root-b']) {
    recorder.recordEvidence('events', args, {
      ok: true,
      items: [{ id: rootActionId, category: 'app', name: `${rootActionId}.observed` }],
    }, { actionId: rootActionId });
    recorder.recordProgress({
      command: 'install-apk',
      args,
      rootActionId,
      event: { sequence: 1, type: 'intent.observation.changed', state: 'running' },
    });
  }

  const byActionId = recorder.readHistory('events', {
    ...args,
    includeActions: true,
    actionId: 'flow-root-a',
    limit: 10,
  });
  assert.deepEqual(byActionId.items.map((item) => item._fact.actionId), [
    'flow-root-a',
    'flow-root-a',
  ]);
  assert.equal(byActionId.items.some((item) => item.kind === 'execution-progress'), true);

  const byRootActionId = recorder.readHistory('events', {
    ...args,
    includeActions: true,
    rootActionId: 'flow-root-b',
    limit: 10,
  });
  assert.deepEqual(byRootActionId.items.map((item) => item._fact.actionId), [
    'flow-root-b',
    'flow-root-b',
  ]);
  assert.equal(byRootActionId.items.some((item) => item.kind === 'execution-progress'), true);

  const conflict = recorder.readHistory('events', {
    ...args,
    includeActions: true,
    actionId: 'flow-root-a',
    rootActionId: 'flow-root-b',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'action_filter_conflict');
});

test('execution progress and rootActionId history use the authoritative segmented mmap index', (t) => {
  const { store, recorder } = createSegmentedRecorder(t);
  const args = { serial: 'device-mmap', packageName: 'com.example.mmap' };
  const recorded = recorder.recordProgress({
    command: 'install-apk',
    args,
    rootActionId: 'mmap-root-1',
    event: {
      sequence: 1,
      type: 'intent.observation.changed',
      phase: 'observing',
      state: 'running',
    },
  });

  assert.equal(store.status().adapter, 'segmented-mmap');
  assert.equal(recorded.durability, 'sync');
  const history = recorder.readHistory('events', {
    ...args,
    includeActions: true,
    rootActionId: 'mmap-root-1',
  });
  assert.equal(history.ok, true);
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].kind, 'execution-progress');
  assert.equal(history.items[0].rootActionId, 'mmap-root-1');
  assert.equal(history.items[0]._fact.actionId, 'mmap-root-1');
});

test('deduplicates request ids and capture ids within a target runtime', (t) => {
  const { cache, recorder } = createRecorder(t);
  const args = {
    serial: 'device-1',
    packageName: 'com.example.app',
    requestId: 'same-request',
  };
  const firstAction = recorder.recordExecution({ command: 'tap', args, result: { ok: true } });
  const duplicateAction = recorder.recordExecution({ command: 'tap', args, result: { ok: true } });
  assert.match(firstAction.factId, /^aibf1\./);
  assert.equal(firstAction.stream, 'execution');
  assert.equal(duplicateAction.deduplicated, true);
  assert.equal(duplicateAction.globalSeq, firstAction.globalSeq);
  assert.equal(duplicateAction.factId, firstAction.factId);

  const capture = { ok: true, items: [{ id: 7, category: 'ui', name: 'ui.changed' }] };
  assert.equal(recorder.recordEvidence('events', args, capture).length, 1);
  assert.equal(recorder.recordEvidence('events', args, capture).length, 0);
  assert.equal(cache.read({ partitions: ['state-event'] }).count, 1);
  assert.equal(cache.read({ partitions: ['ui'] }).count, 0);
});

test('records every Script step under one root operation and only deduplicates the same step attempt', (t) => {
  const { cache, recorder } = createRecorder(t);
  const rootOperationId = 'script-root-facts-1';
  const base = {
    serial: 'device-1',
    packageName: 'com.example.app',
    rootOperationId,
  };
  const first = recorder.recordExecution({
    command: 'tap',
    args: {
      ...base,
      requestId: 'script-request-tap-1',
      stepActionId: 'script-root-facts-1/revision/1/step/tap/attempt/1',
    },
    actionId: rootOperationId,
    result: { ok: true },
  });
  const second = recorder.recordExecution({
    command: 'swipe',
    args: {
      ...base,
      requestId: 'script-request-swipe-1',
      stepActionId: 'script-root-facts-1/revision/1/step/swipe/attempt/1',
    },
    actionId: rootOperationId,
    result: { ok: true },
  });
  const duplicate = recorder.recordExecution({
    command: 'tap',
    args: {
      ...base,
      requestId: 'script-request-tap-1',
      stepActionId: 'script-root-facts-1/revision/1/step/tap/attempt/1',
    },
    actionId: rootOperationId,
    result: { ok: true },
  });

  assert.notEqual(first.factId, second.factId);
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.factId, first.factId);
  const facts = cache.read({ partitions: ['action'], actionId: rootOperationId }).items;
  assert.equal(facts.filter((fact) => fact.payload.kind === 'execution').length, 2);
  assert.deepEqual(
    facts.filter((fact) => fact.payload.kind === 'execution').map((fact) => fact.payload.command),
    ['tap', 'swipe'],
  );
});

test('delegates capture-id deduplication to the cache across recorder restarts', (t) => {
  const cache = createCache(t);
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const capture = {
    ok: true,
    debugBridge: { runtimeEpoch: 'runtime-1' },
    items: [{ id: 11, level: 'info', message: 'same runtime record' }],
  };

  const firstRecorder = new FactRecorder({ store: cache, now: () => 10_000 });
  const first = firstRecorder.recordEvidence('logs', args, capture);
  const restartedRecorder = new FactRecorder({ store: cache, now: () => 11_000 });
  const duplicate = restartedRecorder.recordEvidence('logs', args, capture);

  assert.equal(first.length, 1);
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].deduplicated, true);
  assert.equal(duplicate[0].globalSeq, first[0].globalSeq);
  assert.equal(cache.read({ partitions: ['app-log'] }).count, 1);
});

test('exact observation fact lookup survives capture deduplication across recorder restarts and operations', (t) => {
  const cache = createCache(t);
  const args = { serial: 'device-1', packageName: 'com.example.flutter' };
  const evidence = [{
    command: 'flutter-tree',
    result: {
      ok: true,
      id: 'stable-tree-generation-7',
      debugBridge: { runtimeEpoch: 'runtime-1' },
      generation: 'sha256:g7',
      coherent: true,
      operable: { ok: true, nodes: [{ text: '设置', actions: ['tap'] }] },
    },
  }];

  const firstRecorder = new FactRecorder({ store: cache, now: () => 10_000 });
  const first = firstRecorder.recordObservation({
    command: 'intent',
    args,
    operationId: 'operation-before-restart',
    generation: 'sha256:g7',
    observedAtMs: 10_000,
    coherent: true,
    evidence,
  });
  const restartedRecorder = new FactRecorder({ store: cache, now: () => 11_000 });
  const duplicate = restartedRecorder.recordObservation({
    command: 'intent',
    args,
    operationId: 'operation-after-restart',
    generation: 'sha256:g7',
    observedAtMs: 11_000,
    coherent: true,
    evidence,
  });

  assert.equal(duplicate.references.tree.deduplicated, true);
  assert.equal(duplicate.references.tree.globalSeq, first.references.tree.globalSeq);
  const exact = restartedRecorder.readHistory('flutter-tree', {
    ...args,
    factId: duplicate.references.tree.factId,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.count, 1);
  assert.equal(exact.items[0].operable.nodes[0].text, '设置');
  assert.equal(duplicate.references.tree.factId, first.references.tree.factId);
  assert.equal(duplicate.references.tree.actionId, 'operation-before-restart');
});

test('attributes timestamped evidence to the matching action interval instead of the latest action', (t) => {
  const cache = createCache(t);
  const recorder = new FactRecorder({
    store: cache,
    now: () => 2_000,
    actionCompletionGraceMs: 25,
  });
  const args = { serial: 'device-1', packageName: 'com.example.app' };
  const actionTimeline = [
    {
      actionId: 'action-first',
      requestedAtMs: 1_000,
      startedAtMs: 1_005,
      completedAtMs: 1_020,
    },
    {
      actionId: 'action-second',
      requestedAtMs: 1_021,
      startedAtMs: 1_030,
      completedAtMs: 1_045,
    },
  ];

  recorder.recordEvidence('events', args, {
    ok: true,
    items: [
      { id: 21, timestampMs: 1_015, category: 'ui', name: 'first.dialog.opened' },
      { id: 22, timestampMs: 1_035, category: 'ui', name: 'second.page.opened' },
      { id: 23, timestampMs: 1_025, category: 'ui', name: 'first.animation.settled' },
      { id: 24, timestampMs: 1_071, category: 'ui', name: 'unsafe.late.evidence' },
      { id: 25, category: 'ui', name: 'untimed.best.effort' },
    ],
  }, {
    actionId: 'action-second',
    actionTimeline,
  });

  const facts = cache.read({ partitions: ['state-event'] }).items;
  assert.equal(facts.find((fact) => fact.payload.record.id === 21).actionId, 'action-first');
  assert.equal(facts.find((fact) => fact.payload.record.id === 22).actionId, 'action-second');
  assert.equal(facts.find((fact) => fact.payload.record.id === 23).actionId, 'action-first');
  assert.equal(facts.find((fact) => fact.payload.record.id === 24).actionId, null);
  assert.equal(facts.find((fact) => fact.payload.record.id === 25).actionId, 'action-second');
  cache.close();
});

test('does not let a later requested-but-not-started action steal evidence from the running action', (t) => {
  const cache = createCache(t);
  const recorder = new FactRecorder({ store: cache, now: () => 2_000 });
  const args = { serial: 'device-1', packageName: 'com.example.app' };

  recorder.recordEvidence('events', args, {
    ok: true,
    items: [{ id: 31, timestampMs: 1_015, category: 'ui', name: 'running.action.changed' }],
  }, {
    actionId: 'action-queued',
    actionTimeline: [
      {
        actionId: 'action-running',
        requestedAtMs: 1_000,
        startedAtMs: 1_005,
        completedAtMs: null,
      },
      {
        actionId: 'action-queued',
        requestedAtMs: 1_010,
        startedAtMs: null,
        completedAtMs: null,
      },
    ],
  });

  assert.equal(cache.read({ partitions: ['state-event'] }).items[0].actionId, 'action-running');
  cache.close();
});

test('uses an explicit runtime action id instead of guessing from overlapping action times', (t) => {
  const { cache, recorder } = createRecorder(t);
  recorder.recordEvidence('logs', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, {
    ok: true,
    debugBridge: { runtimeEpoch: 'runtime-explicit-action' },
    items: [{
      id: 1,
      timestampMs: 1_020,
      actionId: 'runtime-action-2',
      level: 'info',
      tag: 'test',
      message: 'bound by runtime',
    }],
  }, {
    actionTimeline: [
      { actionId: 'host-action-1', startedAtMs: 1_000, completedAtMs: 1_030 },
      { actionId: 'host-action-2', startedAtMs: 1_010, completedAtMs: 1_040 },
    ],
  });

  const record = cache.read({ partitions: ['app-log'] }).items[0];
  assert.equal(record.actionId, 'runtime-action-2');
});

test('redacts Android password EditText contents only in persisted UI evidence', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveResult = {
    ok: true,
    root: {
      className: 'android.widget.EditText',
      resourceName: 'com.example.app:id/login_password',
      text: 'android-secret-marker',
      contentDescription: 'android-accessibility-secret',
    },
  };

  recorder.recordEvidence('tree', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, liveResult);

  assert.equal(liveResult.root.text, 'android-secret-marker');
  assert.equal(liveResult.root.contentDescription, 'android-accessibility-secret');
  const persisted = cache.read({ partitions: ['ui'] }).items[0].payload.record.root;
  assert.equal(persisted.secure, true);
  assert.equal(persisted.text, '[REDACTED]');
  assert.equal(persisted.textLength, 21);
  assert.equal(persisted.contentDescription, '[REDACTED]');
  assert.equal(persisted.contentDescriptionLength, 28);
  assert.doesNotMatch(JSON.stringify(persisted), /android-secret-marker|android-accessibility-secret/);
});

test('redacts iOS secure text field labels and values in persisted UI evidence', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveResult = {
    ok: true,
    root: {
      className: 'XCUIElementTypeSecureTextField',
      text: 'ios-secret-marker',
      label: 'ios-private-label',
      accessibilityValue: 'ios-accessibility-value',
    },
  };

  recorder.recordEvidence('ios-tree', {
    deviceId: 'ios-device-1',
    bundleId: 'com.example.ios',
  }, liveResult);

  assert.equal(liveResult.root.text, 'ios-secret-marker');
  const persisted = cache.read({ partitions: ['ui'] }).items[0].payload.record.root;
  assert.equal(persisted.secure, true);
  assert.equal(persisted.text, '[REDACTED]');
  assert.equal(persisted.textLength, 17);
  assert.equal(persisted.label, '[REDACTED]');
  assert.equal(persisted.labelLength, 17);
  assert.equal(persisted.accessibilityValue, '[REDACTED]');
  assert.equal(persisted.accessibilityValueLength, 23);
  assert.doesNotMatch(JSON.stringify(persisted), /ios-secret-marker|ios-private-label|ios-accessibility-value/);
});

test('redacts obscured Flutter semantics contents in persisted UI evidence', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveResult = {
    ok: true,
    root: {
      nodeId: 41,
      flags: 'SemanticsFlag.isTextField, SemanticsFlag.isObscured',
      label: 'flutter-private-label',
      value: 'flutter-secret-marker',
      hint: 'flutter-private-hint',
    },
  };

  recorder.recordEvidence('flutter-tree', {
    serial: 'device-1',
    packageName: 'com.example.flutter',
  }, liveResult);

  assert.equal(liveResult.root.value, 'flutter-secret-marker');
  const persisted = cache.read({ partitions: ['ui'] }).items[0].payload.record.root;
  assert.equal(persisted.secure, true);
  assert.equal(persisted.label, '[REDACTED]');
  assert.equal(persisted.labelLength, 21);
  assert.equal(persisted.value, '[REDACTED]');
  assert.equal(persisted.valueLength, 21);
  assert.equal(persisted.hint, '[REDACTED]');
  assert.equal(persisted.hintLength, 20);
  assert.doesNotMatch(JSON.stringify(persisted), /flutter-private-label|flutter-secret-marker|flutter-private-hint/);
});

test('redacts sensitive Web DOM control contents in persisted UI evidence', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveResult = {
    ok: true,
    controls: [{
      tag: 'input',
      type: 'password',
      text: 'web-secret-marker',
      value: 'web-private-value',
      ariaLabel: 'web-private-label',
      placeholder: 'web-private-placeholder',
    }],
  };

  recorder.recordEvidence('web-dom', { sessionId: 'web-session-1' }, liveResult);

  assert.equal(liveResult.controls[0].value, 'web-private-value');
  const persisted = cache.read({ partitions: ['ui'] }).items[0].payload.record.controls[0];
  assert.equal(persisted.secure, true);
  assert.equal(persisted.text, '[REDACTED]');
  assert.equal(persisted.value, '[REDACTED]');
  assert.equal(persisted.ariaLabel, '[REDACTED]');
  assert.equal(persisted.placeholder, '[REDACTED]');
  assert.equal(persisted.valueLength, 17);
  assert.doesNotMatch(JSON.stringify(persisted), /web-secret-marker|web-private-value|web-private-label|web-private-placeholder/);
});

test('preserves ordinary static labels next to secure controls for AI retrieval', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveResult = {
    ok: true,
    root: {
      children: [
        {
          className: 'android.widget.Button',
          text: 'Continue checkout',
          contentDescription: 'Submit order',
        },
        {
          className: 'android.widget.EditText',
          inputType: 129,
          text: 'sibling-secret-marker',
        },
      ],
    },
  };

  recorder.recordEvidence('tree', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, liveResult);

  const children = cache.read({ partitions: ['ui'] }).items[0].payload.record.root.children;
  assert.equal(children[0].text, 'Continue checkout');
  assert.equal(children[0].contentDescription, 'Submit order');
  assert.equal(children[0].secure, undefined);
  assert.equal(children[1].text, '[REDACTED]');
});

test('persists the complete raw tree across more than ten thousand nodes', (t) => {
  const cache = createCache(t, 16 * 1024 * 1024);
  const recorder = new FactRecorder({ store: cache, now: () => 10_000 });
  const children = Array.from({ length: 1_100 }, (_, childIndex) => ({
    id: childIndex,
    children: Array.from({ length: 10 }, (_, grandchildIndex) => ({
      id: `${childIndex}-${grandchildIndex}`,
      text: 'ordinary label',
    })),
  }));

  recorder.recordEvidence('tree', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, { ok: true, root: { children } });

  const persisted = cache.read({ partitions: ['ui'] }).items[0].payload.record;
  assert.equal(persisted.root.children.length, 1_100);
  assert.equal(persisted.root.children[1_099].children.length, 10);
  assert.equal(persisted.root.children[1_099].children[9].id, '1099-9');
  assert.doesNotMatch(JSON.stringify(persisted), /\[TRUNCATED\]/);
});

test('applies the same secure-input projection to persisted status evidence', (t) => {
  const { cache, recorder } = createRecorder(t);
  recorder.recordEvidence('ios-status', {
    deviceId: 'ios-device-1',
    bundleId: 'com.example.ios',
  }, {
    ok: true,
    currentInput: {
      className: 'UITextField',
      value: 'status-secret-marker',
      accessibilityValue: 'status-accessibility-secret',
      input: { secure: true, textLength: 20 },
    },
  });

  const persisted = cache.read({ partitions: ['state-event'] }).items[0].payload.record.currentInput;
  assert.equal(persisted.secure, true);
  assert.equal(persisted.value, '[REDACTED]');
  assert.equal(persisted.valueLength, 20);
  assert.equal(persisted.accessibilityValue, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(persisted), /status-secret-marker|status-accessibility-secret/);
});

test('does not apply UI privacy projection semantics to safe network metadata', (t) => {
  const { cache, recorder } = createRecorder(t);
  recorder.recordEvidence('network', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, {
    ok: true,
    items: [{
      id: 901,
      method: 'GET',
      status: 204,
      contentType: 'application/json',
      redacted: true,
    }],
  });

  const persisted = cache.read({ partitions: ['network'] }).items[0].payload.record;
  assert.equal(persisted.method, 'GET');
  assert.equal(persisted.status, 204);
  assert.equal(persisted.contentType, 'application/json');
  assert.equal(persisted.redacted, true);
  assert.equal(persisted.secure, undefined);
});

test('all persisted network evidence omits raw bodies before the storage adapter', (t) => {
  const { cache, recorder } = createRecorder(t);
  const liveRecord = {
    id: 902,
    method: 'POST',
    url: 'https://example.test/private?token=url-secret&view=summary',
    requestHeaders: {
      Authorization: 'Bearer header-secret',
      Cookie: 'session=cookie-secret',
      'Content-Type': 'application/json',
    },
    requestBody: '{"privateNote":"never persist this body","token":"body-secret"}',
    responseBody: Buffer.from('binary-response'),
  };

  recorder.recordEvidence('network', {
    serial: 'device-1',
    packageName: 'com.example.app',
  }, {
    ok: true,
    items: [liveRecord],
  }, {
    collector: 'explicit-command',
  });

  const persisted = cache.read({ partitions: ['network'] }).items[0].payload.record;
  assert.equal(persisted.method, 'POST');
  assert.match(persisted.url, /token=%5BREDACTED%5D/);
  assert.doesNotMatch(persisted.url, /url-secret/);
  assert.equal(persisted.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(persisted.requestHeaders.Cookie, '[REDACTED]');
  assert.equal(persisted.requestHeaders['Content-Type'], 'application/json');
  assert.equal(persisted.requestBody, undefined);
  assert.equal(persisted.responseBody, undefined);
  assert.equal(persisted.requestBodyOmitted, true);
  assert.equal(persisted.responseBodyOmitted, true);
  assert.equal(persisted.requestBodyBytes, Buffer.byteLength(liveRecord.requestBody));
  assert.equal(persisted.responseBodyBytes, liveRecord.responseBody.length);
  assert.doesNotMatch(JSON.stringify(persisted), /never persist this body|body-secret|header-secret|cookie-secret/);
  assert.equal(liveRecord.requestBody.includes('never persist this body'), true);
  assert.equal(Buffer.isBuffer(liveRecord.responseBody), true);
});
