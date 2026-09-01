'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { ExecutionSessionManager } = require('../bin/execution-session');
const { MemoryExecutionCheckpointStore } = require('../bin/execution-checkpoint-store');
const { ExecutionRecipe } = require('../bin/execution-recipe');
const { ManagedExecutionController, progressTargetArgs } = require('../bin/managed-execution');

test('managed controller uses one protocol for progress, decision, and completion persistence', async () => {
  const persisted = [];
  const controller = new ManagedExecutionController({
    sessions: new ExecutionSessionManager(),
    createOperationId: () => 'intent-1',
    recordProgress: async (record) => persisted.push(record),
  });
  const started = controller.start({
    kind: 'intent',
    name: 'android.install_apk',
    command: 'install-apk',
    args: {
      serial: 'device-1',
      packageName: 'com.example.app',
      apkPath: '/private/app.apk',
      text: 'secret',
    },
    run: async ({ emit, requestDecision }) => {
      emit({ type: 'intent.observation.changed', planRevision: 2, stepActionId: 'observe-1' });
      const decision = await requestDecision({
        reason: 'ambiguous_installer_buttons',
        choices: [{ id: 'install', label: 'Install' }, { id: 'cancel', label: 'Cancel' }],
        facts: {
          operationId: 'intent-1',
          generation: 'page-3',
          references: { tree: { factId: 'aibf1.tree-3' } },
        },
      });
      return { state: 'completed', result: { ok: decision.choiceId === 'install' } };
    },
  });

  assert.equal(started.operationId, 'intent-1');
  await waitUntil(async () => (await controller.control({ operationId: 'intent-1' })).pendingDecision !== null);
  const waiting = await controller.control({ operationId: 'intent-1' });
  assert.equal(waiting.pendingDecision.facts.generation, 'page-3');
  assert.equal(waiting.pendingDecision.facts.references.tree.factId, 'aibf1.tree-3');
  const accepted = await controller.control({
    operation: 'decide',
    operationId: 'intent-1',
    decisionId: waiting.pendingDecision.decisionId,
    choiceId: 'install',
  });
  assert.equal(accepted.ok, true);
  await waitUntil(async () => (await controller.control({ operationId: 'intent-1' })).terminal);
  const completed = await controller.control({ operationId: 'intent-1' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.result.ok, true);
  assert(persisted.some((record) => record.event.type === 'decision.required'));
  assert(persisted.some((record) => record.event.type === 'execution.completed'));
  assert(persisted.every((record) => record.rootActionId === 'intent-1'));
  assert(persisted.every((record) => record.args.apkPath === undefined && record.args.text === undefined));
  assert.equal(persisted.find((record) => record.event.stepActionId === 'observe-1').planRevision, 2);
});

test('managed controller returns structured control errors', async () => {
  const controller = new ManagedExecutionController();
  assert.deepEqual(await controller.control({ operation: 'status' }), {
    ok: false,
    error: 'operation_id_required',
  });
  assert.deepEqual(await controller.control({ operation: 'status', operationId: 'missing' }), {
    ok: false,
    error: 'operation_not_found',
    operationId: 'missing',
  });
  assert.deepEqual(await controller.control({ operation: 'explode', operationId: 'missing' }), {
    ok: false,
    error: 'unknown_execution_operation',
    operation: 'explode',
  });
});

test('progress target arguments exclude secrets and payloads', () => {
  assert.deepEqual(progressTargetArgs({
    serial: 'device',
    packageName: 'com.example',
    apkPath: '/secret.apk',
    text: 'password',
    payload: { token: 'secret' },
  }), {
    serial: 'device',
    packageName: 'com.example',
  });
});

test('managed Intent and Script providers receive the same operation-scoped FactStore observation sink', async () => {
  const recorded = [];
  const controller = new ManagedExecutionController({
    recordObservation: (input) => {
      recorded.push(input);
      return {
        ok: true,
        operationId: input.operationId,
        generation: input.generation,
        references: { tree: { factId: 'aibf1.tree' }, screenshot: null, all: [] },
      };
    },
  });
  controller.start({
    operationId: 'fact-bound-intent',
    kind: 'intent',
    command: 'install-apk',
    args: { serial: 'device-1', packageName: 'com.example.app', apkPath: '/private/app.apk' },
    target: { kind: 'android', packageName: 'com.example.app' },
    run: async ({ recordObservation, decisionFactsRequired }) => {
      assert.equal(decisionFactsRequired, true);
      const facts = await recordObservation({
        generation: 'page-1',
        observedAtMs: 100,
        evidence: [{ command: 'uia-tree', result: { ok: true, nodes: [] } }],
      });
      assert.equal(facts.references.tree.factId, 'aibf1.tree');
      return { state: 'completed', result: { ok: true } };
    },
  });

  await waitUntil(async () => (await controller.control({ operationId: 'fact-bound-intent' })).terminal);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].operationId, 'fact-bound-intent');
  assert.equal(recorded[0].command, 'install-apk');
  assert.deepEqual(recorded[0].args, { serial: 'device-1', packageName: 'com.example.app' });
  assert.deepEqual(recorded[0].target, { kind: 'android', packageName: 'com.example.app' });
});

test('a Script observation is bound to its actual step target instead of the outer batch target', async () => {
  const recorded = [];
  const controller = new ManagedExecutionController({
    recordObservation: (input) => {
      recorded.push(input);
      return {
        ok: true,
        operationId: input.operationId,
        references: { tree: { factId: 'aibf1.other-tree' }, all: [] },
      };
    },
  });
  controller.start({
    operationId: 'multi-target-script',
    kind: 'script',
    command: 'batch',
    args: { serial: 'device-1', packageName: 'com.base.app' },
    run: async ({ recordObservation }) => {
      await recordObservation({
        command: 'uia-tree',
        args: { serial: 'device-2', packageName: 'com.other.app', text: 'must-not-persist' },
        generation: 'other-page-1',
        evidence: [],
      });
      return { state: 'completed', result: { ok: true } };
    },
  });

  await waitUntil(async () => (await controller.control({ operationId: 'multi-target-script' })).terminal);
  assert.equal(recorded[0].operationId, 'multi-target-script');
  assert.equal(recorded[0].command, 'uia-tree');
  assert.deepEqual(recorded[0].args, { serial: 'device-2', packageName: 'com.other.app' });
  assert.deepEqual(recorded[0].target, { serial: 'device-2', packageName: 'com.other.app' });
});

test('managed controller restores a safe session but requires an explicit provider to resume it', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'managed-resume-token',
  });
  first.start({
    operationId: 'managed-durable-script',
    kind: 'script',
    command: 'batch',
    args: { serial: 'device-1', text: 'do-not-store' },
    run: async ({ checkpoint }) => {
      checkpoint({
        nextStepIndex: 2,
        completedStepId: 'observe',
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntil(() => checkpointStore.loadAll()[0]?.executionCursor?.nextStepIndex === 2);

  const resumedProgress = [];
  const restored = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'managed-resume-token',
    recordProgress: (record) => resumedProgress.push(record),
  });
  const interrupted = await restored.control({ operationId: 'managed-durable-script' });
  assert.equal(interrupted.state, 'interrupted');

  const resumed = restored.resume({
    operationId: 'managed-durable-script',
    resumeToken: interrupted.recovery.resumeToken,
    args: { serial: 'device-1', text: 'new-secret' },
    run: async ({ recovery, checkpoint }) => {
      assert.equal(recovery.cursor.nextStepIndex, 2);
      checkpoint({
        nextStepIndex: 3,
        completedStepId: 'verify',
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return { state: 'completed', result: { ok: true } };
    },
  });
  assert.equal(resumed.state, 'running');
  await waitUntil(async () => (await restored.control({ operationId: 'managed-durable-script' })).terminal);
  assert(resumedProgress.some((record) => record.event.type === 'execution.resume_authorized'));
  assert(resumedProgress.every((record) => record.args.text === undefined));
});

test('execution resume routes a recovered session through an explicit audited continuation', async () => {
  const checkpointStore = new MemoryExecutionCheckpointStore();
  const first = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'managed-control-resume-token',
  });
  first.start({
    operationId: 'managed-control-resume',
    kind: 'script',
    name: 'batch',
    command: 'batch',
    target: { serial: 'device-1', packageName: 'com.example.app' },
    metadata: { executionMode: 'managed', planRevision: 1 },
    run: async ({ checkpoint }) => {
      checkpoint({
        nextStepIndex: 1,
        completedStepId: 'observe',
        phase: 'step_completed',
        mutationInFlight: false,
        resumable: true,
      });
      return new Promise(() => {});
    },
  });
  await waitUntil(() => checkpointStore.loadAll()[0]?.executionCursor?.nextStepIndex === 1);

  const restored = new ManagedExecutionController({
    checkpointStore,
    createResumeToken: () => 'managed-control-resume-token',
  });
  const interrupted = await restored.control({ operationId: 'managed-control-resume' });
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.planRevision, 1);

  assert.deepEqual(await restored.control({
    operation: 'resume',
    operationId: 'managed-control-resume',
  }), {
    ok: false,
    error: 'resume_token_required',
    operationId: 'managed-control-resume',
  });
  assert.deepEqual(await restored.control({
    operation: 'resume',
    operationId: 'managed-control-resume',
    resumeToken: interrupted.recovery.resumeToken,
  }), {
    ok: false,
    error: 'resume_continuation_required',
    operationId: 'managed-control-resume',
  });

  let recovery;
  const resumed = await restored.control({
    operation: 'resume',
    operationId: 'managed-control-resume',
    resumeToken: interrupted.recovery.resumeToken,
  }, {
    continuation: {
      args: { serial: 'device-1', packageName: 'com.example.app', text: 'must-not-persist' },
      metadata: { executionMode: 'managed', planRevision: 2 },
      run: async (context) => {
        recovery = context.recovery;
        return { state: 'completed', result: { ok: true } };
      },
    },
  });
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.planRevision, 2);
  await waitUntil(async () => (await restored.control({ operationId: 'managed-control-resume' })).terminal);
  const completed = await restored.control({ operationId: 'managed-control-resume' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.planRevision, 2);
  assert.equal(recovery.cursor.nextStepIndex, 1);
});

test('managed Script pauses inside a decision step, accepts decide, and continues through the same session', async () => {
  const controller = new ManagedExecutionController();
  const recipe = new ExecutionRecipe({ now: () => 100 });
  const dispatches = [];
  controller.start({
    operationId: 'managed-script-decision',
    kind: 'script',
    command: 'batch',
    run: (context) => recipe.run({
      version: 1,
      steps: [
        {
          id: 'approval',
          decision: {
            reason: 'confirm_continue',
            choices: [{ id: 'continue', label: 'Continue' }],
          },
        },
        { id: 'observe', command: 'status' },
      ],
    }, async ({ step }) => {
      dispatches.push(step.id);
      return {
        status: 'passed',
        value: { ok: true },
        result: { id: step.id, command: step.command, status: 'passed', ok: true },
      };
    }, context),
  });

  await waitUntil(async () => (await controller.control({
    operationId: 'managed-script-decision',
  })).state === 'waiting_for_decision');
  const waiting = await controller.control({ operationId: 'managed-script-decision' });
  const accepted = await controller.control({
    operation: 'decide',
    operationId: 'managed-script-decision',
    decisionId: waiting.pendingDecision.decisionId,
    choiceId: 'continue',
  });
  assert.equal(accepted.ok, true);
  await waitUntil(async () => (await controller.control({
    operationId: 'managed-script-decision',
  })).terminal);
  const completed = await controller.control({ operationId: 'managed-script-decision' });
  assert.equal(completed.state, 'completed');
  assert.deepEqual(dispatches, ['observe']);
  assert.deepEqual(completed.result.results.map((result) => result.status), ['passed', 'passed']);
});

test('the unified controller pauses and resumes autonomous Script execution at a safe point', async () => {
  const controller = new ManagedExecutionController();
  const recipe = new ExecutionRecipe();
  let releaseProbe;
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  const dispatches = [];
  controller.start({
    operationId: 'autonomous-script-intervention',
    kind: 'script',
    command: 'batch',
    metadata: { executionMode: 'autonomous' },
    run: async (context) => {
      await probe;
      return recipe.run({
        version: 1,
        steps: [{ id: 'tap-after-observation', command: 'tap' }],
      }, async ({ step }) => {
        dispatches.push(step.id);
        return {
          status: 'passed',
          value: { ok: true },
          result: { id: step.id, command: step.command, status: 'passed', ok: true },
        };
      }, context);
    },
  });

  const pause = await controller.control({
    operation: 'pause',
    operationId: 'autonomous-script-intervention',
    reason: 'agent_observed_page_drift',
  });
  assert.equal(pause.state, 'pausing');
  releaseProbe();
  await waitUntil(async () => (await controller.control({
    operationId: 'autonomous-script-intervention',
  })).state === 'paused');
  assert.deepEqual(dispatches, []);

  const paused = await controller.control({ operationId: 'autonomous-script-intervention' });
  assert.equal(paused.executionMode, 'autonomous');
  assert.equal(paused.pause.reason, 'agent_observed_page_drift');
  const resume = await controller.control({
    operation: 'resume',
    operationId: 'autonomous-script-intervention',
  });
  assert.equal(resume.state, 'running');
  await waitUntil(async () => (await controller.control({
    operationId: 'autonomous-script-intervention',
  })).terminal);
  assert.deepEqual(dispatches, ['tap-after-observation']);
});

test('the full managed Script stack freezes its deadline while Agent intervention is paused', async () => {
  let nowMs = 0;
  const sessions = new ExecutionSessionManager({ now: () => nowMs });
  const controller = new ManagedExecutionController({ sessions });
  const recipe = new ExecutionRecipe({ now: () => nowMs });
  const dispatches = [];

  controller.start({
    operationId: 'autonomous-script-pause-budget',
    kind: 'script',
    command: 'batch',
    metadata: { executionMode: 'autonomous' },
    run: (context) => recipe.run({
      version: 1,
      maxDurationMs: 100,
      steps: [
        { id: 'first', command: 'tap' },
        { id: 'second', command: 'tap' },
      ],
    }, async ({ step }) => {
      dispatches.push(step.id);
      return {
        status: 'passed',
        value: { ok: true },
        result: { id: step.id, command: step.command, status: 'passed', ok: true },
      };
    }, context),
  });

  assert.equal((await controller.control({
    operation: 'pause',
    operationId: 'autonomous-script-pause-budget',
  })).state, 'pausing');
  await waitUntil(async () => (await controller.control({
    operationId: 'autonomous-script-pause-budget',
  })).state === 'paused');
  nowMs += 200;
  assert.equal((await controller.control({
    operation: 'resume',
    operationId: 'autonomous-script-pause-budget',
  })).state, 'running');
  await waitUntil(async () => (await controller.control({
    operationId: 'autonomous-script-pause-budget',
  })).terminal);

  const completed = await controller.control({ operationId: 'autonomous-script-pause-budget' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.result.deadlineExceeded, false);
  assert.equal(completed.result.pausedDurationMs, 200);
  assert.deepEqual(completed.result.results.map((step) => step.durationMs), [0, 0]);
  assert.deepEqual(dispatches, ['first', 'second']);
});

async function waitUntil(predicate, timeoutMs = 1_000) {
  const startedAtMs = Date.now();
  while (Date.now() - startedAtMs < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitUntil timed out');
}
