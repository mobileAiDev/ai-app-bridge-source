'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Durable adapter at the execution-checkpoint seam.
 *
 * The session module supplies an already-minimized checkpoint. This adapter
 * owns atomic replacement and private file permissions; it never receives an
 * execution input or Script plan.
 */
class FileExecutionCheckpointStore {
  constructor({ directory, fsImpl = fs } = {}) {
    const root = String(directory || '').trim();
    if (!root) throw new TypeError('checkpoint directory is required');
    if (!fsImpl || typeof fsImpl.writeFileSync !== 'function') {
      throw new TypeError('fsImpl must provide synchronous file operations');
    }
    this.directory = path.resolve(root);
    this.fs = fsImpl;
    this.fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try {
      this.fs.chmodSync(this.directory, 0o700);
    } catch (_) {
      // Some injected/foreign file systems do not expose POSIX permissions.
    }
  }

  loadAll() {
    const checkpoints = [];
    for (const name of this.fs.readdirSync(this.directory).filter((entry) => entry.endsWith('.json')).sort()) {
      try {
        const parsed = JSON.parse(this.fs.readFileSync(path.join(this.directory, name), 'utf8'));
        validateStoredCheckpoint(parsed);
        checkpoints.push(cloneJson(parsed));
      } catch (_) {
        // One torn or foreign file must not hide other recoverable operations.
      }
    }
    return checkpoints;
  }

  save(checkpoint) {
    validateStoredCheckpoint(checkpoint);
    const destination = this.pathFor(checkpoint.operationId);
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const encoded = `${JSON.stringify(checkpoint)}\n`;
    try {
      this.fs.writeFileSync(temporary, encoded, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        this.fs.chmodSync(temporary, 0o600);
      } catch (_) {
        // Best effort for non-POSIX file systems.
      }
      this.fs.renameSync(temporary, destination);
      try {
        this.fs.chmodSync(destination, 0o600);
      } catch (_) {
        // Best effort for non-POSIX file systems.
      }
    } catch (error) {
      try {
        this.fs.unlinkSync(temporary);
      } catch (_) {
        // Ignore cleanup failure and preserve the original storage error.
      }
      throw error;
    }
  }

  remove(operationId) {
    const destination = this.pathFor(requiredOperationId(operationId));
    try {
      this.fs.unlinkSync(destination);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  pathFor(operationId) {
    const id = requiredOperationId(operationId);
    const digest = crypto.createHash('sha256').update(id).digest('hex');
    return path.join(this.directory, `${digest}.json`);
  }
}

class MemoryExecutionCheckpointStore {
  constructor(initial = []) {
    this.checkpoints = new Map();
    for (const checkpoint of initial) this.save(checkpoint);
  }

  loadAll() {
    return [...this.checkpoints.values()].map(cloneJson);
  }

  save(checkpoint) {
    validateStoredCheckpoint(checkpoint);
    this.checkpoints.set(checkpoint.operationId, cloneJson(checkpoint));
  }

  remove(operationId) {
    this.checkpoints.delete(requiredOperationId(operationId));
  }
}

/**
 * Append-only checkpoint adapter for the Host segmented mmap FactStore.
 *
 * Each replacement is a compact action fact and removal is a tombstone. The
 * latest record per operation is reconstructed on startup, so no in-place mmap
 * mutation or SQLite coupling is introduced.
 */
class FactStoreExecutionCheckpointStore {
  constructor({
    factStore,
    targetKey = 'host/execution-checkpoints',
    runtimeEpoch = 'execution-checkpoint-v1',
    now = Date.now,
    pageSize = 1_000,
    maxPages = 10_000,
    maxReplayedEvents = 512,
  } = {}) {
    if (!factStore || typeof factStore.record !== 'function' || typeof factStore.read !== 'function') {
      throw new TypeError('factStore must provide record and read');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.factStore = factStore;
    this.targetKey = requiredText(targetKey, 'targetKey');
    this.runtimeEpoch = requiredText(runtimeEpoch, 'runtimeEpoch');
    this.now = now;
    this.pageSize = boundedInteger(pageSize, 1, 1_000, 'pageSize');
    this.maxPages = boundedInteger(maxPages, 1, 100_000, 'maxPages');
    this.maxReplayedEvents = boundedInteger(maxReplayedEvents, 16, 10_000, 'maxReplayedEvents');
  }

  loadAll() {
    const latest = new Map();
    let cursor = null;
    let pages = 0;
    do {
      const result = this.factStore.read({
        cursor,
        targetKey: this.targetKey,
        runtimeEpoch: this.runtimeEpoch,
        partitions: ['action', 'state-event'],
        limit: this.pageSize,
      });
      if (!result?.ok) {
        const error = new Error(result?.error || 'execution_checkpoint_read_failed');
        error.code = result?.error || 'execution_checkpoint_read_failed';
        throw error;
      }
      for (const fact of result.items || []) {
        const payload = fact?.payload;
        if (payload?.type !== 'execution-checkpoint-v1') continue;
        const operationId = requiredOperationId(payload.operationId);
        if (payload.deleted === true) {
          latest.delete(operationId);
          continue;
        }
        validateStoredCheckpoint(payload.checkpoint);
        if (payload.checkpoint.operationId !== operationId) continue;
        const prior = latest.get(operationId) || { checkpoint: null, events: new Map() };
        for (const event of payload.checkpoint.events || []) {
          const sequence = Number(event?.sequence);
          if (Number.isInteger(sequence) && sequence > 0) prior.events.set(sequence, cloneJson(event));
        }
        const checkpoint = cloneJson(payload.checkpoint);
        delete checkpoint.events;
        prior.checkpoint = checkpoint;
        while (prior.events.size > this.maxReplayedEvents) {
          prior.events.delete(prior.events.keys().next().value);
        }
        latest.set(operationId, prior);
      }
      pages += 1;
      if (!result.hasMore) break;
      if (pages >= this.maxPages || !result.cursor || result.cursor === cursor) {
        const error = new Error('execution checkpoint scan limit exceeded');
        error.code = 'execution_checkpoint_scan_limit';
        throw error;
      }
      cursor = result.cursor;
    } while (true);
    return [...latest.values()].map(({ checkpoint, events }) => ({
      ...checkpoint,
      events: [...events.values()].sort((left, right) => left.sequence - right.sequence),
    }));
  }

  save(checkpoint, options = {}) {
    validateStoredCheckpoint(checkpoint);
    const durability = options.durability === 'memory' ? 'memory' : 'sync';
    this.record({
      operationId: checkpoint.operationId,
      checkpoint: compactCheckpointForLog(checkpoint),
      deleted: false,
      durability,
    });
  }

  remove(operationId) {
    this.record({
      operationId: requiredOperationId(operationId),
      checkpoint: null,
      deleted: true,
      durability: 'sync',
    });
  }

  record({ operationId, checkpoint, deleted, durability }) {
    const observedAtMs = finiteInteger(this.now(), 'now');
    const result = this.factStore.record({
      partition: durability === 'memory' ? 'state-event' : 'action',
      targetKey: this.targetKey,
      app: { platform: 'host', kind: 'execution-checkpoint' },
      runtimeEpoch: this.runtimeEpoch,
      actionId: operationId,
      timestamps: {
        occurredAtMs: observedAtMs,
        observedAtMs,
      },
      payload: {
        type: 'execution-checkpoint-v1',
        operationId,
        deleted: deleted === true,
        checkpoint,
      },
    }, { durability });
    if (result?.ok === false || result?.receipt?.stored === false) {
      const error = new Error(result?.receipt?.error || 'execution_checkpoint_not_persisted');
      error.code = result?.receipt?.error || 'execution_checkpoint_not_persisted';
      throw error;
    }
  }
}

function compactCheckpointForLog(checkpoint) {
  const compact = cloneJson(checkpoint);
  const lastEvent = Array.isArray(compact.events) ? compact.events.at(-1) : null;
  compact.events = lastEvent ? [lastEvent] : [];
  return compact;
}

function validateStoredCheckpoint(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('checkpoint must be an object');
  }
  if (Number(value.schemaVersion) !== 1) throw new TypeError('unsupported checkpoint schema');
  requiredOperationId(value.operationId);
  if (!String(value.state || '').trim()) throw new TypeError('checkpoint state is required');
  if (!Number.isInteger(Number(value.nextSequence)) || Number(value.nextSequence) < 1) {
    throw new TypeError('checkpoint nextSequence must be a positive integer');
  }
  return value;
}

function requiredOperationId(value) {
  const id = String(value || '').trim();
  if (!id || id.length > 512) throw new TypeError('operationId is required');
  return id;
}

function requiredText(value, name) {
  const text = String(value || '').trim();
  if (!text || text.length > 1_000) throw new TypeError(`${name} is required`);
  return text;
}

function boundedInteger(value, min, max, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function finiteInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return number;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

module.exports = {
  FactStoreExecutionCheckpointStore,
  FileExecutionCheckpointStore,
  MemoryExecutionCheckpointStore,
  validateStoredCheckpoint,
};
