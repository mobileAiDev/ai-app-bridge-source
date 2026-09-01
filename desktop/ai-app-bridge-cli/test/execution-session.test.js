'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  ExecutionSessionManager,
} = require('../bin/execution-session');
const { MemoryExecutionCheckpointStore } = require('../bin/execution-checkpoint-store');
const { ExecutionRecipe } = require('../bin/execution-recipe');

test('long-running execution reports a decision, resumes, and completes without ending the start call', async () => {
  const persisted = [];
  const manager = new ExecutionSessionManager({ maxEvents: 32 });
  const accepted = manager.start({
    operationId: 'install-1',
    kind: 'intent',
    name: 'android.install_apk',
    onEvent: (event) => persisted.push(event),
    run: async ({ emit, requestDecision }) => {
      emit({ type: 'intent.observed', phase: 'scanning', state: 'waiting', observation: { stage: 'security_scan' } });
      const decision = await requestDecision({
        reason: 'installer_confirmation',
        choices: [
          { id: 'install', label: 'Install' },
          { id: 'cancel', label: 'Cancel' },
        ],
      });
      assert.equal(decision.choiceId, 'install');
      emit({ type: 'intent.action.completed', phase: 'acting', action: { id: 'install' } });
      return { state: 'completed', result: { ok: true, installed: true } };
    },
  });

  assert.equal(accepted.state, 'running');
  assert.equal(accepted.terminal, false);
  await waitUntil(async () => (await manager.status('install-1')).state === 'waiting_for_decision');
  const blocked = await manager.status('install-1');
  assert.equal(blocked.pendingDecision.reason, 'installer_confirmation');
  assert.deepEqual(blocked.pendingDecision.choices.map((choice) => choice.id), ['install', 'cancel']);

  const resumed = manager.decide('install-1', {
    decisionId: blocked.pendingDecision.decisionId,
    choiceId: 'install',
  });
  assert.equal(resumed.accepted, true);
  await waitUntil(async () => (await manager.status('install-1')).terminal);
  const completed = await manager.status('install-1');
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.result, { ok: true, installed: true });
  assert.ok(completed.events.some((event) => event.type === 'decision.required'));
  assert.ok(completed.events.some((event) => event.type === 'decision.resolved'));
  assert.ok(completed.events.some((event) => event.type === 'execution.completed'));
  assert.deepEqual(completed.executionCursor, {
    phase: 'completed',
    mutationInFlight: false,
    resumable: false,
  });
  assert.deepEqual(persisted.at(-1).state, 'completed');
  assert.deepEqual(persisted.map((event) => event.sequence), completed.events.map((event) => event.sequence));
});

test('status long-poll returns as soon as progress arrives', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new ExecutionSessionManager();
  manager.start({
    operationId: 'script-1',
    kind: 'script',
    name: 'fixture',
    run: async ({ emit }) => {
      await gate;
      emit({ type: 'script.step.started', phase: 'step', stepId: 'two' });
      return { state: 'completed', result: { ok: true } };
    },
  });
  const baseline = await manager.status('script-1');
  const afterSequence = baseline.nextSequence - 1;
  const waiting = manager.status('script-1', { afterSequence, waitMs: 1_000 });
  release();
  const update = await waiting;
  assert.ok(update.events.some((event) => event.type === 'script.step.started'));
});

test('cancel resolves a pending decision and marks the execution cancelled', async () => {
  const manager = new ExecutionSessionManager();
  manager.start({
    operationId: 'intent-cancel',
    run: async ({ requestDecision, signal }) => {
      const decision = await requestDecision({ reason: 'unknown_dialog' });
      assert.equal(decision.decision, 'cancel');
      assert.equal(signal.aborted, true);
      throw new Error('cancelled by test');
    },
  });
  await waitUntil(async () => Boolean((await manager.status('intent-cancel')).pendingDecision));
  manager.cancel('intent-cancel');
  await waitUntil(async () => (await manager.status('intent-cancel')).terminal);
  const status = await manager.status('intent-cancel');
  assert.equal(status.state, 'cancelled');
  assert.ok(status.events.some((event) => event.type === 'execution.cancel_requested'));
  assert.ok(status.events.some((event) => event.type === 'execution.cancelled'));
});

test('cancel after Script dispatch settles as ambiguous instead of a false cancelled terminal', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const manager = new ExecutionSessionManager({ checkpointStore });
  const recipe = new ExecutionRecipe();
  let releaseProvider;
  let providerStarted = false;
  let dispatches = 0;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  manager.start({
    operationId: 'script-cancel-after-dispatch',
    kind: 'script',
    run: async (context) => {
      const result = await recipe.run({
        version: 1,
        steps: [{ id: 'submit', command: 'tap' }],
      }, async () => {
        dispatches += 1;
        providerStarted = true;
        await providerGate;
        return {
          status: 'passed',
          value: { ok: true },
          result: {
            id: 'submit',
            command: 'tap',
            status: 'passed',
            ok: true,
            verdict: { layers: { dispatch: { status: 'completed' } } },
          },
        };
      }, context);
      return {
        state: result.ambiguous > 0 ? 'ambiguous' : 'completed',
        result,
      };
    },
  });

  await waitUntil(() => providerStarted);
  manager.cancel('script-cancel-after-dispatch', 'agent_cancelled_after_dispatch');
  releaseProvider();
  await waitUntil(async () => (await manager.status('script-cancel-after-dispatch')).terminal);

  const status = await manager.status('script-cancel-after-dispatch');
  assert.equal(dispatches, 1);
  assert.equal(status.state, 'ambiguous');
  assert.equal(status.result.results[0].dispatchOutcome, 'completed_after_cancel');
  assert.ok(status.events.some((event) => event.type === 'execution.cancel_requested'));
  assert.ok(status.events.some((event) => event.type === 'execution.completed' && event.state === 'ambiguous'));
  assert.equal(status.events.some((event) => event.type === 'execution.cancelled'), false);

  const restored = new ExecutionSessionManager({ checkpointStore });
  const restoredStatus = await restored.status('script-cancel-after-dispatch');
  assert.equal(restoredStatus.state, 'ambiguous');
  assert.ok(restoredStatus.events.some((event) => (
    event.type === 'script.step.completed'
    && event.dispatchOutcome === 'completed_after_cancel'
    && event.receiptStatus === 'passed'
  )));
});

test('a managed decision response timeout is a durable overdue signal, not a terminal verdict', async () => {
  const clock = manualClock();
  const checkpointStore = new MemoryExecutionCheckpointStore();
  let response;
  const manager = new ExecutionSessionManager({
    now: clock.now,
    timers: clock,
    defaultDecisionHardTimeoutMs: 1_000,
    checkpointStore,
  });
  manager.start({
    operationId: 'durable-agent-latency',
    metadata: { executionMode: 'managed' },
    run: async ({ requestDecision }) => {
      response = await requestDecision({
        reason: 'inspect_current_page',
        choices: [{ id: 'continue', label: 'Continue' }],
      }, { timeoutMs: 100 });
      return {
        state: response.decision === 'choose' ? 'completed' : 'inconclusive',
        result: response,
      };
    },
  });
  await flushMicrotasks();
  const waiting = await manager.status('durable-agent-latency');
  const decisionId = waiting.pendingDecision.decisionId;

  clock.advance(100);
  await flushMicrotasks();

  const overdue = await manager.status('durable-agent-latency');
  assert.equal(overdue.state, 'waiting_for_decision');
  assert.equal(overdue.terminal, false);
  assert.equal(overdue.pendingDecision.decisionId, decisionId);
  assert.equal(overdue.pendingDecision.responseOverdueAtMs, 100);
  assert.ok(overdue.events.some((event) => event.type === 'decision.response_overdue'));
  assert.equal(checkpointStore.loadAll()[0].state, 'waiting_for_decision');
  assert.equal(checkpointStore.loadAll()[0].pendingDecision.decisionId, decisionId);
  assert.equal(checkpointStore.loadAll()[0].pendingDecision.responseOverdueAtMs, 100);

  const accepted = manager.decide('durable-agent-latency', {
    decisionId,
    choiceId: 'continue',
  });
  assert.equal(accepted.accepted, true);
  await flushMicrotasks();
  const completed = await manager.status('durable-agent-latency');
  assert.equal(completed.state, 'completed');
  assert.equal(response.choiceId, 'continue');
  assert.equal(clock.pendingTimerCount(), 0);
});

test('an explicit decision hard timeout remains terminal and releases the pending provider wait', async () => {
  const clock = manualClock();
  let response;
  const manager = new ExecutionSessionManager({
    now: clock.now,
    timers: clock,
    defaultDecisionHardTimeoutMs: 10_000,
  });
  manager.start({
    operationId: 'explicit-decision-hard-timeout',
    run: async ({ requestDecision }) => {
      response = await requestDecision({ reason: 'bounded_approval' }, {
        timeoutMs: 100,
        hardTimeoutMs: 250,
      });
      return {
        state: response.decision === 'timeout' ? 'inconclusive' : 'completed',
        result: response,
      };
    },
  });
  await flushMicrotasks();

  clock.advance(100);
  await flushMicrotasks();
  assert.equal((await manager.status('explicit-decision-hard-timeout')).state, 'waiting_for_decision');

  clock.advance(150);
  await flushMicrotasks();
  const timedOut = await manager.status('explicit-decision-hard-timeout');
  assert.equal(timedOut.state, 'inconclusive');
  assert.deepEqual(response, {
    decision: 'timeout',
    decisionId: 'explicit-decision-hard-timeout/decision/2',
    reason: 'decision_hard_timeout',
  });
  assert.equal(timedOut.pendingDecision, null);
  assert.equal(clock.pendingTimerCount(), 0);
});

test('the manager safety hard timeout bounds abandoned decision resources without an explicit override', async () => {
  const clock = manualClock();
  const manager = new ExecutionSessionManager({
    now: clock.now,
    timers: clock,
    defaultDecisionHardTimeoutMs: 300,
  });
  manager.start({
    operationId: 'abandoned-decision',
    run: async ({ requestDecision }) => {
      const decision = await requestDecision({ reason: 'agent_missing' }, { timeoutMs: 100 });
      return { state: decision.decision === 'timeout' ? 'inconclusive' : 'completed', result: decision };
    },
  });
  await flushMicrotasks();

  clock.advance(300);
  await flushMicrotasks();
  const status = await manager.status('abandoned-decision');
  assert.equal(status.state, 'inconclusive');
  assert.equal(status.result.reason, 'decision_hard_timeout');
  assert.equal(clock.pendingTimerCount(), 0);
});

test('event history is bounded and reports a cursor gap', async () => {
  const manager = new ExecutionSessionManager({ maxEvents: 16 });
  manager.start({
    operationId: 'bounded-events',
    run: async ({ emit }) => {
      for (let index = 0; index < 40; index += 1) {
        emit({ type: 'heartbeat', phase: 'waiting', index });
      }
      return { state: 'completed', result: { ok: true } };
    },
  });
  await waitUntil(async () => (await manager.status('bounded-events')).terminal);
  const status = await manager.status('bounded-events', { afterSequence: 0, limit: 16 });
  assert.equal(status.events.length, 16);
  assert.equal(status.gap, true);
  assert.ok(status.droppedEvents > 0);
});

test('progress persistence failure degrades the session but does not stop execution', async () => {
  const manager = new ExecutionSessionManager();
  manager.start({
    operationId: 'degraded-progress',
    onEvent: () => { throw new Error('disk full'); },
    run: async ({ emit }) => {
      emit({ type: 'still-running' });
      return { state: 'completed', result: { ok: true } };
    },
  });
  await waitUntil(async () => (await manager.status('degraded-progress')).terminal);
  const status = await manager.status('degraded-progress');
  assert.equal(status.state, 'completed');
  assert.equal(status.persistenceError, 'disk full');
});

test('closing the manager cancels active sessions and releases decision timers', async () => {
  const manager = new ExecutionSessionManager();
  manager.start({
    operationId: 'closing-operation',
    run: async ({ requestDecision }) => requestDecision({ reason: 'wait_for_agent' }),
  });
  await waitUntil(async () => (await manager.status('closing-operation')).pendingDecision !== null);
  manager.close();
  await waitUntil(async () => (await manager.status('closing-operation')).terminal);
  const status = await manager.status('closing-operation');
  assert.equal(status.state, 'cancelled');
  assert.equal(status.pendingDecision, null);
});

test('a restart exposes a safe checkpoint as interrupted and resumes only with its audit token', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ExecutionSessionManager({
    checkpointStore,
    createResumeToken: () => 'resume-safe-1',
  });
  first.start({
    operationId: 'durable-script-safe',
    kind: 'script',
    target: { packageName: 'com.example.safe', input: 'target-secret' },
    metadata: { planRevision: 3, script: 'script-secret' },
    run: async ({ checkpoint, emit }) => {
      emit({
        type: 'script.step.completed',
        stepId: 'open',
        payload: { password: 'event-secret' },
      });
      checkpoint({
        stepIndex: 0,
        nextStepIndex: 1,
        completedStepId: 'open',
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntil(async () => checkpointStore.loadAll()[0]?.executionCursor?.nextStepIndex === 1);

  const rawCheckpoint = JSON.stringify(checkpointStore.loadAll());
  assert.equal(rawCheckpoint.includes('target-secret'), false);
  assert.equal(rawCheckpoint.includes('script-secret'), false);
  assert.equal(rawCheckpoint.includes('event-secret'), false);

  const restored = new ExecutionSessionManager({
    checkpointStore,
    createResumeToken: () => 'resume-safe-1',
  });
  const interrupted = await restored.status('durable-script-safe');
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.terminal, true);
  assert.equal(interrupted.recovered, true);
  assert.equal(interrupted.recovery.autoReplayAllowed, false);
  assert.equal(interrupted.recovery.canResume, true);
  assert.equal(interrupted.recovery.resumeToken, 'resume-safe-1');
  assert.equal(interrupted.recovery.cursor.nextStepIndex, 1);
  assert.equal(JSON.stringify(checkpointStore.loadAll()).includes('resume-safe-1'), false);

  assert.throws(
    () => restored.resume('durable-script-safe', {
      resumeToken: 'wrong-token',
      run: async () => ({ state: 'completed', result: { ok: true } }),
    }),
    (error) => error.code === 'resume_token_mismatch',
  );

  let recoveryContext;
  restored.resume('durable-script-safe', {
    resumeToken: 'resume-safe-1',
    run: async ({ recovery }) => {
      recoveryContext = recovery;
      return { state: 'completed', result: { ok: true, secret: 'result-secret' } };
    },
  });
  await waitUntil(async () => (await restored.status('durable-script-safe')).terminal);
  const completed = await restored.status('durable-script-safe');
  assert.equal(completed.state, 'completed');
  assert.equal(recoveryContext.cursor.nextStepIndex, 1);
  assert.ok(completed.events.some((event) => event.type === 'execution.resume_authorized'));
  assert.equal(JSON.stringify(checkpointStore.loadAll()).includes('result-secret'), false);
});

test('a restart makes an in-flight mutation ambiguous and never offers replay', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ExecutionSessionManager({ checkpointStore });
  first.start({
    operationId: 'durable-mutation-unsafe',
    kind: 'intent',
    run: async ({ checkpoint }) => {
      checkpoint({
        stepIndex: 2,
        stepId: 'submit',
        phase: 'dispatching',
        mutationInFlight: true,
        resumable: false,
      });
      return new Promise(() => {});
    },
  });
  await waitUntil(async () => checkpointStore.loadAll()[0]?.executionCursor?.mutationInFlight === true);

  const restored = new ExecutionSessionManager({ checkpointStore });
  const status = await restored.status('durable-mutation-unsafe');
  assert.equal(status.state, 'ambiguous');
  assert.equal(status.terminal, true);
  assert.equal(status.recovery.autoReplayAllowed, false);
  assert.equal(status.recovery.canResume, false);
  assert.equal(status.recovery.resumeToken, null);
  assert.throws(
    () => restored.resume('durable-mutation-unsafe', {
      resumeToken: 'anything',
      run: async () => ({ state: 'completed' }),
    }),
    (error) => error.code === 'operation_not_resumable',
  );
});

test('a pending decision is durably summarized without evidence or labels and is not falsely left live after restart', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ExecutionSessionManager({
    checkpointStore,
    createResumeToken: () => 'resume-decision-1',
  });
  first.start({
    operationId: 'durable-decision',
    kind: 'script',
    run: async ({ requestDecision }) => requestDecision({
      reason: 'confirm_sensitive_step',
      choices: [
        { id: 'approve', label: 'Approve secret account' },
        { id: 'reject', label: 'Reject secret account' },
      ],
      evidence: { text: 'decision-evidence-secret' },
      facts: {
        operationId: 'durable-decision',
        generation: 'page-9',
        timestampMs: 123,
        references: {
          tree: { factId: 'aibf1.tree-9', stream: 'uia-tree', globalSeq: 9 },
          screenshot: { factId: 'aibf1.screen-9', stream: 'screenshot', globalSeq: 10 },
        },
        queries: {
          timeline: { command: 'events', actionId: 'durable-decision', factCursor: 'opaque-cursor' },
        },
      },
    }),
  });
  await waitUntil(async () => checkpointStore.loadAll()[0]?.pendingDecision?.decisionId);
  const persisted = checkpointStore.loadAll()[0];
  assert.equal(persisted.pendingDecision.reason, 'confirm_sensitive_step');
  assert.deepEqual(persisted.pendingDecision.choiceIds, ['approve', 'reject']);
  assert.equal(persisted.pendingDecision.facts.generation, 'page-9');
  assert.equal(persisted.pendingDecision.facts.references.tree.factId, 'aibf1.tree-9');
  assert.equal(persisted.pendingDecision.facts.queries.timeline.factCursor, 'opaque-cursor');
  assert.equal(JSON.stringify(persisted).includes('secret account'), false);
  assert.equal(JSON.stringify(persisted).includes('decision-evidence-secret'), false);

  const restored = new ExecutionSessionManager({
    checkpointStore,
    createResumeToken: () => 'resume-decision-1',
  });
  const status = await restored.status('durable-decision');
  assert.equal(status.state, 'interrupted');
  assert.equal(status.pendingDecision, null);
  assert.equal(status.recovery.pendingDecision.decisionId, persisted.pendingDecision.decisionId);
  assert.deepEqual(status.recovery.pendingDecision.choiceIds, ['approve', 'reject']);
  assert.equal(status.recovery.pendingDecision.facts.references.screenshot.factId, 'aibf1.screen-9');
  first.close('test_finished');
});

test('restart recovery never revives a decision after its explicit hard deadline', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore([{
    schemaVersion: 1,
    operationId: 'expired-durable-decision',
    kind: 'intent',
    name: 'generic.intent',
    state: 'waiting_for_decision',
    createdAtMs: 0,
    updatedAtMs: 100,
    completedAtMs: null,
    nextSequence: 2,
    events: [],
    pendingDecision: {
      decisionId: 'expired-durable-decision/decision/2',
      reason: 'confirm_current_page',
      choiceIds: ['continue'],
      requestedAtMs: 0,
      timeoutMs: 50,
      hardTimeoutMs: 200,
      hardDeadlineAtMs: 200,
    },
    executionCursor: {
      phase: 'waiting_for_decision',
      mutationInFlight: false,
      resumable: true,
    },
  }]);

  const restored = new ExecutionSessionManager({ checkpointStore, now: () => 300 });
  const status = await restored.status('expired-durable-decision');
  assert.equal(status.state, 'inconclusive');
  assert.equal(status.terminal, true);
  assert.equal(status.pendingDecision, null);
  assert.equal(status.recovery.reason, 'decision_hard_timeout');
  assert.equal(status.recovery.canResume, false);
  assert.equal(status.recovery.pendingDecision.hardDeadlineAtMs, 200);
  assert.deepEqual(restored.decide('expired-durable-decision', {
    decisionId: 'expired-durable-decision/decision/2',
    choiceId: 'continue',
  }), {
    ok: false,
    error: 'decision_not_pending',
    operationId: 'expired-durable-decision',
    state: 'inconclusive',
  });
});

test('a terminal checkpoint restores only a bounded result summary', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ExecutionSessionManager({ checkpointStore });
  first.start({
    operationId: 'durable-terminal',
    run: async () => ({
      state: 'completed',
      result: {
        ok: true,
        passed: 3,
        durationMs: 250_100,
        pausedDurationMs: 250_000,
        token: 'terminal-result-secret',
        nested: { input: 'nested-secret' },
      },
    }),
  });
  await waitUntil(async () => (await first.status('durable-terminal')).terminal);
  assert.equal(JSON.stringify(checkpointStore.loadAll()).includes('terminal-result-secret'), false);
  assert.equal(JSON.stringify(checkpointStore.loadAll()).includes('nested-secret'), false);

  const restored = new ExecutionSessionManager({ checkpointStore });
  const status = await restored.status('durable-terminal');
  assert.equal(status.state, 'completed');
  assert.equal(status.recovered, true);
  assert.deepEqual(status.result, {
    state: 'completed',
    ok: true,
    passed: 3,
    durationMs: 250_100,
    pausedDurationMs: 250_000,
  });
  assert.deepEqual(status.executionCursor, {
    phase: 'completed',
    mutationInFlight: false,
    resumable: false,
  });
});

test('a completed checkpoint with an inconsistent in-flight cursor is normalized as terminal', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore([{
    schemaVersion: 1,
    operationId: 'inconsistent-terminal-cursor',
    kind: 'intent',
    name: 'android.install_apk',
    state: 'completed',
    createdAtMs: 100,
    updatedAtMs: 200,
    completedAtMs: 200,
    nextSequence: 2,
    events: [{
      sequence: 1,
      timestampMs: 200,
      type: 'execution.completed',
      phase: 'completed',
      state: 'completed',
    }],
    executionCursor: {
      phase: 'decision_resolved',
      mutationInFlight: true,
      resumable: false,
    },
    resultSummary: { state: 'completed', ok: true },
  }]);

  const manager = new ExecutionSessionManager({ checkpointStore, now: () => 300 });
  const status = await manager.status('inconsistent-terminal-cursor');
  assert.equal(status.state, 'completed');
  assert.deepEqual(status.executionCursor, {
    phase: 'completed',
    mutationInFlight: false,
    resumable: false,
  });
  assert.deepEqual(checkpointStore.loadAll()[0].executionCursor, status.executionCursor);
});

test('ordinary progress checkpoints are memory-durable while execution safety barriers are sync-durable', async () => {
  const writes = [];
  const checkpointStore = {
    loadAll: () => [],
    save: (checkpoint, options) => writes.push({ checkpoint, options }),
    remove: () => {},
  };
  const manager = new ExecutionSessionManager({ checkpointStore });
  manager.start({
    operationId: 'checkpoint-durability',
    run: async ({ emit, checkpoint }) => {
      emit({ type: 'heartbeat', phase: 'observing' });
      checkpoint({
        nextStepIndex: 1,
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntil(() => writes.some((write) => write.checkpoint.executionCursor?.nextStepIndex === 1));

  const heartbeat = writes.find((write) => write.checkpoint.events.at(-1)?.type === 'heartbeat');
  const safetyBarrier = writes.find((write) => write.checkpoint.executionCursor?.nextStepIndex === 1);
  assert.equal(heartbeat.options.durability, 'memory');
  assert.equal(safetyBarrier.options.durability, 'sync');
});

test('a failed durable mutation barrier fails closed before provider mutation', async () => {
  let mutations = 0;
  const checkpointStore = {
    loadAll: () => [],
    save: (checkpoint) => {
      if (checkpoint.executionCursor?.mutationInFlight === true) {
        throw new Error('durable store unavailable');
      }
    },
    remove: () => {},
  };
  const manager = new ExecutionSessionManager({ checkpointStore });
  manager.start({
    operationId: 'checkpoint-fail-closed',
    run: async ({ checkpoint }) => {
      checkpoint({
        stepIndex: 0,
        stepId: 'submit',
        phase: 'dispatching',
        mutationInFlight: true,
        resumable: false,
      });
      mutations += 1;
      return { state: 'completed', result: { ok: true } };
    },
  });

  await waitUntil(async () => (await manager.status('checkpoint-fail-closed')).terminal);
  const status = await manager.status('checkpoint-fail-closed');
  assert.equal(mutations, 0);
  assert.equal(status.state, 'failed');
  assert.equal(status.error, 'execution_checkpoint_required');
  assert.match(status.persistenceError, /durable store unavailable/);
  assert.deepEqual(status.executionCursor, {
    phase: 'failed',
    mutationInFlight: false,
    resumable: false,
  });
});

test('an agent can pause an autonomous operation at the next safe point and resume it', async () => {
  let nowMs = 1_000;
  const manager = new ExecutionSessionManager({ now: () => nowMs });
  let releaseFirstStep;
  const firstStep = new Promise((resolve) => { releaseFirstStep = resolve; });
  let continued = false;
  let safePointResult = null;

  manager.start({
    operationId: 'autonomous-pause-1',
    metadata: { executionMode: 'autonomous' },
    run: async ({ safePoint }) => {
      await firstStep;
      safePointResult = await safePoint({
        phase: 'before_step_attempt',
        stepId: 'second',
        command: 'tap',
        attempt: 1,
      });
      continued = true;
      return { state: 'completed', result: { ok: true } };
    },
  });

  const pause = manager.pause('autonomous-pause-1', 'agent_detected_drift');
  assert.equal(pause.ok, true);
  assert.equal(pause.state, 'pausing');
  releaseFirstStep();
  await waitUntil(async () => (await manager.status('autonomous-pause-1')).state === 'paused');

  const paused = await manager.status('autonomous-pause-1');
  assert.equal(continued, false);
  assert.equal(paused.executionMode, 'autonomous');
  assert.deepEqual(paused.pause, {
    requestedAtMs: paused.pause.requestedAtMs,
    reason: 'agent_detected_drift',
    reachedSafePoint: true,
  });
  assert.deepEqual(
    paused.events.find((event) => event.type === 'execution.paused').safePoint,
    {
      phase: 'before_step_attempt',
      stepId: 'second',
      command: 'tap',
      attempt: 1,
    },
  );

  nowMs += 250_000;
  const resumed = manager.resumePaused('autonomous-pause-1');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, 'running');
  await waitUntil(async () => (await manager.status('autonomous-pause-1')).terminal);
  assert.equal(continued, true);
  assert.deepEqual(safePointResult, { resumed: true, pausedDurationMs: 250_000 });
  assert.equal((await manager.status('autonomous-pause-1')).state, 'completed');
});

test('an agent decision must identify the exact pending decision', async () => {
  const manager = new ExecutionSessionManager();
  manager.start({
    operationId: 'exact-decision-id-1',
    run: async ({ requestDecision }) => requestDecision({
      reason: 'choose',
      choices: [{ id: 'continue', label: 'Continue' }],
    }),
  });
  await waitUntil(async () => Boolean((await manager.status('exact-decision-id-1')).pendingDecision));

  assert.deepEqual(manager.decide('exact-decision-id-1', { choiceId: 'continue' }), {
    ok: false,
    error: 'decision_id_required',
    operationId: 'exact-decision-id-1',
    expectedDecisionId: 'exact-decision-id-1/decision/2',
  });
  manager.cancel('exact-decision-id-1');
  await waitUntil(async () => (await manager.status('exact-decision-id-1')).terminal);
});

function manualClock(startMs = 0) {
  let currentMs = startMs;
  let nextTimerId = 1;
  const pending = new Map();
  return {
    now: () => currentMs,
    setTimeout: (callback, delayMs) => {
      const timerId = nextTimerId;
      nextTimerId += 1;
      pending.set(timerId, { callback, dueAtMs: currentMs + Number(delayMs) });
      return timerId;
    },
    clearTimeout: (timerId) => pending.delete(timerId),
    advance: (durationMs) => {
      const destinationMs = currentMs + Number(durationMs);
      while (true) {
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.dueAtMs <= destinationMs)
          .sort((left, right) => left[1].dueAtMs - right[1].dueAtMs || left[0] - right[0])[0];
        if (!due) break;
        const [timerId, timer] = due;
        pending.delete(timerId);
        currentMs = timer.dueAtMs;
        timer.callback();
      }
      currentMs = destinationMs;
    },
    pendingTimerCount: () => pending.size,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function waitUntil(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached before timeout');
}
