'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  ExecutionCore,
  operationFingerprint,
  targetFor,
} = require('../bin/execution-core');
const { FactStoreExecutionLedger } = require('../bin/execution-ledger');
const { createSegmentedFactStore } = require('../bin/fact-store');
const { FactRecorder } = require('../bin/fact-recorder');

const SEGMENT_SIZE = 4_096;
const STORE_OPTIONS = {
  profile: '64mb',
  budgetBytes: SEGMENT_SIZE * 32,
  segmentSize: SEGMENT_SIZE,
  partitionQuotas: Array(8).fill(SEGMENT_SIZE * 3),
};

function harness(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-ledger-')));
  let store = createSegmentedFactStore({ directory, ...STORE_OPTIONS });
  t.after(() => {
    try {
      store?.close();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  return {
    directory,
    get store() { return store; },
    reopen() {
      store.close();
      store = createSegmentedFactStore({ directory, ...STORE_OPTIONS });
      return store;
    },
  };
}

function mutationArgs(overrides = {}) {
  return {
    serial: 'device-a',
    packageName: 'com.example',
    requestId: 'request-1',
    feedback: 'full',
    x: 20,
    y: 30,
    ...overrides,
  };
}

function fingerprintFor(command, args) {
  return operationFingerprint(command, {
    ...args,
    ...(args.x === undefined ? {} : { tapX: args.x }),
    ...(args.y === undefined ? {} : { tapY: args.y }),
  });
}

test('completed mutation replays durably after process-style restart without dispatching again', async (t) => {
  const state = harness(t);
  let dispatches = 0;
  const args = mutationArgs();
  const firstCore = new ExecutionCore();
  const firstLedger = new FactStoreExecutionLedger({ store: state.store });
  const first = await firstCore.execute(
    'tap',
    args,
    async () => ({ ok: true, dispatchNumber: ++dispatches }),
    { mutation: true, ledger: firstLedger },
  );
  assert.equal(first.dispatchNumber, 1);
  assert.equal(dispatches, 1);
  assert.equal(first._feedback.dispatch.durable, true);

  const reopened = state.reopen();
  const secondCore = new ExecutionCore();
  const secondLedger = new FactStoreExecutionLedger({ store: reopened });
  const replayed = await secondCore.execute(
    'tap',
    args,
    async () => ({ ok: true, dispatchNumber: ++dispatches }),
    { mutation: true, ledger: secondLedger },
  );

  assert.equal(dispatches, 1);
  assert.equal(replayed.dispatchNumber, 1);
  assert.equal(replayed._feedback.idempotency.replayed, true);
  assert.equal(replayed._feedback.idempotency.durable, true);
  assert.equal(replayed._feedback.dispatch.durable, true);
  assert.ok(replayed._feedback.idempotency.ledgerSequence > 0);
});

test('durable ledger rejects requestId conflicts after restart', async (t) => {
  const state = harness(t);
  const args = mutationArgs();
  await new ExecutionCore().execute(
    'tap',
    args,
    async () => ({ ok: true }),
    { mutation: true, ledger: new FactStoreExecutionLedger({ store: state.store }) },
  );
  const reopened = state.reopen();
  let dispatches = 0;
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      { ...args, x: 999 },
      async () => { dispatches += 1; return { ok: true }; },
      { mutation: true, ledger: new FactStoreExecutionLedger({ store: reopened }) },
    ),
    (error) => error.code === 'request_id_conflict',
  );
  assert.equal(dispatches, 0);
});

test('post-dispatch transport failure is persisted as ambiguous and never auto-replayed', async (t) => {
  const state = harness(t);
  const args = mutationArgs({ requestId: 'ambiguous-request' });
  let dispatches = 0;
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      args,
      async () => {
        dispatches += 1;
        throw new Error('connection dropped after write');
      },
      { mutation: true, ledger: new FactStoreExecutionLedger({ store: state.store }) },
    ),
    (error) => error.code === 'request_ambiguous' && error._feedback?.status === 'ambiguous',
  );
  const reopened = state.reopen();
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      args,
      async () => { dispatches += 1; return { ok: true }; },
      { mutation: true, ledger: new FactStoreExecutionLedger({ store: reopened }) },
    ),
    (error) => error.code === 'request_ambiguous' && error._feedback?.status === 'ambiguous',
  );
  assert.equal(dispatches, 1);
});

test('prepared-only requests are safe to continue, while a dispatching marker fails closed', async (t) => {
  const state = harness(t);
  const args = mutationArgs({ requestId: 'prepared-request' });
  const target = targetFor('tap', args);
  const request = {
    command: 'tap',
    requestId: args.requestId,
    fingerprint: fingerprintFor('tap', args),
    target,
  };
  let ledger = new FactStoreExecutionLedger({ store: state.store });
  ledger.prepare(request);
  let dispatches = 0;
  await new ExecutionCore().execute(
    'tap',
    args,
    async () => { dispatches += 1; return { ok: true }; },
    { mutation: true, ledger },
  );
  assert.equal(dispatches, 1);

  const secondArgs = mutationArgs({ requestId: 'dispatching-request' });
  const secondRequest = {
    command: 'tap',
    requestId: secondArgs.requestId,
    fingerprint: fingerprintFor('tap', secondArgs),
    target: targetFor('tap', secondArgs),
  };
  ledger.prepare(secondRequest);
  ledger.markDispatching(secondRequest);
  const reopened = state.reopen();
  ledger = new FactStoreExecutionLedger({ store: reopened });
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      secondArgs,
      async () => { dispatches += 1; return { ok: true }; },
      { mutation: true, ledger },
    ),
    (error) => error.code === 'request_ambiguous',
  );
  assert.equal(dispatches, 1);
});

test('a retry after not-dispatched records a fresh durable dispatching boundary', (t) => {
  const state = harness(t);
  const args = mutationArgs({ requestId: 'not-dispatched-retry-cycle' });
  const request = {
    command: 'tap',
    requestId: args.requestId,
    fingerprint: fingerprintFor('tap', args),
    target: targetFor('tap', args),
  };
  const ledger = new FactStoreExecutionLedger({ store: state.store });

  ledger.prepare(request);
  ledger.markDispatching(request);
  ledger.markNotDispatched(request, new Error('adb executable did not spawn'));
  assert.equal(ledger.lookup(request).state, 'not_dispatched');

  // This is a new physical attempt with the same idempotency key. If the
  // process dies immediately after this transition, restart recovery must
  // fail closed instead of seeing the older not-dispatched state.
  const restartedLedger = new FactStoreExecutionLedger({ store: state.reopen() });
  assert.equal(restartedLedger.lookup(request).state, 'not_dispatched');
  restartedLedger.markDispatching(request);
  assert.equal(restartedLedger.lookup(request).state, 'dispatching');
});

test('ledger failure before dispatch aborts safely and oversized replay never causes re-dispatch', async (t) => {
  let dispatches = 0;
  const failingLedger = {
    lookup() { return null; },
    prepare() {
      const error = new Error('disk unavailable');
      error.code = 'idempotency_ledger_write_failed';
      throw error;
    },
  };
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      mutationArgs({ requestId: 'disk-failure' }),
      async () => { dispatches += 1; return { ok: true }; },
      { mutation: true, ledger: failingLedger },
    ),
    (error) => error.code === 'idempotency_ledger_write_failed',
  );
  assert.equal(dispatches, 0);

  const state = harness(t);
  const args = mutationArgs({ requestId: 'large-replay' });
  await new ExecutionCore().execute(
    'tap',
    args,
    async () => { dispatches += 1; return { ok: true, value: 'x'.repeat(5_000) }; },
    { mutation: true, ledger: new FactStoreExecutionLedger({ store: state.store, maxReplayBytes: 256 }) },
  );
  const reopened = state.reopen();
  await assert.rejects(
    new ExecutionCore().execute(
      'tap',
      args,
      async () => { dispatches += 1; return { ok: true }; },
      { mutation: true, ledger: new FactStoreExecutionLedger({ store: reopened, maxReplayBytes: 256 }) },
    ),
    (error) => error.code === 'request_replay_unavailable',
  );
  assert.equal(dispatches, 1);
});

test('normal execution facts are not confused with ledger transition facts', async (t) => {
  const state = harness(t);
  const args = mutationArgs({ requestId: 'record-separation' });
  const core = new ExecutionCore();
  const ledger = new FactStoreExecutionLedger({ store: state.store });
  const result = await core.execute(
    'tap',
    args,
    async () => ({ ok: true }),
    { mutation: true, ledger },
  );
  const recorder = new FactRecorder({ store: state.store, now: () => 9_000 });
  const recorded = recorder.recordExecution({
    command: 'tap',
    args,
    result,
    feedback: result._feedback,
    actionId: args.requestId,
  });
  assert.equal(recorded.deduplicated, undefined);
  const facts = state.store.read({ partitions: ['action'], actionId: args.requestId }).items;
  assert.equal(facts.some((item) => item.payload.kind === 'execution-ledger'), true);
  assert.equal(facts.some((item) => item.payload.kind === 'execution'), true);
});
