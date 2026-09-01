'use strict';

const { IntentRuntime } = require('./intent-runtime');

const DEFAULT_ALLOWED_COMMANDS = Object.freeze([
  'launch-app',
  'tap',
  'tap-text',
  'input-text',
  'hide-keyboard',
  'swipe',
  'keyevent',
  'permission-dialog',
  'flutter-action',
  'tap-flutter-text',
  'input-flutter-text',
  'scroll-flutter',
  'h5-click',
  'h5-input',
  'h5-scroll',
]);

const TARGET_KEYS = Object.freeze(['serial', 'packageName', 'port']);
const FOREGROUND_ATTRIBUTION_FAILURE_LIMIT = 3;
const BLOCKED_OBSERVATION_BACKOFF_STEPS = 3;
const RESERVED_ACTION_ARGUMENTS = new Set([
  'adb',
  'requestId',
  'operationId',
  'rootOperationId',
  'rootActionId',
  'stepActionId',
  'expectedForegroundPackageName',
  'expectedForegroundActivity',
  'expectedForegroundComponent',
  'observer',
  'observerChannels',
]);

/**
 * Generic managed Android UI task.
 *
 * The provider owns only safety, bounds, target locking, observation capture,
 * and dispatch. It deliberately does not infer whether a label means
 * "continue", whether a dialog is expected, or whether the user's goal is
 * complete. Those semantic decisions are supplied by the Agent through the
 * canonical durable decision channel.
 */
async function executeAndroidUiTaskIntent({
  input = {},
  observe,
  perform,
  emit,
  requestDecision,
  checkpoint,
  safePoint,
  recordObservation,
  requireDecisionFacts = false,
  signal,
  now = Date.now,
  sleep,
} = {}) {
  if (typeof observe !== 'function') throw new TypeError('observe is required');
  if (typeof perform !== 'function') throw new TypeError('perform is required');
  const spec = normalizeUiTaskInput(input);
  const runtime = new IntentRuntime({ now, ...(sleep ? { sleep } : {}) });
  const state = {
    terminalDecision: null,
    postActionSettle: null,
    lastSuccessfulCausalActionId: null,
    blockedObservation: null,
  };

  const adapter = {
    observe: async (context) => normalizeObservedPage(await observe({
      command: 'page-summary',
      arguments: pageSummaryArguments(spec, context, state),
    }, context)),
    observationKey: (observation) => JSON.stringify({
      generation: observation.generation,
      coherent: observation.coherent,
      decisionReady: observation.decisionReady,
      decisionBlockReason: observation.decisionBlockReason,
      source: observation.page.source,
    }),
    observationFactContext: (observation) => observation.facts,
    summarizeObservation: (observation) => observation.page,
    summarizeTransition: (transition) => compactChanges(transition),
    summarizeAction: (action) => summarizeAgentAction(action),
    summarizeReceipt: (receipt) => compactReceipt(receipt),
    perform: async (action, context) => {
      const actionIndex = Number(context.metrics.actions || 0) + 1;
      const surfaceLease = observedSurfaceLease(context.lastObservation);
      if (
        surfaceLease.external === true
        && APP_LOCAL_COMMANDS.has(action.command)
      ) {
        return normalizeActionReceipt({
          ok: false,
          error: 'ui_task_app_local_command_on_external_surface',
          reason: `Use a UIAutomator or device-level command for foreground package ${surfaceLease.expectedForegroundPackageName}.`,
          dispatch: 'not_dispatched',
          mutationDispatched: false,
        }, action);
      }
      const dispatched = {
        command: action.command,
        arguments: {
          ...action.arguments,
          ...spec.target,
          ...surfaceLease.arguments,
          ...(spec.observer === undefined ? {} : { observer: spec.observer }),
          ...(spec.observerChannels === undefined ? {} : { observerChannels: spec.observerChannels }),
          requestId: `${revisionScopedOperationId(spec)}/action/${actionIndex}`,
          rootOperationId: spec.operationId,
        },
      };
      const receipt = normalizeActionReceipt(await perform(dispatched, context), dispatched);
      if (receipt.ok === true) {
        state.lastSuccessfulCausalActionId = dispatched.arguments.requestId;
      } else if (receipt.mutationDispatched !== false) {
        // Unknown failed outcomes cannot authorize a later external surface.
        state.lastSuccessfulCausalActionId = null;
      }
      state.postActionSettle = receipt.ok === true
        ? postActionSettleBaseline(
          context.lastObservation,
          now(),
          spec.postActionSettleMs,
        )
        : null;
      return receipt;
    },
    isRetryableActionError: () => true,
    verify: async (context) => {
      if (!state.terminalDecision || state.terminalDecision.kind !== 'complete') {
        return { ok: false, reason: 'agent_completion_not_received' };
      }
      if (!usableFactContext(context.facts)) {
        return { ok: false, reason: 'completion_fact_context_unavailable' };
      }
      return {
        ok: true,
        decidedBy: 'agent',
        generation: context.facts.generation ?? null,
        goal: spec.goal,
      };
    },
  };

  const runtimeResult = await runtime.run({
    intent: {
      name: 'android.ui_task',
      version: '1',
      input: { goal: spec.goal, ...spec.target },
      pollIntervalMs: spec.pollIntervalMs,
      progressHeartbeatMs: spec.progressHeartbeatMs,
      decisionTimeoutMs: spec.decisionTimeoutMs,
      ...(spec.decisionHardTimeoutMs === null ? {} : { decisionHardTimeoutMs: spec.decisionHardTimeoutMs }),
      limits: spec.limits,
    },
    adapter,
    planner: ({ observation, context }) => planAgentUiDecision({
      observation,
      context,
      spec,
      state,
      nowMs: now(),
    }),
    emit,
    requestDecision,
    checkpoint,
    safePoint,
    recordObservation,
    requireDecisionFacts,
    signal,
  });

  return {
    ok: runtimeResult.ok === true,
    action: 'android.ui_task',
    goal: spec.goal,
    target: { ...spec.target },
    execution: runtimeResult,
  };
}

function planAgentUiDecision({ observation, context, spec, state, nowMs }) {
  if (observation.coherent === false || observation.decisionReady === false) {
    return blockedObservationDecision({ observation, spec, state });
  }
  state.blockedObservation = null;
  const settleDecision = postActionSettleDecision({ observation, spec, state, nowMs });
  if (settleDecision) return settleDecision;
  return {
    kind: 'decision',
    plan: 'agent_ui_decision',
    reason: 'ui_task_next_step',
    evidence: {
      goal: spec.goal,
      page: observation.page,
      lastAction: summarizeAgentAction(context.lastAction),
      lastReceipt: compactReceipt(context.lastReceipt),
      iteration: context.metrics.iterations,
    },
    choices: [
      {
        id: 'act',
        label: 'Perform UI action',
        description: 'payload: {"command":"tap|...","arguments":{...},"reason":"optional"}; target identity is locked by the operation. tap-flutter-text matches an exact visible label; for duplicates, pass a current page.coreElements[] key whose semanticHint is flutter_operable.',
        resolve: ({ payload }) => ({
          kind: 'action',
          plan: 'agent_selected_action',
          action: normalizeAgentAction(payload, spec),
        }),
      },
      {
        id: 'wait',
        label: 'Wait and observe again',
        description: 'optional payload: {"waitMs":number,"reason":"optional"}; no target mutation is dispatched.',
        resolve: ({ payload }) => ({
          kind: 'wait',
          reason: boundedReason(payload?.reason, 'agent_requested_wait'),
          waitMs: boundedInteger(payload?.waitMs ?? spec.pollIntervalMs, 10, 30_000, 'invalid_ui_task_wait'),
        }),
      },
      {
        id: 'finish',
        label: 'Finish goal',
        description: 'payload: {"reason":"goal_observed","result":{...}}; completion is attributed to the Agent and bound to current facts.',
        resolve: ({ payload }) => {
          const result = normalizeTerminalPayload(payload, 'goal_observed');
          state.terminalDecision = { kind: 'complete', ...result };
          return { kind: 'complete', ...result };
        },
      },
      {
        id: 'inconclusive',
        label: 'Stop inconclusive',
        description: 'payload: {"reason":"why evidence is insufficient","result":{...}}.',
        resolve: ({ payload }) => ({
          kind: 'inconclusive',
          ...normalizeTerminalPayload(payload, 'agent_marked_inconclusive'),
        }),
      },
      {
        id: 'fail',
        label: 'Fail goal',
        description: 'payload: {"reason":"why the goal failed","result":{...}}.',
        resolve: ({ payload }) => ({
          kind: 'fail',
          ...normalizeTerminalPayload(payload, 'agent_marked_failed'),
        }),
      },
    ],
  };
}

function blockedObservationDecision({ observation, spec, state }) {
  const reason = observation.decisionBlockReason || 'observation_not_decision_ready';
  const previous = state.blockedObservation;
  const consecutive = previous?.reason === reason
    ? previous.consecutive + 1
    : 1;
  state.blockedObservation = { reason, consecutive };

  // A foreground-less page cannot ever authorize a safe action. Retry twice
  // for a transient OEM probe miss, then stop instead of recapturing until the
  // generic observation/deadline budget is exhausted.
  if (
    reason === 'foreground_attribution_unavailable'
    && consecutive >= FOREGROUND_ATTRIBUTION_FAILURE_LIMIT
  ) {
    return {
      kind: 'inconclusive',
      plan: 'foreground_attribution_unavailable',
      reason,
      result: { consecutiveObservations: consecutive },
    };
  }

  return {
    kind: 'wait',
    plan: 'await_coherent_observation',
    reason,
    waitMs: blockedObservationWaitMs(spec.pollIntervalMs, consecutive),
  };
}

function blockedObservationWaitMs(pollIntervalMs, consecutive) {
  const exponent = Math.min(
    BLOCKED_OBSERVATION_BACKOFF_STEPS,
    Math.max(0, consecutive - 1),
  );
  return Math.min(30_000, pollIntervalMs * (2 ** exponent));
}

function postActionSettleBaseline(observation, acknowledgedAtMs, settleMs) {
  const generation = nullableString(observation?.generation);
  if (generation === null || settleMs === 0) return null;
  return {
    generation,
    pageIdentity: postActionPageIdentity(observation?.page),
    deadlineAtMs: acknowledgedAtMs + settleMs,
  };
}

function postActionSettleDecision({ observation, spec, state, nowMs }) {
  const baseline = state.postActionSettle;
  if (!baseline) return null;
  const generation = nullableString(observation?.generation);
  const pageIdentity = postActionPageIdentity(observation?.page);
  const generationChanged = generation !== null && generation !== baseline.generation;
  const pageChanged = pageIdentity !== null
    && baseline.pageIdentity !== null
    && pageIdentity !== baseline.pageIdentity;
  if (generationChanged || pageChanged) {
    state.postActionSettle = null;
    return null;
  }
  if (nowMs >= baseline.deadlineAtMs) {
    state.postActionSettle = null;
    return null;
  }
  return {
    kind: 'wait',
    plan: 'post_action_settle',
    reason: 'post_action_settle',
    waitMs: Math.min(spec.pollIntervalMs, baseline.deadlineAtMs - nowMs),
  };
}

function postActionPageIdentity(page) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return null;
  return JSON.stringify({
    source: page.source ?? null,
    foreground: page.foreground ?? null,
    page: page.page ?? null,
    coreElements: page.coreElements ?? [],
    contentPreview: page.contentPreview ?? [],
    omission: page.omission ?? null,
  });
}

function normalizeUiTaskInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw uiTaskError('invalid_ui_task_input');
  }
  const goal = String(value.goal || '').trim();
  if (!goal) throw uiTaskError('ui_task_goal_required');
  if (goal.length > 4_000) throw uiTaskError('ui_task_goal_too_long');
  const serial = String(value.serial || '').trim();
  const packageName = String(value.packageName || '').trim();
  if (!serial) throw uiTaskError('ui_task_serial_required');
  if (!packageName) throw uiTaskError('ui_task_package_required');
  const operationId = String(value.operationId || value.requestId || '').trim();
  if (!operationId) throw uiTaskError('ui_task_operation_id_required');
  const limits = value.limits && typeof value.limits === 'object' && !Array.isArray(value.limits)
    ? value.limits
    : {};
  const decisionTimeoutMs = boundedInteger(
    value.decisionTimeoutMs ?? 60_000,
    1,
    5 * 60_000,
    'invalid_ui_task_decision_timeout',
  );
  const decisionHardTimeoutMs = value.decisionHardTimeoutMs === undefined || value.decisionHardTimeoutMs === null
    ? null
    : boundedInteger(
      value.decisionHardTimeoutMs,
      decisionTimeoutMs,
      24 * 60 * 60_000,
      'invalid_ui_task_decision_hard_timeout',
    );
  const allowedCommands = normalizeAllowedCommands(value.allowedCommands);
  return {
    goal,
    operationId,
    planRevision: boundedInteger(value.planRevision ?? 1, 1, 1_000_000, 'invalid_ui_task_plan_revision'),
    target: {
      serial,
      packageName,
      ...(value.port === undefined ? {} : {
        port: boundedInteger(value.port, 1, 65_535, 'invalid_ui_task_port'),
      }),
    },
    allowedCommands,
    artifactDir: value.artifactDir,
    observer: value.observer,
    observerChannels: value.observerChannels,
    pageSummary: normalizePageSummaryOptions(value.pageSummary),
    pollIntervalMs: boundedInteger(value.pollIntervalMs ?? 250, 10, 30_000, 'invalid_ui_task_poll_interval'),
    postActionSettleMs: normalizePostActionSettleMs(value.postActionSettleMs),
    progressHeartbeatMs: boundedInteger(value.progressHeartbeatMs ?? 2_000, 100, 60_000, 'invalid_ui_task_heartbeat'),
    decisionTimeoutMs,
    decisionHardTimeoutMs,
    limits: {
      maxDurationMs: boundedInteger(limits.maxDurationMs ?? value.maxDurationMs ?? 10 * 60_000, 1, 30 * 60_000, 'invalid_ui_task_duration'),
      maxActions: boundedInteger(limits.maxActions ?? value.maxActions ?? 100, 0, 10_000, 'invalid_ui_task_action_budget'),
      maxObservations: boundedInteger(limits.maxObservations ?? value.maxObservations ?? 1_000, 1, 20_000, 'invalid_ui_task_observation_budget'),
      maxReplans: boundedInteger(limits.maxReplans ?? value.maxReplans ?? 1_000, 0, 10_000, 'invalid_ui_task_replan_budget'),
    },
  };
}

function normalizePostActionSettleMs(value) {
  const settleMs = value ?? 2_000;
  if (Number(settleMs) === 0) return 0;
  return boundedInteger(settleMs, 10, 30_000, 'invalid_ui_task_post_action_settle');
}

function normalizeAllowedCommands(value) {
  if (value === undefined || value === null) return new Set(DEFAULT_ALLOWED_COMMANDS);
  if (!Array.isArray(value) || value.length === 0) throw uiTaskError('invalid_ui_task_allowed_commands');
  const supported = new Set(DEFAULT_ALLOWED_COMMANDS);
  const commands = new Set();
  for (const raw of value) {
    const command = String(raw || '').trim();
    if (!supported.has(command)) throw uiTaskError('ui_task_command_not_allowed', { command });
    commands.add(command);
  }
  return commands;
}

function normalizePageSummaryOptions(value) {
  if (value === undefined || value === null) return { captureMode: 'fast' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw uiTaskError('invalid_ui_task_page_summary_options');
  }
  const result = {
    captureMode: normalizePageSummaryCaptureMode(value.captureMode),
  };
  for (const key of ['maxCoreElements', 'maxContentBlocks', 'maxTextCharacters', 'maxTextBlockCharacters']) {
    if (value[key] === undefined) continue;
    result[key] = boundedInteger(value[key], 1, 10_000, `invalid_ui_task_${key}`);
  }
  return result;
}

function normalizePageSummaryCaptureMode(value) {
  const mode = String(value ?? 'fast').trim().toLowerCase();
  if (mode === 'fast' || mode === 'decision') return 'fast';
  if (mode === 'full' || mode === 'audit') return 'full';
  throw uiTaskError('invalid_ui_task_page_summary_capture_mode', { captureMode: value });
}

function pageSummaryArguments(spec, context, state = {}) {
  const causalActionId = nullableString(state.lastSuccessfulCausalActionId);
  return {
    ...spec.target,
    ...(spec.artifactDir ? { artifactDir: spec.artifactDir } : {}),
    ...(spec.observer === undefined ? {} : { observer: spec.observer }),
    ...(spec.observerChannels === undefined ? {} : { observerChannels: spec.observerChannels }),
    ...spec.pageSummary,
    feedback: 'auto',
    requestId: `${revisionScopedOperationId(spec)}/observation/${context.metrics.iterations}`,
    rootOperationId: spec.operationId,
    ...(causalActionId ? {
      externalSurfaceLease: {
        operationId: spec.operationId,
        actionId: causalActionId,
      },
    } : {}),
  };
}

function revisionScopedOperationId(spec) {
  return spec.planRevision === 1
    ? spec.operationId
    : `${spec.operationId}/revision/${spec.planRevision}`;
}

function normalizeObservedPage(value) {
  const facts = value?._feedback?.facts && typeof value._feedback.facts === 'object'
    ? value._feedback.facts
    : null;
  const summaryReference = facts?.references?.summary;
  const durablePartial = value?.ok === false
    && value.inconclusive === true
    && value.decisionReady === false
    && facts?.persisted === true
    && summaryReference?.stream === 'page-summary'
    && summaryReference.stored !== false
    && Boolean(summaryReference.factId);
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || (value.ok !== true && !durablePartial)
  ) {
    const error = uiTaskError(value?.error || 'ui_task_observation_failed');
    if (value?.message) error.message = String(value.message).slice(0, 1_000);
    throw error;
  }
  const coherent = value.coherent !== false && facts?.coherent !== false;
  const foregroundAttributionUnavailable = value.surface?.attributionAvailable === false;
  const decisionReady = coherent
    && !foregroundAttributionUnavailable
    && value.decisionReady !== false
    && facts?.decisionReady !== false;
  const decisionBlockReason = foregroundAttributionUnavailable
    ? 'foreground_attribution_unavailable'
    : (value.decisionBlockReason || facts?.decisionBlockReason || null);
  return {
    generation: value.generation ?? facts?.generation ?? null,
    observedAtMs: value.observedAtMs ?? facts?.timestampMs ?? null,
    coherent,
    decisionReady,
    decisionBlockReason,
    facts,
    page: compactPageSummary(value, facts, decisionBlockReason),
    ...(value.changes && value.changes.coherent === false ? { transition: compactChanges(value.changes) } : {}),
  };
}

function normalizeAgentAction(payload, spec) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw uiTaskError('invalid_ui_task_action_payload');
  }
  const unknown = Object.keys(payload).filter((key) => !['command', 'arguments', 'reason'].includes(key));
  if (unknown.length > 0) throw uiTaskError('invalid_ui_task_action_payload', { unknownFields: unknown });
  const command = String(payload.command || '').trim();
  if (!spec.allowedCommands.has(command)) throw uiTaskError('ui_task_command_not_allowed', { command });
  const args = payload.arguments === undefined ? {} : payload.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw uiTaskError('invalid_ui_task_action_arguments');
  }
  for (const key of RESERVED_ACTION_ARGUMENTS) {
    if (args[key] !== undefined) throw uiTaskError('ui_task_reserved_action_argument', { argument: key });
  }
  for (const key of TARGET_KEYS) {
    if (args[key] === undefined) continue;
    if (spec.target[key] === undefined || String(args[key]) !== String(spec.target[key])) {
      throw uiTaskError('ui_task_target_override', { targetKey: key });
    }
  }
  if (command === 'launch-app' && args.component !== undefined) {
    const component = String(args.component || '').trim();
    if (!component.startsWith(`${spec.target.packageName}/`)) {
      throw uiTaskError('ui_task_target_override', { targetKey: 'component' });
    }
  }
  if (command === 'launch-app' && String(args.activity || '').includes('/')) {
    const activity = String(args.activity).trim();
    if (!activity.startsWith(`${spec.target.packageName}/`)) {
      throw uiTaskError('ui_task_target_override', { targetKey: 'activity' });
    }
  }
  return {
    command,
    arguments: { ...args, ...spec.target },
    ...(payload.reason ? { reason: boundedReason(payload.reason, 'agent_selected_action') } : {}),
  };
}

function normalizeActionReceipt(value, dispatched) {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const dispatchStatus = String(
    payload._feedback?.verdict?.layers?.dispatch?.status
      || payload._feedback?.dispatch?.status
      || payload.dispatch
      || '',
  ).toLowerCase();
  const ambiguous = payload.ambiguous === true || dispatchStatus === 'ambiguous';
  const ok = !ambiguous && payload.ok !== false && payload._toolError !== true && dispatchStatus !== 'failed';
  const mutationDispatched = payload.mutationDispatched === false
    || dispatchStatus === 'not_dispatched'
    || String(payload.error || '').startsWith('foreground_surface_')
    || payload.error === 'ui_task_app_local_command_on_external_surface'
    ? false
    : (payload.mutationDispatched === true ? true : null);
  return {
    ok,
    command: dispatched.command,
    ...(ambiguous ? { ambiguous: true, dispatch: 'ambiguous' } : {}),
    ...(!ok && !ambiguous ? { retryable: true } : {}),
    ...(mutationDispatched === null ? {} : { mutationDispatched }),
    ...(payload.error ? { error: String(payload.error).slice(0, 1_000) } : {}),
    ...(payload.reason ? { reason: String(payload.reason).slice(0, 1_000) } : {}),
    feedback: compactActionFeedback(payload._feedback),
  };
}

function normalizeTerminalPayload(value, fallbackReason) {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    reason: boundedReason(payload.reason, fallbackReason),
    ...(payload.result === undefined ? {} : { result: boundedJson(payload.result, 0) }),
  };
}

function compactPageSummary(value, facts, decisionBlockReason) {
  return {
    schemaVersion: Number(value.schemaVersion || 1),
    source: nullableString(value.source),
    generation: nullableString(value.generation ?? facts?.generation),
    observedAtMs: finiteNumber(value.observedAtMs ?? facts?.timestampMs),
    coherent: value.coherent !== false && facts?.coherent !== false,
    decisionReady: value.decisionReady !== false && facts?.decisionReady !== false,
    inconclusive: value.inconclusive === true,
    decisionBlockReason,
    foreground: compactForeground(value.foreground),
    surface: boundedJson(value.surface, 0),
    page: boundedJson(value.page, 0),
    coreElements: Array.isArray(value.coreElements)
      ? value.coreElements.slice(0, 32).map(compactUiElement)
      : [],
    contentPreview: Array.isArray(value.contentPreview)
      ? value.contentPreview.slice(0, 12).map(compactContentBlock)
      : [],
    omission: boundedJson(value.omission, 0),
    changes: compactChanges(value.changes),
    capture: boundedJson(value.capture, 0),
    evidence: {
      summary: compactFactReference(value.evidence?.summary ?? facts?.references?.summary),
      tree: compactFactReference(value.evidence?.tree ?? facts?.references?.tree),
      screenshot: compactFactReference(value.evidence?.screenshot ?? facts?.references?.screenshot),
    },
  };
}

const APP_LOCAL_COMMANDS = new Set([
  'tap-text',
  'tap-flutter-text',
  'input-flutter-text',
  'scroll-flutter',
  'flutter-action',
  'h5-click',
  'h5-input',
  'h5-scroll',
]);

function observedSurfaceLease(observation) {
  const foreground = observation?.page?.foreground;
  const packageName = nullableString(foreground?.packageName);
  const activity = nullableString(foreground?.activity);
  const component = nullableString(foreground?.component);
  const targetPackageName = nullableString(observation?.facts?.appId)
    || nullableString(observation?.page?.surface?.targetPackageName);
  const argumentsValue = {
    ...(packageName ? { expectedForegroundPackageName: packageName } : {}),
    ...(activity ? { expectedForegroundActivity: activity } : {}),
    ...(component ? { expectedForegroundComponent: component } : {}),
  };
  return {
    arguments: argumentsValue,
    expectedForegroundPackageName: packageName,
    external: Boolean(packageName && targetPackageName && packageName !== targetPackageName),
  };
}

function compactUiElement(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    kind: nullableString(value.kind),
    key: nullableString(value.key),
    label: boundedText(value.label, 240),
    role: nullableString(value.role),
    actionable: value.actionable === true,
    enabled: value.enabled !== false,
    bounds: compactBounds(value.bounds),
    resourceId: boundedText(value.resourceId, 240),
    semanticHint: nullableString(value.semanticHint),
    semanticConfidence: nullableString(value.semanticConfidence),
  };
}

function compactContentBlock(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    kind: nullableString(value.kind),
    key: nullableString(value.key),
    role: nullableString(value.role),
    text: boundedText(value.text, 320),
    count: finiteNumber(value.count),
    characterCount: finiteNumber(value.characterCount),
  };
}

function compactForeground(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    packageName: nullableString(value.packageName),
    activity: nullableString(value.activity),
    component: nullableString(value.component),
    windowType: nullableString(value.windowType),
  };
}

function compactChanges(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    cause: nullableString(value.cause ?? value.trigger),
    reason: nullableString(value.reason),
    coherent: value.coherent !== false,
    fromGeneration: nullableString(value.fromGeneration ?? value.from?.generation ?? value.from?.pageSignature),
    toGeneration: nullableString(value.toGeneration ?? value.to?.generation ?? value.to?.pageSignature),
  };
}

function compactFactReference(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const key of ['factId', 'partition', 'stream', 'runtimeEpoch', 'actionId']) {
    if (value[key] !== undefined && value[key] !== null) result[key] = String(value[key]).slice(0, 2_048);
  }
  if (Number.isSafeInteger(Number(value.globalSeq))) result.globalSeq = Number(value.globalSeq);
  return result.factId ? result : null;
}

function compactActionFeedback(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    status: nullableString(value.status),
    verdict: boundedJson(value.verdict, 0),
    facts: value.facts && typeof value.facts === 'object' ? {
      generation: nullableString(value.facts.generation),
      references: {
        action: compactFactReference(value.facts.references?.action),
        tree: compactFactReference(value.facts.references?.tree),
        screenshot: compactFactReference(value.facts.references?.screenshot),
      },
    } : null,
  };
}

function summarizeAgentAction(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    command: nullableString(value.command),
    reason: boundedText(value.reason, 500),
    arguments: summarizeActionArguments(value.arguments),
  };
}

function summarizeActionArguments(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 40)) {
    if (['text', 'value', 'payload'].includes(key)) {
      result[`${key}Length`] = typeof child === 'string'
        ? child.length
        : Buffer.byteLength(JSON.stringify(child ?? null), 'utf8');
      continue;
    }
    result[key] = boundedJson(child, 0);
  }
  return result;
}

function compactReceipt(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    ok: value.ok === true,
    command: nullableString(value.command),
    dispatch: nullableString(value.dispatch),
    ambiguous: value.ambiguous === true,
    retryable: value.retryable === true,
    error: boundedText(value.error, 1_000),
    reason: boundedText(value.reason, 1_000),
    feedback: compactActionFeedback(value.feedback),
  };
}

function compactBounds(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const key of ['left', 'top', 'right', 'bottom']) {
    if (Number.isFinite(Number(value[key]))) result[key] = Number(value[key]);
  }
  return Object.keys(result).length === 4 ? result : null;
}

function usableFactContext(value) {
  if (!value || value.ok !== true || value.coherent === false || value.decisionReady === false) return false;
  return Boolean(value.references?.tree?.factId || value.references?.screenshot?.factId);
}

function boundedJson(value, depth) {
  if (value === undefined || value === null) return value ?? null;
  if (typeof value === 'string') return value.slice(0, 1_000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[TRUNCATED]';
  if (Buffer.isBuffer(value)) return { type: 'buffer', byteLength: value.length };
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => boundedJson(item, depth + 1));
  if (typeof value !== 'object') return String(value).slice(0, 1_000);
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 40)) {
    if (/^(?:raw|xml|bytes|dataBase64|content)$/i.test(key)) continue;
    result[key] = boundedJson(child, depth + 1);
  }
  return result;
}

function boundedReason(value, fallback) {
  const reason = String(value || fallback).trim();
  return (reason || fallback).slice(0, 1_000);
}

function boundedText(value, maxLength) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, maxLength);
}

function nullableString(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value).slice(0, 1_000);
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function boundedInteger(value, min, max, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw uiTaskError(code, { value });
  return number;
}

function uiTaskError(code, details = {}) {
  const error = new TypeError(code);
  error.code = code;
  Object.assign(error, details);
  return error;
}

module.exports = {
  DEFAULT_ALLOWED_COMMANDS,
  executeAndroidUiTaskIntent,
  normalizeAgentAction,
  normalizeObservedPage,
  normalizeUiTaskInput,
  planAgentUiDecision,
};
