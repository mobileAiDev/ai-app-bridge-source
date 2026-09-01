'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { ExecutionRecipe, validatePlan } = require('../bin/execution-recipe');

test('canonical Script executes a fallback branch only when its probe fails', async () => {
  const calls = [];
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'probe', command: 'wait-text', required: false },
      { id: 'fallback', command: 'tap-text', when: { step: 'probe', status: 'failed' } },
      { id: 'verify', command: 'wait-text', when: { step: 'fallback', status: 'passed' } },
    ],
  }, async ({ step }) => {
    calls.push(step.id);
    const status = step.id === 'probe' ? 'failed' : 'passed';
    return { status, value: { ok: status === 'passed' }, result: { id: step.id, command: step.command, status, ok: status === 'passed' } };
  });

  assert.deepEqual(calls, ['probe', 'fallback', 'verify']);
  assert.equal(output.requiredFailed, 0);
  assert.equal(output.optionalFailed, 1);
  assert.equal(output.results[0].required, false);
});

test('canonical Script conditions can inspect a bounded prior JSON path', async () => {
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'observe', command: 'events' },
      {
        id: 'close',
        command: 'web-click',
        when: { step: 'observe', match: { path: 'items.0.name', equals: 'dialog.opened' } },
      },
    ],
  }, async ({ step }) => {
    const value = step.id === 'observe' ? { items: [{ name: 'dialog.opened' }] } : { ok: true };
    return { status: 'passed', value, result: { id: step.id, command: step.command, status: 'passed', ok: true } };
  });

  assert.equal(output.results[1].status, 'passed');
});

test('canonical Script retries are bounded and expose compact attempt evidence', async () => {
  let calls = 0;
  const sleeps = [];
  const recipe = new ExecutionRecipe({ sleep: async (ms) => sleeps.push(ms) });
  const output = await recipe.run({
    version: 1,
    steps: [{ id: 'wait', command: 'wait-text', retry: { maxAttempts: 3, delayMs: 5, on: ['failed'] } }],
  }, async ({ step, attempt }) => {
    calls += 1;
    const status = attempt < 3 ? 'failed' : 'passed';
    return { status, value: { attempt }, result: { id: step.id, command: step.command, status, ok: status === 'passed' } };
  });

  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5, 5]);
  assert.equal(output.results[0].attemptCount, 3);
  assert.deepEqual(output.results[0].attempts.map((item) => item.status), ['failed', 'failed', 'passed']);
});

test('recipe validates every condition reference before dispatch', async () => {
  const recipe = new ExecutionRecipe();
  let calls = 0;
  await assert.rejects(
    recipe.run({
      version: 1,
      steps: [
        { id: 'action', command: 'tap' },
        { id: 'bad', command: 'tap', when: { step: 'future', status: 'passed' } },
      ],
    }, async () => { calls += 1; }),
    (error) => error.code === 'invalid_batch_condition_reference',
  );
  assert.equal(calls, 0);
});

test('omitted version uses the one canonical Script schema with control flow enabled', () => {
  const plan = validatePlan({
    maxDurationMs: 100,
    steps: [{ id: 'one', command: 'status', required: false, retry: { maxAttempts: 2 } }],
  });
  assert.equal(plan.version, 1);
  assert.equal(plan.maxDurationMs, 100);
  assert.equal(plan.steps[0].required, false);
  assert.equal(plan.steps[0].retry.maxAttempts, 2);
});

test('condition paths reject prototype traversal and unknown fields', () => {
  assert.throws(
    () => validatePlan({
      version: 1,
      steps: [
        { id: 'one', command: 'status' },
        { id: 'two', command: 'status', when: { step: 'one', match: { path: '__proto__.polluted', equals: true } } },
      ],
    }),
    (error) => error.code === 'invalid_batch_condition_path',
  );
  assert.throws(
    () => validatePlan({
      version: 1,
      steps: [
        { id: 'one', command: 'status' },
        { id: 'two', command: 'status', when: { step: 'one', statsu: 'failed' } },
      ],
    }),
    (error) => error.code === 'invalid_batch_condition' && error.unknownFields[0] === 'statsu',
  );
});

test('Script rejects any schema version other than the canonical version 1', () => {
  assert.throws(
    () => validatePlan({ version: 2, steps: [{ id: 'one', command: 'status' }] }),
    (error) => error.code === 'unsupported_batch_version' && error.version === 2,
  );
});

test('soft deadline waits for the in-flight step then prevents later dispatch', async () => {
  let clock = 0;
  const calls = [];
  const recipe = new ExecutionRecipe({ now: () => clock });
  const output = await recipe.run({
    version: 1,
    maxDurationMs: 5,
    steps: [
      { id: 'slow', command: 'status' },
      { id: 'later', command: 'logs' },
    ],
  }, async ({ step }) => {
    calls.push(step.id);
    clock += 10;
    return { status: 'passed', value: { ok: true }, result: { id: step.id, command: step.command, status: 'passed', ok: true } };
  });

  assert.deepEqual(calls, ['slow']);
  assert.equal(output.deadlineExceeded, true);
  assert.equal(output.results[0].status, 'passed');
  assert.equal(output.results[1].reason, 'batch_deadline_exceeded');
});

test('recipe emits a bounded step lifecycle without changing the provider result', async () => {
  const events = [];
  const recipe = new ExecutionRecipe({ sleep: async () => {} });
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'probe', command: 'status', retry: { maxAttempts: 2, delayMs: 1, on: ['failed'] } },
      { id: 'skip', command: 'logs', when: { step: 'probe', status: 'failed' } },
    ],
  }, async ({ step, attempt, signal }) => {
    assert.equal(signal, undefined);
    const status = step.id === 'probe' && attempt === 1 ? 'failed' : 'passed';
    return { status, value: { attempt }, result: { id: step.id, command: step.command, status, ok: status === 'passed' } };
  }, {
    rootActionId: 'script-root-1',
    planRevision: 3,
    emit: (event) => events.push(event),
  });

  assert.equal(output.passed, 1);
  assert.equal(output.skipped, 1);
  assert.deepEqual(events.map((event) => event.type), [
    'script.started',
    'script.step.started',
    'script.step.completed',
    'script.step.retrying',
    'script.step.started',
    'script.step.completed',
    'script.step.skipped',
    'script.completed',
  ]);
  assert(events.every((event) => event.rootActionId === 'script-root-1'));
  assert(events.every((event) => event.planRevision === 3));
  assert.equal(events.find((event) => event.type === 'script.step.retrying').nextAttempt, 2);
});

test('recipe cancellation interrupts retry wait and records the active step', async () => {
  const controller = new AbortController();
  const events = [];
  let releaseSleep;
  const recipe = new ExecutionRecipe({ sleep: () => new Promise((resolve) => { releaseSleep = resolve; }) });
  const execution = recipe.run({
    version: 1,
    steps: [{ id: 'wait', command: 'status', retry: { maxAttempts: 2, delayMs: 100, on: ['failed'] } }],
  }, async ({ step }) => ({
    status: 'failed',
    value: {},
    result: { id: step.id, command: step.command, status: 'failed', ok: false },
  }), {
    signal: controller.signal,
    emit: (event) => events.push(event),
  });

  await new Promise((resolve) => setImmediate(resolve));
  controller.abort('agent_cancelled');
  await assert.rejects(execution, (error) => error.code === 'execution_cancelled' && error.message === 'agent_cancelled');
  releaseSleep();
  assert.equal(events.at(-1).type, 'script.cancelled');
  assert.equal(events.at(-1).reason, 'agent_cancelled');
});

test('cancel after dispatch preserves a completed receipt and never dispatches a later step', async () => {
  const controller = new AbortController();
  const events = [];
  const dispatches = [];
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'submit', command: 'tap' },
      { id: 'later', command: 'tap' },
    ],
  }, async ({ step }) => {
    dispatches.push(step.id);
    controller.abort('agent_cancelled_after_dispatch');
    return {
      status: 'passed',
      value: { ok: true },
      result: {
        id: step.id,
        command: step.command,
        status: 'passed',
        ok: true,
        verdict: {
          layers: { dispatch: { status: 'completed' } },
        },
      },
    };
  }, {
    signal: controller.signal,
    emit: (event) => events.push(event),
  });

  assert.deepEqual(dispatches, ['submit']);
  assert.equal(output.ambiguous, 1);
  assert.equal(output.results[0].status, 'ambiguous');
  assert.equal(output.results[0].dispatchOutcome, 'completed_after_cancel');
  assert.equal(output.results[0].receiptStatus, 'passed');
  assert.equal(output.results[1].status, 'skipped');
  assert.equal(output.results[1].reason, 'cancel_requested_after_dispatch');
  assert.ok(events.some((event) => (
    event.type === 'script.step.completed'
    && event.stepId === 'submit'
    && event.dispatchOutcome === 'completed_after_cancel'
  )));
  assert.equal(events.some((event) => event.type === 'script.cancelled'), false);
});

test('cancel while a dispatched provider rejects is ambiguous and is never retried', async () => {
  const controller = new AbortController();
  let dispatches = 0;
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [{
      id: 'submit',
      command: 'tap',
      retry: { maxAttempts: 2, on: ['ambiguous'], allowRedispatch: true },
    }],
  }, async () => {
    dispatches += 1;
    controller.abort('agent_cancelled_during_dispatch');
    throw new Error('provider transport aborted');
  }, {
    signal: controller.signal,
  });

  assert.equal(dispatches, 1);
  assert.equal(output.ambiguous, 1);
  assert.equal(output.results[0].status, 'ambiguous');
  assert.equal(output.results[0].dispatchOutcome, 'ambiguous_after_cancel');
  assert.equal(output.results[0].reason, 'action_outcome_ambiguous_after_cancel');
  assert.equal(output.results[0].attemptCount, 1);
});

test('cancel while the durable barrier is pending remains a definite pre-dispatch cancellation', async () => {
  const controller = new AbortController();
  let releaseBarrier;
  let barrierStarted = false;
  let dispatches = 0;
  const recipe = new ExecutionRecipe();
  const execution = recipe.run({
    version: 1,
    steps: [{ id: 'submit', command: 'tap' }],
  }, async () => {
    dispatches += 1;
    throw new Error('provider must not run');
  }, {
    signal: controller.signal,
    checkpoint: (checkpoint) => {
      if (checkpoint.phase !== 'dispatching') return undefined;
      barrierStarted = true;
      return new Promise((resolve) => { releaseBarrier = resolve; });
    },
  });

  while (!barrierStarted) await new Promise((resolve) => setImmediate(resolve));
  controller.abort('agent_cancelled_before_dispatch');
  releaseBarrier();
  await assert.rejects(
    execution,
    (error) => error.code === 'execution_cancelled' && error.message === 'agent_cancelled_before_dispatch',
  );
  assert.equal(dispatches, 0);
});

test('progress sink failures never fail a recipe', async () => {
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [{ id: 'one', command: 'status' }],
  }, async ({ step }) => ({
    status: 'passed',
    value: { ok: true },
    result: { id: step.id, command: step.command, status: 'passed', ok: true },
  }), {
    emit: () => { throw new Error('disk unavailable'); },
  });

  assert.equal(output.passed, 1);
});

test('canonical Script decision step pauses at the decision seam then continues without dispatching it as a command', async () => {
  const dispatched = [];
  const checkpoints = [];
  const decisions = [];
  const recipe = new ExecutionRecipe({ now: () => 100 });
  const output = await recipe.run({
    version: 1,
    steps: [
      {
        id: 'approval',
        decision: {
          reason: 'confirm_submit',
          choices: [
            { id: 'continue', label: 'Continue' },
            { id: 'cancel', label: 'Cancel' },
          ],
          timeoutMs: 5_000,
        },
      },
      { id: 'submit', command: 'tap' },
    ],
  }, async ({ step, requestDecision, checkpoint }) => {
    assert.equal(typeof requestDecision, 'function');
    assert.equal(typeof checkpoint, 'function');
    dispatched.push(step.id);
    return {
      status: 'passed',
      value: { ok: true },
      result: { id: step.id, command: step.command, status: 'passed', ok: true },
    };
  }, {
    requestDecision: async (request, options) => {
      decisions.push({ request, options });
      return { decision: 'choose', choiceId: 'continue', payload: { password: 'not-in-result' } };
    },
    checkpoint: (checkpoint) => checkpoints.push(checkpoint),
  });

  assert.deepEqual(dispatched, ['submit']);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].request.reason, 'confirm_submit');
  assert.equal(decisions[0].options.timeoutMs, 5_000);
  assert.equal(output.passed, 2);
  assert.deepEqual(output.results[0], {
    id: 'approval',
    command: 'decision',
    status: 'passed',
    ok: true,
    decision: { decision: 'choose', choiceId: 'continue' },
    required: true,
    attemptCount: 1,
    durationMs: 0,
  });
  assert.equal(JSON.stringify(output).includes('not-in-result'), false);
  assert.ok(checkpoints.some((checkpoint) => (
    checkpoint.decisionStepId === 'approval'
    && checkpoint.phase === 'waiting_for_decision'
    && checkpoint.mutationInFlight === false
    && checkpoint.resumable === true
  )));
  assert.ok(checkpoints.some((checkpoint) => (
    checkpoint.completedStepId === 'approval'
    && checkpoint.nextStepIndex === 1
    && checkpoint.resumable === true
  )));
  assert.ok(checkpoints.some((checkpoint) => (
    checkpoint.stepId === 'submit'
    && checkpoint.phase === 'dispatching'
    && checkpoint.mutationInFlight === true
    && checkpoint.resumable === false
  )));
});

test('Script excludes durable agent decision latency from its execution deadline and forwards a hard timeout', async () => {
  let nowMs = 0;
  const dispatched = [];
  let decisionOptions;
  const recipe = new ExecutionRecipe({ now: () => nowMs });
  const output = await recipe.run({
    version: 1,
    maxDurationMs: 100,
    steps: [
      {
        id: 'approval',
        decision: {
          reason: 'confirm_submit',
          choices: [{ id: 'continue', label: 'Continue' }],
          timeoutMs: 50,
          hardTimeoutMs: 500,
        },
      },
      { id: 'submit', command: 'tap' },
    ],
  }, async ({ step }) => {
    dispatched.push(step.id);
    return {
      status: 'passed',
      value: { ok: true },
      result: { id: step.id, command: step.command, status: 'passed', ok: true },
    };
  }, {
    requestDecision: async (_request, options) => {
      decisionOptions = options;
      nowMs += 200;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.deepEqual(decisionOptions, { timeoutMs: 50, hardTimeoutMs: 500 });
  assert.deepEqual(dispatched, ['submit']);
  assert.equal(output.passed, 2);
  assert.equal(output.deadlineExceeded, false);
});

test('Script excludes an Agent intervention pause from its deadline and step duration', async () => {
  let nowMs = 0;
  const recipe = new ExecutionRecipe({ now: () => nowMs });
  const output = await recipe.run({
    version: 1,
    maxDurationMs: 100,
    steps: [{ id: 'submit', command: 'tap' }],
  }, async ({ step }) => {
    nowMs += 10;
    return {
      status: 'passed',
      value: { ok: true },
      result: { id: step.id, command: step.command, status: 'passed', ok: true },
    };
  }, {
    safePoint: async () => {
      nowMs += 250_000;
      return { resumed: true, pausedDurationMs: 250_000 };
    },
  });

  assert.equal(output.deadlineExceeded, false);
  assert.equal(output.passed, 1);
  assert.equal(output.pausedDurationMs, 250_000);
  assert.equal(output.results[0].durationMs, 10);
  assert.equal(output.results[0].pausedDurationMs, 250_000);
});

test('Script preserves an explicit decision hard-timeout verdict', async () => {
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [{
      id: 'approval',
      decision: { reason: 'confirm', choices: [{ id: 'go', label: 'Go' }] },
    }],
  }, async () => { throw new Error('decision must not dispatch'); }, {
    requestDecision: async () => ({ decision: 'timeout', reason: 'decision_hard_timeout' }),
  });

  assert.equal(output.results[0].status, 'inconclusive');
  assert.equal(output.results[0].reason, 'decision_hard_timeout');
});

test('canonical Script decision step can be deferred, cancelled, and never bypasses a missing decision provider', async () => {
  const recipe = new ExecutionRecipe();
  let requests = 0;
  const deferred = await recipe.run({
    version: 1,
    steps: [{
      id: 'approval',
      decision: { reason: 'confirm', choices: [{ id: 'go', label: 'Go' }] },
    }],
  }, async () => { throw new Error('decision must not dispatch'); }, {
    requestDecision: async () => {
      requests += 1;
      return requests === 1
        ? { decision: 'wait', reason: 'need_more_time' }
        : { decision: 'choose', choiceId: 'go' };
    },
  });
  assert.equal(requests, 2);
  assert.equal(deferred.results[0].status, 'passed');

  await assert.rejects(
    recipe.run({
      version: 1,
      steps: [{ id: 'approval', decision: { reason: 'confirm' } }],
    }, async () => { throw new Error('must not dispatch'); }),
    (error) => error.code === 'script_decision_provider_required',
  );

  const implicit = validatePlan({
    steps: [{ id: 'approval', decision: { reason: 'confirm' } }],
  });
  assert.equal(implicit.version, 1);
  assert.equal(implicit.steps[0].command, 'decision');
});

test('Script carries the latest bounded FactStore context into an agent decision and scopes every step event', async () => {
  const recipe = new ExecutionRecipe({ now: () => 200 });
  const events = [];
  const facts = {
    ok: true,
    operationId: 'script-facts-1',
    generation: 'page-7',
    references: {
      tree: { factId: 'aibf1.tree-7', stored: true },
      screenshot: null,
      action: null,
      all: [{ factId: 'aibf1.tree-7', stored: true }],
    },
    queries: { tree: { command: 'uia-tree', factId: 'aibf1.tree-7', history: true } },
  };
  let decisionRequest;
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'observe', command: 'uia-tree' },
      { id: 'choose', decision: { reason: 'pick_next_action', choices: [{ id: 'continue', label: 'Continue' }] } },
    ],
  }, async ({ step, stepActionId }) => {
    assert.equal(step.id, 'observe');
    assert.equal(stepActionId, 'script-facts-1/observe/1');
    return {
      status: 'passed',
      value: { ok: true },
      facts,
      result: { id: step.id, command: step.command, status: 'passed', ok: true },
    };
  }, {
    rootActionId: 'script-facts-1',
    decisionFactsRequired: true,
    stepActionIdFor: ({ step, attempt }) => `script-facts-1/${step.id}/${attempt}`,
    emit: (event) => events.push(event),
    requestDecision: async (request) => {
      decisionRequest = request;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(output.requiredFailed, 0);
  assert.equal(decisionRequest.facts.generation, 'page-7');
  assert.equal(decisionRequest.facts.references.tree.factId, 'aibf1.tree-7');
  assert.equal(events.find((event) => event.type === 'script.step.started' && event.stepId === 'observe').stepActionId, 'script-facts-1/observe/1');
  assert.equal(events.find((event) => event.type === 'script.step.completed' && event.stepId === 'observe').facts.references.tree.factId, 'aibf1.tree-7');
  assert.equal(events.find((event) => event.type === 'script.step.started' && event.stepId === 'choose').stepActionId, 'script-facts-1/choose/1');
});

test('Script fails closed before an agent decision when managed FactStore context is unavailable', async () => {
  const recipe = new ExecutionRecipe();
  let decisionRequests = 0;
  const output = await recipe.run({
    version: 1,
    steps: [{ id: 'choose', decision: { reason: 'pick_next_action' } }],
  }, async () => { throw new Error('decision must not dispatch'); }, {
    decisionFactsRequired: true,
    requestDecision: async () => {
      decisionRequests += 1;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(decisionRequests, 0);
  assert.equal(output.requiredFailed, 1);
  assert.equal(output.results[0].status, 'inconclusive');
  assert.equal(output.results[0].reason, 'decision_fact_context_unavailable');
});

test('Script never treats an action receipt alone as semantic decision evidence', async () => {
  const recipe = new ExecutionRecipe();
  let decisionRequests = 0;
  const actionOnly = {
    ok: true,
    references: {
      tree: null,
      screenshot: null,
      action: { factId: 'aibf1.action-only', partition: 'action', stream: 'execution', stored: true },
      all: [{ factId: 'aibf1.action-only', partition: 'action', stream: 'execution', stored: true }],
    },
  };
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'act', command: 'tap' },
      { id: 'choose', decision: { reason: 'what_next' } },
    ],
  }, async ({ step }) => ({
    status: 'passed',
    value: { ok: true },
    facts: actionOnly,
    result: { id: step.id, command: step.command, status: 'passed', ok: true },
  }), {
    decisionFactsRequired: true,
    requestDecision: async () => {
      decisionRequests += 1;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(decisionRequests, 0);
  assert.equal(output.results[1].status, 'inconclusive');
  assert.equal(output.results[1].reason, 'decision_fact_context_unavailable');
});

test('a conditional decision receives facts from its trigger step, not a later unrelated step', async () => {
  const recipe = new ExecutionRecipe();
  const factsA = {
    ok: true,
    generation: 'A',
    references: { tree: { factId: 'aibf1.tree-a', partition: 'ui', stored: true }, all: [] },
  };
  const factsB = {
    ok: true,
    generation: 'B',
    references: { tree: { factId: 'aibf1.tree-b', partition: 'ui', stored: true }, all: [] },
  };
  let request;
  const output = await recipe.run({
    version: 1,
    stopOnError: false,
    steps: [
      { id: 'probe', command: 'status', required: false },
      { id: 'unrelated', command: 'status' },
      {
        id: 'recover',
        when: { step: 'probe', status: 'failed' },
        decision: { reason: 'recover_from_probe' },
      },
    ],
  }, async ({ step }) => ({
    status: step.id === 'probe' ? 'failed' : 'passed',
    value: { ok: step.id !== 'probe' },
    facts: step.id === 'probe' ? factsA : factsB,
    result: {
      id: step.id,
      command: step.command,
      status: step.id === 'probe' ? 'failed' : 'passed',
      ok: step.id !== 'probe',
    },
  }), {
    decisionFactsRequired: true,
    requestDecision: async (value) => {
      request = value;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(output.results[2].status, 'passed');
  assert.equal(request.facts.generation, 'A');
  assert.deepEqual(request.evidence.trigger, {
    stepId: 'probe',
    command: 'status',
    status: 'failed',
  });
  assert.deepEqual(request.evidence.priorStatuses, {
    probe: 'failed',
    unrelated: 'passed',
  });
});

test('a conditional Script decision receives the bounded page from its trigger step', async () => {
  const recipe = new ExecutionRecipe();
  const triggerFacts = {
    ok: true,
    generation: 'trigger-generation',
    references: { tree: { factId: 'aibf1.trigger-tree', partition: 'ui', stored: true }, all: [] },
  };
  let request;
  const output = await recipe.run({
    version: 1,
    stopOnError: false,
    steps: [
      { id: 'probe', command: 'status', required: false },
      { id: 'unrelated', command: 'status' },
      {
        id: 'recover',
        when: { step: 'probe', status: 'failed' },
        decision: { reason: 'recover_from_probe' },
      },
    ],
  }, async ({ step }) => ({
    status: step.id === 'probe' ? 'failed' : 'passed',
    value: { ok: step.id !== 'probe' },
    facts: triggerFacts,
    page: {
      generation: step.id === 'probe' ? 'trigger-generation' : 'unrelated-generation',
      changes: { coherent: true },
      coreElements: [{ kind: 'element', key: step.id, label: step.id, role: 'button' }],
      contentPreview: [],
      evidence: { tree: triggerFacts.references.tree, screenshot: null },
    },
    result: {
      id: step.id,
      command: step.command,
      status: step.id === 'probe' ? 'failed' : 'passed',
      ok: step.id !== 'probe',
    },
  }), {
    decisionFactsRequired: true,
    requestDecision: async (value) => {
      request = value;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(output.results[2].status, 'passed');
  assert.equal(request.evidence.page.generation, 'trigger-generation');
  assert.deepEqual(request.evidence.page.coreElements.map((item) => item.label), ['probe']);
});

test('an ordinary decision does not reuse stale facts across an adjacent no-facts step', async () => {
  const recipe = new ExecutionRecipe();
  let decisionRequests = 0;
  const facts = {
    ok: true,
    generation: 'old',
    references: { tree: { factId: 'aibf1.tree-old', partition: 'ui', stored: true }, all: [] },
  };
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'old-observation', command: 'status' },
      { id: 'no-evidence', command: 'status' },
      { id: 'choose', decision: { reason: 'what_next' } },
    ],
  }, async ({ step }) => ({
    status: 'passed',
    value: { ok: true },
    ...(step.id === 'old-observation' ? { facts } : {}),
    result: { id: step.id, command: step.command, status: 'passed', ok: true },
  }), {
    decisionFactsRequired: true,
    requestDecision: async () => {
      decisionRequests += 1;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(decisionRequests, 0);
  assert.equal(output.results[2].status, 'inconclusive');
});

test('a recovered Script is never replayed by the recipe without a manual continuation adapter', async () => {
  const recipe = new ExecutionRecipe();
  let dispatches = 0;
  await assert.rejects(
    recipe.run({
      version: 1,
      steps: [{ id: 'submit', command: 'tap' }],
    }, async () => {
      dispatches += 1;
      return {
        status: 'passed',
        value: { ok: true },
        result: { id: 'submit', command: 'tap', status: 'passed', ok: true },
      };
    }, {
      recovery: {
        autoReplayAllowed: false,
        cursor: { nextStepIndex: 1, completedStepId: 'submit' },
      },
    }),
    (error) => error.code === 'script_manual_resume_adapter_required',
  );
  assert.equal(dispatches, 0);
});

test('cancelling a Script decision terminates before any later command', async () => {
  const events = [];
  const recipe = new ExecutionRecipe();
  let dispatches = 0;
  let requestedChoiceIds;
  await assert.rejects(
    recipe.run({
      version: 1,
      steps: [
        { id: 'approval', decision: { reason: 'confirm' } },
        { id: 'submit', command: 'tap' },
      ],
    }, async () => {
      dispatches += 1;
      throw new Error('must not dispatch');
    }, {
      requestDecision: async (request) => {
        requestedChoiceIds = request.choices.map((choice) => choice.id);
        return { decision: 'cancel', reason: 'agent_cancelled' };
      },
      emit: (event) => events.push(event),
    }),
    (error) => error.code === 'execution_cancelled' && error.stepId === 'approval',
  );
  assert.equal(dispatches, 0);
  assert.deepEqual(requestedChoiceIds, ['continue']);
  assert.equal(events.at(-1).type, 'script.cancelled');
});

test('Script never dispatches a mutation when its durable safety barrier fails', async () => {
  const recipe = new ExecutionRecipe();
  let dispatches = 0;
  await assert.rejects(
    recipe.run({
      version: 1,
      steps: [{ id: 'submit', command: 'tap' }],
    }, async () => {
      dispatches += 1;
      return {
        status: 'passed',
        value: { ok: true },
        result: { id: 'submit', command: 'tap', status: 'passed', ok: true },
      };
    }, {
      checkpoint: (checkpoint) => {
        if (checkpoint.mutationInFlight === true) {
          const error = new Error('execution_checkpoint_required');
          error.code = 'execution_checkpoint_required';
          throw error;
        }
      },
    }),
    (error) => error.code === 'execution_checkpoint_required',
  );
  assert.equal(dispatches, 0);
});

test('Script yields an agent intervention safe point before every step attempt', async () => {
  const safePoints = [];
  const recipe = new ExecutionRecipe();
  const output = await recipe.run({
    version: 1,
    steps: [
      { id: 'observe', command: 'status' },
      { id: 'act', command: 'tap' },
    ],
  }, async ({ step }) => ({
    status: 'passed',
    value: { ok: true },
    result: { id: step.id, command: step.command, status: 'passed', ok: true },
  }), {
    planRevision: 5,
    safePoint: async (details) => safePoints.push(details),
  });

  assert.equal(output.passed, 2);
  assert.deepEqual(safePoints, [
    {
      phase: 'before_step_attempt',
      stepId: 'observe',
      command: 'status',
      attempt: 1,
      planRevision: 5,
    },
    {
      phase: 'before_step_attempt',
      stepId: 'act',
      command: 'tap',
      attempt: 1,
      planRevision: 5,
    },
  ]);
});
