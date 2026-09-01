'use strict';

const crypto = require('crypto');
const { canonicalTargetFor, canonicalizeTargetArgs } = require('./target-identity');

class RequestIdConflictError extends Error {
  constructor({ command, requestId, target, existingFingerprint, fingerprint }) {
    super(`requestId ${JSON.stringify(String(requestId))} was already used for a different command or arguments on ${target.key}`);
    this.name = 'RequestIdConflictError';
    this.code = 'request_id_conflict';
    this.command = command;
    this.requestId = String(requestId);
    this.target = target;
    this.existingFingerprint = existingFingerprint;
    this.fingerprint = fingerprint;
  }
}

class AmbiguousExecutionError extends Error {
  constructor({ command, requestId, target, state = 'ambiguous' }) {
    super(`requestId ${JSON.stringify(String(requestId))} may already have dispatched ${command} on ${target.key}; automatic replay is unsafe`);
    this.name = 'AmbiguousExecutionError';
    this.code = 'request_ambiguous';
    this.command = command;
    this.requestId = String(requestId);
    this.target = target;
    this.state = state;
  }
}

class ReplayUnavailableError extends Error {
  constructor({ command, requestId, target }) {
    super(`requestId ${JSON.stringify(String(requestId))} completed previously, but its bounded replay payload is unavailable`);
    this.name = 'ReplayUnavailableError';
    this.code = 'request_replay_unavailable';
    this.command = command;
    this.requestId = String(requestId);
    this.target = target;
  }
}

class ExecutionCore {
  constructor({ requestTtlMs = 5 * 60_000, maxRequests = 2_048, now = Date.now } = {}) {
    if (!Number.isFinite(requestTtlMs) || requestTtlMs < 0) {
      throw new TypeError('requestTtlMs must be a non-negative number');
    }
    if (!Number.isInteger(maxRequests) || maxRequests < 1) {
      throw new TypeError('maxRequests must be a positive integer');
    }
    if (typeof now !== 'function') {
      throw new TypeError('now must be a function');
    }
    this.targetTails = new Map();
    this.requests = new Map();
    this.requestTtlMs = requestTtlMs;
    this.maxRequests = maxRequests;
    this.now = now;
  }

  execute(command, args, runner, options = {}) {
    if (typeof command !== 'string' || command.length === 0) {
      throw new TypeError('command is required');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new TypeError('args must be an object');
    }
    if (typeof runner !== 'function') {
      throw new TypeError('runner must be a function');
    }

    const normalizedArgs = normalizeArgs(command, args);
    const target = targetFor(command, normalizedArgs);
    const requestKey = idempotencyKey(target.key, normalizedArgs.requestId);
    const fingerprint = operationFingerprint(command, normalizedArgs);
    const durableRequest = Boolean(options.mutation && requestKey !== null && options.ledger);
    const ledgerRequest = durableRequest ? {
      command,
      requestId: String(normalizedArgs.requestId),
      fingerprint,
      target,
    } : null;
    this.#pruneRequests();
    if (requestKey !== null && this.requests.has(requestKey)) {
      const existing = this.requests.get(requestKey);
      if (existing.fingerprint !== fingerprint) {
        return Promise.reject(new RequestIdConflictError({
          command,
          requestId: normalizedArgs.requestId,
          target,
          existingFingerprint: existing.fingerprint,
          fingerprint,
        }));
      }
      return executionView(existing);
    }

    const requestedAtMs = this.now();
    const execution = this.#enqueue(target.key, async () => {
      let prior = null;
      if (durableRequest) {
        prior = options.ledger.lookup(ledgerRequest);
        if (prior && prior.fingerprint !== fingerprint) {
          throw new RequestIdConflictError({
            command,
            requestId: normalizedArgs.requestId,
            target,
            existingFingerprint: prior.fingerprint,
            fingerprint,
          });
        }
        if (prior?.state === 'completed') {
          if (prior.replayUnavailable || !prior.replay) {
            throw new ReplayUnavailableError({ command, requestId: normalizedArgs.requestId, target });
          }
          return replayedExecution(prior.replay, prior.globalSeq);
        }
        if (prior?.state === 'dispatching' || prior?.state === 'ambiguous') {
          const completedAtMs = this.now();
          const ambiguous = new AmbiguousExecutionError({
            command,
            requestId: normalizedArgs.requestId,
            target,
            state: prior.state,
          });
          throw new CapturedExecutionError(ambiguous, buildFeedback({
            command,
            fingerprint,
            requestId: normalizedArgs.requestId,
            target,
            status: 'ambiguous',
            durable: durableRequest,
            requestedAtMs,
            startedAtMs: completedAtMs,
            completedAtMs,
          }));
        }
        if (!prior) options.ledger.prepare(ledgerRequest);
      }
      const startedAtMs = this.now();
      let dispatchMarked = false;
      try {
        if (durableRequest) {
          options.ledger.markDispatching(ledgerRequest);
          dispatchMarked = true;
        }
        const providerResult = await runner(command, normalizedArgs);
        const completedAtMs = this.now();
        const feedback = buildFeedback({
          command,
          fingerprint,
          requestId: normalizedArgs.requestId,
          target,
          status: resultStatus(providerResult),
          durable: durableRequest,
          requestedAtMs,
          startedAtMs,
          completedAtMs,
        });
        if (durableRequest) {
          try {
            options.ledger.complete(ledgerRequest, { providerResult, feedback });
          } catch (ledgerError) {
            try {
              options.ledger.markAmbiguous(ledgerRequest, ledgerError);
            } catch (_) {
              // The original completion durability failure is authoritative.
            }
            const ambiguous = new AmbiguousExecutionError({
              command,
              requestId: normalizedArgs.requestId,
              target,
              state: 'completion_not_durable',
            });
            ambiguous.cause = ledgerError;
            throw ambiguous;
          }
        }
        return { providerResult, feedback };
      } catch (error) {
        const completedAtMs = this.now();
        const notDispatched = mutationDefinitelyNotDispatched(error);
        let notDispatchedDurable = !durableRequest;
        if (durableRequest && dispatchMarked && notDispatched) {
          try {
            options.ledger.markNotDispatched(ledgerRequest, error);
            notDispatchedDurable = true;
          } catch (_) {
            // Without a durable recovery transition, a later process must
            // continue to treat the existing dispatching marker as ambiguous.
          }
        }
        const safePreDispatchFailure = notDispatched && notDispatchedDurable;
        const ambiguous = durableRequest && dispatchMarked && !safePreDispatchFailure;
        if (ambiguous && !(error instanceof AmbiguousExecutionError)) {
          try {
            options.ledger.markAmbiguous(ledgerRequest, error);
          } catch (_) {
            // Preserve the dispatch error; a prior dispatching marker is enough
            // to make a later retry fail closed.
          }
        }
        const capturedError = ambiguous && !(error instanceof AmbiguousExecutionError)
          ? Object.assign(new AmbiguousExecutionError({
            command,
            requestId: normalizedArgs.requestId,
            target,
          }), { cause: error })
          : error;
        throw new CapturedExecutionError(error, buildFeedback({
          command,
          fingerprint,
          requestId: normalizedArgs.requestId,
          target,
          status: ambiguous ? 'ambiguous' : 'failed',
          ...(safePreDispatchFailure ? {
            dispatchStatus: 'not_dispatched',
            mutationDispatched: false,
          } : {}),
          durable: durableRequest,
          requestedAtMs,
          startedAtMs,
          completedAtMs,
        }), capturedError);
      }
    });

    const request = {
      execution,
      fingerprint,
      views: new Map(),
      settled: false,
      expiresAtMs: Number.POSITIVE_INFINITY,
    };

    if (requestKey !== null) {
      this.requests.set(requestKey, request);
      const markSettled = () => {
        request.settled = true;
        request.expiresAtMs = this.now() + this.requestTtlMs;
        this.#pruneRequests();
      };
      const markRejected = (error) => {
        markSettled();
        if (
          error instanceof CapturedExecutionError
          && error.feedback?.dispatch?.status === 'not_dispatched'
          && this.requests.get(requestKey) === request
        ) {
          this.requests.delete(requestKey);
        }
      };
      execution.then(markSettled, markRejected);
    }
    return executionView(request);
  }

  deriveStepRequestId(rootRequestId, stepId) {
    return deriveBatchStepRequestId(rootRequestId, stepId);
  }

  stepVerdict(parsed, { verification = 'effect' } = {}) {
    return executionVerdict(parsed, verification);
  }

  #pruneRequests() {
    const now = this.now();
    for (const [key, request] of this.requests) {
      if (request.settled && request.expiresAtMs < now) {
        this.requests.delete(key);
      }
    }
    if (this.requests.size <= this.maxRequests) return;
    for (const [key, request] of this.requests) {
      if (!request.settled) continue;
      this.requests.delete(key);
      if (this.requests.size <= this.maxRequests) return;
    }
  }

  #enqueue(targetKeyValue, action) {
    const previous = this.targetTails.get(targetKeyValue) || Promise.resolve();
    const execution = previous.catch(() => undefined).then(action);
    this.targetTails.set(targetKeyValue, execution);
    const clearTail = () => {
      if (this.targetTails.get(targetKeyValue) === execution) {
        this.targetTails.delete(targetKeyValue);
      }
    };
    execution.then(clearTail, clearTail);
    return execution;
  }
}

class CapturedExecutionError extends Error {
  constructor(error, feedback, exposedError = error) {
    super(error?.message || String(error));
    this.error = exposedError;
    this.feedback = feedback;
  }
}

function replayedExecution(replay, ledgerSequence) {
  const feedback = {
    ...(replay.feedback || {}),
    idempotency: {
      replayed: true,
      durable: true,
      ledgerSequence,
    },
  };
  return { providerResult: replay.providerResult, feedback };
}

function executionView(request) {
  const key = 'feedback';
  if (request.views.has(key)) return request.views.get(key);
  const view = request.execution.then(
    ({ providerResult, feedback }) => appendFeedback(providerResult, feedback),
    (captured) => {
      if (!(captured instanceof CapturedExecutionError)) throw captured;
      captured.error._feedback = captured.feedback;
      throw captured.error;
    },
  );
  request.views.set(key, view);
  return view;
}

function normalizeArgs(command, args) {
  const normalized = canonicalizeTargetArgs(command, args);
  if (normalized.targetText === undefined && Object.prototype.hasOwnProperty.call(args, 'text')) {
    normalized.targetText = args.text;
  }
  if (normalized.tapX === undefined && Object.prototype.hasOwnProperty.call(args, 'x')) {
    normalized.tapX = args.x;
  }
  if (normalized.tapY === undefined && Object.prototype.hasOwnProperty.call(args, 'y')) {
    normalized.tapY = args.y;
  }
  return normalized;
}

function targetFor(command, args) {
  return canonicalTargetFor(command, args);
}

function idempotencyKey(targetKeyValue, requestId) {
  if (requestId === undefined || requestId === null) return null;
  return JSON.stringify([targetKeyValue, String(requestId)]);
}

function deriveBatchStepRequestId(rootRequestId, stepId) {
  if (rootRequestId === undefined || rootRequestId === null) return undefined;
  const encodedStepId = Buffer.from(String(stepId), 'utf8').toString('base64url');
  return `${String(rootRequestId)}/step/${encodedStepId}`;
}

function operationFingerprint(command, args) {
  const dispatchArgs = { ...args };
  delete dispatchArgs.requestId;
  delete dispatchArgs.rootOperationId;
  delete dispatchArgs.rootActionId;
  delete dispatchArgs.stepActionId;
  delete dispatchArgs.planRevision;
  delete dispatchArgs.runtimeActionId;
  delete dispatchArgs.executionSignal;
  delete dispatchArgs.feedback;
  delete dispatchArgs.feedbackScreenshot;
  delete dispatchArgs.verification;
  delete dispatchArgs.observer;
  delete dispatchArgs.observerChannels;
  const canonical = stableSerialize({ command, args: dispatchArgs });
  return `sha256:${crypto.createHash('sha256').update(canonical).digest('hex')}`;
}

function stableSerialize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
    if (typeof value === 'number' && !Number.isFinite(value)) return JSON.stringify(String(value));
    return JSON.stringify(value);
  }
  if (Buffer.isBuffer(value)) {
    return JSON.stringify({ type: 'Buffer', base64: value.toString('base64') });
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, child]) => child !== undefined && typeof child !== 'function' && typeof child !== 'symbol')
    .sort(([left], [right]) => (left < right ? -1 : (left > right ? 1 : 0)));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableSerialize(child)}`).join(',')}}`;
}

function executionVerdict(parsed, verification) {
  const payload = parsed?.payload;
  const feedbackStatus = String(payload?._feedback?.status || '').toLowerCase();
  const explicitDispatchStatus = String(
    payload?._feedback?.dispatch?.status
      || payload?.dispatch
      || '',
  ).toLowerCase();
  const notDispatched = payload?.mutationDispatched === false
    || payload?._feedback?.dispatch?.mutationDispatched === false
    || explicitDispatchStatus === 'not_dispatched';
  const dispatchAmbiguous = feedbackStatus === 'ambiguous'
    || String(payload?.error || '').toLowerCase() === 'request_ambiguous';
  const dispatchFailed = !dispatchAmbiguous && !notDispatched && (
    Boolean(parsed?.isError) || payload?.ok === false
  );
  const dispatch = {
    status: dispatchAmbiguous
      ? 'ambiguous'
      : (notDispatched ? 'not_dispatched' : (dispatchFailed ? 'failed' : 'completed')),
    transport: payload?.transport || payload?._feedback?.dispatch?.transport || null,
  };
  const effect = {
    status: dispatchAmbiguous
      ? 'ambiguous'
      : ((dispatchFailed || notDispatched) ? 'failed' : (feedbackStatus || 'not_evaluated')),
  };
  const goalStatus = String(payload?._feedback?.goal?.status || 'not_evaluated').toLowerCase();
  const goal = { status: goalStatus };
  const layers = { dispatch, effect, goal };
  const mode = String(verification || 'effect').toLowerCase() === 'dispatch'
    ? 'dispatch'
    : 'effect';

  if (dispatchAmbiguous) {
    return { status: 'ambiguous', passed: false, mode, layers };
  }
  if (notDispatched) {
    return { status: 'failed', passed: false, mode, layers };
  }
  if (dispatchFailed) {
    return { status: 'failed', passed: false, mode, layers };
  }
  if (mode !== 'dispatch' && (effect.status === 'inconclusive' || goal.status === 'inconclusive')) {
    return { status: 'inconclusive', passed: false, mode, layers };
  }
  if (mode !== 'dispatch' && (effect.status === 'ambiguous' || goal.status === 'ambiguous')) {
    return { status: 'ambiguous', passed: false, mode, layers };
  }
  if (mode !== 'dispatch' && (effect.status === 'failed' || goal.status === 'failed')) {
    return { status: 'failed', passed: false, mode, layers };
  }
  if (
    mode !== 'dispatch'
    && effect.status !== 'effect_observed'
    && effect.status !== 'verified'
  ) {
    return { status: 'inconclusive', passed: false, mode, layers };
  }
  return { status: 'passed', passed: true, mode, layers };
}

function resultStatus(result) {
  if (result && typeof result === 'object' && result.ok === false) return 'failed';
  if (result && typeof result === 'object' && result.verified === true) return 'verified';
  if (result === undefined || result === null) return 'inconclusive';
  if (result && typeof result === 'object' && result.inconclusive === true) return 'inconclusive';
  return 'completed';
}

function buildFeedback({
  command,
  fingerprint,
  requestId,
  target,
  status,
  dispatchStatus = null,
  mutationDispatched = null,
  durable = false,
  requestedAtMs,
  startedAtMs,
  completedAtMs,
}) {
  return {
    status,
    target,
    dispatch: {
      command,
      idempotencyFingerprint: fingerprint,
      requestId: requestId === undefined ? null : requestId,
      serializedByTarget: true,
      durable: Boolean(durable),
      ...(dispatchStatus ? { status: dispatchStatus } : {}),
      ...(mutationDispatched === null ? {} : { mutationDispatched }),
    },
    timings: {
      requestedAtMs,
      startedAtMs,
      completedAtMs,
      queueWaitMs: startedAtMs - requestedAtMs,
      durationMs: completedAtMs - startedAtMs,
    },
    evidence: [],
  };
}

function mutationDefinitelyNotDispatched(error) {
  return error?.mutationDispatched === false
    || String(error?.dispatch || '').toLowerCase() === 'not_dispatched';
}

function appendFeedback(providerResult, feedback) {
  if (Buffer.isBuffer(providerResult)) {
    return {
      ok: true,
      encoding: 'base64',
      byteLength: providerResult.length,
      data: providerResult.toString('base64'),
      _feedback: feedback,
    };
  }
  if (Array.isArray(providerResult)) {
    return { ok: true, items: providerResult, _feedback: feedback };
  }
  if (providerResult && typeof providerResult === 'object') {
    return { ...providerResult, _feedback: feedback };
  }
  return {
    ok: providerResult !== undefined,
    value: providerResult ?? null,
    _feedback: feedback,
  };
}

module.exports = {
  AmbiguousExecutionError,
  ExecutionCore,
  ReplayUnavailableError,
  RequestIdConflictError,
  operationFingerprint,
  targetFor,
};
