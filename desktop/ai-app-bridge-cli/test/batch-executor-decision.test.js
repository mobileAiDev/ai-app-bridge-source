'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { BatchExecutor } = require('../bin/batch-executor');

test('canonical Script treats a decision step as control flow and returns the standard result envelope', async () => {
  const dispatches = [];
  const executor = new BatchExecutor({
    classify: (command) => ({
      known: command === 'status',
      command: String(command || ''),
      mutation: false,
      nested: false,
    }),
    execute: async (command) => {
      dispatches.push(command);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/${step}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
    now: () => 100,
  });

  const result = await executor.run({
    version: 1,
    verification: 'dispatch',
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
  }, {
    requestDecision: async () => ({ decision: 'choose', choiceId: 'continue' }),
  });

  assert.equal(result.isError, false);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.version, 1);
  assert.equal(result.payload.stepCount, 2);
  assert.deepEqual(dispatches, ['status']);
  assert.deepEqual(result.payload.steps.map((step) => [step.command, step.status]), [
    ['decision', 'passed'],
    ['status', 'passed'],
  ]);
});

test('Script defaults to dispatch verification and reserves effect observation for explicit mutation checks', async () => {
  const dispatches = [];
  const verdictModes = [];
  const executor = new BatchExecutor({
    classify: (command) => ({
      known: command === 'tap' || command === 'status',
      command,
      mutation: command === 'tap',
      nested: false,
    }),
    execute: async (command, args) => {
      dispatches.push({ command, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/${step}`,
      stepVerdict: (_parsed, options) => {
        verdictModes.push(options.verification);
        return { status: 'passed', passed: true };
      },
    },
  });

  const defaultResult = await executor.run({
    version: 1,
    steps: [
      { id: 'act', command: 'tap' },
      { id: 'observe', command: 'status' },
    ],
  }, { rootActionId: 'default-dispatch-script' });

  assert.equal(defaultResult.isError, false);
  assert.equal(defaultResult.payload.verification, 'dispatch');
  assert.deepEqual(verdictModes, ['dispatch', 'dispatch']);
  assert.equal(dispatches[0].args.feedback, undefined);

  dispatches.length = 0;
  verdictModes.length = 0;
  const effectResult = await executor.run({
    version: 1,
    verification: 'effect',
    steps: [
      { id: 'act', command: 'tap' },
      { id: 'observe', command: 'status' },
    ],
  }, { rootActionId: 'effect-script' });

  assert.equal(effectResult.isError, false);
  assert.equal(effectResult.payload.verification, 'effect');
  assert.deepEqual(verdictModes, ['effect', 'dispatch']);
  assert.equal(dispatches[0].args.feedback, 'full');
  assert.equal(dispatches[1].args.feedback, undefined);
});

test('Script rejects the unsupported step args alias instead of dropping command arguments', async () => {
  let dispatches = 0;
  const executor = new BatchExecutor({
    classify: (command) => ({
      known: command === 'tap-uia-text',
      command,
      mutation: true,
      nested: false,
    }),
    execute: async () => {
      dispatches += 1;
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/${step}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
  });

  const result = await executor.run({
    version: 1,
    steps: [{
      id: 'open-search',
      command: 'tap-uia-text',
      args: { targetText: '搜索', exact: true },
    }],
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.payload, {
    ok: false,
    error: 'unsupported_batch_step_args',
    stepId: 'open-search',
    field: 'args',
    expectedField: 'arguments',
  });
  assert.equal(dispatches, 0);
});

test('managed Script separates root, step action, and idempotency ids and returns bounded fact references', async () => {
  const dispatches = [];
  const executor = new BatchExecutor({
    classify: (command) => ({ known: true, command, mutation: command === 'tap', nested: false }),
    execute: async (command, args) => {
      dispatches.push({ command, args });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            _feedback: {
              dispatch: { durable: true },
              facts: {
                ok: true,
                operationId: args.requestId,
                generation: 'page-2',
                timestampMs: 123,
                references: {
                  tree: { factId: 'aibf1.tree-2', stream: 'uia-tree', stored: true },
                  screenshot: null,
                  action: { factId: 'aibf1.action-2', stream: 'execution', stored: true },
                  all: [{ factId: 'aibf1.tree-2', stream: 'uia-tree', stored: true }],
                },
                queryRange: { actionId: args.requestId },
                queries: { tree: { command: 'uia-tree', factId: 'aibf1.tree-2', history: true } },
              },
            },
          }),
        }],
        isError: false,
      };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/step/${step}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
    now: () => 123,
  });

  const result = await executor.run({
    version: 1,
    verification: 'dispatch',
    steps: [{ id: 'confirm', command: 'tap' }],
  }, {
    rootActionId: 'script-root-9',
    planRevision: 4,
  });

  assert.equal(result.isError, false);
  assert.equal(dispatches[0].args.requestId, 'script-root-9/step/revision_4_confirm');
  assert.equal(dispatches[0].args.rootOperationId, 'script-root-9');
  assert.equal(
    dispatches[0].args.stepActionId,
    'script-root-9/revision/4/step/Y29uZmlybQ/attempt/1',
  );
  assert.notEqual(dispatches[0].args.requestId, dispatches[0].args.stepActionId);
  assert.equal(result.payload.steps[0].rootOperationId, 'script-root-9');
  assert.equal(result.payload.steps[0].facts.references.tree.factId, 'aibf1.tree-2');
  assert.equal(result.payload.steps[0].facts.references.action.factId, 'aibf1.action-2');
});

test('page-summary gives the next Script decision a bounded semantic page and exact fact references', async () => {
  const rawTreeSentinel = 'RAW_TREE_MUST_NOT_ENTER_DECISION_CONTEXT';
  const screenshotSentinel = 'SCREENSHOT_BYTES_MUST_NOT_ENTER_DECISION_CONTEXT';
  const coreElements = Array.from({ length: 80 }, (_, index) => ({
    kind: 'element',
    key: `control-${index}`,
    label: `Control ${index} ${'x'.repeat(300)}`,
    role: 'button',
    actionable: true,
    bounds: { left: index, top: index, right: index + 10, bottom: index + 20 },
  }));
  const contentPreview = Array.from({ length: 40 }, (_, index) => ({
    kind: 'text',
    key: `text-${index}`,
    role: 'text',
    text: `Article ${index} ${'body'.repeat(300)}`,
  }));
  const facts = {
    ok: true,
    operationId: 'script-page-1/observe',
    targetId: 'android:["device-1","com.example.reader"]',
    appId: 'com.example.reader',
    generation: 'page-generation-9',
    timestampMs: 456,
    references: {
      tree: { factId: 'aibf1.raw-tree-9', partition: 'ui', stream: 'uia-tree', stored: true },
      screenshot: { factId: 'aibf1.screenshot-9', partition: 'ui', stream: 'screenshot', stored: true },
      action: { factId: 'aibf1.action-9', partition: 'action', stream: 'execution', stored: true },
      all: [],
    },
    queryRange: { actionId: 'script-page-1/observe', fromObservedAtMs: 400, toObservedAtMs: 456 },
    queries: {
      tree: { command: 'uia-tree', history: true, factId: 'aibf1.raw-tree-9' },
      screenshot: { command: 'screenshot', history: true, factId: 'aibf1.screenshot-9' },
      timeline: { command: 'events', throughCursor: 'cursor-timeline-9' },
      logs: { command: 'logs', throughCursor: 'cursor-logs-9' },
      network: { command: 'network', throughCursor: 'cursor-network-9' },
      state: { command: 'state', throughCursor: 'cursor-state-9' },
      deviceLogs: { command: 'logcat', throughCursor: 'cursor-device-logs-9' },
    },
  };
  let decisionRequest;
  const executor = new BatchExecutor({
    classify: (command) => ({ known: command === 'page-summary', command, mutation: false, nested: false }),
    execute: async () => ({
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          generation: 'page-generation-9',
          changes: { cause: 'autonomous', reason: 'capture_generation_changed', coherent: false },
          coreElements,
          contentPreview,
          evidence: {
            tree: facts.references.tree,
            screenshot: facts.references.screenshot,
          },
          rawTree: rawTreeSentinel,
          screenshot: { bytes: screenshotSentinel },
          _feedback: { facts },
        }),
      }],
      isError: false,
    }),
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/${step}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
  });

  const result = await executor.run({
    version: 1,
    steps: [
      { id: 'observe', command: 'page-summary' },
      { id: 'choose', decision: { reason: 'pick_next_action' } },
    ],
  }, {
    rootActionId: 'script-page-1',
    decisionFactsRequired: true,
    requestDecision: async (request) => {
      decisionRequest = request;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(result.isError, false);
  assert.equal(decisionRequest.facts.references.tree.factId, 'aibf1.raw-tree-9');
  assert.equal(decisionRequest.facts.targetId, 'android:["device-1","com.example.reader"]');
  assert.equal(decisionRequest.facts.appId, 'com.example.reader');
  assert.deepEqual(decisionRequest.facts.queryRange, facts.queryRange);
  assert.equal(decisionRequest.facts.queries.timeline.throughCursor, 'cursor-timeline-9');
  assert.equal(decisionRequest.facts.queries.deviceLogs.throughCursor, 'cursor-device-logs-9');
  assert.equal(decisionRequest.evidence.page.generation, 'page-generation-9');
  assert.deepEqual(decisionRequest.evidence.page.changes, {
    cause: 'autonomous',
    reason: 'capture_generation_changed',
    coherent: false,
  });
  assert.equal(decisionRequest.evidence.page.evidence.tree.factId, 'aibf1.raw-tree-9');
  assert.equal(decisionRequest.evidence.page.evidence.screenshot.factId, 'aibf1.screenshot-9');
  assert.ok(decisionRequest.evidence.page.coreElements.length <= 25);
  assert.ok(decisionRequest.evidence.page.contentPreview.length <= 9);
  assert.ok(decisionRequest.evidence.page.contentPreview.reduce(
    (sum, block) => sum + String(block.text || '').length,
    0,
  ) <= 800);
  const serialized = JSON.stringify(decisionRequest);
  assert.equal(serialized.includes(rawTreeSentinel), false);
  assert.equal(serialized.includes(screenshotSentinel), false);
});

test('ordinary full-feedback gives the next Script decision the compact snapshot page', async () => {
  const facts = {
    ok: true,
    generation: 'feedback-page-3',
    references: {
      tree: { factId: 'aibf1.feedback-tree-3', partition: 'ui', stream: 'tree', stored: true },
      screenshot: { factId: 'aibf1.feedback-shot-3', partition: 'ui', stream: 'screenshot', stored: true },
      action: { factId: 'aibf1.feedback-action-3', partition: 'action', stream: 'execution', stored: true },
      all: [],
    },
    queryRange: { actionId: 'feedback-step-3' },
  };
  let decisionRequest;
  const executor = new BatchExecutor({
    classify: (command) => ({ known: command === 'tap', command, mutation: true, nested: false }),
    execute: async (_command, args) => {
      assert.equal(args.feedback, 'full');
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            _feedback: {
              dispatch: { durable: true },
              facts,
              ui: {
                snapshot: {
                  page: {
                    generation: 'feedback-page-3',
                    changes: { cause: 'action', trigger: 'tap', coherent: true },
                    coreElements: [{
                      kind: 'element',
                      key: 'allow-button',
                      label: '允许',
                      role: 'button',
                      actionable: true,
                      bounds: { left: 700, top: 1800, right: 1040, bottom: 1960 },
                    }],
                    contentPreview: [{ kind: 'text', key: 'dialog-copy', role: 'text', text: '系统弹窗' }],
                    evidence: {
                      tree: { ...facts.references.tree, rawValue: 'FULL_TREE_MUST_STAY_IN_FACT_STORE' },
                      screenshot: { ...facts.references.screenshot, bytes: 'SCREENSHOT_MUST_STAY_IN_FACT_STORE' },
                    },
                  },
                },
              },
            },
          }),
        }],
        isError: false,
      };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/${step}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
  });

  const result = await executor.run({
    version: 1,
    defaults: { feedback: 'full' },
    steps: [
      { id: 'act', command: 'tap' },
      { id: 'choose', decision: { reason: 'handle_new_surface' } },
    ],
  }, {
    rootActionId: 'script-feedback-1',
    decisionFactsRequired: true,
    requestDecision: async (request) => {
      decisionRequest = request;
      return { decision: 'choose', choiceId: 'continue' };
    },
  });

  assert.equal(result.isError, false);
  assert.equal(decisionRequest.evidence.page.generation, 'feedback-page-3');
  assert.deepEqual(decisionRequest.evidence.page.coreElements.map((item) => item.label), ['允许']);
  assert.deepEqual(decisionRequest.evidence.page.contentPreview.map((item) => item.text), ['系统弹窗']);
  assert.equal(decisionRequest.evidence.page.evidence.tree.factId, 'aibf1.feedback-tree-3');
  assert.equal(decisionRequest.facts.queryRange.actionId, 'feedback-step-3');
  assert.equal(JSON.stringify(decisionRequest).includes('FULL_TREE_MUST_STAY_IN_FACT_STORE'), false);
  assert.equal(JSON.stringify(decisionRequest).includes('SCREENSHOT_MUST_STAY_IN_FACT_STORE'), false);
});

test('replanning the same Script step derives a distinct step action and request id', async () => {
  const dispatches = [];
  const executor = new BatchExecutor({
    classify: (command) => ({ known: true, command, mutation: false, nested: false }),
    execute: async (_command, args) => {
      dispatches.push(args);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false };
    },
    executionCore: {
      deriveStepRequestId: (root, step) => `${root}/step/${Buffer.from(step).toString('base64url')}`,
      stepVerdict: () => ({ status: 'passed', passed: true }),
    },
  });
  const input = {
    version: 1,
    verification: 'dispatch',
    steps: [{ id: 'observe', command: 'status' }],
  };

  await executor.run(input, { rootActionId: 'replan-root', planRevision: 1 });
  await executor.run(input, { rootActionId: 'replan-root', planRevision: 2 });

  assert.notEqual(dispatches[0].requestId, dispatches[1].requestId);
  assert.notEqual(dispatches[0].stepActionId, dispatches[1].stepActionId);
});
