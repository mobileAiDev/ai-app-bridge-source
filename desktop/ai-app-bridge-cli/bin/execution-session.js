'use strict';

const crypto = require('node:crypto');

const TERMINAL_STATES = new Set([
  'completed',
  'failed',
  'inconclusive',
  'cancelled',
  'ambiguous',
  'interrupted',
]);
const DEFAULT_DECISION_HARD_TIMEOUT_MS = 30 * 60_000;
const MAX_DECISION_HARD_TIMEOUT_MS = 24 * 60 * 60_000;

class ExecutionSessionError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'ExecutionSessionError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * In-process control plane for long-running Intent and Script executions.
 *
 * Providers receive only three capabilities: emit progress, request a bounded
 * decision, and observe cancellation. Persistence and MCP transport remain
 * outside the provider so Android/iOS/Web adapters do not grow a second
 * orchestration protocol.
 */
class ExecutionSessionManager {
  constructor({
    now = Date.now,
    timers = globalThis,
    retentionMs = 5 * 60_000,
    maxSessions = 128,
    maxEvents = 512,
    defaultDecisionHardTimeoutMs = DEFAULT_DECISION_HARD_TIMEOUT_MS,
    checkpointStore = null,
    createResumeToken = defaultResumeToken,
  } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
      throw new TypeError('timers must provide setTimeout and clearTimeout');
    }
    this.now = now;
    this.timers = timers;
    this.retentionMs = boundedInteger(retentionMs, 1, 24 * 60 * 60_000, 'retentionMs');
    this.maxSessions = boundedInteger(maxSessions, 1, 4_096, 'maxSessions');
    this.maxEvents = boundedInteger(maxEvents, 16, 10_000, 'maxEvents');
    this.defaultDecisionHardTimeoutMs = boundedInteger(
      defaultDecisionHardTimeoutMs,
      1,
      MAX_DECISION_HARD_TIMEOUT_MS,
      'defaultDecisionHardTimeoutMs',
    );
    if (checkpointStore !== null && (
      typeof checkpointStore.loadAll !== 'function'
      || typeof checkpointStore.save !== 'function'
      || typeof checkpointStore.remove !== 'function'
    )) {
      throw new TypeError('checkpointStore must provide loadAll, save, and remove');
    }
    if (typeof createResumeToken !== 'function') throw new TypeError('createResumeToken must be a function');
    this.checkpointStore = checkpointStore;
    this.createResumeToken = createResumeToken;
    this.sessions = new Map();
    this.restoreCheckpoints();
  }

  start({ operationId, kind = 'intent', name, command, target = null, metadata = {}, onEvent, run }) {
    const id = requiredId(operationId, 'operationId');
    if (typeof run !== 'function') throw new TypeError('run is required');
    this.prune();
    if (this.sessions.has(id)) {
      throw new ExecutionSessionError('operation_id_conflict', { operationId: id });
    }
    if (this.sessions.size >= this.maxSessions) {
      this.prune({ forceTerminal: true });
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new ExecutionSessionError('too_many_active_operations', { maxSessions: this.maxSessions });
    }

    const createdAtMs = this.now();
    const session = {
      operationId: id,
      kind: String(kind || 'intent'),
      name: String(name || command || 'execution'),
      command: command ? String(command) : null,
      target: cloneJson(target),
      metadata: cloneJson(metadata) || {},
      state: 'running',
      createdAtMs,
      updatedAtMs: createdAtMs,
      completedAtMs: null,
      nextSequence: 1,
      events: [],
      droppedEvents: 0,
      pendingDecision: null,
      pauseRequest: null,
      pauseWaiter: null,
      waiters: new Set(),
      controller: new AbortController(),
      onEvent: typeof onEvent === 'function' ? onEvent : null,
      persistenceError: null,
      result: null,
      error: null,
      executionCursor: null,
      recovery: null,
      recovered: false,
      promise: null,
    };
    this.sessions.set(id, session);
    this.publish(id, {
      type: 'execution.started',
      phase: 'started',
      state: 'running',
      kind: session.kind,
      name: session.name,
    });
    this.persistSession(session, { durability: 'sync' });

    const context = Object.freeze({
      operationId: id,
      signal: session.controller.signal,
      emit: (event) => this.publish(id, event),
      requestDecision: (request, options) => this.requestDecision(id, request, options),
      checkpoint: (checkpoint) => this.updateCheckpoint(id, checkpoint),
      safePoint: (details) => this.safePoint(id, details),
    });
    session.promise = Promise.resolve()
      .then(() => run(context))
      .then(
        (outcome) => this.finish(id, outcome),
        (error) => this.fail(id, error),
      );
    // A background execution is intentionally detached from its initiating MCP
    // call. Keep the rejection observed even when no caller awaits completion.
    session.promise.catch(() => {});
    return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
  }

  publish(operationId, event = {}) {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) return null;
    const nowMs = this.now();
    const normalized = {
      sequence: session.nextSequence,
      timestampMs: nowMs,
      type: String(event.type || 'execution.progress'),
      phase: String(event.phase || 'running'),
      state: String(event.state || session.state || 'running'),
      ...cloneJson(event),
    };
    normalized.sequence = session.nextSequence;
    normalized.timestampMs = nowMs;
    session.nextSequence += 1;
    session.updatedAtMs = nowMs;
    session.events.push(normalized);
    while (session.events.length > this.maxEvents) {
      session.events.shift();
      session.droppedEvents += 1;
    }
    this.persistSession(session, { durability: 'memory' });
    if (session.onEvent) {
      try {
        const pending = session.onEvent(cloneJson(normalized));
        pending?.catch?.((error) => {
          session.persistenceError = firstErrorLine(error);
        });
      } catch (error) {
        session.persistenceError = firstErrorLine(error);
      }
    }
    this.wakeWaiters(session);
    return cloneJson(normalized);
  }

  async requestDecision(operationId, request = {}, options = {}) {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) {
      return { decision: 'cancel', reason: 'operation_terminal' };
    }
    if (session.pendingDecision) {
      throw new ExecutionSessionError('decision_already_pending', {
        operationId: session.operationId,
        decisionId: session.pendingDecision.public.decisionId,
      });
    }
    // timeoutMs is the expected response SLA. Missing that SLA is observable,
    // but it must not destroy a durable, still-actionable decision point.
    // hardTimeoutMs is the separate finite resource/safety boundary.
    const timeoutMs = boundedInteger(options.timeoutMs ?? request.timeoutMs ?? 60_000, 1, 5 * 60_000, 'decisionTimeoutMs');
    const hardTimeoutMs = boundedInteger(
      options.hardTimeoutMs ?? request.hardTimeoutMs ?? this.defaultDecisionHardTimeoutMs,
      timeoutMs,
      MAX_DECISION_HARD_TIMEOUT_MS,
      'decisionHardTimeoutMs',
    );
    const requestedAtMs = this.now();
    const decisionId = `${session.operationId}/decision/${session.nextSequence}`;
    const publicRequest = {
      decisionId,
      reason: String(request.reason || 'agent_decision_required'),
      choices: normalizeChoices(request.choices),
      ...(request.evidence ? { evidence: cloneJson(request.evidence) } : {}),
      ...(request.facts ? { facts: cloneJson(request.facts) } : {}),
      requestedAtMs,
      timeoutMs,
      hardTimeoutMs,
      hardDeadlineAtMs: requestedAtMs + hardTimeoutMs,
    };
    session.state = 'waiting_for_decision';
    session.executionCursor = sanitizeExecutionCursor({
      ...(session.executionCursor || {}),
      phase: 'waiting_for_decision',
      mutationInFlight: false,
      resumable: true,
    });
    this.publish(operationId, {
      type: 'decision.required',
      phase: 'waiting_for_decision',
      state: 'waiting_for_decision',
      decision: publicRequest,
    });

    return new Promise((resolve) => {
      const settle = (decision) => {
        if (!session.pendingDecision || session.pendingDecision.public.decisionId !== decisionId) return;
        if (session.pendingDecision.responseTimer !== null) {
          this.timers.clearTimeout(session.pendingDecision.responseTimer);
        }
        if (session.pendingDecision.hardTimer !== null) {
          this.timers.clearTimeout(session.pendingDecision.hardTimer);
        }
        session.controller.signal.removeEventListener('abort', session.pendingDecision.abortListener);
        session.pendingDecision = null;
        session.executionCursor = sanitizeExecutionCursor({
          ...(session.executionCursor || {}),
          phase: 'decision_resolved',
          mutationInFlight: true,
          resumable: false,
        });
        if (!TERMINAL_STATES.has(session.state)) {
          session.state = decision.decision === 'cancel' ? 'cancelling' : 'running';
        }
        this.publish(operationId, {
          type: 'decision.resolved',
          phase: decision.decision === 'cancel' ? 'cancelling' : 'resumed',
          state: decision.decision === 'cancel' ? 'cancelling' : 'running',
          decision: publicDecision(decision),
        });
        this.persistSession(session, { durability: 'sync' });
        if (decision.decision === 'cancel' && !session.controller.signal.aborted) {
          session.controller.abort(decision.reason || 'agent_cancelled');
        }
        resolve(decision);
      };
      const responseTimer = this.timers.setTimeout(() => {
        const pending = session.pendingDecision;
        if (!pending || pending.public.decisionId !== decisionId) return;
        pending.responseTimer = null;
        pending.public.responseOverdueAtMs = this.now();
        this.publish(operationId, {
          type: 'decision.response_overdue',
          phase: 'waiting_for_decision',
          state: 'waiting_for_decision',
          decisionId,
          timeoutMs,
          hardDeadlineAtMs: pending.public.hardDeadlineAtMs,
        });
        this.persistSession(session, { durability: 'sync' });
      }, timeoutMs);
      const hardTimer = this.timers.setTimeout(() => {
        settle({ decision: 'timeout', decisionId, reason: 'decision_hard_timeout' });
      }, hardTimeoutMs);
      const abortListener = () => {
        settle({ decision: 'cancel', decisionId, reason: 'operation_cancelled' });
      };
      session.pendingDecision = {
        public: publicRequest,
        settle,
        responseTimer,
        hardTimer,
        abortListener,
      };
      session.controller.signal.addEventListener('abort', abortListener, { once: true });
      this.persistSession(session, { durability: 'sync' });
    });
  }

  updateCheckpoint(operationId, checkpoint = {}) {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) return null;
    session.executionCursor = sanitizeExecutionCursor(checkpoint);
    session.updatedAtMs = this.now();
    this.persistSession(session, {
      durability: 'sync',
      // A provider may mutate the target only after this marker is durable.
      // If the configured store cannot establish that barrier, fail closed so
      // a restart can never mistake an attempted mutation for a safe cursor.
      required: session.executionCursor?.mutationInFlight === true,
    });
    return cloneJson(session.executionCursor);
  }

  decide(operationId, input = {}) {
    const session = this.requireSession(operationId);
    const pending = session.pendingDecision;
    if (!pending) {
      return { ok: false, error: 'decision_not_pending', operationId: session.operationId, state: session.state };
    }
    if (!input.decisionId) {
      return {
        ok: false,
        error: 'decision_id_required',
        operationId: session.operationId,
        expectedDecisionId: pending.public.decisionId,
      };
    }
    if (String(input.decisionId) !== pending.public.decisionId) {
      return {
        ok: false,
        error: 'decision_id_mismatch',
        operationId: session.operationId,
        expectedDecisionId: pending.public.decisionId,
      };
    }
    const decision = normalizeDecision(input, pending.public.choices);
    pending.settle({ ...decision, decisionId: pending.public.decisionId });
    return {
      ok: true,
      accepted: true,
      operationId: session.operationId,
      decisionId: pending.public.decisionId,
      decision: publicDecision(decision),
    };
  }

  cancel(operationId, reason = 'agent_cancelled') {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) {
      return { ok: true, operationId: session.operationId, state: session.state, alreadyTerminal: true };
    }
    session.state = 'cancelling';
    this.publish(operationId, {
      type: 'execution.cancel_requested',
      phase: 'cancelling',
      state: 'cancelling',
      reason: String(reason || 'agent_cancelled'),
    });
    this.persistSession(session, { durability: 'sync' });
    session.pauseRequest = null;
    session.controller.abort(String(reason || 'agent_cancelled'));
    this.releasePause(session);
    return { ok: true, operationId: session.operationId, state: session.state };
  }

  pause(operationId, reason = 'agent_intervention_requested') {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) {
      return { ok: false, error: 'operation_terminal', operationId: session.operationId, state: session.state };
    }
    if (session.pendingDecision) {
      return {
        ok: true,
        operationId: session.operationId,
        state: session.state,
        alreadyAtDecisionPoint: true,
        decisionId: session.pendingDecision.public.decisionId,
      };
    }
    if (session.pauseRequest) {
      return { ok: true, operationId: session.operationId, state: session.state, alreadyRequested: true };
    }
    session.pauseRequest = {
      reason: String(reason || 'agent_intervention_requested'),
      requestedAtMs: this.now(),
    };
    session.state = 'pausing';
    this.publish(operationId, {
      type: 'execution.pause_requested',
      phase: 'pausing',
      state: 'pausing',
      reason: session.pauseRequest.reason,
    });
    this.persistSession(session, { durability: 'sync' });
    return { ok: true, operationId: session.operationId, state: session.state };
  }

  resumePaused(operationId) {
    const session = this.requireSession(operationId);
    if (!session.pauseRequest && session.state !== 'paused' && session.state !== 'pausing') {
      return { ok: false, error: 'operation_not_paused', operationId: session.operationId, state: session.state };
    }
    const priorState = session.state;
    session.pauseRequest = null;
    session.state = 'running';
    this.publish(operationId, {
      type: priorState === 'paused' ? 'execution.resumed' : 'execution.pause_withdrawn',
      phase: 'running',
      state: 'running',
    });
    this.persistSession(session, { durability: 'sync' });
    this.releasePause(session);
    return { ok: true, operationId: session.operationId, state: session.state };
  }

  async safePoint(operationId, details = {}) {
    const session = this.requireSession(operationId);
    if (
      !session.pauseRequest
      || TERMINAL_STATES.has(session.state)
      || session.controller.signal.aborted
    ) return null;
    const wait = new Promise((resolve) => {
      session.pauseWaiter = { resolve };
    });
    session.state = 'paused';
    session.executionCursor = sanitizeExecutionCursor({
      ...(session.executionCursor || {}),
      phase: 'paused',
      mutationInFlight: false,
      resumable: true,
    });
    const pausedAtMs = this.now();
    this.publish(operationId, {
      type: 'execution.paused',
      phase: 'paused',
      state: 'paused',
      reason: session.pauseRequest.reason,
      safePoint: publicSafePoint(details),
    });
    try {
      this.persistSession(session, { durability: 'sync', required: true });
    } catch (error) {
      session.pauseRequest = null;
      this.releasePause(session);
      throw error;
    }
    await wait;
    return {
      resumed: !session.controller.signal.aborted,
      pausedDurationMs: Math.max(0, this.now() - pausedAtMs),
    };
  }

  async status(operationId, options = {}) {
    const session = this.requireSession(operationId);
    const afterSequence = nonNegativeInteger(options.afterSequence ?? 0, 'afterSequence');
    const limit = boundedInteger(options.limit ?? Math.min(100, this.maxEvents), 1, this.maxEvents, 'limit');
    const waitMs = boundedInteger(options.waitMs ?? 0, 0, 30_000, 'waitMs');
    if (
      waitMs > 0
      && !TERMINAL_STATES.has(session.state)
      && !session.events.some((event) => event.sequence > afterSequence)
    ) {
      await this.waitForUpdate(session, waitMs);
    }
    return this.snapshot(session, { afterSequence, limit });
  }

  resume(operationId, { resumeToken, onEvent, metadata, run } = {}) {
    const session = this.requireSession(operationId);
    if (session.state !== 'interrupted' || session.recovery?.canResume !== true) {
      throw new ExecutionSessionError('operation_not_resumable', {
        operationId: session.operationId,
        state: session.state,
      });
    }
    if (typeof run !== 'function') throw new TypeError('run is required');
    if (onEvent !== undefined && onEvent !== null && typeof onEvent !== 'function') {
      throw new TypeError('onEvent must be a function');
    }
    if (!resumeTokensEqual(resumeToken, session.recovery.resumeToken)) {
      throw new ExecutionSessionError('resume_token_mismatch', { operationId: session.operationId });
    }

    const recovery = publicRecovery(session.recovery, { includeToken: false });
    session.state = 'running';
    session.completedAtMs = null;
    session.result = null;
    session.error = null;
    session.pendingDecision = null;
    session.controller = new AbortController();
    session.onEvent = typeof onEvent === 'function' ? onEvent : session.onEvent;
    session.metadata = {
      ...sanitizeMetadata(session.metadata),
      ...sanitizeMetadata(metadata),
    };
    session.executionCursor = sanitizeExecutionCursor({
      ...(session.executionCursor || {}),
      phase: 'manual_resume_started',
      mutationInFlight: true,
      resumable: false,
    });
    session.recovery = null;
    this.publish(session.operationId, {
      type: 'execution.resume_authorized',
      phase: 'resumed',
      state: 'running',
      priorState: recovery.previousState,
      resumeAttempt: recovery.resumeAttempt,
    });
    try {
      this.persistSession(session, { durability: 'sync', required: true });
    } catch (error) {
      this.fail(session.operationId, error);
      throw error;
    }

    const context = Object.freeze({
      operationId: session.operationId,
      signal: session.controller.signal,
      emit: (event) => this.publish(session.operationId, event),
      requestDecision: (request, options) => this.requestDecision(session.operationId, request, options),
      checkpoint: (checkpoint) => this.updateCheckpoint(session.operationId, checkpoint),
      safePoint: (details) => this.safePoint(session.operationId, details),
      recovery,
    });
    session.promise = Promise.resolve()
      .then(() => run(context))
      .then(
        (outcome) => this.finish(session.operationId, outcome),
        (error) => this.fail(session.operationId, error),
      );
    session.promise.catch(() => {});
    return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
  }

  finish(operationId, outcome) {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
    const requestedTerminalState = normalizeTerminalState(outcome?.state || outcome?.status || 'completed');
    // Cancellation is definitive only before dispatch or when the provider
    // reports no safer outcome. Once a dispatched action is known to be
    // ambiguous, preserve that stronger safety verdict instead of falsely
    // claiming that cancellation prevented the mutation.
    const terminalState = session.controller.signal.aborted && requestedTerminalState !== 'ambiguous'
      ? 'cancelled'
      : requestedTerminalState;
    session.state = terminalState;
    session.result = cloneJson(outcome?.result ?? outcome ?? null);
    session.completedAtMs = this.now();
    session.pauseRequest = null;
    this.releasePause(session);
    this.publishTerminal(session, {
      type: 'execution.completed',
      phase: 'completed',
      state: terminalState,
      result: session.result,
    });
    return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
  }

  fail(operationId, error) {
    const session = this.requireSession(operationId);
    if (TERMINAL_STATES.has(session.state)) return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
    const cancelled = session.controller.signal.aborted;
    session.state = cancelled ? 'cancelled' : 'failed';
    session.error = firstErrorLine(error);
    session.completedAtMs = this.now();
    session.pauseRequest = null;
    this.releasePause(session);
    this.publishTerminal(session, {
      type: cancelled ? 'execution.cancelled' : 'execution.failed',
      phase: cancelled ? 'cancelled' : 'failed',
      state: session.state,
      error: session.error,
    });
    return this.snapshot(session, { afterSequence: 0, limit: this.maxEvents });
  }

  snapshot(session, { afterSequence, limit }) {
    const firstSequence = session.events[0]?.sequence ?? session.nextSequence;
    const matching = session.events.filter((event) => event.sequence > afterSequence);
    const events = matching.slice(0, limit).map(cloneJson);
    return {
      ok: true,
      operationId: session.operationId,
      kind: session.kind,
      name: session.name,
      command: session.command,
      executionMode: String(session.metadata?.executionMode || 'managed'),
      planRevision: Number(session.metadata?.planRevision || 1),
      state: session.state,
      terminal: TERMINAL_STATES.has(session.state),
      createdAtMs: session.createdAtMs,
      updatedAtMs: session.updatedAtMs,
      completedAtMs: session.completedAtMs,
      nextSequence: session.nextSequence,
      events,
      hasMore: matching.length > events.length,
      gap: afterSequence < firstSequence - 1,
      droppedEvents: session.droppedEvents,
      pendingDecision: session.pendingDecision ? cloneJson(session.pendingDecision.public) : null,
      pause: session.pauseRequest ? {
        requestedAtMs: session.pauseRequest.requestedAtMs,
        reason: session.pauseRequest.reason,
        reachedSafePoint: session.state === 'paused',
      } : null,
      persistenceError: session.persistenceError,
      recovered: session.recovered === true,
      executionCursor: cloneJson(session.executionCursor),
      ...(session.recovery ? { recovery: publicRecovery(session.recovery) } : {}),
      ...(session.target ? { target: cloneJson(session.target) } : {}),
      ...(TERMINAL_STATES.has(session.state) ? { result: cloneJson(session.result), error: session.error } : {}),
    };
  }

  requireSession(operationId) {
    const id = requiredId(operationId, 'operationId');
    const session = this.sessions.get(id);
    if (!session) throw new ExecutionSessionError('operation_not_found', { operationId: id });
    return session;
  }

  waitForUpdate(session, waitMs) {
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = this.timers.setTimeout(() => {
        session.waiters.delete(waiter);
        resolve();
      }, waitMs);
      session.waiters.add(waiter);
    });
  }

  wakeWaiters(session) {
    for (const waiter of session.waiters) {
      this.timers.clearTimeout(waiter.timer);
      waiter.resolve();
    }
    session.waiters.clear();
  }

  releasePause(session) {
    if (!session.pauseWaiter) return;
    const waiter = session.pauseWaiter;
    session.pauseWaiter = null;
    waiter.resolve();
  }

  publishTerminal(session, event) {
    // publish() deliberately rejects writes to terminal sessions. Append the
    // one authoritative terminal event after the state transition here.
    session.executionCursor = sanitizeExecutionCursor({
      phase: event?.state || session.state || 'completed',
      mutationInFlight: false,
      resumable: false,
    });
    const nowMs = this.now();
    const normalized = {
      sequence: session.nextSequence,
      timestampMs: nowMs,
      ...cloneJson(event),
    };
    session.nextSequence += 1;
    session.updatedAtMs = nowMs;
    session.events.push(normalized);
    while (session.events.length > this.maxEvents) {
      session.events.shift();
      session.droppedEvents += 1;
    }
    if (session.onEvent) {
      try {
        const pending = session.onEvent(cloneJson(normalized));
        pending?.catch?.((error) => {
          session.persistenceError = firstErrorLine(error);
        });
      } catch (error) {
        session.persistenceError = firstErrorLine(error);
      }
    }
    this.persistSession(session, { durability: 'sync' });
    this.wakeWaiters(session);
  }

  prune({ forceTerminal = false } = {}) {
    const nowMs = this.now();
    for (const [id, session] of this.sessions) {
      if (TERMINAL_STATES.has(session.state) && session.completedAtMs !== null && nowMs - session.completedAtMs > this.retentionMs) {
        this.sessions.delete(id);
        this.removeCheckpoint(id);
      }
    }
    if (!forceTerminal || this.sessions.size < this.maxSessions) return;
    const terminal = [...this.sessions.values()]
      .filter((session) => TERMINAL_STATES.has(session.state))
      .sort((left, right) => left.updatedAtMs - right.updatedAtMs);
    for (const session of terminal) {
      this.sessions.delete(session.operationId);
      this.removeCheckpoint(session.operationId);
      if (this.sessions.size < this.maxSessions) break;
    }
  }

  close(reason = 'execution_manager_closed') {
    for (const session of this.sessions.values()) {
      if (!TERMINAL_STATES.has(session.state)) {
        this.cancel(session.operationId, reason);
      }
      this.wakeWaiters(session);
    }
  }

  persistSession(session, { durability = 'memory', required = false } = {}) {
    if (!this.checkpointStore) return;
    try {
      this.checkpointStore.save(
        checkpointForSession(session, this.maxEvents, this.now()),
        { durability: durability === 'sync' ? 'sync' : 'memory' },
      );
    } catch (error) {
      session.persistenceError = `checkpoint: ${firstErrorLine(error)}`;
      if (required) {
        throw new ExecutionSessionError('execution_checkpoint_required', {
          operationId: session.operationId,
          checkpointPhase: session.executionCursor?.phase || session.state,
        });
      }
    }
  }

  removeCheckpoint(operationId) {
    if (!this.checkpointStore) return;
    try {
      this.checkpointStore.remove(operationId);
    } catch (_) {
      // Pruning an in-memory status must not affect execution or FactStore data.
    }
  }

  restoreCheckpoints() {
    if (!this.checkpointStore) return;
    let checkpoints;
    try {
      checkpoints = this.checkpointStore.loadAll();
    } catch (_) {
      return;
    }
    if (!Array.isArray(checkpoints)) return;
    const newest = checkpoints
      .filter((checkpoint) => checkpoint && typeof checkpoint === 'object')
      .sort((left, right) => Number(right.updatedAtMs || 0) - Number(left.updatedAtMs || 0))
      .slice(0, this.maxSessions);
    for (const checkpoint of newest) {
      try {
        this.restoreCheckpoint(checkpoint);
      } catch (_) {
        // A malformed operation cannot prevent independent recoveries.
      }
    }
  }

  restoreCheckpoint(checkpoint) {
    const operationId = requiredId(checkpoint.operationId, 'operationId');
    if (this.sessions.has(operationId)) return;
    const restoredAtMs = this.now();
    const previousState = String(checkpoint.state || 'running');
    const wasTerminal = TERMINAL_STATES.has(previousState);
    const cursor = wasTerminal
      ? sanitizeExecutionCursor({
        phase: previousState,
        mutationInFlight: false,
        resumable: false,
      })
      : sanitizeExecutionCursor(checkpoint.executionCursor);
    const pendingDecision = sanitizePendingDecision(checkpoint.pendingDecision);
    const decisionHardDeadlineExceeded = !wasTerminal
      && previousState === 'waiting_for_decision'
      && pendingDecision?.hardDeadlineAtMs !== undefined
      && restoredAtMs >= pendingDecision.hardDeadlineAtMs;
    const safeResume = !wasTerminal && (
      previousState === 'waiting_for_decision'
      || (cursor?.resumable === true && cursor?.mutationInFlight === false)
    ) && !decisionHardDeadlineExceeded;
    const state = wasTerminal
      ? previousState
      : (decisionHardDeadlineExceeded ? 'inconclusive' : (safeResume ? 'interrupted' : 'ambiguous'));
    const recovery = wasTerminal
      ? sanitizeRecovery(checkpoint.recovery)
      : {
        previousState,
        interruptedAtMs: restoredAtMs,
        reason: decisionHardDeadlineExceeded
          ? 'decision_hard_timeout'
          : (safeResume ? 'execution_process_restarted' : 'mutation_outcome_unknown_after_restart'),
        autoReplayAllowed: false,
        canResume: safeResume,
        resumeToken: safeResume ? requiredId(this.createResumeToken(), 'resumeToken') : null,
        resumeAttempt: positiveInteger(checkpoint.recovery?.resumeAttempt ?? 1, 'resumeAttempt'),
        cursor,
        pendingDecision,
      };
    if (state === 'interrupted' && recovery?.canResume === true) {
      recovery.resumeToken = requiredId(this.createResumeToken(), 'resumeToken');
    }
    const events = Array.isArray(checkpoint.events)
      ? checkpoint.events.slice(-this.maxEvents).map((event) => sanitizeCheckpointEvent(event)).filter(Boolean)
      : [];
    const nextSequence = Math.max(
      positiveInteger(checkpoint.nextSequence ?? 1, 'nextSequence'),
      (events.at(-1)?.sequence || 0) + 1,
    );
    const session = {
      operationId,
      kind: safeToken(checkpoint.kind, 'execution'),
      name: safeToken(checkpoint.name, 'execution'),
      command: checkpoint.command ? safeToken(checkpoint.command, 'execution') : null,
      target: sanitizeTarget(checkpoint.target),
      metadata: sanitizeMetadata(checkpoint.metadata),
      state,
      createdAtMs: finiteTimestamp(checkpoint.createdAtMs, restoredAtMs),
      updatedAtMs: finiteTimestamp(checkpoint.updatedAtMs, restoredAtMs),
      completedAtMs: wasTerminal
        ? finiteTimestamp(checkpoint.completedAtMs, restoredAtMs)
        : restoredAtMs,
      nextSequence,
      events,
      droppedEvents: nonNegativeOr(checkpoint.droppedEvents, 0),
      pendingDecision: null,
      pauseRequest: null,
      pauseWaiter: null,
      waiters: new Set(),
      controller: new AbortController(),
      onEvent: null,
      persistenceError: null,
      result: cloneJson(checkpoint.resultSummary ?? (wasTerminal ? null : {
        ok: false,
        state,
        reason: recovery.reason,
      })),
      error: checkpoint.errorSummary ? safeToken(checkpoint.errorSummary, 'execution_failed') : null,
      executionCursor: cursor,
      recovery,
      recovered: true,
      promise: Promise.resolve(),
    };
    this.sessions.set(operationId, session);
    if (wasTerminal) {
      // Normalize any inconsistent terminal cursor before exposing recovery.
      this.persistSession(session, { durability: 'sync' });
    } else {
      this.publishTerminal(session, {
        type: state === 'inconclusive'
          ? 'execution.inconclusive'
          : (state === 'ambiguous' ? 'execution.ambiguous' : 'execution.interrupted'),
        phase: state,
        state,
        reason: recovery.reason,
        autoReplayAllowed: false,
        canResume: recovery.canResume,
      });
    }
  }
}

function checkpointForSession(session, maxEvents, savedAtMs) {
  return {
    schemaVersion: 1,
    savedAtMs: finiteTimestamp(savedAtMs, Date.now()),
    operationId: session.operationId,
    kind: safeToken(session.kind, 'execution'),
    name: safeToken(session.name, 'execution'),
    command: session.command ? safeToken(session.command, 'execution') : null,
    target: sanitizeTarget(session.target),
    metadata: sanitizeMetadata(session.metadata),
    state: String(session.state || 'running'),
    createdAtMs: finiteTimestamp(session.createdAtMs, savedAtMs),
    updatedAtMs: finiteTimestamp(session.updatedAtMs, savedAtMs),
    completedAtMs: session.completedAtMs === null ? null : finiteTimestamp(session.completedAtMs, savedAtMs),
    nextSequence: positiveInteger(session.nextSequence, 'nextSequence'),
    droppedEvents: nonNegativeOr(session.droppedEvents, 0),
    events: session.events.slice(-maxEvents).map(sanitizeCheckpointEvent).filter(Boolean),
    pendingDecision: session.pendingDecision ? sanitizePendingDecision(session.pendingDecision.public) : null,
    executionCursor: sanitizeExecutionCursor(session.executionCursor),
    resultSummary: summarizeResult(session.result, session.state),
    errorSummary: session.error ? safeToken(session.error, 'execution_failed') : null,
    recovery: sanitizeRecovery(session.recovery, { includeToken: false }),
  };
}

function sanitizeCheckpointEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const safe = {
    sequence: positiveInteger(event.sequence ?? 1, 'event.sequence'),
    timestampMs: finiteTimestamp(event.timestampMs, 0),
    type: safeToken(event.type, 'execution.progress'),
    phase: safeToken(event.phase, 'running'),
    state: safeToken(event.state, 'running'),
  };
  for (const key of [
    'kind', 'name', 'stepId', 'command', 'status', 'reason', 'priorState',
    'dispatchOutcome', 'receiptStatus',
  ]) {
    if (event[key] !== undefined && event[key] !== null) safe[key] = safeToken(event[key], key);
  }
  for (const key of [
    'attempt', 'maxAttempts', 'nextAttempt', 'delayMs', 'durationMs', 'pausedDurationMs', 'planRevision',
    'stepCount', 'passed', 'failed', 'inconclusive', 'ambiguous', 'skipped',
    'requiredFailed', 'optionalFailed', 'resumeAttempt',
  ]) {
    if (Number.isFinite(Number(event[key]))) safe[key] = Number(event[key]);
  }
  for (const key of ['required', 'deadlineExceeded', 'autoReplayAllowed', 'canResume']) {
    if (typeof event[key] === 'boolean') safe[key] = event[key];
  }
  return safe;
}

function sanitizeExecutionCursor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const cursor = {};
  for (const key of ['stepIndex', 'nextStepIndex', 'attempt']) {
    if (Number.isInteger(Number(value[key])) && Number(value[key]) >= 0) cursor[key] = Number(value[key]);
  }
  for (const key of ['stepId', 'completedStepId', 'decisionStepId', 'phase']) {
    if (value[key] !== undefined && value[key] !== null) cursor[key] = safeToken(value[key], key);
  }
  cursor.mutationInFlight = value.mutationInFlight === true;
  cursor.resumable = value.resumable === true;
  return cursor;
}

function sanitizePendingDecision(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const decisionId = safeToken(value.decisionId, 'decision');
  const requestedAtMs = finiteTimestamp(value.requestedAtMs, 0);
  const timeoutMs = Number.isInteger(Number(value.timeoutMs)) && Number(value.timeoutMs) > 0
    ? Number(value.timeoutMs)
    : null;
  const hardTimeoutMs = Number.isInteger(Number(value.hardTimeoutMs)) && Number(value.hardTimeoutMs) > 0
    ? Number(value.hardTimeoutMs)
    : null;
  const hardDeadlineAtMs = Number.isFinite(Number(value.hardDeadlineAtMs)) && Number(value.hardDeadlineAtMs) >= 0
    ? Number(value.hardDeadlineAtMs)
    : (hardTimeoutMs === null ? null : requestedAtMs + hardTimeoutMs);
  const responseOverdueAtMs = Number.isFinite(Number(value.responseOverdueAtMs)) && Number(value.responseOverdueAtMs) >= 0
    ? Number(value.responseOverdueAtMs)
    : null;
  const rawChoices = Array.isArray(value.choiceIds)
    ? value.choiceIds
    : (Array.isArray(value.choices) ? value.choices.map((choice) => choice?.id) : []);
  return {
    decisionId,
    reason: safeToken(value.reason, 'decision_required'),
    choiceIds: rawChoices.slice(0, 32).map((choiceId, index) => safeToken(choiceId, `choice_${index + 1}`)),
    requestedAtMs,
    ...(timeoutMs !== null ? { timeoutMs } : {}),
    ...(hardTimeoutMs !== null ? { hardTimeoutMs } : {}),
    ...(hardDeadlineAtMs !== null ? { hardDeadlineAtMs } : {}),
    ...(responseOverdueAtMs !== null ? { responseOverdueAtMs } : {}),
    ...(value.facts ? { facts: sanitizeDecisionFacts(value.facts) } : {}),
  };
}

function sanitizeDecisionFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {
    ok: value.ok === true,
  };
  for (const key of ['operationId', 'targetId', 'appId', 'generation']) {
    if (value[key] !== undefined && value[key] !== null) result[key] = String(value[key]).slice(0, 512);
  }
  if (Number.isSafeInteger(Number(value.timestampMs))) result.timestampMs = Number(value.timestampMs);
  if (value.references && typeof value.references === 'object') {
    result.references = {
      tree: sanitizeFactReference(value.references.tree),
      screenshot: sanitizeFactReference(value.references.screenshot),
      all: Array.isArray(value.references.all)
        ? value.references.all.slice(0, 32).map(sanitizeFactReference).filter(Boolean)
        : [],
    };
  }
  if (value.queryRange && typeof value.queryRange === 'object') {
    result.queryRange = {};
    for (const key of ['actionId', 'fromObservedAtMs', 'toObservedAtMs', 'throughGlobalSeq']) {
      const item = value.queryRange[key];
      if (item === undefined || item === null) continue;
      result.queryRange[key] = typeof item === 'number' ? item : String(item).slice(0, 512);
    }
    if (Array.isArray(value.queryRange.partitions)) {
      result.queryRange.partitions = value.queryRange.partitions.slice(0, 16).map((item) => String(item).slice(0, 64));
    }
  }
  if (value.queries && typeof value.queries === 'object') {
    result.queries = {};
    for (const [name, query] of Object.entries(value.queries).slice(0, 16)) {
      if (!query || typeof query !== 'object' || Array.isArray(query)) {
        result.queries[String(name).slice(0, 64)] = null;
        continue;
      }
      const safe = {};
      for (const key of ['command', 'factId', 'actionId', 'factCursor', 'throughCursor']) {
        if (query[key] !== undefined && query[key] !== null) safe[key] = String(query[key]).slice(0, 2_048);
      }
      for (const key of ['fromObservedAtMs', 'toObservedAtMs']) {
        if (Number.isSafeInteger(Number(query[key]))) safe[key] = Number(query[key]);
      }
      for (const key of ['history', 'includeActions']) {
        if (typeof query[key] === 'boolean') safe[key] = query[key];
      }
      result.queries[String(name).slice(0, 64)] = safe;
    }
  }
  return result;
}

function sanitizeFactReference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const reference = {};
  for (const key of ['factId', 'stream', 'partition', 'runtimeEpoch', 'actionId']) {
    if (value[key] !== undefined && value[key] !== null) reference[key] = String(value[key]).slice(0, 2_048);
  }
  if (Number.isSafeInteger(Number(value.globalSeq))) reference.globalSeq = Number(value.globalSeq);
  return reference.factId ? reference : null;
}

function sanitizeTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const allowed = [
    'serial', 'packageName', 'port', 'deviceId', 'bundleId', 'iosHost', 'iosPort',
    'runtimeUrl', 'wdaUrl', 'sessionId', 'targetId', 'webPort', 'runtimeEpoch',
  ];
  const target = {};
  for (const key of allowed) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] === 'number' || typeof value[key] === 'boolean') target[key] = value[key];
    else target[key] = String(value[key]).slice(0, 512);
  }
  return Object.keys(target).length > 0 ? target : null;
}

function sanitizeMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const metadata = {};
  if (Number.isInteger(Number(value.planRevision)) && Number(value.planRevision) > 0) {
    metadata.planRevision = Number(value.planRevision);
  }
  if (value.executionMode === 'managed' || value.executionMode === 'autonomous') {
    metadata.executionMode = value.executionMode;
  }
  return metadata;
}

function publicSafePoint(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const key of ['phase', 'stepId', 'command']) {
    if (value[key] !== undefined && value[key] !== null) result[key] = safeToken(value[key], key);
  }
  for (const key of ['attempt', 'planRevision', 'iteration', 'actionIndex']) {
    if (Number.isSafeInteger(Number(value[key]))) result[key] = Number(value[key]);
  }
  return result;
}

function summarizeResult(result, state) {
  if (result === undefined || result === null) return null;
  const summary = { state: safeToken(state, 'completed') };
  if (typeof result === 'boolean') return { ...summary, ok: result };
  if (!result || typeof result !== 'object' || Array.isArray(result)) return summary;
  if (typeof result.ok === 'boolean') summary.ok = result.ok;
  for (const key of ['status', 'state', 'reason']) {
    if (result[key] !== undefined && result[key] !== null) summary[key] = safeToken(result[key], key);
  }
  for (const key of [
    'passed', 'failed', 'inconclusive', 'ambiguous', 'skipped', 'requiredFailed',
    'optionalFailed', 'stepCount', 'durationMs', 'pausedDurationMs',
  ]) {
    if (Number.isFinite(Number(result[key]))) summary[key] = Number(result[key]);
  }
  return summary;
}

function sanitizeRecovery(value, { includeToken = true } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const canResume = value.canResume === true;
  return {
    previousState: safeToken(value.previousState, 'running'),
    interruptedAtMs: finiteTimestamp(value.interruptedAtMs, 0),
    reason: safeToken(value.reason, 'execution_process_restarted'),
    autoReplayAllowed: false,
    canResume,
    resumeToken: includeToken && canResume && value.resumeToken ? requiredId(value.resumeToken, 'resumeToken') : null,
    resumeAttempt: positiveInteger(value.resumeAttempt ?? 1, 'resumeAttempt'),
    cursor: sanitizeExecutionCursor(value.cursor),
    pendingDecision: sanitizePendingDecision(value.pendingDecision),
  };
}

function publicRecovery(value, { includeToken = true } = {}) {
  const recovery = sanitizeRecovery(value);
  if (!recovery) return null;
  if (!includeToken) delete recovery.resumeToken;
  return cloneJson(recovery);
}

function safeToken(value, fallback) {
  const string = String(value ?? '').trim();
  if (/^[a-zA-Z0-9_.:/-]{1,160}$/.test(string)) return string;
  if (!string) return String(fallback || 'unknown');
  return `${String(fallback || 'value')}_${crypto.createHash('sha256').update(string).digest('hex').slice(0, 16)}`;
}

function finiteTimestamp(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : Number(fallback || 0);
}

function nonNegativeOr(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new TypeError(`${name} must be a positive integer`);
  return number;
}

function defaultResumeToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function resumeTokensEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length > 0
    && leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function normalizeTerminalState(value) {
  const normalized = String(value || 'completed').toLowerCase();
  if (TERMINAL_STATES.has(normalized)) return normalized;
  if (['passed', 'succeeded', 'success'].includes(normalized)) return 'completed';
  if (['blocked', 'timeout'].includes(normalized)) return 'inconclusive';
  return normalized === 'cancel' ? 'cancelled' : 'completed';
}

function normalizeChoices(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return [{ id: 'wait', label: 'Wait' }, { id: 'cancel', label: 'Cancel' }];
  }
  const seen = new Set();
  return value.map((choice, index) => {
    const id = requiredId(choice?.id ?? `choice_${index + 1}`, 'choice.id');
    if (seen.has(id)) throw new ExecutionSessionError('duplicate_decision_choice', { choiceId: id });
    seen.add(id);
    return {
      id,
      label: String(choice?.label || id),
      ...(choice?.description ? { description: String(choice.description) } : {}),
    };
  });
}

function normalizeDecision(input, choices) {
  const decision = String(input.decision || (input.choiceId ? 'choose' : '')).toLowerCase();
  if (decision === 'cancel') return { decision: 'cancel', reason: String(input.reason || 'agent_cancelled') };
  if (decision === 'wait') return { decision: 'wait', reason: String(input.reason || 'agent_wait') };
  const choiceId = String(input.choiceId || '');
  if (!choiceId || !choices.some((choice) => choice.id === choiceId)) {
    throw new ExecutionSessionError('invalid_decision_choice', { choiceId });
  }
  return {
    decision: 'choose',
    choiceId,
    ...(input.payload !== undefined ? { payload: cloneJson(input.payload) } : {}),
  };
}

function publicDecision(value) {
  return cloneJson({
    decision: value.decision,
    ...(value.choiceId ? { choiceId: value.choiceId } : {}),
    ...(value.reason ? { reason: value.reason } : {}),
  });
}

function requiredId(value, name) {
  const id = String(value || '').trim();
  if (!id || id.length > 512) throw new TypeError(`${name} is required`);
  return id;
}

function boundedInteger(value, min, max, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function nonNegativeInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new TypeError(`${name} must be a non-negative integer`);
  return number;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_) {
    return String(value);
  }
}

function firstErrorLine(error) {
  return String(error?.message || error || 'unknown_error').split(/\r?\n/, 1)[0].slice(0, 2_000);
}

module.exports = {
  ExecutionSessionError,
  ExecutionSessionManager,
  TERMINAL_STATES,
};
