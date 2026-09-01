'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  IntentRuntime,
} = require('../bin/intent-runtime');

test('a delayed scanner remains observable for ten seconds and completes only after verification', async () => {
  const clock = fakeClock();
  const events = [];
  let verified = false;
  const trackedSignal = trackedAbortSignal(new AbortController().signal);
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: {
      name: 'android.install_apk',
      pollIntervalMs: 1_000,
      progressHeartbeatMs: 2_000,
      limits: { maxDurationMs: 15_000, maxObservations: 20 },
    },
    adapter: {
      observe: async () => clock.now() < 10_000
        ? { stage: 'security_scan', dialog: { visible: true, progress: 'indeterminate' } }
        : { stage: 'package_installed', dialog: { visible: false } },
      perform: async () => ({ ok: true }),
      verify: async () => {
        verified = true;
        return { ok: clock.now() >= 10_000, packagePresent: true };
      },
    },
    planner: async ({ observation }) => observation.stage === 'package_installed'
      ? { kind: 'complete', reason: 'installer_finished' }
      : { kind: 'wait', reason: 'security_scan_running', waitMs: 1_000, plan: 'wait_for_scan' },
    emit: (event) => events.push(event),
    signal: trackedSignal,
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.ok, true);
  assert.equal(verified, true);
  assert.equal(clock.now(), 10_000);
  assert.equal(result.metrics.waits, 10);
  assert.equal(result.metrics.observationAttempts, 11);
  assert.equal(trackedSignal.listenerCount(), 0);
  assert.ok(events.some((event) => event.type === 'intent.waiting' && event.reason === 'security_scan_running'));
  assert.ok(events.some((event) => event.type === 'intent.observation.heartbeat'));
  assert.equal(events.at(-1).type, 'intent.completed');
});

test('nested UI changes are not coalesced as unchanged observations', async () => {
  const clock = fakeClock();
  const events = [];
  let attempt = 0;
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: {
      name: 'nested-ui-change',
      pollIntervalMs: 10,
      progressHeartbeatMs: 1_000,
      limits: { maxDurationMs: 1_000 },
    },
    adapter: {
      observe: async () => {
        attempt += 1;
        return {
          screen: {
            dialog: { state: attempt === 1 ? 'scanning' : 'confirmable' },
          },
        };
      },
      perform: async () => ({ ok: true }),
    },
    planner: async () => attempt === 1
      ? { kind: 'wait', waitMs: 10 }
      : { kind: 'complete' },
    emit: (event) => events.push(event),
  });

  assert.equal(result.status, 'completed');
  const changed = events.filter((event) => event.type === 'intent.observation.changed');
  assert.equal(changed.length, 2);
  assert.equal(changed[0].observation.screen.dialog.state, 'scanning');
  assert.equal(changed[1].observation.screen.dialog.state, 'confirmable');
});

test('an autonomous UI transition is reported as progress even when its capture is incoherent', async () => {
  const clock = fakeClock();
  const events = [];
  let attempt = 0;
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: {
      name: 'autonomous-ui-transition',
      pollIntervalMs: 10,
      limits: { maxDurationMs: 1_000 },
    },
    adapter: {
      observe: async () => {
        attempt += 1;
        if (attempt > 1) return { stage: 'risk_result', coherent: true };
        return {
          stage: 'transitioning',
          coherent: false,
          transition: {
            cause: 'autonomous',
            reason: 'capture_generation_changed',
            from: { surface: 'security_scan', capturedAtMs: 100 },
            to: { surface: 'risk_result', capturedAtMs: 130 },
          },
        };
      },
      perform: async () => {
        assert.fail('an incoherent observation must never dispatch an action');
      },
      summarizeObservation: (observation) => ({
        stage: observation.stage,
        coherent: observation.coherent,
        transition: observation.transition,
      }),
    },
    planner: async ({ observation }) => observation.coherent
      ? { kind: 'complete', reason: 'stable_destination_observed' }
      : { kind: 'wait', reason: 'capture_generation_changed', waitMs: 10 },
    emit: (event) => events.push(event),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.metrics.transitions, 1);
  const transition = events.find((event) => event.type === 'intent.observation.transition');
  assert.deepEqual(transition, {
    intent: 'autonomous-ui-transition',
    intentVersion: '1',
    type: 'intent.observation.transition',
    phase: 'observing',
    state: 'running',
    cause: 'autonomous',
    coherent: false,
    transition: {
      cause: 'autonomous',
      reason: 'capture_generation_changed',
      from: { surface: 'security_scan', capturedAtMs: 100 },
      to: { surface: 'risk_result', capturedAtMs: 130 },
    },
  });
  assert.ok(events.some((event) => event.type === 'intent.waiting'
    && event.reason === 'capture_generation_changed'));
  assert.equal(events.at(-1).type, 'intent.completed');
});

test('a confusing confirmation surface pauses for a decision and performs only the selected action', async () => {
  const clock = fakeClock();
  const events = [];
  const performed = [];
  let installed = false;
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: { name: 'android.install_apk' },
    adapter: {
      observe: async () => installed
        ? { stage: 'installed' }
        : {
          stage: 'confirmation',
          buttons: [
            { resourceId: 'android:id/button1', text: '取消安装' },
            { resourceId: 'android:id/button2', text: '继续安装' },
          ],
        },
      perform: async (action, context) => {
        assert.equal(context.intent.name, 'android.install_apk');
        performed.push(action.id);
        installed = action.id === 'confirm_install';
        return { ok: installed, tappedResourceId: action.resourceId };
      },
      verify: async () => ({ ok: installed, packagePresent: installed }),
    },
    planner: async ({ observation }) => observation.stage === 'installed'
      ? { kind: 'complete', reason: 'installed' }
      : {
        kind: 'decision',
        plan: 'installer_confirmation',
        reason: 'ambiguous_installer_controls',
        evidence: observation,
        choices: [
          {
            id: 'install',
            label: 'Continue installation',
            action: { id: 'confirm_install', resourceId: 'android:id/button2' },
          },
          {
            id: 'cancel',
            label: 'Cancel installation',
            kind: 'cancel',
          },
        ],
      },
    requestDecision: async (request) => {
      assert.equal(request.reason, 'ambiguous_installer_controls');
      assert.deepEqual(request.choices.map((choice) => choice.id), ['install', 'cancel']);
      assert.ok(request.choices.every((choice) => !Object.hasOwn(choice, 'action')));
      return { decision: 'choice', choiceId: 'install' };
    },
    emit: (event) => events.push(event),
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(performed, ['confirm_install']);
  assert.ok(events.some((event) => event.type === 'intent.decision.required'));
  assert.ok(events.some((event) => event.type === 'intent.decision.resolved'
    && event.decision.choiceId === 'install'));
  assert.ok(events.some((event) => event.type === 'intent.action.completed'));
});

test('agent decision latency pauses the Intent execution budget and forwards only an explicit hard timeout', async () => {
  const clock = fakeClock();
  let completed = false;
  let decisionOptions;
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: {
      name: 'durable-managed-decision',
      decisionTimeoutMs: 50,
      decisionHardTimeoutMs: 500,
      limits: { maxDurationMs: 100, maxObservations: 5 },
    },
    adapter: {
      observe: async () => ({ completed }),
      perform: async () => {
        completed = true;
        return { ok: true };
      },
      verify: async () => ({ ok: completed }),
    },
    planner: async ({ observation }) => observation.completed
      ? { kind: 'complete' }
      : {
        kind: 'decision',
        choices: [{ id: 'continue', label: 'Continue', action: { type: 'tap' } }],
      },
    requestDecision: async (_request, options) => {
      decisionOptions = options;
      await clock.sleep(200);
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(completed, true);
  assert.deepEqual(decisionOptions, { timeoutMs: 50, hardTimeoutMs: 500 });
  assert.equal(clock.now(), 200);
});

test('Agent intervention pause does not exhaust the Intent execution deadline', async () => {
  const clock = fakeClock();
  const runtime = new IntentRuntime(clock);
  const result = await runtime.run({
    intent: {
      name: 'autonomous-agent-intervention',
      limits: { maxDurationMs: 100, maxObservations: 2 },
    },
    adapter: {
      observe: async () => ({ ready: true }),
      perform: async () => ({ ok: true }),
    },
    planner: async () => ({ kind: 'complete', reason: 'state_verified' }),
    safePoint: async () => {
      await clock.sleep(250_000);
      return { resumed: true, pausedDurationMs: 250_000 };
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.metrics.pauseWaitMs, 250_000);
  assert.equal(clock.now(), 250_000);
});

test('an Intent reports the explicit agent decision hard timeout without mutating the target', async () => {
  let performed = 0;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'bounded-agent-decision' },
    adapter: {
      observe: async () => ({ ready: true }),
      perform: async () => { performed += 1; return { ok: true }; },
    },
    planner: async () => ({
      kind: 'decision',
      choices: [{ id: 'continue', label: 'Continue', action: { type: 'tap' } }],
    }),
    requestDecision: async () => ({ decision: 'timeout', reason: 'decision_hard_timeout' }),
  });

  assert.equal(result.status, 'inconclusive');
  assert.equal(result.reason, 'agent_decision_hard_timeout');
  assert.equal(performed, 0);
});

test('a managed decision carries the persisted observation generation, references, and query range', async () => {
  let completed = false;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'fact-bound-decision' },
    adapter: {
      observe: async () => ({
        generation: completed ? 'page-2' : 'page-1',
        observedAtMs: 100,
        evidence: [{ command: 'uia-tree', result: { ok: true, nodes: [] } }],
        done: completed,
      }),
      summarizeObservation: (observation, context) => ({
        generation: observation.generation,
        factId: context.facts?.references?.tree?.factId || null,
      }),
      perform: async () => { completed = true; return { ok: true }; },
    },
    planner: async ({ observation }) => observation.done
      ? { kind: 'complete' }
      : {
        kind: 'decision',
        reason: 'choose_next_step',
        choices: [{ id: 'continue', label: 'Continue', action: { type: 'tap' } }],
      },
    recordObservation: async ({ generation, observedAtMs, evidence }) => ({
      ok: true,
      operationId: 'flow-1',
      generation,
      timestampMs: observedAtMs,
      references: { tree: { factId: 'aibf1.tree-1' }, screenshot: null, all: evidence },
      queryRange: { actionId: 'flow-1', fromObservedAtMs: 100, toObservedAtMs: 100 },
      queries: { tree: { command: 'uia-tree', factId: 'aibf1.tree-1' } },
    }),
    requireDecisionFacts: true,
    requestDecision: async (request) => {
      assert.equal(request.facts.operationId, 'flow-1');
      assert.equal(request.facts.generation, 'page-1');
      assert.equal(request.facts.references.tree.factId, 'aibf1.tree-1');
      assert.equal(request.facts.queryRange.actionId, 'flow-1');
      return { decision: 'choice', choiceId: 'continue' };
    },
  });

  assert.equal(result.status, 'completed');
});

test('a managed decision fails closed when its observation facts were not persisted', async () => {
  let decisionRequests = 0;
  let actions = 0;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'fact-persistence-required' },
    adapter: {
      observe: async () => ({ generation: 'page-1' }),
      perform: async () => { actions += 1; return { ok: true }; },
    },
    planner: async () => ({
      kind: 'decision',
      choices: [{ id: 'continue', label: 'Continue', action: { type: 'tap' } }],
    }),
    recordObservation: async () => ({ ok: false, error: 'fact_store_full' }),
    requireDecisionFacts: true,
    requestDecision: async () => { decisionRequests += 1; return { decision: 'choice', choiceId: 'continue' }; },
  });

  assert.equal(result.status, 'inconclusive');
  assert.equal(result.reason, 'decision_fact_context_unavailable');
  assert.equal(decisionRequests, 0);
  assert.equal(actions, 0);
});

test('a required decision without a decision channel is safely inconclusive and never acts', async () => {
  let performed = 0;
  const events = [];
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'unknown-system-dialog' },
    adapter: {
      observe: async () => ({ buttons: ['Allow', 'Deny'] }),
      perform: async () => { performed += 1; return { ok: true }; },
    },
    planner: async () => ({
      kind: 'decision',
      reason: 'agent_decision_required',
      choices: [
        { id: 'allow', label: 'Allow', action: { type: 'tap', target: 'allow' } },
        { id: 'deny', label: 'Deny', action: { type: 'tap', target: 'deny' } },
      ],
    }),
    emit: (event) => events.push(event),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.reason, 'agent_decision_required');
  assert.equal(performed, 0);
  assert.deepEqual(result.result.choices.map((choice) => choice.id), ['allow', 'deny']);
  assert.ok(events.some((event) => event.type === 'intent.decision.required'));
});

test('observation, action, and replan budgets stop unbounded execution', async (t) => {
  await t.test('failed observations consume the observation budget', async () => {
    const clock = fakeClock();
    let observations = 0;
    const runtime = new IntentRuntime(clock);
    const result = await runtime.run({
      intent: {
        name: 'unobservable-app',
        pollIntervalMs: 10,
        limits: { maxDurationMs: 1_000, maxObservations: 3 },
      },
      adapter: {
        observe: async () => { observations += 1; throw new Error('uia unavailable'); },
        perform: async () => ({ ok: true }),
      },
      planner: async () => ({ kind: 'complete' }),
    });

    assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, 'observation_budget_exhausted');
    assert.equal(observations, 3);
    assert.equal(result.metrics.observationAttempts, 3);
    assert.equal(result.metrics.observationFailures, 3);
    assert.equal(result.metrics.waits, 2);
  });

  await t.test('the action budget prevents an extra device mutation', async () => {
    let performed = 0;
    const summaryContexts = [];
    const runtime = new IntentRuntime();
    const result = await runtime.run({
      intent: { name: 'bounded-actions', limits: { maxActions: 1 } },
      adapter: {
        observe: async () => ({ done: false }),
        perform: async () => { performed += 1; return { ok: true }; },
        summarizeAction: (action, context) => {
          summaryContexts.push(context);
          return { type: action.type };
        },
      },
      planner: async () => ({ kind: 'action', plan: 'repeat', action: { type: 'tap' } }),
    });

    assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, 'action_budget_exhausted');
    assert.equal(performed, 1);
    assert.ok(summaryContexts.length >= 2);
    assert.ok(summaryContexts.every((context) => context.intent.name === 'bounded-actions'));
  });

  await t.test('a changed plan cannot exceed the replan budget', async () => {
    const clock = fakeClock();
    let observations = 0;
    const runtime = new IntentRuntime(clock);
    const result = await runtime.run({
      intent: {
        name: 'bounded-replans',
        pollIntervalMs: 10,
        limits: { maxDurationMs: 1_000, maxReplans: 0 },
      },
      adapter: {
        observe: async () => ({ sequence: ++observations }),
        perform: async () => ({ ok: true }),
      },
      planner: async () => observations === 1
        ? { kind: 'wait', plan: 'wait', waitMs: 10 }
        : { kind: 'complete', plan: 'finish' },
    });

    assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, 'replan_budget_exhausted');
    assert.equal(result.metrics.replans, 1);
  });
});

test('cancellation interrupts a wait and removes the AbortSignal listener', async () => {
  const controller = new AbortController();
  const trackedSignal = trackedAbortSignal(controller.signal);
  let sleepStarted;
  const started = new Promise((resolve) => { sleepStarted = resolve; });
  const runtime = new IntentRuntime({
    now: Date.now,
    sleep: async () => {
      sleepStarted();
      return new Promise(() => {});
    },
  });
  const pending = runtime.run({
    intent: { name: 'cancel-wait' },
    adapter: {
      observe: async () => ({ stage: 'waiting' }),
      perform: async () => ({ ok: true }),
    },
    planner: async () => ({ kind: 'wait', waitMs: 500 }),
    signal: trackedSignal,
  });

  await started;
  assert.equal(trackedSignal.listenerCount(), 1);
  controller.abort('test_cancel');
  const result = await pending;

  assert.equal(result.status, 'cancelled');
  assert.equal(result.reason, 'cancelled');
  assert.equal(trackedSignal.listenerCount(), 0);
});

test('goal verification runs before adapter close and prevents a false success', async () => {
  const order = [];
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'verify-order' },
    adapter: {
      observe: async () => ({ apparentSuccess: true }),
      perform: async () => ({ ok: true }),
      verify: async () => {
        order.push('verify');
        return { ok: false, inconclusive: false, reason: 'package_not_present' };
      },
      close: async (_context, terminal) => {
        order.push('close');
        assert.equal(terminal.state, 'failed');
      },
    },
    planner: async () => ({ kind: 'complete', reason: 'ui_claimed_success' }),
  });

  assert.deepEqual(order, ['verify', 'close']);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'package_not_present');
});

test('a progress sink failure degrades observability without failing the intent', async () => {
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'progress-degraded' },
    adapter: {
      observe: async () => ({ done: true }),
      perform: async () => ({ ok: true }),
      verify: async () => ({ ok: true }),
    },
    planner: async () => ({ kind: 'complete' }),
    emit: () => { throw new Error('fact store unavailable'); },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.ok, true);
  assert.ok(result.metrics.progressErrors > 0);
});

test('an Intent persists an unsafe barrier before acting and a safe cursor after a known receipt', async () => {
  const checkpoints = [];
  const order = [];
  let completed = false;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'durable-action' },
    adapter: {
      observe: async () => ({ completed }),
      perform: async () => {
        order.push('perform');
        completed = true;
        return { ok: true, dispatch: 'confirmed' };
      },
      verify: async () => ({ ok: completed }),
    },
    planner: async ({ observation }) => observation.completed
      ? { kind: 'complete' }
      : { kind: 'action', plan: 'submit', action: { type: 'tap' } },
    checkpoint: async (checkpoint) => {
      order.push(`checkpoint:${checkpoint.phase}`);
      checkpoints.push(checkpoint);
    },
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(order.slice(0, 3), [
    'checkpoint:dispatching',
    'perform',
    'checkpoint:action_completed',
  ]);
  assert.deepEqual(checkpoints[0], {
    actionIndex: 1,
    phase: 'dispatching',
    mutationInFlight: true,
    resumable: false,
  });
  assert.deepEqual(checkpoints[1], {
    actionIndex: 1,
    phase: 'action_completed',
    mutationInFlight: false,
    resumable: true,
  });
});

test('an Intent never calls its adapter when the durable mutation barrier fails', async () => {
  let performed = 0;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'checkpoint-fail-closed' },
    adapter: {
      observe: async () => ({ ready: true }),
      perform: async () => { performed += 1; return { ok: true }; },
    },
    planner: async () => ({ kind: 'action', action: { type: 'tap' } }),
    checkpoint: async (checkpoint) => {
      if (checkpoint.mutationInFlight === true) {
        const error = new Error('execution_checkpoint_required');
        error.code = 'execution_checkpoint_required';
        throw error;
      }
    },
  });

  assert.equal(performed, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'intent_runtime_error');
  assert.equal(result.error, 'execution_checkpoint_required');
});

test('Intent yields agent intervention safe points before observations and actions', async () => {
  const safePoints = [];
  let completed = false;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'observable-autonomous-intent' },
    adapter: {
      observe: async () => ({ completed }),
      perform: async () => {
        completed = true;
        return { ok: true };
      },
      verify: async () => ({ ok: completed }),
    },
    planner: async ({ observation }) => observation.completed
      ? { kind: 'complete' }
      : { kind: 'action', action: { type: 'tap' } },
    safePoint: async (details) => safePoints.push(details),
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(safePoints, [
    { phase: 'before_observation', iteration: 1 },
    { phase: 'before_action', iteration: 1, actionIndex: 1 },
    { phase: 'before_observation', iteration: 2 },
  ]);
});

test('an Agent decision payload resolves to a bounded action or terminal decision before mutation', async () => {
  const performed = [];
  const checkpoints = [];
  let changed = false;
  let decisions = 0;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'agent-directed-ui' },
    adapter: {
      observe: async () => ({ changed }),
      perform: async (action) => {
        performed.push(action);
        changed = true;
        return { ok: true };
      },
      verify: async () => ({ ok: changed }),
    },
    planner: async () => ({
      kind: 'decision',
      choices: [
        {
          id: 'act',
          label: 'Act',
          resolve: ({ payload }) => ({ kind: 'action', action: payload }),
        },
        {
          id: 'finish',
          label: 'Finish',
          resolve: ({ payload }) => ({ kind: 'complete', reason: payload.reason, result: payload.result }),
        },
      ],
    }),
    requestDecision: async () => {
      decisions += 1;
      return decisions === 1
        ? { decision: 'choose', choiceId: 'act', payload: { command: 'tap', x: 10, y: 20 } }
        : { decision: 'choose', choiceId: 'finish', payload: { reason: 'goal_observed', result: { page: 2 } } };
    },
    checkpoint: async (checkpoint) => checkpoints.push(checkpoint),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.reason, 'goal_observed');
  assert.deepEqual(result.result, { page: 2 });
  assert.deepEqual(performed, [{ command: 'tap', x: 10, y: 20 }]);
  assert.deepEqual(checkpoints.map((item) => item.phase), [
    'dispatching',
    'action_completed',
    'decision_terminal',
  ]);
});

test('an adapter can reuse exact already-persisted observation facts without writing a duplicate', async () => {
  const facts = {
    ok: true,
    operationId: 'ui-task-1',
    generation: 'page-7',
    coherent: true,
    decisionReady: true,
    references: {
      tree: { factId: 'aibf1.tree-7', partition: 'ui', stream: 'uia-tree' },
      screenshot: { factId: 'aibf1.shot-7', partition: 'ui', stream: 'screenshot' },
      all: [],
    },
    queryRange: { actionId: 'ui-task-1' },
  };
  let duplicateWrites = 0;
  let decisionRequest;
  const runtime = new IntentRuntime();
  const result = await runtime.run({
    intent: { name: 'reuse-page-summary-facts' },
    adapter: {
      observe: async () => ({ generation: 'page-7', facts }),
      observationFactContext: (observation) => observation.facts,
      perform: async () => { assert.fail('terminal decision must not mutate'); },
      verify: async () => ({ ok: true }),
    },
    planner: async () => ({
      kind: 'decision',
      choices: [{
        id: 'finish',
        label: 'Finish',
        resolve: () => ({ kind: 'complete', reason: 'agent_verified' }),
      }],
    }),
    recordObservation: async () => { duplicateWrites += 1; return { ok: false }; },
    requireDecisionFacts: true,
    requestDecision: async (request) => {
      decisionRequest = request;
      return { decision: 'choose', choiceId: 'finish' };
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(duplicateWrites, 0);
  assert.equal(decisionRequest.facts.references.tree.factId, 'aibf1.tree-7');
  assert.equal(decisionRequest.facts.queryRange.actionId, 'ui-task-1');
});

function fakeClock(startMs = 0) {
  let currentMs = startMs;
  return {
    now: () => currentMs,
    sleep: async (waitMs) => {
      currentMs += waitMs;
      await Promise.resolve();
    },
  };
}

function trackedAbortSignal(signal) {
  const listeners = new Set();
  return {
    get aborted() { return signal.aborted; },
    addEventListener(type, listener, options) {
      if (type === 'abort') listeners.add(listener);
      signal.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      if (type === 'abort') listeners.delete(listener);
      signal.removeEventListener(type, listener, options);
    },
    listenerCount: () => listeners.size,
  };
}
