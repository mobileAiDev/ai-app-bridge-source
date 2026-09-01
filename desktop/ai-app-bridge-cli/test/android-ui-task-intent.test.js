'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  executeAndroidUiTaskIntent,
  normalizeObservedPage,
  normalizeUiTaskInput,
} = require('../bin/android-ui-task-intent');

test('android.ui_task lets the Agent drive a real observe-act-observe-finish loop from persisted facts', async () => {
  const observations = [];
  const actions = [];
  const decisionRequests = [];
  const events = [];
  let pageIndex = 0;
  const pages = [
    pageSummary('page-1', '搜索', 'aibf1.tree-1', 'aibf1.shot-1'),
    pageSummary('page-2', '结果', 'aibf1.tree-2', 'aibf1.shot-2'),
  ];
  pages[0].rawTree = 'RAW_TREE_MUST_NOT_ENTER_AGENT_CONTEXT';
  pages[0].screenshot = { dataBase64: 'SCREENSHOT_BYTES_MUST_NOT_ENTER_AGENT_CONTEXT' };

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-managed-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开搜索结果',
      observer: 'off',
      observerChannels: ['status', 'events'],
    },
    observe: async (request) => {
      observations.push(request);
      return pages[Math.min(pageIndex, pages.length - 1)];
    },
    perform: async (request) => {
      actions.push(request);
      pageIndex = 1;
      return {
        ok: true,
        action: 'tap',
        _feedback: {
          status: 'effect_observed',
          verdict: { layers: { dispatch: { status: 'completed' }, effect: { status: 'completed' } } },
          facts: pages[0]._feedback.facts,
        },
      };
    },
    requestDecision: async (request) => {
      decisionRequests.push(request);
      if (decisionRequests.length === 1) {
        return {
          decision: 'choose',
          choiceId: 'act',
          payload: { command: 'tap', arguments: { tapX: 120, tapY: 360 }, reason: '打开结果' },
        };
      }
      return {
        decision: 'choose',
        choiceId: 'finish',
        payload: { reason: 'result_page_observed', result: { generation: 'page-2' } },
      };
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.execution.status, 'completed');
  assert.equal(result.execution.reason, 'result_page_observed');
  assert.deepEqual(result.execution.result, { generation: 'page-2' });
  assert.equal(observations.length, 2);
  assert.equal(observations[0].command, 'page-summary');
  assert.equal(observations[0].arguments.serial, 'device-1');
  assert.equal(observations[0].arguments.packageName, 'com.example.app');
  assert.equal(observations[0].arguments.captureMode, 'fast');
  assert.equal(observations[0].arguments.observer, 'off');
  assert.deepEqual(observations[0].arguments.observerChannels, ['status', 'events']);
  assert.notEqual(observations[0].arguments.requestId, observations[1].arguments.requestId);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].command, 'tap');
  assert.equal(actions[0].arguments.serial, 'device-1');
  assert.equal(actions[0].arguments.packageName, 'com.example.app');
  assert.equal(actions[0].arguments.observer, 'off');
  assert.deepEqual(actions[0].arguments.observerChannels, ['status', 'events']);
  assert.equal(actions[0].arguments.rootOperationId, 'ui-task-managed-1');
  assert.equal(actions[0].arguments.expectedForegroundPackageName, 'com.example.app');
  assert.equal(actions[0].arguments.expectedForegroundActivity, '.MainActivity');
  assert.deepEqual(observations[1].arguments.externalSurfaceLease, {
    operationId: 'ui-task-managed-1',
    actionId: 'ui-task-managed-1/action/1',
  });
  assert.equal(decisionRequests[0].facts.references.tree.factId, 'aibf1.tree-1');
  assert.equal(decisionRequests[1].facts.references.tree.factId, 'aibf1.tree-2');
  const actionCompleted = events.find((event) => event.type === 'intent.action.completed');
  assert.equal(actionCompleted.receipt.ok, true);
  assert.equal(actionCompleted.receipt.retryable, false);
  assert.deepEqual(decisionRequests[0].evidence.page.coreElements.map((item) => item.label), ['搜索']);
  const serialized = JSON.stringify(decisionRequests);
  assert.equal(serialized.includes('RAW_TREE_MUST_NOT_ENTER_AGENT_CONTEXT'), false);
  assert.equal(serialized.includes('SCREENSHOT_BYTES_MUST_NOT_ENTER_AGENT_CONTEXT'), false);
});

test('android.ui_task binds every action to the observed foreground while keeping the App target locked', async () => {
  const observations = [];
  const actions = [];
  let pageIndex = 0;
  const targetPage = pageSummary('target-1', 'Open system picker', 'aibf1.target-tree', 'aibf1.target-shot');
  const externalPage = pageSummary('system-1', 'Cancel', 'aibf1.system-tree', 'aibf1.system-shot');
  externalPage.foreground = {
    packageName: 'com.android.permissioncontroller',
    activity: 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity',
    component: 'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity',
  };
  externalPage.surface = {
    targetPackageName: 'com.example.app',
    foregroundPackageName: 'com.android.permissioncontroller',
    external: true,
    authorized: true,
  };
  const returnedPage = pageSummary('target-2', 'Returned', 'aibf1.return-tree', 'aibf1.return-shot');
  const pages = [targetPage, externalPage, returnedPage];
  let decisionIndex = 0;

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-surface-lease-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: 'open and dismiss a system surface',
      postActionSettleMs: 0,
      allowedCommands: ['tap', 'keyevent'],
    },
    observe: async (request) => {
      observations.push(request);
      return pages[pageIndex];
    },
    perform: async (request) => {
      actions.push(request);
      pageIndex += 1;
      return { ok: true, _feedback: { verdict: { layers: { dispatch: { status: 'completed' } } } } };
    },
    requestDecision: async () => {
      decisionIndex += 1;
      if (decisionIndex === 1) {
        return { decision: 'choose', choiceId: 'act', payload: { command: 'tap', arguments: { tapX: 20, tapY: 30 } } };
      }
      if (decisionIndex === 2) {
        return { decision: 'choose', choiceId: 'act', payload: { command: 'keyevent', arguments: { keyCode: 4 } } };
      }
      return { decision: 'choose', choiceId: 'finish', payload: { reason: 'returned' } };
    },
    requireDecisionFacts: true,
  });

  assert.equal(result.ok, true);
  assert.equal(actions.length, 2);
  assert.equal(actions[0].arguments.packageName, 'com.example.app');
  assert.equal(actions[0].arguments.expectedForegroundPackageName, 'com.example.app');
  assert.equal(actions[1].arguments.packageName, 'com.example.app');
  assert.equal(actions[1].arguments.expectedForegroundPackageName, 'com.android.permissioncontroller');
  assert.equal(
    actions[1].arguments.expectedForegroundActivity,
    'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity',
  );
  assert.deepEqual(observations[1].arguments.externalSurfaceLease, {
    operationId: 'ui-task-surface-lease-1',
    actionId: 'ui-task-surface-lease-1/action/1',
  });
  assert.equal(observations[2].arguments.externalSurfaceLease.actionId, 'ui-task-surface-lease-1/action/2');
});

test('android.ui_task retains the last successful causal surface lease after a pre-dispatch action rejection', async () => {
  const clock = fakeClock();
  const observations = [];
  const actions = [];
  let pageIndex = 0;
  const targetPage = pageSummary('target-1', 'Open system surface', 'aibf1.target-tree', 'aibf1.target-shot');
  const externalPage = pageSummary('system-1', 'Cancel', 'aibf1.system-tree', 'aibf1.system-shot');
  externalPage.foreground = {
    packageName: 'com.oplus.safecenter',
    activity: 'com.oplus.safecenter.privacy.view.password.AppUnlockPasswordActivity',
    component: 'com.oplus.safecenter/com.oplus.safecenter.privacy.view.password.AppUnlockPasswordActivity',
  };
  externalPage.surface = {
    targetPackageName: 'com.example.app',
    foregroundPackageName: 'com.oplus.safecenter',
    external: true,
    authorized: true,
  };
  const pages = [targetPage, externalPage, externalPage];
  let decisionIndex = 0;

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-retain-causal-lease-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: 'open and dismiss a system surface',
      postActionSettleMs: 0,
      pollIntervalMs: 10,
      allowedCommands: ['tap', 'keyevent'],
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async (request) => {
      observations.push(request);
      return pages[Math.min(pageIndex, pages.length - 1)];
    },
    perform: async (request) => {
      actions.push(request);
      if (actions.length === 1) {
        pageIndex = 1;
        return { ok: true, _feedback: { verdict: { layers: { dispatch: { status: 'completed' } } } } };
      }
      pageIndex = 2;
      return { ok: false, error: 'foreground_surface_unavailable' };
    },
    requestDecision: async () => {
      decisionIndex += 1;
      if (decisionIndex === 1) {
        return { decision: 'choose', choiceId: 'act', payload: { command: 'tap', arguments: { tapX: 20, tapY: 30 } } };
      }
      if (decisionIndex === 2) {
        return { decision: 'choose', choiceId: 'act', payload: { command: 'keyevent', arguments: { keyCode: 4 } } };
      }
      return { decision: 'choose', choiceId: 'inconclusive', payload: { reason: 'surface_probe_temporarily_unavailable' } };
    },
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'inconclusive');
  assert.equal(actions.length, 2);
  assert.equal(observations.length, 3);
  assert.deepEqual(observations[2].arguments.externalSurfaceLease, {
    operationId: 'ui-task-retain-causal-lease-1',
    actionId: 'ui-task-retain-causal-lease-1/action/1',
  });
});

test('android.ui_task waits for a post-action generation change before asking the Agent again', async () => {
  const clock = fakeClock();
  const events = [];
  let observationCount = 0;
  let decisionCount = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-post-action-change-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开设置',
      pollIntervalMs: 20,
      postActionSettleMs: 100,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      if (observationCount < 3) {
        return pageSummary('page-home', '设置', `aibf1.tree-${observationCount}`, `aibf1.shot-${observationCount}`);
      }
      return pageSummary('page-settings', '通用', 'aibf1.tree-3', 'aibf1.shot-3');
    },
    perform: async () => ({ ok: true, action: 'tap-flutter-text' }),
    requestDecision: async (request) => {
      decisionCount += 1;
      if (decisionCount === 1) {
        assert.equal(request.facts.generation, 'page-home');
        return {
          decision: 'choose',
          choiceId: 'act',
          payload: {
            command: 'tap-flutter-text',
            arguments: { targetText: '设置' },
          },
        };
      }
      assert.equal(request.facts.generation, 'page-settings');
      return {
        decision: 'choose',
        choiceId: 'finish',
        payload: { reason: 'settings_page_observed' },
      };
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(observationCount, 3);
  assert.equal(decisionCount, 2);
  assert.equal(clock.now(), 20);
  assert.ok(events.some((event) => event.type === 'intent.waiting'
    && event.reason === 'post_action_settle'));
  assert.ok(events.some((event) => event.type === 'intent.plan.selected'
    && event.plan === 'post_action_settle'
    && event.decision.reason === 'post_action_settle'));
});

test('android.ui_task releases an unchanged page when the post-action settle deadline expires', async () => {
  const clock = fakeClock();
  let observationCount = 0;
  let decisionCount = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-post-action-timeout-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '执行不改变页面的动作',
      pollIntervalMs: 10,
      postActionSettleMs: 40,
      maxDurationMs: 100,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      return pageSummary(
        'page-unchanged',
        '当前页',
        `aibf1.tree-unchanged-${observationCount}`,
        `aibf1.shot-unchanged-${observationCount}`,
      );
    },
    perform: async () => ({ ok: true, action: 'hide-keyboard' }),
    requestDecision: async (request) => {
      decisionCount += 1;
      if (decisionCount === 1) {
        return {
          decision: 'choose',
          choiceId: 'act',
          payload: { command: 'hide-keyboard', arguments: {} },
        };
      }
      assert.equal(request.facts.generation, 'page-unchanged');
      assert.equal(clock.now(), 40);
      return {
        decision: 'choose',
        choiceId: 'finish',
        payload: { reason: 'unchanged_action_complete' },
      };
    },
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(decisionCount, 2);
  assert.equal(observationCount, 6);
  assert.equal(clock.now(), 40);
});

test('android.ui_task releases a changed page immediately even when its generation is unchanged', async () => {
  const clock = fakeClock();
  const events = [];
  let observationCount = 0;
  let decisionCount = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-post-action-page-change-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开设置',
      pollIntervalMs: 20,
      postActionSettleMs: 100,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      return pageSummary(
        'page-generation-reused',
        observationCount === 1 ? '首页' : '通用',
        `aibf1.tree-page-change-${observationCount}`,
        `aibf1.shot-page-change-${observationCount}`,
      );
    },
    perform: async () => ({ ok: true, action: 'tap-flutter-text' }),
    requestDecision: async () => {
      decisionCount += 1;
      return decisionCount === 1
        ? {
          decision: 'choose',
          choiceId: 'act',
          payload: {
            command: 'tap-flutter-text',
            arguments: { targetText: '设置' },
          },
        }
        : {
          decision: 'choose',
          choiceId: 'finish',
          payload: { reason: 'settings_page_observed' },
        };
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(observationCount, 2);
  assert.equal(decisionCount, 2);
  assert.equal(clock.now(), 0);
  assert.equal(events.some((event) => event.reason === 'post_action_settle'), false);
});

test('android.ui_task does not hide a failed action behind post-action settling', async () => {
  const clock = fakeClock();
  const events = [];
  let observationCount = 0;
  let decisionCount = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-failed-action-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开设置',
      pollIntervalMs: 10,
      postActionSettleMs: 100,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      return pageSummary(
        'page-home',
        '设置',
        `aibf1.tree-failed-${observationCount}`,
        `aibf1.shot-failed-${observationCount}`,
      );
    },
    perform: async () => ({ ok: false, error: 'tap_failed' }),
    requestDecision: async (request) => {
      decisionCount += 1;
      if (decisionCount === 1) {
        return {
          decision: 'choose',
          choiceId: 'act',
          payload: {
            command: 'tap-flutter-text',
            arguments: { targetText: '设置' },
          },
        };
      }
      assert.equal(request.evidence.lastReceipt.ok, false);
      assert.equal(request.evidence.lastReceipt.error, 'tap_failed');
      return {
        decision: 'choose',
        choiceId: 'inconclusive',
        payload: { reason: 'tap_failed' },
      };
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'inconclusive');
  assert.equal(observationCount, 2);
  assert.equal(decisionCount, 2);
  assert.equal(clock.now(), 10);
  assert.ok(events.some((event) => event.type === 'intent.action.failed'));
  assert.equal(events.some((event) => event.reason === 'post_action_settle'), false);
});

test('android.ui_task rejects an Agent target override before dispatch', async () => {
  let performed = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-target-lock-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开设置',
    },
    observe: async () => pageSummary('page-1', '设置', 'aibf1.tree-1', 'aibf1.shot-1'),
    perform: async () => { performed += 1; return { ok: true }; },
    requestDecision: async () => ({
      decision: 'choose',
      choiceId: 'act',
      payload: {
        command: 'tap',
        arguments: { serial: 'other-device', tapX: 1, tapY: 2 },
      },
    }),
    requireDecisionFacts: true,
  });

  assert.equal(result.ok, false);
  assert.equal(result.execution.status, 'failed');
  assert.equal(result.execution.reason, 'ui_task_target_override');
  assert.equal(performed, 0);
});

test('android.ui_task rejects an Agent observer override before dispatch', async () => {
  let performed = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-observer-lock-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '打开设置',
      observer: 'off',
    },
    observe: async () => pageSummary('page-1', '设置', 'aibf1.tree-1', 'aibf1.shot-1'),
    perform: async () => { performed += 1; return { ok: true }; },
    requestDecision: async () => ({
      decision: 'choose',
      choiceId: 'act',
      payload: {
        command: 'tap',
        arguments: { observer: 'on', tapX: 1, tapY: 2 },
      },
    }),
    requireDecisionFacts: true,
  });

  assert.equal(result.ok, false);
  assert.equal(result.execution.status, 'failed');
  assert.equal(result.execution.reason, 'ui_task_reserved_action_argument');
  assert.equal(performed, 0);
});

test('android.ui_task waits for a coherent persisted generation before asking the Agent', async () => {
  const clock = fakeClock();
  let observationCount = 0;
  let decisions = 0;
  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-coherence-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '等待弹窗稳定',
      pollIntervalMs: 20,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      return pageSummary(
        observationCount === 1 ? 'page-changing' : 'page-stable',
        '继续',
        `aibf1.tree-${observationCount}`,
        `aibf1.shot-${observationCount}`,
        observationCount > 1,
      );
    },
    perform: async () => { assert.fail('finish must not dispatch an action'); },
    requestDecision: async () => {
      decisions += 1;
      return { decision: 'choose', choiceId: 'finish', payload: { reason: 'stable_page_observed' } };
    },
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(observationCount, 2);
  assert.equal(decisions, 1);
  assert.equal(clock.now(), 20);
});

test('android.ui_task keeps a durable partial page in the observation loop without asking the Agent to act', async () => {
  const clock = fakeClock();
  const events = [];
  let observationCount = 0;
  let decisions = 0;
  const partial = pageSummary(
    'page-partial',
    '扫描中',
    'aibf1.tree-partial',
    'aibf1.shot-partial',
    false,
  );
  partial.ok = false;
  partial.inconclusive = true;
  partial.error = 'page_summary_evidence_not_persisted';
  partial.decisionBlockReason = 'screenshot_capture_failed';
  partial.evidence.screenshot = null;
  partial._feedback.facts.ok = false;
  partial._feedback.facts.persisted = true;
  partial._feedback.facts.decisionReady = false;
  partial._feedback.facts.decisionBlockReason = 'screenshot_capture_failed';
  partial._feedback.facts.references.screenshot = null;
  partial._feedback.facts.references.summary = {
    factId: 'aibf1.summary-partial',
    partition: 'ui',
    stream: 'page-summary',
    stored: true,
  };
  partial._feedback.facts.queries.summary = {
    command: 'page-summary',
    history: true,
    factId: 'aibf1.summary-partial',
  };

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-partial-observation-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '等待扫描完成后继续',
      pollIntervalMs: 20,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observationCount += 1;
      return observationCount === 1
        ? partial
        : pageSummary('page-stable', '继续', 'aibf1.tree-stable', 'aibf1.shot-stable');
    },
    perform: async () => { assert.fail('finish must not dispatch an action'); },
    requestDecision: async () => {
      decisions += 1;
      return { decision: 'choose', choiceId: 'finish', payload: { reason: 'stable_page_observed' } };
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(result.execution.metrics.observationFailures, 0);
  assert.equal(result.execution.metrics.observations, 2);
  assert.equal(observationCount, 2);
  assert.equal(decisions, 1, 'partial evidence must never authorize an Agent action decision');
  assert.equal(clock.now(), 20);
  assert.equal(events.some((event) => event.type === 'intent.observation.failed'), false);
  const partialEvent = events.find((event) => (
    event.type === 'intent.observation.changed'
    && event.observation?.generation === 'page-partial'
  ));
  assert(partialEvent, 'the partial page must remain observable to an active Agent monitor');
  assert.equal(partialEvent.observation.decisionReady, false);
  assert.equal(partialEvent.observation.evidence.summary.factId, 'aibf1.summary-partial');
  const persistedEvent = events.find((event) => (
    event.type === 'intent.observation.persisted'
    && event.facts?.references?.summary?.factId === 'aibf1.summary-partial'
  ));
  assert(persistedEvent, 'the runtime must report a durable partial summary as persisted but degraded');
  assert.equal(persistedEvent.state, 'degraded');
});

test('android.ui_task stops quickly when foreground attribution remains unavailable', async () => {
  const clock = fakeClock();
  const events = [];
  let observations = 0;
  let decisions = 0;

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-foreground-unavailable-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '等待可以安全归属的前台页面',
      pollIntervalMs: 10,
      maxObservations: 100,
      maxDurationMs: 10_000,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observations += 1;
      const page = blockedPageSummary('semantic_tree_pending');
      // This is the exact fast page-summary precedence: the pending semantic
      // reason is written first, while the authoritative surface policy still
      // records that no foreground package could be attributed.
      page.surface = {
        targetPackageName: 'com.example.app',
        foregroundPackageName: null,
        foregroundActivity: null,
        attributionAvailable: false,
        external: false,
        authorized: false,
      };
      return page;
    },
    perform: async () => { assert.fail('an unattributed foreground must never receive an action'); },
    requestDecision: async () => {
      decisions += 1;
      assert.fail('an unattributed foreground must never request an Agent action decision');
    },
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'inconclusive');
  assert.equal(result.execution.reason, 'foreground_attribution_unavailable');
  assert.equal(observations, 3, 'a persistent attribution failure must not burn the observation budget');
  assert.equal(decisions, 0);
  assert.equal(clock.now(), 30);
  assert.deepEqual(
    events.filter((event) => event.type === 'intent.waiting').map((event) => event.waitMs),
    [10, 20],
  );
});

test('android.ui_task applies bounded backoff to repeated pending evidence without delaying the first retry', async () => {
  const clock = fakeClock();
  const events = [];
  let observations = 0;

  const result = await executeAndroidUiTaskIntent({
    input: {
      operationId: 'ui-task-semantic-pending-backoff-1',
      serial: 'device-1',
      packageName: 'com.example.app',
      goal: '等待语义证据完成',
      pollIntervalMs: 10,
      maxObservations: 20,
      maxDurationMs: 2_000,
    },
    now: clock.now,
    sleep: clock.sleep,
    observe: async () => {
      observations += 1;
      return observations <= 5
        ? blockedPageSummary('semantic_tree_pending')
        : pageSummary('page-ready', '继续', 'aibf1.tree-ready', 'aibf1.shot-ready');
    },
    perform: async () => { assert.fail('finish must not dispatch an action'); },
    requestDecision: async () => ({
      decision: 'choose',
      choiceId: 'finish',
      payload: { reason: 'semantic_evidence_ready' },
    }),
    emit: (event) => events.push(event),
    requireDecisionFacts: true,
  });

  assert.equal(result.execution.status, 'completed');
  assert.equal(observations, 6);
  assert.deepEqual(
    events.filter((event) => event.type === 'intent.waiting').map((event) => event.waitMs),
    [10, 20, 40, 80, 80],
    'the first pending retry stays responsive and repeated identical blockers back off to a fixed cap',
  );
  assert.equal(clock.now(), 230);
});

test('android.ui_task rejects a partial page whose summary reference is not durably stored', () => {
  const partial = pageSummary(
    'page-forged-partial',
    '等待',
    'aibf1.tree-forged',
    'aibf1.shot-forged',
    false,
  );
  partial.ok = false;
  partial.inconclusive = true;
  partial.decisionReady = false;
  partial.error = 'page_summary_evidence_not_persisted';
  partial._feedback.facts.ok = false;
  partial._feedback.facts.persisted = true;
  partial._feedback.facts.references.summary = {
    factId: 'aibf1.summary-forged',
    stream: 'page-summary',
    stored: false,
  };

  assert.throws(
    () => normalizeObservedPage(partial),
    (error) => error.code === 'page_summary_evidence_not_persisted',
  );
});

test('android.ui_task validates its fixed target, goal, and safe action subset', () => {
  const validInput = {
    operationId: 'x',
    serial: 'd',
    packageName: 'p',
    goal: 'g',
  };
  assert.equal(normalizeUiTaskInput(validInput).postActionSettleMs, 2_000);
  assert.deepEqual(normalizeUiTaskInput(validInput).pageSummary, { captureMode: 'fast' });
  assert.equal(normalizeUiTaskInput({
    ...validInput,
    pageSummary: { captureMode: 'decision' },
  }).pageSummary.captureMode, 'fast');
  assert.equal(normalizeUiTaskInput({
    ...validInput,
    pageSummary: { captureMode: 'audit' },
  }).pageSummary.captureMode, 'full');
  assert.equal(normalizeUiTaskInput({ ...validInput, postActionSettleMs: 0 }).postActionSettleMs, 0);
  assert.throws(
    () => normalizeUiTaskInput({ operationId: 'x', serial: 'd', packageName: 'p' }),
    (error) => error.code === 'ui_task_goal_required',
  );
  assert.throws(
    () => normalizeUiTaskInput({
      operationId: 'x',
      serial: 'd',
      packageName: 'p',
      goal: 'g',
      allowedCommands: ['clear-app-data'],
    }),
    (error) => error.code === 'ui_task_command_not_allowed',
  );
  assert.throws(
    () => normalizeUiTaskInput({ ...validInput, postActionSettleMs: 1 }),
    (error) => error.code === 'invalid_ui_task_post_action_settle',
  );
  assert.throws(
    () => normalizeUiTaskInput({ ...validInput, postActionSettleMs: 30_001 }),
    (error) => error.code === 'invalid_ui_task_post_action_settle',
  );
  assert.throws(
    () => normalizeUiTaskInput({
      ...validInput,
      pageSummary: { captureMode: 'host-compact' },
    }),
    (error) => error.code === 'invalid_ui_task_page_summary_capture_mode',
  );
});

function pageSummary(generation, label, treeFactId, screenshotFactId, coherent = true) {
  const facts = {
    ok: true,
    operationId: 'ui-task-managed-1',
    targetId: 'android:["device-1","com.example.app"]',
    appId: 'com.example.app',
    generation,
    timestampMs: 100,
    coherent,
    decisionReady: coherent,
    ...(coherent ? {} : { decisionBlockReason: 'observation_generation_incoherent' }),
    references: {
      tree: { factId: treeFactId, partition: 'ui', stream: 'uia-tree', stored: true },
      screenshot: { factId: screenshotFactId, partition: 'ui', stream: 'screenshot', stored: true },
      all: [],
    },
    queryRange: { actionId: 'ui-task-managed-1', throughGlobalSeq: 10 },
    queries: { timeline: { command: 'events', throughCursor: 'cursor-10' } },
  };
  return {
    ok: true,
    source: 'uiautomator',
    generation,
    observedAtMs: 100,
    coherent,
    decisionReady: coherent,
    foreground: { packageName: 'com.example.app', activity: '.MainActivity' },
    page: { surface: '.MainActivity', state: coherent ? 'stable' : 'changed_during_capture', nodeCount: 4 },
    coreElements: [{
      kind: 'element',
      key: `control-${generation}`,
      label,
      role: 'button',
      actionable: true,
      enabled: true,
      bounds: { left: 100, top: 300, right: 300, bottom: 420 },
    }],
    contentPreview: [],
    omission: { omitted: false, elementCount: 0, textBlockCount: 0, characterCount: 0 },
    changes: { cause: coherent ? null : 'autonomous', reason: coherent ? null : 'capture_generation_changed', coherent },
    evidence: { tree: facts.references.tree, screenshot: facts.references.screenshot },
    _feedback: { facts },
  };
}

function blockedPageSummary(reason) {
  const value = pageSummary(
    `blocked-${reason}`,
    '等待',
    `aibf1.tree-${reason}`,
    `aibf1.shot-${reason}`,
    false,
  );
  value.ok = false;
  value.inconclusive = true;
  value.error = reason;
  value.decisionBlockReason = reason;
  value._feedback.facts.ok = false;
  value._feedback.facts.persisted = true;
  value._feedback.facts.decisionReady = false;
  value._feedback.facts.decisionBlockReason = reason;
  value._feedback.facts.references.summary = {
    factId: `aibf1.summary-${reason}`,
    partition: 'ui',
    stream: 'page-summary',
    stored: true,
  };
  return value;
}

function fakeClock(startMs = 0) {
  let currentMs = startMs;
  return {
    now: () => currentMs,
    sleep: async (waitMs) => { currentMs += waitMs; },
  };
}
