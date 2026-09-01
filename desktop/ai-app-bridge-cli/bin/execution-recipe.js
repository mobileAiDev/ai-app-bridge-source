'use strict';

const { isDeepStrictEqual } = require('util');

const TERMINAL_STATUSES = new Set(['passed', 'failed', 'inconclusive', 'ambiguous', 'skipped']);
const RETRY_STATUSES = new Set(['failed', 'inconclusive', 'ambiguous']);
const UNSAFE_PATH_PARTS = new Set(['__proto__', 'prototype', 'constructor']);

class RecipeValidationError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'RecipeValidationError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Deep scheduling module behind the canonical Script schema.
 *
 * The interface is intentionally one operation: validate and execute a bounded
 * recipe through a caller-supplied step Adapter. Command dispatch, feedback,
 * and provider selection stay behind the existing ExecutionCore seam.
 */
class ExecutionRecipe {
  constructor({ now = Date.now, sleep = delay } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (typeof sleep !== 'function') throw new TypeError('sleep must be a function');
    this.now = now;
    this.sleep = sleep;
  }

  async run(plan, executeStep, context = {}) {
    if (typeof executeStep !== 'function') throw new TypeError('executeStep is required');
    const normalized = validatePlan(plan);
    const runtime = normalizeRuntimeContext(context);
    const startedAtMs = this.now();
    let deadlineAtMs = normalized.maxDurationMs === null
      ? null
      : startedAtMs + normalized.maxDurationMs;
    const records = new Map();
    const results = [];
    let adjacentFactSource = runtime.initialFacts
      ? { facts: runtime.initialFacts, trigger: { source: 'initial' } }
      : null;
    let stopped = false;
    let deadlineExceeded = false;
    let cancelledAfterDispatch = false;
    let pausedDurationMs = 0;

    emitRuntimeEvent(runtime, {
      type: 'script.started',
      phase: 'started',
      state: 'running',
      version: normalized.version,
      stepCount: normalized.steps.length,
      startedAtMs,
    });
    checkpointRuntime(runtime, {
      nextStepIndex: 0,
      phase: 'script_started',
      mutationInFlight: false,
      resumable: true,
    });

    for (let stepIndex = 0; stepIndex < normalized.steps.length; stepIndex += 1) {
      const step = normalized.steps[stepIndex];
      if (!cancelledAfterDispatch) throwIfCancelled(runtime, { stepId: step.id });
      if (cancelledAfterDispatch || stopped || deadlineExceeded) {
        const skipped = skippedResult(
          step,
          cancelledAfterDispatch
            ? 'cancel_requested_after_dispatch'
            : (deadlineExceeded ? 'batch_deadline_exceeded' : 'stopOnError'),
        );
        results.push(skipped);
        records.set(step.id, { command: step.command, status: skipped.status, value: null, result: skipped, facts: null, page: null });
        adjacentFactSource = null;
        emitStepEvent(runtime, step, 'script.step.skipped', {
          phase: 'skipped',
          state: 'running',
          status: 'skipped',
          reason: skipped.reason,
        });
        if (cancelledAfterDispatch) {
          checkpointRuntime(runtime, {
            stepIndex,
            nextStepIndex: stepIndex + 1,
            completedStepId: step.id,
            phase: 'step_skipped_after_cancel',
            mutationInFlight: false,
            resumable: false,
          });
        } else {
          checkpointCompletedStep(runtime, step, stepIndex, 'skipped');
        }
        continue;
      }
      if (step.when && !evaluateCondition(step.when, records)) {
        const skipped = skippedResult(step, 'condition_false');
        results.push(skipped);
        records.set(step.id, { command: step.command, status: skipped.status, value: null, result: skipped, facts: null, page: null });
        adjacentFactSource = null;
        emitStepEvent(runtime, step, 'script.step.skipped', {
          phase: 'skipped',
          state: 'running',
          status: 'skipped',
          reason: skipped.reason,
        });
        checkpointCompletedStep(runtime, step, stepIndex, 'skipped');
        continue;
      }
      if (deadlineAtMs !== null && this.now() >= deadlineAtMs) {
        deadlineExceeded = true;
        const skipped = skippedResult(step, 'batch_deadline_exceeded');
        results.push(skipped);
        records.set(step.id, { command: step.command, status: skipped.status, value: null, result: skipped, facts: null, page: null });
        adjacentFactSource = null;
        emitStepEvent(runtime, step, 'script.step.skipped', {
          phase: 'skipped',
          state: 'running',
          status: 'skipped',
          reason: skipped.reason,
        });
        checkpointCompletedStep(runtime, step, stepIndex, 'skipped');
        continue;
      }

      const attemptSummaries = [];
      const stepStartedAtMs = this.now();
      let stepPausedDurationMs = 0;
      let completed;
      for (let attempt = 1; attempt <= step.retry.maxAttempts; attempt += 1) {
        throwIfCancelled(runtime, { stepId: step.id, attempt });
        if (deadlineAtMs !== null && this.now() >= deadlineAtMs) {
          deadlineExceeded = true;
          break;
        }
        const stepActionId = resolveStepActionId(runtime, step, attempt);
        const safePointResult = await reachSafePoint(runtime, {
          phase: 'before_step_attempt',
          stepId: step.id,
          command: step.command,
          attempt,
          planRevision: runtime.planRevision,
        });
        const pausedAtSafePointMs = safePointPauseDuration(safePointResult);
        pausedDurationMs += pausedAtSafePointMs;
        stepPausedDurationMs += pausedAtSafePointMs;
        if (deadlineAtMs !== null) deadlineAtMs += pausedAtSafePointMs;
        throwIfCancelled(runtime, { stepId: step.id, attempt });
        const attemptStartedAtMs = this.now();
        if (step.decision) {
          checkpointRuntime(runtime, {
            stepIndex,
            stepId: step.id,
            ...(stepActionId ? { stepActionId } : {}),
            decisionStepId: step.id,
            phase: 'waiting_for_decision',
            attempt,
            mutationInFlight: false,
            resumable: true,
          });
        } else {
          await checkpointRuntime(runtime, {
            stepIndex,
            stepId: step.id,
            ...(stepActionId ? { stepActionId } : {}),
            phase: 'dispatching',
            attempt,
            mutationInFlight: true,
            resumable: false,
          }, { required: true });
          // The durable in-flight marker is written before provider dispatch.
          // A cancel that arrives while that barrier is being persisted is
          // still a definite pre-dispatch cancellation and must not call the
          // provider at all.
          throwIfCancelled(runtime, { stepId: step.id, attempt });
        }
        emitStepEvent(runtime, step, 'script.step.started', {
          phase: 'running',
          state: 'running',
          attempt,
          ...(stepActionId ? { stepActionId } : {}),
          maxAttempts: step.retry.maxAttempts,
          attemptStartedAtMs,
        });
        if (step.decision) {
          const decisionStartedAtMs = this.now();
          completed = await executeDecisionStep(step, runtime, decisionFactSource(step, records, adjacentFactSource));
          if (deadlineAtMs !== null) {
            deadlineAtMs += Math.max(0, this.now() - decisionStartedAtMs);
          }
        } else {
          try {
            completed = await executeStep({
              step,
              attempt,
              ...(stepActionId ? { stepActionId } : {}),
              maxAttempts: step.retry.maxAttempts,
              prior: readOnlyPrior(records),
              signal: runtime.signal,
              requestDecision: runtime.requestDecision,
              checkpoint: (value) => checkpointRuntime(runtime, {
                stepIndex,
                stepId: step.id,
                attempt,
                ...value,
              }),
            });
          } catch (error) {
            if (!runtime.signal?.aborted) throw error;
            completed = ambiguousCancelledDispatch(step, error);
          }
        }
        try {
          validateCompletedStep(completed, step.id);
        } catch (error) {
          if (step.decision || !runtime.signal?.aborted) throw error;
          completed = ambiguousCancelledDispatch(step, error);
        }
        const attemptCancelledAfterDispatch = !step.decision && runtime.signal?.aborted;
        if (attemptCancelledAfterDispatch) {
          completed = reconcileCancelledDispatch(completed, step);
          cancelledAfterDispatch = true;
        } else {
          throwIfCancelled(runtime, { stepId: step.id, attempt });
        }
        const attemptDurationMs = Math.max(0, this.now() - attemptStartedAtMs);
        attemptSummaries.push({
          attempt,
          status: completed.status,
          durationMs: attemptDurationMs,
        });
        emitStepEvent(runtime, step, 'script.step.completed', {
          phase: 'step_completed',
          state: 'running',
          attempt,
          ...(stepActionId ? { stepActionId } : {}),
          maxAttempts: step.retry.maxAttempts,
          status: completed.status,
          durationMs: attemptDurationMs,
          ...(completed.facts ? { facts: completed.facts } : {}),
          ...(completed.result?.dispatchOutcome ? {
            dispatchOutcome: completed.result.dispatchOutcome,
            receiptStatus: completed.result.receiptStatus,
          } : {}),
        });
        const shouldRetry = !cancelledAfterDispatch
          && attempt < step.retry.maxAttempts
          && step.retry.on.includes(completed.status)
          && completed.canRetry !== false;
        if (!shouldRetry) break;
        checkpointRuntime(runtime, {
          stepIndex,
          stepId: step.id,
          phase: 'retry_wait',
          attempt,
          mutationInFlight: false,
          resumable: false,
        });
        emitStepEvent(runtime, step, 'script.step.retrying', {
          phase: 'retrying',
          state: 'retrying',
          attempt,
          ...(stepActionId ? { stepActionId } : {}),
          nextAttempt: attempt + 1,
          maxAttempts: step.retry.maxAttempts,
          status: completed.status,
          delayMs: step.retry.delayMs,
        });
        if (step.retry.delayMs > 0) {
          if (deadlineAtMs !== null && this.now() + step.retry.delayMs >= deadlineAtMs) {
            deadlineExceeded = true;
            break;
          }
          await sleepWithCancellation(this.sleep(step.retry.delayMs), runtime);
        }
      }

      if (!completed) {
        const skipped = skippedResult(step, 'batch_deadline_exceeded');
        results.push(skipped);
        records.set(step.id, { command: step.command, status: skipped.status, value: null, result: skipped, facts: null, page: null });
        adjacentFactSource = null;
        emitStepEvent(runtime, step, 'script.step.skipped', {
          phase: 'skipped',
          state: 'running',
          status: 'skipped',
          reason: skipped.reason,
        });
        checkpointCompletedStep(runtime, step, stepIndex, 'skipped');
        continue;
      }
      const result = {
        ...completed.result,
        required: step.required,
        attemptCount: attemptSummaries.length,
        durationMs: Math.max(0, this.now() - stepStartedAtMs - stepPausedDurationMs),
        ...(stepPausedDurationMs > 0 ? { pausedDurationMs: stepPausedDurationMs } : {}),
        ...(attemptSummaries.length > 1 ? { attempts: attemptSummaries } : {}),
        ...(
          completed.canRetry === false
          && step.retry.maxAttempts > attemptSummaries.length
          && step.retry.on.includes(completed.status)
          ? { retrySuppressed: completed.retryBlockedReason || 'step_not_retryable' }
          : {}
        ),
      };
      results.push(result);
      records.set(step.id, {
        command: step.command,
        status: completed.status,
        value: completed.value,
        result,
        facts: completed.facts && typeof completed.facts === 'object' ? completed.facts : null,
        page: completed.page && typeof completed.page === 'object' ? completed.page : null,
      });
      adjacentFactSource = (
        completed.facts && typeof completed.facts === 'object'
        || completed.page && typeof completed.page === 'object'
      )
        ? {
          facts: completed.facts && typeof completed.facts === 'object' ? completed.facts : null,
          page: completed.page && typeof completed.page === 'object' ? completed.page : null,
          trigger: { stepId: String(step.id), command: String(step.command), status: completed.status },
        }
        : null;
      checkpointCompletedStep(runtime, step, stepIndex, completed.status);
      if (
        step.required
        && completed.status !== 'passed'
        && normalized.stopOnError
      ) {
        stopped = true;
      }
      if (deadlineAtMs !== null && this.now() >= deadlineAtMs) {
        // This is deliberately a soft deadline: an in-flight provider command
        // is allowed to finish, but no later command or retry may start.
        deadlineExceeded = true;
      }
    }

    const failed = countStatus(results, 'failed');
    const inconclusive = countStatus(results, 'inconclusive');
    const ambiguous = countStatus(results, 'ambiguous');
    const skipped = countStatus(results, 'skipped');
    const passed = countStatus(results, 'passed');
    const requiredFailed = results.filter((item) => (
      item.required !== false
      && ['failed', 'inconclusive', 'ambiguous'].includes(item.status)
    )).length;
    const optionalFailed = results.filter((item) => (
      item.required === false
      && ['failed', 'inconclusive', 'ambiguous'].includes(item.status)
    )).length;
    const outcome = {
      version: normalized.version,
      results,
      passed,
      failed,
      inconclusive,
      ambiguous,
      skipped,
      requiredFailed,
      optionalFailed,
      deadlineExceeded,
      durationMs: Math.max(0, this.now() - startedAtMs),
      pausedDurationMs,
    };
    emitRuntimeEvent(runtime, {
      type: 'script.completed',
      phase: 'completed',
      state: requiredFailed > 0 || deadlineExceeded ? 'inconclusive' : 'completed',
      passed,
      failed,
      inconclusive,
      ambiguous,
      skipped,
      requiredFailed,
      optionalFailed,
      deadlineExceeded,
      durationMs: outcome.durationMs,
      ...(pausedDurationMs > 0 ? { pausedDurationMs } : {}),
    });
    checkpointRuntime(runtime, {
      nextStepIndex: normalized.steps.length,
      completedStepId: normalized.steps.at(-1)?.id,
      phase: 'script_completed',
      mutationInFlight: false,
      resumable: false,
    });
    return outcome;
  }
}

class ExecutionCancelledError extends Error {
  constructor(reason = 'execution_cancelled', details = {}) {
    super(String(reason || 'execution_cancelled'));
    this.name = 'ExecutionCancelledError';
    this.code = 'execution_cancelled';
    Object.assign(this, details);
  }
}

function normalizeRuntimeContext(context) {
  if (context === undefined || context === null) return Object.freeze({});
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new TypeError('execution context must be an object');
  }
  if (context.recovery !== undefined && context.recovery !== null) {
    throw new RecipeValidationError('script_manual_resume_adapter_required', {
      autoReplayAllowed: false,
      nextStepIndex: context.recovery?.cursor?.nextStepIndex,
    });
  }
  if (context.emit !== undefined && typeof context.emit !== 'function') {
    throw new TypeError('execution context emit must be a function');
  }
  if (context.requestDecision !== undefined && typeof context.requestDecision !== 'function') {
    throw new TypeError('execution context requestDecision must be a function');
  }
  if (context.checkpoint !== undefined && typeof context.checkpoint !== 'function') {
    throw new TypeError('execution context checkpoint must be a function');
  }
  if (context.stepActionIdFor !== undefined && typeof context.stepActionIdFor !== 'function') {
    throw new TypeError('execution context stepActionIdFor must be a function');
  }
  if (context.safePoint !== undefined && typeof context.safePoint !== 'function') {
    throw new TypeError('execution context safePoint must be a function');
  }
  return Object.freeze({
    emit: context.emit,
    signal: context.signal,
    requestDecision: context.requestDecision,
    checkpoint: context.checkpoint,
    stepActionIdFor: context.stepActionIdFor,
    safePoint: context.safePoint,
    decisionFactsRequired: context.decisionFactsRequired === true,
    initialFacts: context.initialFacts && typeof context.initialFacts === 'object'
      ? context.initialFacts
      : null,
    rootActionId: context.rootActionId === undefined ? undefined : String(context.rootActionId),
    planRevision: Number.isInteger(Number(context.planRevision)) ? Number(context.planRevision) : 1,
  });
}

async function executeDecisionStep(step, runtime, factSource) {
  const facts = factSource?.facts || null;
  if (typeof runtime.requestDecision !== 'function') {
    const error = new RecipeValidationError('script_decision_provider_required', { stepId: step.id });
    throw error;
  }
  if (runtime.decisionFactsRequired && !usableDecisionFacts(facts)) {
    return {
      status: 'inconclusive',
      facts: facts || null,
      value: { decision: 'not_requested', reason: 'decision_fact_context_unavailable' },
      result: {
        id: step.id,
        command: 'decision',
        status: 'inconclusive',
        ok: false,
        reason: 'decision_fact_context_unavailable',
      },
    };
  }
  let response;
  do {
    response = await runtime.requestDecision({
      reason: step.decision.reason,
      choices: step.decision.choices.map((choice) => ({ ...choice })),
      ...(facts ? { facts } : {}),
      evidence: factSource?.evidence || {
        trigger: factSource?.trigger || { source: 'initial' },
        priorStatuses: {},
      },
    }, {
      timeoutMs: step.decision.timeoutMs,
      ...(step.decision.hardTimeoutMs !== null ? { hardTimeoutMs: step.decision.hardTimeoutMs } : {}),
    });
    throwIfCancelled(runtime, { stepId: step.id });
  } while (response?.decision === 'wait');

  if (response?.decision === 'cancel') {
    emitRuntimeEvent(runtime, {
      type: 'script.cancelled',
      phase: 'cancelled',
      state: 'cancelled',
      reason: String(response.reason || 'agent_cancelled'),
      stepId: step.id,
    });
    throw new ExecutionCancelledError(response.reason || 'agent_cancelled', { stepId: step.id });
  }
  if (response?.decision === 'timeout') {
    const timeoutReason = response.reason === 'decision_hard_timeout'
      ? 'decision_hard_timeout'
      : 'decision_timeout';
    return {
      status: 'inconclusive',
      value: { decision: 'timeout' },
      result: {
        id: step.id,
        command: 'decision',
        status: 'inconclusive',
        ok: false,
        reason: timeoutReason,
        decision: publicScriptDecision(response),
      },
    };
  }
  const choiceId = String(response?.choiceId || '');
  if (response?.decision !== 'choose' || !step.decision.choices.some((choice) => choice.id === choiceId)) {
    return {
      status: 'failed',
      value: { decision: 'invalid' },
      result: {
        id: step.id,
        command: 'decision',
        status: 'failed',
        ok: false,
        reason: 'invalid_decision_choice',
        decision: publicScriptDecision(response),
      },
    };
  }
  return {
    status: 'passed',
    value: { decision: 'choose', choiceId },
    result: {
      id: step.id,
      command: 'decision',
      status: 'passed',
      ok: true,
      decision: { decision: 'choose', choiceId },
    },
  };
}

function resolveStepActionId(runtime, step, attempt) {
  if (typeof runtime.stepActionIdFor !== 'function') return null;
  const value = runtime.stepActionIdFor({ step, attempt });
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

async function reachSafePoint(runtime, details) {
  if (typeof runtime.safePoint !== 'function') return;
  return runtime.safePoint(details);
}

function safePointPauseDuration(value) {
  const durationMs = Number(value?.pausedDurationMs);
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
}

function usableDecisionFacts(facts) {
  if (!facts || facts.ok !== true || !facts.references || typeof facts.references !== 'object') return false;
  if (facts.coherent === false || facts.decisionReady === false) return false;
  if (facts.references.tree?.factId || facts.references.screenshot?.factId) {
    return true;
  }
  return Array.isArray(facts.references.all)
    && facts.references.all.some((reference) => (
      reference?.factId
      && reference?.stored !== false
      && reference.partition !== 'action'
      && reference.stream !== 'execution'
      && reference.stream !== 'execution-progress'
    ));
}

function decisionFactSource(step, records, adjacentFactSource) {
  const triggerRecord = step.when ? records.get(String(step.when.step)) : null;
  const facts = step.when ? triggerRecord?.facts : adjacentFactSource?.facts;
  const page = step.when ? triggerRecord?.page : adjacentFactSource?.page;
  const trigger = step.when
    ? {
      stepId: String(step.when.step),
      command: String(triggerRecord?.command || ''),
      status: String(triggerRecord?.status || 'unknown'),
    }
    : adjacentFactSource?.trigger || { source: 'initial' };
  return {
    facts: facts || null,
    trigger,
    evidence: {
      trigger,
      priorStatuses: Object.fromEntries(
        [...records.entries()].slice(-64).map(([id, record]) => [String(id), String(record.status)]),
      ),
      ...(page && typeof page === 'object' ? { page } : {}),
    },
  };
}

function publicScriptDecision(response) {
  return {
    decision: String(response?.decision || 'invalid'),
    ...(response?.choiceId ? { choiceId: String(response.choiceId) } : {}),
    ...(response?.reason ? { reason: String(response.reason) } : {}),
  };
}

function checkpointCompletedStep(runtime, step, stepIndex, status) {
  checkpointRuntime(runtime, {
    stepIndex,
    nextStepIndex: stepIndex + 1,
    completedStepId: step.id,
    phase: 'step_completed',
    mutationInFlight: false,
    resumable: status !== 'ambiguous',
  });
}

function checkpointRuntime(runtime, checkpoint, { required = checkpoint?.mutationInFlight === true } = {}) {
  if (typeof runtime.checkpoint !== 'function') return;
  try {
    const pending = runtime.checkpoint(checkpoint);
    if (required) return pending;
    pending?.catch?.(() => {});
    return pending;
  } catch (error) {
    // Ordinary progress is best-effort. A mutation barrier is different: if
    // it is not durable, dispatch must not begin because replay safety would
    // be unknowable after a process restart.
    if (required) throw error;
    return undefined;
  }
}

function emitStepEvent(runtime, step, type, event) {
  emitRuntimeEvent(runtime, {
    type,
    stepId: String(step.id),
    command: String(step.command),
    required: step.required !== false,
    ...event,
  });
}

function emitRuntimeEvent(runtime, event) {
  if (typeof runtime.emit !== 'function') return;
  const payload = {
    ...(runtime.rootActionId ? { rootActionId: runtime.rootActionId } : {}),
    planRevision: runtime.planRevision,
    ...event,
  };
  try {
    const pending = runtime.emit(payload);
    pending?.catch?.(() => {});
  } catch (_) {
    // Progress persistence is deliberately best-effort and must not change the
    // execution outcome. Session status exposes persistence degradation.
  }
}

function throwIfCancelled(runtime, details = {}) {
  if (!runtime.signal?.aborted) return;
  emitRuntimeEvent(runtime, {
    type: 'script.cancelled',
    phase: 'cancelled',
    state: 'cancelled',
    reason: String(runtime.signal.reason || 'execution_cancelled'),
    ...details,
  });
  throw new ExecutionCancelledError(runtime.signal.reason, details);
}

function sleepWithCancellation(promise, runtime) {
  if (!runtime.signal) return promise;
  throwIfCancelled(runtime);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      try {
        throwIfCancelled(runtime);
      } catch (error) {
        reject(error);
      }
    };
    const cleanup = () => runtime.signal.removeEventListener('abort', onAbort);
    runtime.signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function validatePlan(plan = {}) {
  const version = plan.version === undefined ? 1 : Number(plan.version);
  if (version !== 1) {
    throw new RecipeValidationError('unsupported_batch_version', { version: plan.version });
  }
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const maxDurationMs = boundedInteger(plan.maxDurationMs, 120_000, 1, 300_000, 'invalid_batch_max_duration');
  const priorIds = new Set();
  const normalizedSteps = steps.map((rawStep) => {
    const step = { ...rawStep };
    const required = rawStep.required !== false;
    if (rawStep.when !== undefined) validateCondition(rawStep.when, priorIds);
    const decision = rawStep.decision !== undefined
      ? normalizeScriptDecision(rawStep, rawStep.id)
      : null;
    const retry = decision ? defaultRetry() : normalizeRetry(rawStep.retry, rawStep.id);
    priorIds.add(String(rawStep.id));
    return {
      ...step,
      ...(decision ? { command: 'decision', decision } : {}),
      required,
      retry,
    };
  });
  return {
    version,
    steps: normalizedSteps,
    stopOnError: plan.stopOnError !== false,
    maxDurationMs,
  };
}

function normalizeScriptDecision(step, stepId) {
  if (step.command !== undefined && String(step.command).trim() && String(step.command) !== 'decision') {
    throw new RecipeValidationError('decision_step_command_conflict', { stepId });
  }
  if (step.retry !== undefined) {
    throw new RecipeValidationError('decision_step_retry_not_supported', { stepId });
  }
  const value = step.decision;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RecipeValidationError('invalid_script_decision', { stepId });
  }
  rejectUnknownKeys(value, ['reason', 'choices', 'timeoutMs', 'hardTimeoutMs'], 'invalid_script_decision', { stepId });
  const choices = value.choices === undefined
    ? [{ id: 'continue', label: 'Continue' }]
    : value.choices;
  if (!Array.isArray(choices) || choices.length === 0 || choices.length > 32) {
    throw new RecipeValidationError('invalid_script_decision_choices', { stepId });
  }
  const seen = new Set();
  const normalizedChoices = choices.map((choice, index) => {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
      throw new RecipeValidationError('invalid_script_decision_choice', { stepId, choiceIndex: index });
    }
    rejectUnknownKeys(choice, ['id', 'label', 'description'], 'invalid_script_decision_choice', { stepId, choiceIndex: index });
    const id = String(choice.id || '').trim();
    if (!id || id.length > 160 || seen.has(id)) {
      throw new RecipeValidationError('invalid_script_decision_choice', { stepId, choiceIndex: index });
    }
    seen.add(id);
    return {
      id,
      label: String(choice.label || id).slice(0, 500),
      ...(choice.description ? { description: String(choice.description).slice(0, 1_000) } : {}),
    };
  });
  const timeoutMs = boundedInteger(
    value.timeoutMs,
    60_000,
    1,
    5 * 60_000,
    'invalid_script_decision_timeout',
    { stepId },
  );
  const hardTimeoutMs = value.hardTimeoutMs === undefined || value.hardTimeoutMs === null
    ? null
    : boundedInteger(
      value.hardTimeoutMs,
      null,
      timeoutMs,
      24 * 60 * 60_000,
      'invalid_script_decision_hard_timeout',
      { stepId },
    );
  return {
    reason: String(value.reason || 'script_decision_required').slice(0, 500),
    choices: normalizedChoices,
    timeoutMs,
    hardTimeoutMs,
  };
}

function normalizeRetry(value, stepId) {
  if (value === undefined || value === null) return defaultRetry();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RecipeValidationError('invalid_step_retry', { stepId });
  }
  rejectUnknownKeys(value, ['maxAttempts', 'delayMs', 'on', 'allowRedispatch'], 'invalid_step_retry', { stepId });
  const maxAttempts = boundedInteger(value.maxAttempts, 1, 1, 5, 'invalid_step_retry_attempts', { stepId });
  const delayMs = boundedInteger(value.delayMs, 0, 0, 5_000, 'invalid_step_retry_delay', { stepId });
  const requested = value.on === undefined ? ['failed'] : (Array.isArray(value.on) ? value.on : [value.on]);
  if (requested.length === 0 || requested.some((status) => !RETRY_STATUSES.has(String(status)))) {
    throw new RecipeValidationError('invalid_step_retry_status', { stepId, retryOn: value.on });
  }
  return {
    maxAttempts,
    delayMs,
    on: [...new Set(requested.map(String))],
    allowRedispatch: value.allowRedispatch === true,
  };
}

function defaultRetry() {
  return { maxAttempts: 1, delayMs: 0, on: ['failed'], allowRedispatch: false };
}

function validateCondition(condition, priorIds) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
    throw new RecipeValidationError('invalid_batch_condition');
  }
  rejectUnknownKeys(condition, ['step', 'status', 'match'], 'invalid_batch_condition');
  const stepId = String(condition.step || '');
  if (!stepId || !priorIds.has(stepId)) {
    throw new RecipeValidationError('invalid_batch_condition_reference', { stepId });
  }
  const statuses = condition.status === undefined
    ? []
    : (Array.isArray(condition.status) ? condition.status : [condition.status]).map(String);
  if (statuses.some((status) => !TERMINAL_STATUSES.has(status))) {
    throw new RecipeValidationError('invalid_batch_condition_status', { stepId, status: condition.status });
  }
  if (statuses.length === 0 && condition.match === undefined) {
    throw new RecipeValidationError('batch_condition_predicate_required', { stepId });
  }
  if (condition.match !== undefined) {
    if (!condition.match || typeof condition.match !== 'object' || Array.isArray(condition.match)) {
      throw new RecipeValidationError('invalid_batch_condition_match', { stepId });
    }
    rejectUnknownKeys(condition.match, ['path', 'equals'], 'invalid_batch_condition_match', { stepId });
    if (condition.match.path === undefined || !Object.prototype.hasOwnProperty.call(condition.match, 'equals')) {
      throw new RecipeValidationError('invalid_batch_condition_match', { stepId });
    }
    validatePath(condition.match.path);
  }
}

function evaluateCondition(condition, records) {
  const record = records.get(String(condition.step));
  if (!record) return false;
  const statuses = condition.status === undefined
    ? []
    : (Array.isArray(condition.status) ? condition.status : [condition.status]).map(String);
  if (statuses.length > 0 && !statuses.includes(record.status)) return false;
  if (condition.match === undefined) return true;
  const resolved = resolvePath(record.value, condition.match.path);
  return resolved.exists && isDeepStrictEqual(resolved.value, condition.match.equals);
}

function resolvePath(value, path) {
  const parts = validatePath(path);
  let current = value;
  for (const part of parts) {
    if (current === null || current === undefined || !Object.prototype.hasOwnProperty.call(Object(current), part)) {
      return { exists: false, value: undefined };
    }
    current = current[part];
  }
  return { exists: true, value: current };
}

function validatePath(path) {
  const parts = Array.isArray(path) ? path.map(String) : String(path).split('.');
  if (parts.length === 0 || parts.length > 20 || parts.some((part) => !part || UNSAFE_PATH_PARTS.has(part))) {
    throw new RecipeValidationError('invalid_batch_condition_path', { path });
  }
  return parts;
}

function validateCompletedStep(value, stepId) {
  if (!value || typeof value !== 'object' || !TERMINAL_STATUSES.has(value.status) || !value.result) {
    throw new TypeError(`step Adapter returned an invalid result for ${stepId}`);
  }
}

function ambiguousCancelledDispatch(step, error) {
  const message = firstErrorLine(error);
  return {
    status: 'ambiguous',
    value: { ok: false, error: message },
    result: {
      id: step.id,
      command: step.command,
      status: 'ambiguous',
      ok: false,
      reason: 'action_outcome_ambiguous_after_cancel',
      error: message,
      dispatchOutcome: 'ambiguous_after_cancel',
      receiptStatus: 'unavailable',
    },
    canRetry: false,
    retryBlockedReason: 'cancel_requested_after_dispatch',
  };
}

function reconcileCancelledDispatch(completed, step) {
  if (completed.result?.dispatchOutcome === 'ambiguous_after_cancel') return completed;
  const receiptStatus = String(completed.status || 'unknown');
  const dispatchStatus = String(completed.result?.verdict?.layers?.dispatch?.status || '').toLowerCase();
  const receiptCompleted = receiptStatus === 'passed'
    && (completed.result?.ok === true || dispatchStatus === 'completed');
  return {
    ...completed,
    status: 'ambiguous',
    result: {
      ...completed.result,
      id: completed.result.id || step.id,
      command: completed.result.command || step.command,
      status: 'ambiguous',
      ok: false,
      reason: receiptCompleted
        ? 'script_cancelled_after_completed_dispatch'
        : 'action_outcome_ambiguous_after_cancel',
      dispatchOutcome: receiptCompleted
        ? 'completed_after_cancel'
        : 'ambiguous_after_cancel',
      receiptStatus,
    },
    canRetry: false,
    retryBlockedReason: 'cancel_requested_after_dispatch',
  };
}

function firstErrorLine(error) {
  return String(error?.message || error || 'provider_dispatch_interrupted').split(/\r?\n/, 1)[0].slice(0, 2_000);
}

function skippedResult(step, reason) {
  return {
    id: step.id,
    command: step.command,
    status: 'skipped',
    ok: false,
    skipped: true,
    reason,
    required: step.required,
    attemptCount: 0,
  };
}

function readOnlyPrior(records) {
  return Object.freeze(Object.fromEntries([...records.entries()].map(([id, record]) => [id, Object.freeze({
    status: record.status,
    value: record.value,
  })])));
}

function countStatus(results, status) {
  return results.filter((item) => item.status === status).length;
}

function boundedInteger(value, fallback, min, max, code, details = {}) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new RecipeValidationError(code, { ...details, value });
  }
  return number;
}

function rejectUnknownKeys(value, allowed, code, details = {}) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new RecipeValidationError(code, { ...details, unknownFields: unknown });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  ExecutionCancelledError,
  ExecutionRecipe,
  RecipeValidationError,
  evaluateCondition,
  validatePlan,
};
