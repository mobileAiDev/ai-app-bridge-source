'use strict';

const { sanitizePersistentValue } = require('./fact-codec');

const LEDGER_KIND = 'execution-ledger';
const LEDGER_VERSION = 1;

class FactStoreExecutionLedger {
  constructor({ store, now = Date.now, maxReplayBytes = 128 * 1024 } = {}) {
    if (!store || typeof store.record !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('FactStoreExecutionLedger requires a record/read FactStore');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!Number.isSafeInteger(maxReplayBytes) || maxReplayBytes <= 0) {
      throw new TypeError('maxReplayBytes must be a positive safe integer');
    }
    this.store = store;
    this.now = now;
    this.maxReplayBytes = maxReplayBytes;
  }

  lookup(request) {
    const normalized = normalizeRequest(request);
    const queried = this.store.read({
      partitions: ['action'],
      targetKey: normalized.target.key,
      actionId: normalized.requestId,
      limit: 1_000,
    });
    if (!queried?.ok) {
      const error = new Error(`execution ledger read failed: ${queried?.message || queried?.error || 'unknown error'}`);
      error.code = queried?.cursorExpired ? 'idempotency_history_gap' : 'idempotency_ledger_read_failed';
      throw error;
    }
    const transitions = queried.items
      .filter((fact) => fact?.payload?.kind === LEDGER_KIND && fact.payload.version === LEDGER_VERSION)
      .filter((fact) => String(fact.actionId) === normalized.requestId)
      .sort((left, right) => Number(left.globalSeq || 0) - Number(right.globalSeq || 0));
    if (transitions.length === 0) return null;
    const latest = transitions.at(-1);
    return {
      state: latest.payload.state,
      command: latest.payload.command,
      requestId: normalized.requestId,
      fingerprint: latest.payload.fingerprint,
      target: normalized.target,
      replay: latest.payload.replay || null,
      replayUnavailable: Boolean(latest.payload.replayUnavailable),
      globalSeq: latest.globalSeq,
      timestamps: latest.timestamps,
    };
  }

  prepare(request) {
    return this.#transition('prepared', request);
  }

  markDispatching(request) {
    return this.#transition('dispatching', request);
  }

  markNotDispatched(request, error) {
    return this.#transition('not_dispatched', {
      ...request,
      error: error ? String(error.message || error).slice(0, 1_000) : null,
    });
  }

  complete(request, { providerResult, feedback } = {}) {
    const replay = boundedReplay({ providerResult, feedback }, this.maxReplayBytes);
    return this.#transition('completed', {
      ...request,
      ...(replay.ok ? { replay: replay.value } : { replayUnavailable: true }),
    });
  }

  markAmbiguous(request, error) {
    return this.#transition('ambiguous', {
      ...request,
      error: error ? String(error.message || error).slice(0, 1_000) : null,
    });
  }

  #transition(state, request) {
    const normalized = normalizeRequest(request);
    const atMs = this.now();
    const fact = {
      partition: 'action',
      targetKey: normalized.target.key,
      app: targetIdentity(normalized.target),
      runtimeEpoch: 'execution-ledger-v1',
      actionId: normalized.requestId,
      timestamps: { occurredAtMs: atMs, observedAtMs: atMs },
      payload: {
        kind: LEDGER_KIND,
        version: LEDGER_VERSION,
        state,
        command: normalized.command,
        requestId: normalized.requestId,
        fingerprint: normalized.fingerprint,
        ...(request.replay ? { replay: request.replay } : {}),
        ...(request.replayUnavailable ? { replayUnavailable: true } : {}),
        ...(request.error ? { error: request.error } : {}),
      },
    };
    const recorded = this.store.record(fact, { durability: 'sync' });
    const receipt = recorded.receipt || recorded;
    if (!receipt || receipt.ok === false || receipt.stored === false) {
      const error = new Error(`execution ledger ${state} transition was not stored`);
      error.code = 'idempotency_ledger_write_failed';
      throw error;
    }
    return receipt;
  }
}

function boundedReplay(value, maxBytes) {
  try {
    const projected = sanitizePersistentValue(value, 'replay');
    const bytes = Buffer.byteLength(JSON.stringify(projected));
    return bytes <= maxBytes
      ? { ok: true, value: projected, bytes }
      : { ok: false, bytes };
  } catch (_) {
    return { ok: false, bytes: null };
  }
}

function normalizeRequest(request) {
  if (!request || typeof request !== 'object') throw new TypeError('ledger request is required');
  if (!request.target || typeof request.target.key !== 'string' || request.target.key.length === 0) {
    throw new TypeError('ledger target.key is required');
  }
  for (const field of ['command', 'requestId', 'fingerprint']) {
    if (request[field] === undefined || request[field] === null || String(request[field]).length === 0) {
      throw new TypeError(`ledger ${field} is required`);
    }
  }
  return {
    command: String(request.command),
    requestId: String(request.requestId),
    fingerprint: String(request.fingerprint),
    target: request.target,
  };
}

function targetIdentity(target) {
  return Object.fromEntries(Object.entries(target).filter(([key]) => key !== 'key'));
}

module.exports = {
  FactStoreExecutionLedger,
  LEDGER_KIND,
  LEDGER_VERSION,
};
