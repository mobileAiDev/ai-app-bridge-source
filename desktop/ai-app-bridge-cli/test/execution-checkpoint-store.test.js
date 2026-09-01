'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  FactStoreExecutionCheckpointStore,
  FileExecutionCheckpointStore,
} = require('../bin/execution-checkpoint-store');
const { createSegmentedFactStore } = require('../bin/fact-store');

test('file checkpoint store atomically replaces one operation checkpoint and ignores corrupt neighbors', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-bridge-execution-checkpoint-'));
  try {
    const store = new FileExecutionCheckpointStore({ directory });
    store.save({ schemaVersion: 1, operationId: 'script/one', state: 'running', nextSequence: 2 });
    store.save({ schemaVersion: 1, operationId: 'script/one', state: 'completed', nextSequence: 3 });
    fs.writeFileSync(path.join(directory, 'corrupt.json'), '{broken', { mode: 0o600 });

    assert.deepEqual(store.loadAll(), [{
      schemaVersion: 1,
      operationId: 'script/one',
      state: 'completed',
      nextSequence: 3,
    }]);
    const checkpointFile = fs.readdirSync(directory).find((name) => name !== 'corrupt.json');
    assert.equal(fs.statSync(path.join(directory, checkpointFile)).mode & 0o077, 0);

    store.remove('script/one');
    assert.deepEqual(store.loadAll(), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('segmented mmap FactStore can be the authoritative checkpoint adapter', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-bridge-execution-checkpoint-mmap-'));
  const factStore = createSegmentedFactStore({ directory, profile: '64mb' });
  try {
    const store = new FactStoreExecutionCheckpointStore({
      factStore,
      now: () => 100,
    });
    store.save({
      schemaVersion: 1,
      operationId: 'script-mmap-1',
      state: 'running',
      nextSequence: 2,
      events: [{ sequence: 1, type: 'execution.started' }],
    });
    store.save({
      schemaVersion: 1,
      operationId: 'script-mmap-1',
      state: 'completed',
      nextSequence: 3,
      events: [
        { sequence: 1, type: 'execution.started' },
        { sequence: 2, type: 'execution.completed' },
      ],
    });
    store.save({ schemaVersion: 1, operationId: 'intent-mmap-2', state: 'ambiguous', nextSequence: 5 });

    assert.deepEqual(store.loadAll().map((checkpoint) => [
      checkpoint.operationId,
      checkpoint.state,
      checkpoint.nextSequence,
    ]).sort(), [
      ['intent-mmap-2', 'ambiguous', 5],
      ['script-mmap-1', 'completed', 3],
    ]);
    assert.equal(factStore.status().adapter, 'segmented-mmap');
    assert.deepEqual(
      store.loadAll().find((checkpoint) => checkpoint.operationId === 'script-mmap-1').events.map((event) => event.sequence),
      [1, 2],
    );

    store.remove('script-mmap-1');
    assert.deepEqual(store.loadAll().map((checkpoint) => checkpoint.operationId), ['intent-mmap-2']);
  } finally {
    factStore.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('FactStore checkpoint adapter keeps progress writes memory-durable and recovery barriers sync-durable', () => {
  const writes = [];
  const factStore = {
    record: (fact, options) => {
      writes.push({ fact, options });
      return { ok: true, receipt: { stored: true } };
    },
    read: () => ({ ok: true, items: [], hasMore: false, cursor: null }),
  };
  const store = new FactStoreExecutionCheckpointStore({ factStore, now: () => 100 });
  const checkpoint = {
    schemaVersion: 1,
    operationId: 'speed-1',
    state: 'running',
    nextSequence: 3,
    events: [
      { sequence: 1, type: 'execution.started' },
      { sequence: 2, type: 'heartbeat' },
    ],
  };

  store.save(checkpoint, { durability: 'memory' });
  store.save(checkpoint, { durability: 'sync' });

  assert.deepEqual(writes.map((write) => [write.fact.partition, write.options.durability]), [
    ['state-event', 'memory'],
    ['action', 'sync'],
  ]);
  assert.deepEqual(writes.map((write) => write.fact.payload.checkpoint.events.map((event) => event.sequence)), [
    [2],
    [2],
  ]);
});
