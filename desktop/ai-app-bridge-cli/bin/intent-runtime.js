'use strict';

const TERMINAL_DECISIONS = new Set(['complete', 'fail', 'inconclusive', 'cancel']);
const DECISION_KINDS = new Set(['action', 'wait', 'decision', ...TERMINAL_DECISIONS]);

class IntentValidationError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'IntentValidationError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Bounded observe -> plan -> act runtime shared by dynamic Intents and
 * prearranged Scripts. It deliberately knows nothing about Android labels,
 * Web selectors, or installer packages; those belong to adapters/planners.
 */
class IntentRuntime {
  constructor({ now = Date.now, sleep = delay } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (typeof sleep !== 'function') throw new TypeError('sleep must be a function');
    this.now = now;
    this.sleep = sleep;
  }

  async run({
    intent,
    adapter,
    planner,
    emit,
    requestDecision,
    checkpoint,
    safePoint,
    recordObservation,
    requireDecisionFacts = false,
    signal,
  } = {}) {
    const spec = normalizeIntent(intent);
    validateAdapter(adapter);
    if (typeof planner !== 'function') throw new TypeError('planner is required');
    if (checkpoint !== undefined && checkpoint !== null && typeof checkpoint !== 'function') {
      throw new TypeError('checkpoint must be a function');
    }
    if (recordObservation !== undefined && recordObservation !== null && typeof recordObservation !== 'function') {
      throw new TypeError('recordObservation must be a function');
    }
    if (safePoint !== undefined && safePoint !== null && typeof safePoint !== 'function') {
      throw new TypeError('safePoint must be a function');
    }
    const startedAtMs = this.now();
    const deadlineAtMs = startedAtMs + spec.limits.maxDurationMs;
    const metrics = {
      iterations: 0,
      observationAttempts: 0,
      observations: 0,
      observationFailures: 0,
      actions: 0,
      waits: 0,
      decisions: 0,
      decisionWaitMs: 0,
      pauseWaitMs: 0,
      replans: 0,
      actionFailures: 0,
      transitions: 0,
      coalescedObservations: 0,
      progressErrors: 0,
      adapterCloseFailures: 0,
      observationPersistenceFailures: 0,
    };
    const context = {
      intent: spec,
      memory: {},
      metrics,
      startedAtMs,
      deadlineAtMs,
      lastObservation: null,
      lastObservationKey: null,
      lastObservationEmittedAtMs: null,
      lastPlanName: null,
      lastAction: null,
      lastReceipt: null,
      lastError: null,
      checkpoint: typeof checkpoint === 'function' ? checkpoint : null,
      safePoint: typeof safePoint === 'function' ? safePoint : null,
      recordObservation: typeof recordObservation === 'function' ? recordObservation : null,
      requireDecisionFacts: requireDecisionFacts === true,
      lastFactContext: null,
      signal: signal || null,
    };
    const report = (event) => safeEmit(emit, {
      intent: spec.name,
      intentVersion: spec.version,
      ...event,
    }, metrics);

    report({
      type: 'intent.started',
      phase: 'started',
      state: 'running',
      limits: { ...spec.limits },
    });

    let terminal = null;
    try {
      while (!terminal) {
        terminal = boundedTerminal(context, this.now());
        if (terminal) break;
        await reachIntentSafePoint(context, {
          phase: 'before_observation',
          iteration: metrics.iterations + 1,
        });
        if (isAborted(context.signal)) {
          terminal = { state: 'cancelled', reason: 'cancelled' };
          break;
        }
        metrics.iterations += 1;

        report({
          type: 'intent.observation.started',
          phase: 'observing',
          state: 'running',
          iteration: metrics.iterations,
        });
        metrics.observationAttempts += 1;
        let observation;
        try {
          observation = await adapter.observe(runtimeContext(context));
          context.lastError = null;
        } catch (error) {
          metrics.observationFailures += 1;
          context.lastError = firstErrorLine(error);
          report({
            type: 'intent.observation.failed',
            phase: 'observing',
            state: 'retrying',
            error: context.lastError,
          });
          const retry = adapter.observationFailureDecision
            ? await adapter.observationFailureDecision(error, runtimeContext(context))
            : { kind: 'wait', reason: 'observation_failed', waitMs: spec.pollIntervalMs };
          const retryDecision = validateDecision(retry);
          if (
            metrics.observationAttempts >= spec.limits.maxObservations
            && !TERMINAL_DECISIONS.has(retryDecision.kind)
          ) {
            terminal = { state: 'inconclusive', reason: 'observation_budget_exhausted' };
            continue;
          }
          const handled = await this.handleDecision({
            decision: retryDecision,
            adapter,
            context,
            report,
            requestDecision,
            spec,
          });
          terminal = handled.terminal;
          continue;
        }
        metrics.observations += 1;
        context.lastObservation = observation;
        await this.persistObservationFacts({ observation, adapter, context, report });
        this.reportObservation({ observation, adapter, context, report, spec });

        const planningStartedAtMs = this.now();
        const decision = validateDecision(await planner({
          intent: spec,
          observation,
          context: runtimeContext(context),
        }));
        const planName = String(decision.plan || decision.name || decision.kind);
        if (context.lastPlanName !== null && context.lastPlanName !== planName) metrics.replans += 1;
        context.lastPlanName = planName;
        report({
          type: 'intent.plan.selected',
          phase: 'planning',
          state: decision.kind === 'decision' ? 'waiting_for_decision' : 'running',
          plan: planName,
          decision: summarizeDecision(decision, adapter, runtimeContext(context)),
          decisionMs: Math.max(0, this.now() - planningStartedAtMs),
          planRevision: metrics.replans + 1,
        });
        if (metrics.replans > spec.limits.maxReplans) {
          terminal = { state: 'inconclusive', reason: 'replan_budget_exhausted' };
          continue;
        }
        const handled = await this.handleDecision({
          decision,
          adapter,
          context,
          report,
          requestDecision,
          spec,
        });
        terminal = handled.terminal;
      }
    } catch (error) {
      terminal = {
        state: isAborted(context.signal) ? 'cancelled' : 'failed',
        reason: isAborted(context.signal) ? 'cancelled' : 'intent_runtime_error',
        error: firstErrorLine(error),
      };
    }

    terminal ||= { state: 'inconclusive', reason: 'intent_ended_without_terminal_state' };
    if (terminal.state === 'completed' && isAborted(context.signal)) {
      terminal = { state: 'cancelled', reason: 'cancelled' };
    }
    if (terminal.state === 'completed' && typeof adapter.verify === 'function') {
      try {
        const verification = await adapter.verify(runtimeContext(context), terminal);
        if (!verification || verification.ok !== true) {
          terminal = {
            state: verification?.inconclusive === false ? 'failed' : 'inconclusive',
            reason: verification?.reason || 'goal_not_verified',
            verification: summarizeValue(verification),
          };
        } else {
          terminal = { ...terminal, verification: summarizeValue(verification) };
        }
      } catch (error) {
        terminal = { state: 'inconclusive', reason: 'goal_verification_failed', error: firstErrorLine(error) };
      }
    }
    if (terminal.state === 'completed' && isAborted(context.signal)) {
      terminal = { state: 'cancelled', reason: 'cancelled' };
    }
    if (typeof adapter.close === 'function') {
      try {
        await adapter.close(runtimeContext(context), terminal);
      } catch (error) {
        metrics.adapterCloseFailures += 1;
        report({
          type: 'intent.adapter.close_failed',
          phase: 'closing',
          state: 'inconclusive',
          error: firstErrorLine(error),
        });
        if (terminal.state === 'completed') {
          terminal = { state: 'inconclusive', reason: 'adapter_close_failed' };
        }
      }
    }

    const durationMs = Math.max(0, this.now() - startedAtMs);
    const reason = terminal.reason || (terminal.state === 'completed' ? 'goal_verified' : terminal.state);
    report({
      type: terminalEventType(terminal.state),
      phase: 'completed',
      state: terminal.state,
      reason,
      metrics: { ...metrics, durationMs },
    });
    const result = {
      ok: terminal.state === 'completed',
      intent: spec.name,
      intentVersion: spec.version,
      status: terminal.state,
      reason,
      metrics: { ...metrics, durationMs },
      ...(terminal.result !== undefined ? { result: summarizeValue(terminal.result) } : {}),
      ...(terminal.verification !== undefined ? { verification: terminal.verification } : {}),
      ...(terminal.error ? { error: terminal.error } : {}),
    };
    return result;
  }

  reportObservation({ observation, adapter, context, report, spec }) {
    const summary = typeof adapter.summarizeObservation === 'function'
      ? adapter.summarizeObservation(observation, runtimeContext(context))
      : summarizeValue(observation);
    const key = typeof adapter.observationKey === 'function'
      ? String(adapter.observationKey(observation, runtimeContext(context)))
      : stableKey(summary);
    const nowMs = this.now();
    const unchanged = context.lastObservationKey === key;
    const heartbeatDue = context.lastObservationEmittedAtMs === null
      || nowMs - context.lastObservationEmittedAtMs >= spec.progressHeartbeatMs;
    if (unchanged && !heartbeatDue) {
      context.metrics.coalescedObservations += 1;
    } else {
      report({
        type: unchanged ? 'intent.observation.heartbeat' : 'intent.observation.changed',
        phase: 'observing',
        state: 'running',
        observation: summarizeValue(summary),
        unchanged,
        ...(unchanged ? { coalesced: context.metrics.coalescedObservations } : {}),
      });
      context.metrics.coalescedObservations = 0;
      context.lastObservationKey = key;
      context.lastObservationEmittedAtMs = nowMs;
    }

    const rawTransition = observation && typeof observation === 'object'
      ? observation.transition
      : undefined;
    if (rawTransition === undefined || rawTransition === null) return;
    const transition = typeof adapter.summarizeTransition === 'function'
      ? adapter.summarizeTransition(rawTransition, runtimeContext(context))
      : summary && typeof summary === 'object' && summary.transition !== undefined
        ? summary.transition
        : rawTransition;
    const coherent = captureCoherence(observation, summary);
    context.metrics.transitions += 1;
    report({
      type: 'intent.observation.transition',
      phase: 'observing',
      state: 'running',
      cause: String(transition?.cause || transition?.trigger || 'unknown'),
      ...(coherent !== undefined ? { coherent } : {}),
      transition: summarizeValue(transition),
    });
  }

  async persistObservationFacts({ observation, adapter, context, report }) {
    if (typeof adapter.observationFactContext === 'function') {
      try {
        const facts = await adapter.observationFactContext(observation, runtimeContext(context));
        context.lastFactContext = summarizeValue(facts);
        if (facts?.ok === true || facts?.persisted === true) {
          report({
            type: 'intent.observation.persisted',
            phase: 'observing',
            state: facts?.ok === true ? 'running' : 'degraded',
            facts: context.lastFactContext,
          });
        } else {
          context.metrics.observationPersistenceFailures += 1;
          report({
            type: 'intent.observation.persistence_failed',
            phase: 'observing',
            state: 'degraded',
            error: String(facts?.error || 'observation_not_persisted'),
          });
        }
      } catch (error) {
        context.metrics.observationPersistenceFailures += 1;
        context.lastFactContext = { ok: false, error: firstErrorLine(error) };
        report({
          type: 'intent.observation.persistence_failed',
          phase: 'observing',
          state: 'degraded',
          error: context.lastFactContext.error,
        });
      }
      return;
    }
    if (!context.recordObservation) {
      context.lastFactContext = null;
      return;
    }
    const factsInput = typeof adapter.observationFacts === 'function'
      ? adapter.observationFacts(observation, runtimeContext(context))
      : defaultObservationFacts(observation, this.now());
    try {
      const facts = await context.recordObservation(factsInput);
      context.lastFactContext = summarizeValue(facts);
      if (facts?.ok === true || facts?.persisted === true) {
        report({
          type: 'intent.observation.persisted',
          phase: 'observing',
          state: facts?.ok === true ? 'running' : 'degraded',
          facts: context.lastFactContext,
        });
      } else {
        context.metrics.observationPersistenceFailures += 1;
        report({
          type: 'intent.observation.persistence_failed',
          phase: 'observing',
          state: 'degraded',
          error: String(facts?.error || 'observation_not_persisted'),
        });
      }
    } catch (error) {
      context.metrics.observationPersistenceFailures += 1;
      context.lastFactContext = { ok: false, error: firstErrorLine(error) };
      report({
        type: 'intent.observation.persistence_failed',
        phase: 'observing',
        state: 'degraded',
        error: context.lastFactContext.error,
      });
    }
  }

  async handleDecision({ decision, adapter, context, report, requestDecision, spec }) {
    if (TERMINAL_DECISIONS.has(decision.kind)) {
      return { terminal: terminalFromDecision(decision) };
    }
    if (decision.kind === 'wait') {
      context.metrics.waits += 1;
      const waitMs = boundedWait(decision.waitMs, spec.pollIntervalMs);
      report({
        type: 'intent.waiting',
        phase: decision.phase || 'waiting',
        state: 'waiting',
        reason: decision.reason || 'waiting_for_observable_change',
        waitMs,
      });
      await abortableSleep(this.sleep, waitMs, context.signal);
      return { terminal: null };
    }
    if (decision.kind === 'decision') {
      context.metrics.decisions += 1;
      if (context.requireDecisionFacts && !usableDecisionFacts(context.lastFactContext)) {
        return {
          terminal: {
            state: 'inconclusive',
            reason: 'decision_fact_context_unavailable',
            result: { facts: summarizeValue(context.lastFactContext) },
          },
        };
      }
      const request = {
        reason: decision.reason || 'agent_decision_required',
        choices: publicChoices(decision.choices),
        evidence: summarizeValue(decision.evidence),
        ...(context.lastFactContext ? { facts: summarizeValue(context.lastFactContext) } : {}),
        timeoutMs: decision.timeoutMs,
      };
      report({
        type: 'intent.decision.required',
        phase: 'waiting_for_decision',
        state: 'waiting_for_decision',
        reason: request.reason,
        choices: request.choices,
        ...(request.evidence !== undefined ? { evidence: request.evidence } : {}),
        ...(request.facts !== undefined ? { facts: request.facts } : {}),
      });
      if (typeof requestDecision !== 'function') {
        return {
          terminal: {
            state: 'inconclusive',
            reason: decision.reason || 'agent_decision_required',
            result: { choices: request.choices },
          },
        };
      }
      const responseTimeoutMs = decision.timeoutMs || spec.decisionTimeoutMs;
      const hardTimeoutMs = decision.hardTimeoutMs || spec.decisionHardTimeoutMs;
      const decisionStartedAtMs = this.now();
      const response = await requestDecision(request, {
        timeoutMs: responseTimeoutMs,
        ...(hardTimeoutMs !== null && hardTimeoutMs !== undefined ? { hardTimeoutMs } : {}),
      });
      const decisionWaitMs = Math.max(0, this.now() - decisionStartedAtMs);
      context.metrics.decisionWaitMs += decisionWaitMs;
      // Operational duration budgets bound observation and mutation work. Time
      // spent at a durable external decision point is a paused control-plane
      // interval, otherwise a valid late decision immediately expires the flow.
      context.deadlineAtMs += decisionWaitMs;
      report({
        type: 'intent.decision.resolved',
        phase: response?.decision === 'cancel' ? 'cancelling' : 'resumed',
        state: response?.decision === 'cancel' ? 'cancelling' : 'running',
        decision: summarizeDecisionResponse(response),
      });
      if (response?.decision === 'cancel') {
        return { terminal: { state: 'cancelled', reason: response.reason || 'agent_cancelled' } };
      }
      if (response?.decision === 'timeout') {
        return {
          terminal: {
            state: 'inconclusive',
            reason: response.reason === 'decision_hard_timeout'
              ? 'agent_decision_hard_timeout'
              : 'agent_decision_timeout',
          },
        };
      }
      if (response?.decision === 'wait') {
        context.metrics.waits += 1;
        await persistIntentCheckpoint(context.checkpoint, {
          phase: 'decision_waiting',
          mutationInFlight: false,
          resumable: true,
        });
        await abortableSleep(this.sleep, spec.pollIntervalMs, context.signal);
        return { terminal: null };
      }
      const responseChoiceId = response?.choiceId === undefined ? null : String(response.choiceId);
      const choice = decision.choices.find((candidate, index) => choiceId(candidate, index) === responseChoiceId);
      if (!choice) return { terminal: { state: 'failed', reason: 'invalid_agent_decision' } };

      let resolvedChoice = choice;
      if (typeof choice.resolve === 'function') {
        try {
          resolvedChoice = validateDecision(await choice.resolve({
            payload: response?.payload,
            choiceId: responseChoiceId,
            context: runtimeContext(context),
          }));
        } catch (error) {
          return {
            terminal: {
              state: 'failed',
              reason: error?.code || 'invalid_agent_decision_payload',
              error: firstErrorLine(error),
            },
          };
        }
      }
      if (TERMINAL_DECISIONS.has(resolvedChoice.kind)) {
        await persistIntentCheckpoint(context.checkpoint, {
          phase: 'decision_terminal',
          mutationInFlight: false,
          resumable: true,
        });
        return { terminal: terminalFromDecision(resolvedChoice) };
      }
      if (resolvedChoice.kind === 'wait') {
        context.metrics.waits += 1;
        await persistIntentCheckpoint(context.checkpoint, {
          phase: 'decision_waiting',
          mutationInFlight: false,
          resumable: true,
        });
        await abortableSleep(this.sleep, boundedWait(resolvedChoice.waitMs, spec.pollIntervalMs), context.signal);
        return { terminal: null };
      }
      if (resolvedChoice.kind === 'decision') {
        return { terminal: { state: 'failed', reason: 'nested_agent_decision_not_supported' } };
      }
      if (!resolvedChoice.action) return { terminal: { state: 'failed', reason: 'decision_choice_has_no_action' } };
      return this.performAction({
        decision: {
          kind: 'action',
          action: resolvedChoice.action,
          plan: resolvedChoice.plan || decision.plan || choice.id,
        },
        adapter,
        context,
        report,
        spec,
      });
    }
    return this.performAction({ decision, adapter, context, report, spec });
  }

  async performAction({ decision, adapter, context, report, spec }) {
    if (context.metrics.actions >= spec.limits.maxActions) {
      return { terminal: { state: 'inconclusive', reason: 'action_budget_exhausted' } };
    }
    const action = decision.action;
    const actionSummary = typeof adapter.summarizeAction === 'function'
      ? adapter.summarizeAction(action, runtimeContext(context))
      : summarizeValue(action);
    const actionIndex = context.metrics.actions + 1;
    await reachIntentSafePoint(context, {
      phase: 'before_action',
      iteration: context.metrics.iterations,
      actionIndex,
    });
    if (isAborted(context.signal)) {
      return { terminal: { state: 'cancelled', reason: 'cancelled' } };
    }
    await persistIntentCheckpoint(context.checkpoint, {
      actionIndex,
      phase: 'dispatching',
      mutationInFlight: true,
      resumable: false,
    }, { required: true });
    report({
      type: 'intent.action.started',
      phase: 'acting',
      state: 'running',
      actionIndex,
      plan: decision.plan || decision.name || 'action',
      action: summarizeValue(actionSummary),
    });
    context.lastAction = action;
    let receipt;
    try {
      receipt = await adapter.perform(action, runtimeContext(context));
    } catch (error) {
      context.metrics.actions += 1;
      context.metrics.actionFailures += 1;
      context.lastError = firstErrorLine(error);
      context.lastReceipt = { ok: false, error: context.lastError };
      const retryable = typeof adapter.isRetryableActionError === 'function'
        ? adapter.isRetryableActionError(error, runtimeContext(context)) !== false
        : false;
      report({
        type: 'intent.action.failed',
        phase: retryable ? 'retrying' : 'failed',
        state: retryable ? 'retrying' : 'failed',
        actionIndex: context.metrics.actions,
        error: context.lastError,
        retryable,
      });
      if (!retryable) return { terminal: { state: 'failed', reason: 'action_failed', error: context.lastError } };
      await abortableSleep(this.sleep, spec.pollIntervalMs, context.signal);
      return { terminal: null };
    }
    context.metrics.actions += 1;
    context.lastReceipt = receipt;
    context.lastError = null;
    const ambiguous = isAmbiguousReceipt(receipt);
    if (!ambiguous) {
      await persistIntentCheckpoint(context.checkpoint, {
        actionIndex: context.metrics.actions,
        phase: 'action_completed',
        mutationInFlight: false,
        resumable: true,
      });
    }
    const receiptSummary = typeof adapter.summarizeReceipt === 'function'
      ? adapter.summarizeReceipt(receipt, runtimeContext(context))
      : summarizeValue(receipt);
    report({
      type: ambiguous
        ? 'intent.action.ambiguous'
        : (receipt?.ok === false ? 'intent.action.failed' : 'intent.action.completed'),
      phase: ambiguous ? 'ambiguous' : (receipt?.ok === false ? 'retrying' : 'acting'),
      state: ambiguous ? 'ambiguous' : (receipt?.ok === false ? 'retrying' : 'running'),
      actionIndex: context.metrics.actions,
      receipt: summarizeValue(receiptSummary),
    });
    if (ambiguous) {
      return { terminal: { state: 'ambiguous', reason: receipt?.reason || 'action_outcome_ambiguous' } };
    }
    if (receipt?.ok === false) {
      context.metrics.actionFailures += 1;
      if (receipt.retryable === false) {
        return { terminal: { state: 'failed', reason: receipt.reason || receipt.error || 'action_failed' } };
      }
      await abortableSleep(this.sleep, boundedWait(receipt.retryAfterMs, spec.pollIntervalMs), context.signal);
    }
    return { terminal: null };
  }
}

async function reachIntentSafePoint(context, details) {
  if (typeof context.safePoint !== 'function') return;
  const result = await context.safePoint(details);
  const pausedDurationMs = Number(result?.pausedDurationMs);
  if (Number.isFinite(pausedDurationMs) && pausedDurationMs > 0) {
    context.deadlineAtMs += pausedDurationMs;
    context.metrics.pauseWaitMs += pausedDurationMs;
  }
}

function normalizeIntent(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IntentValidationError('invalid_intent');
  }
  const name = String(value.name || '').trim();
  if (!name) throw new IntentValidationError('intent_name_required');
  const limits = value.limits && typeof value.limits === 'object' ? value.limits : {};
  const decisionTimeoutMs = boundedInteger(
    value.decisionTimeoutMs ?? 60_000,
    1,
    5 * 60_000,
    'invalid_intent_decision_timeout',
  );
  const decisionHardTimeoutMs = value.decisionHardTimeoutMs === undefined
    || value.decisionHardTimeoutMs === null
    ? null
    : boundedInteger(
      value.decisionHardTimeoutMs,
      decisionTimeoutMs,
      24 * 60 * 60_000,
      'invalid_intent_decision_hard_timeout',
    );
  return {
    name,
    version: String(value.version || '1'),
    input: value.input && typeof value.input === 'object' ? value.input : {},
    limits: {
      maxDurationMs: boundedInteger(limits.maxDurationMs ?? 180_000, 1, 30 * 60_000, 'invalid_intent_duration'),
      maxActions: boundedInteger(limits.maxActions ?? 100, 0, 10_000, 'invalid_intent_action_budget'),
      maxObservations: boundedInteger(limits.maxObservations ?? 500, 1, 20_000, 'invalid_intent_observation_budget'),
      maxReplans: boundedInteger(limits.maxReplans ?? 100, 0, 10_000, 'invalid_intent_replan_budget'),
    },
    pollIntervalMs: boundedInteger(value.pollIntervalMs ?? 500, 10, 30_000, 'invalid_intent_poll_interval'),
    progressHeartbeatMs: boundedInteger(value.progressHeartbeatMs ?? 2_000, 100, 60_000, 'invalid_intent_heartbeat'),
    decisionTimeoutMs,
    decisionHardTimeoutMs,
  };
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('adapter is required');
  if (typeof adapter.observe !== 'function') throw new TypeError('adapter.observe is required');
  if (typeof adapter.perform !== 'function') throw new TypeError('adapter.perform is required');
}

function validateDecision(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IntentValidationError('invalid_intent_decision');
  }
  const kind = String(value.kind || '');
  if (!DECISION_KINDS.has(kind)) throw new IntentValidationError('unknown_intent_decision', { kind });
  if (kind === 'action' && value.action === undefined) throw new IntentValidationError('intent_action_required');
  if (kind === 'decision' && (!Array.isArray(value.choices) || value.choices.length === 0)) {
    throw new IntentValidationError('intent_decision_choices_required');
  }
  return { ...value, kind };
}

function boundedTerminal(context, nowMs) {
  if (isAborted(context.signal)) return { state: 'cancelled', reason: 'cancelled' };
  if (nowMs >= context.deadlineAtMs) return { state: 'inconclusive', reason: 'intent_deadline_exceeded' };
  if (context.metrics.observationAttempts >= context.intent.limits.maxObservations) {
    return { state: 'inconclusive', reason: 'observation_budget_exhausted' };
  }
  if (context.metrics.replans > context.intent.limits.maxReplans) {
    return { state: 'inconclusive', reason: 'replan_budget_exhausted' };
  }
  return null;
}

function terminalFromDecision(decision) {
  const map = { complete: 'completed', fail: 'failed', inconclusive: 'inconclusive', cancel: 'cancelled' };
  return {
    state: map[decision.kind],
    reason: decision.reason,
    ...(decision.result !== undefined ? { result: decision.result } : {}),
    ...(decision.error ? { error: String(decision.error) } : {}),
  };
}

function publicChoices(choices) {
  return choices.map((choice, index) => ({
    id: choiceId(choice, index),
    label: String(choice.label || choice.id || `Choice ${index + 1}`),
    ...(choice.description ? { description: String(choice.description) } : {}),
  }));
}

function summarizeDecision(decision, adapter, context) {
  if (decision.kind === 'action') {
    const action = typeof adapter.summarizeAction === 'function'
      ? adapter.summarizeAction(decision.action, context)
      : summarizeValue(decision.action);
    return { kind: 'action', action: summarizeValue(action) };
  }
  if (decision.kind === 'decision') {
    return { kind: 'decision', reason: decision.reason || null, choices: publicChoices(decision.choices) };
  }
  return { kind: decision.kind, reason: decision.reason || null, waitMs: decision.waitMs };
}

function runtimeContext(context) {
  return Object.freeze({
    intent: context.intent,
    memory: context.memory,
    metrics: Object.freeze({ ...context.metrics }),
    startedAtMs: context.startedAtMs,
    deadlineAtMs: context.deadlineAtMs,
    lastObservation: context.lastObservation,
    lastPlanName: context.lastPlanName,
    lastAction: context.lastAction,
    lastReceipt: context.lastReceipt,
    lastError: context.lastError,
    facts: context.lastFactContext,
    signal: context.signal,
  });
}

function defaultObservationFacts(observation, nowMs) {
  const source = observation && typeof observation === 'object' ? observation : {};
  const ui = source.ui && typeof source.ui === 'object' ? source.ui : {};
  return {
    generation: source.generation ?? ui.generation ?? null,
    observedAtMs: source.observedAtMs ?? ui.observedAtMs ?? nowMs,
    coherent: captureCoherence(source, ui),
    evidence: source.evidence ?? ui.evidence ?? [],
  };
}

function usableDecisionFacts(value) {
  if (!value || value.ok !== true || !value.references || typeof value.references !== 'object') return false;
  if (value.coherent === false || value.decisionReady === false) return false;
  if (value.references.tree?.factId || value.references.screenshot?.factId) return true;
  return Array.isArray(value.references.all)
    && value.references.all.some((reference) => (
      reference?.factId
      && reference?.stored !== false
      && reference.partition !== 'action'
      && reference.stream !== 'execution'
      && reference.stream !== 'execution-progress'
    ));
}

async function persistIntentCheckpoint(checkpoint, value, { required = false } = {}) {
  if (typeof checkpoint !== 'function') return;
  try {
    await checkpoint(value);
  } catch (error) {
    // A safe cursor may conservatively remain marked in-flight if its update
    // fails. The pre-dispatch marker itself is mandatory: without it, a crash
    // could allow an already-attempted action to be replayed as if untouched.
    if (required) throw error;
  }
}

function isAmbiguousReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  return receipt.ambiguous === true
    || String(receipt.status || '').toLowerCase() === 'ambiguous'
    || String(receipt.dispatch || '').toLowerCase() === 'ambiguous';
}

function safeEmit(emit, event, metrics) {
  if (typeof emit !== 'function') return;
  try {
    const pending = emit(summarizeValue(event));
    pending?.catch?.(() => { metrics.progressErrors += 1; });
  } catch (_) {
    metrics.progressErrors += 1;
  }
}

async function abortableSleep(sleep, ms, signal) {
  if (isAborted(signal)) throw abortError();
  if (!signal) {
    await sleep(ms);
    return;
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => sleep(ms)),
      aborted,
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function abortError() {
  const error = new Error('intent_cancelled');
  error.name = 'AbortError';
  return error;
}

function isAborted(signal) {
  return Boolean(signal?.aborted);
}

function boundedWait(value, fallback) {
  const number = value === undefined || value === null ? Number(fallback) : Number(value);
  if (!Number.isFinite(number)) return Number(fallback);
  return Math.max(10, Math.min(30_000, Math.round(number)));
}

function boundedInteger(value, min, max, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new IntentValidationError(code, { value });
  }
  return number;
}

function terminalEventType(state) {
  if (state === 'completed') return 'intent.completed';
  if (state === 'cancelled') return 'intent.cancelled';
  if (state === 'inconclusive') return 'intent.inconclusive';
  if (state === 'ambiguous') return 'intent.ambiguous';
  return 'intent.failed';
}

function stableKey(value) {
  try {
    return stableSerialize(value);
  } catch (_) {
    return String(value);
  }
}

function captureCoherence(observation, summary) {
  const candidates = [
    observation?.coherent,
    observation?.capture?.coherent,
    observation?.captureCoherence?.coherent,
    summary?.coherent,
    summary?.capture?.coherent,
    summary?.captureCoherence?.coherent,
  ];
  return candidates.find((value) => typeof value === 'boolean');
}

function stableSerialize(value, ancestors = new Set()) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `string:${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return `boolean:${value}`;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'number:NaN';
    if (value === Infinity) return 'number:Infinity';
    if (value === -Infinity) return 'number:-Infinity';
    if (Object.is(value, -0)) return 'number:-0';
    return `number:${value}`;
  }
  if (typeof value === 'bigint') return `bigint:${value}`;
  if (typeof value !== 'object') return `${typeof value}:${String(value)}`;
  if (ancestors.has(value)) return 'circular';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `array:[${value.map((item) => stableSerialize(item, ancestors)).join(',')}]`;
    }
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key], ancestors)}`);
    return `object:{${entries.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

function choiceId(choice, index) {
  if (choice?.id === undefined || choice.id === null || String(choice.id) === '') {
    return `choice_${index + 1}`;
  }
  return String(choice.id);
}

function summarizeDecisionResponse(response) {
  if (!response || typeof response !== 'object') return { decision: 'invalid' };
  return {
    decision: String(response.decision || (response.choiceId !== undefined ? 'choice' : 'invalid')),
    ...(response.choiceId !== undefined ? { choiceId: String(response.choiceId) } : {}),
    ...(response.reason ? { reason: String(response.reason) } : {}),
  };
}

function summarizeValue(value, depth = 0) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') return value.slice(0, 2_000);
    return value;
  }
  if (depth >= 8) return '[TRUNCATED]';
  if (Buffer.isBuffer(value)) return { type: 'buffer', byteLength: value.length };
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => summarizeValue(item, depth + 1));
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 100)) {
    if (typeof child === 'function' || typeof child === 'symbol') continue;
    result[key] = summarizeValue(child, depth + 1);
  }
  return result;
}

function firstErrorLine(error) {
  return String(error?.message || error || 'unknown_error').split(/\r?\n/, 1)[0].slice(0, 2_000);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  IntentRuntime,
  IntentValidationError,
  normalizeIntent,
  validateDecision,
};
