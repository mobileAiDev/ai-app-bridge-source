'use strict';

const { ExecutionRecipe, RecipeValidationError, validatePlan } = require('./execution-recipe');

const ABSOLUTE_MAX_STEPS = 500;

class BatchValidationError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'BatchValidationError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Deep execution module behind the existing `batch` command.
 *
 * The MCP layer supplies small adapters for command classification and command
 * execution. This module owns validation, request ids, mutation retry safety,
 * scheduling, result classification, and the canonical Script response shape.
 */
class BatchExecutor {
  constructor({
    execute,
    classify,
    executionCore,
    sharedArgumentKeys = [],
    summarize = summarizeToolResult,
    createBatchId = defaultBatchId,
    now = Date.now,
    sleep,
  } = {}) {
    if (typeof execute !== 'function') throw new TypeError('execute is required');
    if (typeof classify !== 'function') throw new TypeError('classify is required');
    if (!executionCore || typeof executionCore.stepVerdict !== 'function') {
      throw new TypeError('executionCore is required');
    }
    if (!Array.isArray(sharedArgumentKeys)) throw new TypeError('sharedArgumentKeys must be an array');
    if (typeof summarize !== 'function') throw new TypeError('summarize must be a function');
    if (typeof createBatchId !== 'function') throw new TypeError('createBatchId must be a function');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.execute = execute;
    this.classify = classify;
    this.executionCore = executionCore;
    this.sharedArgumentKeys = [...new Set(sharedArgumentKeys.map(String))];
    this.summarize = summarize;
    this.createBatchId = createBatchId;
    this.now = now;
    this.recipe = new ExecutionRecipe({ now, ...(sleep ? { sleep } : {}) });
  }

  async run(args = {}, context = {}) {
    const startedAtMs = this.now();
    try {
      return await this.#run(args, startedAtMs, context);
    } catch (error) {
      if (!(error instanceof RecipeValidationError) && !(error instanceof BatchValidationError)) {
        throw error;
      }
      return {
        payload: validationPayload(error),
        isError: true,
      };
    }
  }

  async #run(args, startedAtMs, context) {
    const mode = args.mode ? String(args.mode) : 'serial';
    if (mode !== 'serial') throw new BatchValidationError('batch_mode_not_supported', { mode });

    const steps = Array.isArray(args.steps) ? args.steps : [];
    if (steps.length === 0) throw new BatchValidationError('batch_steps_required');
    const maxSteps = boundedInteger(args.maxSteps, 30, 1, ABSOLUTE_MAX_STEPS, 'invalid_max_steps', {
      maxSteps: args.maxSteps,
      absoluteMaxSteps: ABSOLUTE_MAX_STEPS,
    });
    if (steps.length > maxSteps) {
      throw new BatchValidationError('batch_too_many_steps', {
        stepCount: steps.length,
        maxSteps,
        absoluteMaxSteps: ABSOLUTE_MAX_STEPS,
      });
    }

    const defaults = plainObject(args.defaults) ? { ...args.defaults } : {};
    for (const key of this.sharedArgumentKeys) {
      if (args[key] !== undefined && defaults[key] === undefined) defaults[key] = args[key];
    }
    // A Script is a recipe, not one opaque business assertion. By default a
    // successful step means its command was dispatched successfully; callers
    // express semantic postconditions as explicit wait/read/decision steps.
    // Effect verification remains opt-in for mutating steps and automatically
    // requests the correlated post-action observation it requires.
    const verification = normalizeVerification(args.verification || defaults.verification || 'dispatch');
    const normalizedSteps = this.#normalizeSteps(steps);
    const stopOnError = args.stopOnError !== false;
    const includeRaw = Boolean(args.includeRaw);
    const maxRawChars = boundedInteger(
      args.maxRawChars,
      4_000,
      0,
      100_000,
      'invalid_max_raw_chars',
      { maxRawChars: args.maxRawChars },
    );
    const version = args.version === undefined ? 1 : Number(args.version);
    const planRevision = positiveRevision(context.planRevision);
    const stableRootRequestId = defaults.requestId
      || context.rootOperationId
      || context.rootActionId
      || args.operationId
      || args.batchId;
    const batchId = args.batchId
      || context.rootOperationId
      || context.rootActionId
      || args.operationId
      || stableRootRequestId
      || this.createBatchId();
    const requestRoot = stableRootRequestId || batchId;
    const rootOperationId = context.rootOperationId || context.rootActionId || args.operationId || batchId;
    const validated = validatePlan({
      version,
      steps: normalizedSteps,
      stopOnError,
      maxDurationMs: args.maxDurationMs,
    });
    this.#validateMutationRetries(validated.steps, defaults, stableRootRequestId);

    const execution = await this.recipe.run({
      version,
      steps: normalizedSteps,
      stopOnError,
      maxDurationMs: args.maxDurationMs,
    }, async ({ step, attempt, stepActionId, signal }) => {
      const stepStartedAtMs = this.now();
      const stepArgs = this.#stepArguments(defaults, step);
      const stepRequestId = this.#stepRequestId({
        defaults,
        step,
        attempt,
        requestRoot,
        planRevision,
      });
      if (present(stepRequestId)) stepArgs.requestId = stepRequestId;
      const mutation = Boolean(this.classify(step.command, stepArgs).mutation);
      const explicitStepVerification = step.verification
        || (plainObject(step.arguments) ? step.arguments.verification : undefined);
      const stepVerification = normalizeVerification(
        explicitStepVerification || (mutation ? verification : 'dispatch'),
      );
      // `verification` is also a shared run argument, so a Script-level value
      // is present in `stepArgs` after defaults are merged. Do not mistake that
      // inherited value for an explicit step override: reads default to dispatch,
      // while mutations inherit the Script-level mode. Pass the resolved mode to
      // the provider so its feedback verdict and the Script verdict stay aligned.
      stepArgs.verification = stepVerification;
      if (mutation && stepVerification === 'effect' && stepArgs.feedback === undefined) {
        stepArgs.feedback = 'full';
      }

      try {
        const toolResult = await this.execute(step.command, {
          ...stepArgs,
          ...(signal ? { executionSignal: signal } : {}),
          rootOperationId,
          rootActionId: rootOperationId,
          planRevision,
          stepActionId,
        });
        const parsed = parseToolResult(toolResult);
        const facts = compactStepFacts(parsed.payload?._feedback?.facts);
        const page = compactDecisionPage(step.command, parsed.payload, facts);
        const verdict = this.executionCore.stepVerdict(parsed, {
          verification: stepVerification,
        });
        const failed = verdict.status === 'failed';
        const durable = parsed.payload?._feedback?.dispatch?.durable === true;
        const retrySafety = mutationRetrySafety({ mutation, status: verdict.status, durable });
        const stepResult = {
          id: step.id,
          command: step.command,
          status: verdict.status,
          ok: verdict.passed,
          packageName: stepArgs.packageName,
          bundleId: stepArgs.bundleId,
          deviceId: stepArgs.deviceId,
          sessionId: stepArgs.sessionId,
          targetId: stepArgs.targetId,
          port: stepArgs.port,
          iosPort: stepArgs.iosPort,
          durationMs: Math.max(0, this.now() - stepStartedAtMs),
          rootOperationId,
          stepActionId,
          verdict,
          summary: this.summarize(parsed),
          ...(facts ? { facts } : {}),
        };
        if (failed) stepResult.error = parsed.payload?.error || firstTextLine(parsed.text) || 'command_failed';
        if (includeRaw) {
          stepResult.result = parsed.payload || undefined;
          stepResult.rawText = parsed.payload ? undefined : truncateText(parsed.text, maxRawChars);
        }
        return {
          status: verdict.status,
          value: parsed.payload || { text: parsed.text },
          result: stepResult,
          stepActionId,
          ...(facts ? { facts } : {}),
          ...(page ? { page } : {}),
          ...retrySafety,
        };
      } catch (error) {
        const parsed = {
          isError: true,
          payload: { ok: false, error: error.message || String(error) },
          text: error.message || String(error),
        };
        const verdict = this.executionCore.stepVerdict(parsed, {
          verification: stepVerification,
        });
        const retrySafety = mutationRetrySafety({ mutation, status: verdict.status, durable: false });
        return {
          status: verdict.status,
          value: parsed.payload,
          result: {
            id: step.id,
            command: step.command,
            status: verdict.status,
            ok: false,
            packageName: stepArgs.packageName,
            bundleId: stepArgs.bundleId,
            deviceId: stepArgs.deviceId,
            port: stepArgs.port,
            iosPort: stepArgs.iosPort,
            durationMs: Math.max(0, this.now() - stepStartedAtMs),
            rootOperationId,
            stepActionId,
            verdict,
            error: error.message || String(error),
          },
          stepActionId,
          ...retrySafety,
        };
      }
    }, {
      ...context,
      rootActionId: rootOperationId,
      planRevision,
      stepActionIdFor: ({ step, attempt }) => this.#stepActionId({
        rootOperationId,
        planRevision,
        step,
        attempt,
      }),
    });

    const requiredOk = execution.requiredFailed === 0 && !execution.deadlineExceeded;
    const payload = {
      ok: requiredOk,
      batchId,
      mode,
      version,
      requiredFailed: execution.requiredFailed,
      optionalFailed: execution.optionalFailed,
      deadlineExceeded: execution.deadlineExceeded,
      deadlineMode: 'soft',
      ...(execution.deadlineExceeded ? { error: 'batch_deadline_exceeded' } : {}),
      verification,
      stopOnError,
      stepCount: normalizedSteps.length,
      passed: execution.passed,
      failed: execution.failed,
      inconclusive: execution.inconclusive,
      ambiguous: execution.ambiguous,
      skipped: execution.skipped,
      durationMs: Math.max(execution.durationMs, this.now() - startedAtMs),
      ...(execution.pausedDurationMs > 0 ? { pausedDurationMs: execution.pausedDurationMs } : {}),
      steps: execution.results,
    };
    const hardFailure = execution.deadlineExceeded || execution.results.some((item) => (
      item.required !== false
      && ['failed', 'inconclusive', 'ambiguous'].includes(item.status)
    ));
    return { payload, isError: hardFailure };
  }

  #normalizeSteps(steps) {
    const normalized = [];
    const seenIds = new Set();
    for (let index = 0; index < steps.length; index += 1) {
      const rawStep = plainObject(steps[index]) ? steps[index] : {};
      const stepId = String(rawStep.id || `step_${index + 1}`);
      if (seenIds.has(stepId)) throw new BatchValidationError('duplicate_batch_step_id', { stepId });
      seenIds.add(stepId);
      if (Object.prototype.hasOwnProperty.call(rawStep, 'args')) {
        throw new BatchValidationError('unsupported_batch_step_args', {
          stepId,
          field: 'args',
          expectedField: 'arguments',
        });
      }
      if (rawStep.arguments !== undefined && !plainObject(rawStep.arguments)) {
        throw new BatchValidationError('invalid_batch_step_arguments', {
          stepId,
          field: 'arguments',
        });
      }
      if (rawStep.decision !== undefined) {
        normalized.push({ ...rawStep, id: stepId, command: 'decision' });
        continue;
      }
      const classification = this.classify(rawStep.command, {});
      if (!classification.known) {
        throw new BatchValidationError('unknown_batch_step_command', {
          stepId,
          command: rawStep.command || '',
        });
      }
      if (classification.nested) throw new BatchValidationError('nested_batch_not_supported', { stepId });
      normalized.push({ ...rawStep, id: stepId, command: classification.command });
    }
    return normalized;
  }

  #validateMutationRetries(steps, defaults, stableRootRequestId) {
    for (const step of steps) {
      if (step.decision) continue;
      const stepArgs = this.#stepArguments(defaults, step);
      if (!this.classify(step.command, stepArgs).mutation || step.retry.maxAttempts <= 1) continue;
      if (!step.retry.allowRedispatch) {
        throw new BatchValidationError('mutation_retry_requires_allow_redispatch', { stepId: step.id });
      }
      if (step.retry.on.some((status) => status !== 'failed')) {
        throw new BatchValidationError('unsafe_mutation_retry_status', {
          stepId: step.id,
          retryOn: step.retry.on,
        });
      }
      if (!present(stepArgs.requestId) && !present(stableRootRequestId)) {
        throw new BatchValidationError('mutation_retry_requires_request_id', { stepId: step.id });
      }
    }
  }

  #stepArguments(defaults, step) {
    const stepArguments = plainObject(step.arguments) ? step.arguments : {};
    const stepArgs = { ...defaults, ...stepArguments };
    for (const key of this.sharedArgumentKeys) {
      if (step[key] !== undefined) stepArgs[key] = step[key];
    }
    return stepArgs;
  }

  #stepRequestId({ defaults, step, attempt, requestRoot, planRevision }) {
    const stepArgs = this.#stepArguments(defaults, step);
    let requestId = stepArgs.requestId;
    if (!hasExplicitStepRequestId(step) && present(requestRoot)) {
      requestId = this.executionCore.deriveStepRequestId(
        requestRoot,
        `revision_${planRevision}_${step.id}`,
      );
    }
    if (attempt > 1 && present(requestId)) {
      requestId = this.executionCore.deriveStepRequestId(requestId, `attempt_${attempt}`);
    }
    return present(requestId) ? String(requestId) : null;
  }

  #stepActionId({ rootOperationId, planRevision, step, attempt }) {
    if (!present(rootOperationId)) return null;
    const encodedStepId = Buffer.from(String(step.id), 'utf8').toString('base64url');
    return `${String(rootOperationId)}/revision/${planRevision}/step/${encodedStepId}/attempt/${attempt}`;
  }
}

function positiveRevision(value) {
  const revision = value === undefined || value === null ? 1 : Number(value);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new BatchValidationError('invalid_plan_revision', { value });
  }
  return revision;
}

function compactStepFacts(facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return null;
  const references = facts.references && typeof facts.references === 'object'
    ? {
      tree: compactFactReference(facts.references.tree),
      screenshot: compactFactReference(facts.references.screenshot),
      action: compactFactReference(facts.references.action),
      all: Array.isArray(facts.references.all)
        ? facts.references.all.slice(0, 32).map(compactFactReference).filter(Boolean)
        : [],
    }
    : { tree: null, screenshot: null, action: null, all: [] };
  return {
    ok: facts.ok === true,
    coherent: facts.coherent !== false,
    decisionReady: facts.decisionReady !== false,
    ...(facts.decisionBlockReason ? { decisionBlockReason: String(facts.decisionBlockReason) } : {}),
    operationId: facts.operationId === undefined ? null : facts.operationId,
    targetId: facts.targetId === undefined ? null : boundedDecisionText(facts.targetId, 1_024),
    appId: facts.appId === undefined ? null : boundedDecisionText(facts.appId, 1_024),
    generation: facts.generation === undefined ? null : facts.generation,
    timestampMs: facts.timestampMs === undefined ? null : facts.timestampMs,
    references,
    queryRange: boundedFactValue(facts.queryRange),
    queries: boundedFactValue(facts.queries),
  };
}

const DECISION_PAGE_MAX_CORE_ELEMENTS = 25;
const DECISION_PAGE_MAX_CONTENT_BLOCKS = 9;
const DECISION_PAGE_MAX_TEXT_CHARACTERS = 800;

function compactDecisionPage(command, payload, facts) {
  if (!plainObject(payload)) return null;
  const source = command === 'page-summary'
    ? payload
    : payload._feedback?.ui?.snapshot?.page;
  if (!plainObject(source)) return null;

  const coreElements = boundedPageItems(
    source.coreElements,
    DECISION_PAGE_MAX_CORE_ELEMENTS,
    compactPageElement,
    'elements',
  );
  let remainingTextCharacters = DECISION_PAGE_MAX_TEXT_CHARACTERS;
  const contentPreview = boundedPageItems(
    source.contentPreview,
    DECISION_PAGE_MAX_CONTENT_BLOCKS,
    (block) => {
      const compact = compactPageContentBlock(block, remainingTextCharacters);
      remainingTextCharacters = Math.max(
        0,
        remainingTextCharacters - String(compact?.text || '').length,
      );
      return compact;
    },
    'text',
  );
  const evidenceSource = plainObject(source.evidence) ? source.evidence : {};
  const page = {
    generation: source.generation === undefined || source.generation === null
      ? (facts?.generation === undefined || facts?.generation === null
        ? null
        : boundedDecisionText(facts.generation, 512))
      : boundedDecisionText(source.generation, 512),
    changes: compactPageChanges(source.changes),
    coreElements,
    contentPreview,
    evidence: {
      tree: compactFactReference(evidenceSource.tree)
        || compactFactReference(facts?.references?.tree),
      screenshot: compactFactReference(evidenceSource.screenshot)
        || compactFactReference(facts?.references?.screenshot),
    },
  };
  return page.generation !== null
    || page.changes !== null
    || page.coreElements.length > 0
    || page.contentPreview.length > 0
    || page.evidence.tree
    || page.evidence.screenshot
    ? page
    : null;
}

function boundedPageItems(value, limit, project, scope) {
  if (!Array.isArray(value) || value.length === 0) return [];
  const selected = value.length <= limit
    ? value
    : [
      ...value.slice(0, Math.max(1, limit - 2)),
      {
        kind: 'omitted',
        scope,
        ...(scope === 'elements'
          ? { elementCount: value.length - (limit - 1) }
          : { textBlockCount: value.length - (limit - 1) }),
        reason: 'decision_context_budget',
      },
      value.at(-1),
    ];
  return selected.map(project).filter(Boolean);
}

function compactPageElement(value) {
  if (!plainObject(value)) return null;
  if (value.kind === 'omitted') return compactOmission(value, 'elements');
  return {
    kind: 'element',
    id: nullableBoundedText(value.id, 512),
    key: nullableBoundedText(value.key, 512),
    label: nullableBoundedText(value.label, 240),
    role: nullableBoundedText(value.role, 64),
    enabled: value.enabled !== false,
    actionable: value.actionable !== false,
    resourceId: nullableBoundedText(value.resourceId, 512),
    bounds: compactPageBounds(value.bounds),
    ...(value.secure === true ? { secure: true } : {}),
  };
}

function compactPageContentBlock(value, remainingTextCharacters) {
  if (!plainObject(value)) return null;
  if (value.kind === 'omitted') return compactOmission(value, 'text');
  const text = boundedDecisionText(value.text, Math.min(240, remainingTextCharacters));
  return {
    kind: 'text',
    key: nullableBoundedText(value.key, 512),
    role: nullableBoundedText(value.role, 64),
    text,
    bounds: compactPageBounds(value.bounds),
    truncated: value.truncated === true || String(value.text || '').length > text.length,
    ...(Number.isSafeInteger(Number(value.originalCharacterCount))
      ? { originalCharacterCount: Number(value.originalCharacterCount) }
      : {}),
  };
}

function compactOmission(value, fallbackScope) {
  const result = {
    kind: 'omitted',
    scope: nullableBoundedText(value.scope, 64) || fallbackScope,
    reason: nullableBoundedText(value.reason, 120) || 'summary_budget',
  };
  for (const key of ['elementCount', 'textBlockCount', 'characterCount']) {
    if (Number.isSafeInteger(Number(value[key])) && Number(value[key]) >= 0) {
      result[key] = Number(value[key]);
    }
  }
  return result;
}

function compactPageChanges(value) {
  if (!plainObject(value)) return null;
  const changes = {};
  for (const key of ['cause', 'trigger', 'reason', 'fromGeneration', 'toGeneration']) {
    if (value[key] !== undefined && value[key] !== null) {
      changes[key] = boundedDecisionText(value[key], 300);
    }
  }
  if (typeof value.coherent === 'boolean') changes.coherent = value.coherent;
  return Object.keys(changes).length > 0 ? changes : null;
}

function compactPageBounds(value) {
  if (!plainObject(value)) return null;
  const keys = ['left', 'top', 'right', 'bottom'];
  if (!keys.every((key) => Number.isFinite(Number(value[key])))) return null;
  return Object.fromEntries(keys.map((key) => [key, Number(value[key])]));
}

function compactFactReference(reference) {
  if (!plainObject(reference)) return null;
  const result = {};
  for (const key of ['factId', 'partition', 'stream', 'runtimeEpoch', 'actionId']) {
    if (reference[key] !== undefined && reference[key] !== null) {
      result[key] = boundedDecisionText(reference[key], 512);
    }
  }
  if (Number.isSafeInteger(Number(reference.globalSeq))) {
    result.globalSeq = Number(reference.globalSeq);
  }
  if (typeof reference.stored === 'boolean') result.stored = reference.stored;
  return Object.keys(result).length > 0 ? result : null;
}

function nullableBoundedText(value, maxChars) {
  return value === undefined || value === null ? null : boundedDecisionText(value, maxChars);
}

function boundedDecisionText(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  if (maxChars <= 3) return '.'.repeat(maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

function boundedFactValue(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.slice(0, 2_000);
  if (typeof value !== 'object') return value;
  if (depth >= 5) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => boundedFactValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 64).map(([key, child]) => [
    key,
    boundedFactValue(child, depth + 1),
  ]));
}

function mutationRetrySafety({ mutation, status, durable }) {
  if (!mutation) return { canRetry: true };
  if (status === 'ambiguous') {
    return { canRetry: false, retryBlockedReason: 'mutation_dispatch_ambiguous' };
  }
  if (status === 'failed' && durable) return { canRetry: true };
  if (status === 'failed') {
    return { canRetry: false, retryBlockedReason: 'durable_execution_ledger_required' };
  }
  return { canRetry: false };
}

function hasExplicitStepRequestId(step) {
  const stepArguments = plainObject(step.arguments) ? step.arguments : {};
  return Object.prototype.hasOwnProperty.call(stepArguments, 'requestId')
    || Object.prototype.hasOwnProperty.call(step, 'requestId');
}

function parseToolResult(toolResult) {
  const text = String(toolResult?.content?.[0]?.text || '');
  try {
    return { isError: Boolean(toolResult?.isError), text, payload: JSON.parse(text) };
  } catch (_) {
    return { isError: Boolean(toolResult?.isError), text, payload: null };
  }
}

function summarizeToolResult(parsed) {
  const payload = parsed.payload;
  if (!plainObject(payload)) return { text: truncateText(parsed.text, 500) };
  return { ok: payload.ok, error: payload.error || null };
}

function validationPayload(error) {
  const details = {};
  for (const key of [
    'version', 'stepId', 'status', 'path', 'retryOn', 'value', 'field', 'expectedField', 'unknownFields',
    'mode', 'command', 'stepCount', 'maxSteps', 'absoluteMaxSteps', 'maxRawChars',
  ]) {
    if (error[key] !== undefined) details[key] = error[key];
  }
  return { ok: false, error: error.code || error.message, ...details };
}

function boundedInteger(value, fallback, min, max, code, details = {}) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new BatchValidationError(code, details);
  }
  return number;
}

function firstTextLine(value) {
  return String(value || '').split(/\r?\n/, 1)[0];
}

function truncateText(value, maxChars) {
  const text = String(value ?? '');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}...`;
}

function normalizeVerification(value) {
  const mode = String(value || '').trim().toLowerCase();
  if (mode === 'dispatch' || mode === 'effect') return mode;
  throw new BatchValidationError('invalid_batch_verification', {
    field: 'verification',
    value,
  });
}

function present(value) {
  return value !== undefined && value !== null && String(value).length > 0;
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function defaultBatchId() {
  return `batch-${process.pid}-${Date.now()}`;
}

module.exports = {
  ABSOLUTE_MAX_STEPS,
  BatchExecutor,
  BatchValidationError,
  parseToolResult,
  validationPayload,
};
