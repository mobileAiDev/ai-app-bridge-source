'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  executeAndroidInstallIntent,
  planAndroidInstall,
} = require('../bin/android-install-intent');

test('managed installer pauses on confusing buttons and performs only the selected confirmation', async () => {
  const child = fakeProcess({ done: false, stdout: '', stderr: '' });
  const performed = [];
  const progress = [];
  const result = await executeAndroidInstallIntent({
    input: baseInput({
      decisionPolicy: 'agent',
      decisionTimeoutMs: 100,
      decisionHardTimeoutMs: 1_000,
    }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: true, paths: ['package:/data/app/base.apk'] }),
    observe: async () => ({
      foreground: { packageName: 'com.oplus.appdetail', activity: 'InstallActivity' },
      surface: { installer: true, market: false, finish: false, source: 'installer_package' },
      candidates: [
        candidate('install', 'confirm', '安装', 800, 1900),
        candidate('cancel', 'cancel', '取消安装', 250, 1900),
        candidate('search', 'other', '搜索相关应用', 500, 2100),
        candidate('settings', 'other', '设置', 1000, 100),
      ],
    }),
    perform: async (action) => {
      performed.push(action.candidate.id);
      child.set({ done: true, code: 0, stdout: 'Success', stderr: '', error: null });
      return { ok: true, source: 'uiautomator', x: action.candidate.x, y: action.candidate.y };
    },
    requestDecision: async (request, options) => {
      assert.deepEqual(request.choices.map((choice) => choice.id), ['install', 'cancel', 'search', 'settings', 'wait']);
      assert.match(request.choices.find((choice) => choice.id === 'search').description, /no install meaning is assumed/);
      assert.deepEqual(options, { timeoutMs: 100, hardTimeoutMs: 1_000 });
      return { decision: 'choose', choiceId: 'install' };
    },
    emit: (event) => progress.push(event),
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(performed, ['install']);
  assert.equal(result.installerActions.length, 1);
  assert(progress.some((event) => event.type === 'intent.decision.required'));
  assert(progress.some((event) => event.type === 'intent.action.completed'));
  assert.equal(result.execution.verification.packageVerified, true);
});

test('managed installer lets the Agent explicitly retry a control whose acknowledged tap left it visible', async () => {
  const child = fakeProcess({ done: false, stdout: '', stderr: '' });
  const performed = [];
  const decisions = [];
  let nowMs = 0;
  const result = await executeAndroidInstallIntent({
    input: baseInput({
      decisionPolicy: 'agent',
      installTimeoutMs: 100,
    }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: true, paths: ['package:/data/app/base.apk'] }),
    observe: async () => ({
      foreground: { packageName: 'com.android.packageinstaller', activity: 'InstallActivity' },
      surface: { installer: true, market: false, finish: false, source: 'installer_package' },
      candidates: [candidate('install', 'confirm', 'Install', 800, 1900)],
    }),
    perform: async (action) => {
      performed.push(action.candidate.id);
      if (performed.length === 2) {
        child.set({ done: true, code: 0, stdout: 'Success', stderr: '', error: null });
      }
      return { ok: true, source: 'uiautomator', x: action.candidate.x, y: action.candidate.y };
    },
    requestDecision: async (request) => {
      decisions.push(request);
      return { decision: 'choose', choiceId: 'install' };
    },
    now: () => nowMs,
    sleep: async (milliseconds) => { nowMs += milliseconds; },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(performed, ['install', 'install']);
  assert.equal(decisions.length, 2);
  assert.match(decisions[1].choices[0].description, /previously acknowledged/i);
  assert.equal(decisions[1].evidence.candidates[0].previouslyAttempted, true);
});

test('untrusted installer never acts without a decision channel', async () => {
  const child = fakeProcess({ done: false, stdout: '', stderr: '' });
  let actionCount = 0;
  const result = await executeAndroidInstallIntent({
    input: baseInput({ decisionPolicy: 'agent' }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: false }),
    observe: async () => ({
      foreground: { packageName: 'unknown.security.surface' },
      surface: { installer: true, market: false, finish: false, source: 'risk_keyword' },
      candidates: [candidate('continue', 'confirm', '继续安装', 700, 1800)],
    }),
    perform: async () => { actionCount += 1; return { ok: true }; },
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'installer_decision_required');
  assert.equal(result.execution.status, 'inconclusive');
  assert.equal(actionCount, 0);
  assert.equal(child.cancelled, true);
});

test('installer reports an explicit managed decision hard timeout without tapping any candidate', async () => {
  const child = fakeProcess({ done: false, stdout: '', stderr: '' });
  let actionCount = 0;
  const result = await executeAndroidInstallIntent({
    input: baseInput({ decisionPolicy: 'agent' }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: false }),
    observe: async () => ({
      foreground: { packageName: 'generic.system.surface' },
      surface: { installer: true, market: false, finish: false, source: 'installer_package' },
      candidates: [candidate('continue', 'confirm', 'Continue', 700, 1800)],
    }),
    perform: async () => { actionCount += 1; return { ok: true }; },
    requestDecision: async () => ({ decision: 'timeout', reason: 'decision_hard_timeout' }),
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.execution.reason, 'agent_decision_hard_timeout');
  assert.equal(result.error, 'installer_decision_timeout');
  assert.equal(actionCount, 0);
  assert.equal(child.cancelled, true);
});

test('adb Success without the target package is an explicit verification failure', async () => {
  const child = fakeProcess({ done: true, code: 0, stdout: 'Success', stderr: '', error: null });
  const result = await executeAndroidInstallIntent({
    input: baseInput(),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: false }),
    observe: async () => ({ surface: { installer: false, market: false } }),
    perform: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'package_not_verified');
  assert.equal(result.execution.reason, 'package_not_verified');
});

test('trusted autonomous policy auto-confirms one exact positive control but never a market surface', () => {
  const context = { memory: {} };
  const trusted = planAndroidInstall({
    observation: {
      process: { done: false },
      ui: {
        surface: { installer: true, market: false, source: 'installer_package' },
        candidates: [candidate('install', 'confirm', 'Install', 10, 20)],
      },
    },
    context,
    decisionPolicy: 'trusted-auto',
  });
  assert.equal(trusted.kind, 'action');
  assert.equal(trusted.action.candidate.id, 'install');

  const marketContext = { memory: {} };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(planAndroidInstall({
      observation: {
        process: { done: false },
        ui: { surface: { installer: false, market: true, source: 'market_package' }, candidates: [candidate('recommend', 'confirm', 'Install', 10, 20)] },
      },
      context: marketContext,
      decisionPolicy: 'trusted-auto',
    }).kind, 'wait');
  }
  const stopped = planAndroidInstall({
    observation: {
      process: { done: false },
      ui: { surface: { installer: false, market: true, source: 'market_package' }, candidates: [candidate('recommend', 'confirm', 'Install', 10, 20)] },
    },
    context: marketContext,
    decisionPolicy: 'trusted-auto',
  });
  assert.deepEqual(stopped, { kind: 'inconclusive', reason: 'unexpected_market_surface' });
});

test('installer scanning with no actionable button remains a visible waiting state', () => {
  const decision = planAndroidInstall({
    observation: {
      process: { done: false },
      ui: {
        surface: { installer: true, scanning: true, source: 'installer_package' },
        candidates: [],
        retryAfterMs: 700,
      },
    },
    context: { memory: {} },
    decisionPolicy: 'agent',
  });
  assert.deepEqual(decision, {
    kind: 'wait',
    plan: 'await_security_scan',
    reason: 'security_scan_in_progress',
    waitMs: 700,
  });
});

test('an unchanged installer that predates the operation is observed but never offered as a current action', () => {
  const decision = planAndroidInstall({
    observation: {
      process: { done: false },
      ui: {
        observationMode: 'baseline-installer-unchanged',
        operationCorrelation: {
          status: 'unrelated',
          reason: 'baseline_installer_unchanged',
        },
        surface: { installer: true, source: 'installer_package' },
        candidates: [candidate('continue', 'confirm', '继续安装', 700, 1800)],
        retryAfterMs: 700,
      },
    },
    context: { memory: {} },
    decisionPolicy: 'agent',
  });

  assert.deepEqual(decision, {
    kind: 'wait',
    plan: 'await_correlated_installer',
    reason: 'installer_not_correlated_to_operation',
    waitMs: 700,
  });
});

test('autonomous capture transition is reported as a wait and never becomes a decision', () => {
  const decision = planAndroidInstall({
    observation: {
      process: { done: false },
      ui: {
        observationMode: 'transient-ui-changed',
        transition: {
          trigger: 'autonomous',
          reason: 'capture_generation_changed',
        },
        surface: { installer: true, source: 'installer_package' },
        candidates: [],
        retryAfterMs: 700,
      },
    },
    context: { memory: {} },
    decisionPolicy: 'agent',
  });

  assert.deepEqual(decision, {
    kind: 'wait',
    plan: 'await_stable_installer_surface',
    reason: 'installer_ui_changed_during_observation',
    waitMs: 700,
  });
});

test('autonomous transition is progress rather than an error and blocks every stale action', async () => {
  const child = fakeProcess({ done: false, stdout: '', stderr: '' });
  const progress = [];
  let actionCount = 0;
  let observationCount = 0;
  const stale = candidate('stale-confirm', 'confirm', '继续安装', 800, 1800);
  const result = await executeAndroidInstallIntent({
    input: baseInput({ decisionPolicy: 'trusted-auto' }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: false }),
    observe: async () => {
      observationCount += 1;
      return {
        observationMode: 'transient-ui-changed',
        foreground: { packageName: 'com.oplus.appdetail', activity: 'InstallGuideActivity' },
        surface: { installer: true, source: 'installer_package' },
        candidates: [stale],
        transition: {
          trigger: 'autonomous',
          reason: 'capture_generation_changed',
          from: { candidateSignature: 'sha256:old', treeCapturedAtMs: 100 },
          to: { candidateSignature: 'sha256:new', observedAtMs: 120 },
          evidence: {
            tree: {
              ok: true,
              source: 'uiautomator',
              rawBytes: 50_000,
              nodes: [
                { text: '正在扫描', resourceId: 'scan-status' },
                { text: '继续安装', resourceId: 'confirm' },
              ],
              rawXml: '<hierarchy>must-not-enter-progress</hierarchy>',
            },
            screenshot: { path: '/tmp/transition.png', width: 1080, height: 2400 },
          },
        },
        retryAfterMs: 10,
      };
    },
    perform: async () => { actionCount += 1; return { ok: true }; },
    emit: (event) => progress.push(event),
    sleep: async () => {
      child.set({
        done: true,
        started: true,
        code: 1,
        stdout: 'Failure [INSTALL_FAILED_ABORTED: fixture stop]',
        stderr: '',
      });
    },
  });

  assert.equal(result.ok, false);
  assert.equal(observationCount, 1);
  assert.equal(actionCount, 0);
  assert.equal(result.execution.metrics.observationFailures, 0);
  assert.equal(result.execution.metrics.transitions, 1);
  assert(progress.some((event) => (
    event.type === 'intent.observation.changed'
    && event.observation?.ui?.transition?.trigger === 'autonomous'
  )));
  const transition = progress.find((event) => event.type === 'intent.observation.transition');
  assert.equal(transition.state, 'running');
  assert.equal(transition.cause, 'autonomous');
  assert.equal(transition.coherent, false);
  assert.equal(transition.transition.evidence.tree.nodeCount, 2);
  assert.deepEqual(transition.transition.evidence.tree.visibleText, ['正在扫描', '继续安装']);
  assert.equal(Object.hasOwn(transition.transition.evidence.tree, 'nodes'), false);
  assert.equal(JSON.stringify(transition).includes('must-not-enter-progress'), false);
  assert(progress.some((event) => (
    event.type === 'intent.waiting'
    && event.reason === 'installer_ui_changed_during_observation'
  )));
  assert.equal(progress.some((event) => event.type === 'intent.action.started'), false);
  assert.equal(progress.some((event) => event.type === 'intent.observation.failed'), false);
});

test('ADB response loss is inconclusive and never converted into a retryable ordinary failure', async () => {
  const child = fakeProcess({
    done: true,
    code: 1,
    stdout: '',
    stderr: 'adb: error: 40847-byte write failed: Undefined error: 0',
  });
  let observations = 0;
  let actions = 0;
  const result = await executeAndroidInstallIntent({
    input: baseInput({
      installTransport: {
        requested: 'auto',
        selection: 'adb-negotiated',
        flag: null,
        apkBytes: 271 * 1024 * 1024,
      },
    }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: false }),
    observe: async () => { observations += 1; return {}; },
    perform: async () => { actions += 1; return { ok: true }; },
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.execution.status, 'inconclusive');
  assert.equal(result.execution.reason, 'adb_install_dispatch_ambiguous');
  assert.equal(result.error, 'adb_install_ambiguous');
  assert.equal(result.process.dispatch, 'ambiguous');
  assert.equal(result.installTransport.attempts, 1);
  assert.equal(result.installTransport.automaticRetry, false);
  assert.equal(result.installTransport.retryDisposition, 'verify-before-retry');
  assert.equal(observations, 0);
  assert.equal(actions, 0);
});

test('explicit Package Manager rejection remains a definite failure without automatic retry', async () => {
  const child = fakeProcess({
    done: true,
    started: true,
    code: 1,
    stdout: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected]',
    stderr: '',
  });
  const result = await executeAndroidInstallIntent({
    input: baseInput(),
    process: child,
    packageBefore: { known: true, installed: true },
    readPackageState: async () => ({ known: true, installed: true }),
    observe: async () => { throw new Error('must not observe'); },
    perform: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  assert.equal(result.execution.status, 'failed');
  assert.equal(result.error, 'adb_install_failed');
  assert.equal(result.process.dispatch, 'rejected');
  assert.equal(result.installTransport.automaticRetry, false);
  assert.equal(result.installTransport.retryDisposition, 'fix-before-retry');
});

test('ADB-reported negotiated install mode is preserved in the transport result', async () => {
  const child = fakeProcess({
    done: true,
    code: 0,
    stdout: 'Performing Streamed Install\nSuccess',
    stderr: '',
  });
  const result = await executeAndroidInstallIntent({
    input: baseInput({
      installTransport: {
        requested: 'auto',
        selection: 'adb-negotiated',
        flag: null,
        apkBytes: 1024,
      },
    }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: true }),
    observe: async () => { throw new Error('must not observe'); },
    perform: async () => { throw new Error('must not act'); },
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.installTransport.requested, 'auto');
  assert.equal(result.installTransport.selection, 'adb-negotiated');
  assert.equal(result.installTransport.observed, 'streaming');
  assert.equal(result.installTransport.dispatch, 'confirmed');
});

test('process-only terminal observation persists a compact state fact instead of reporting a UI persistence failure', async () => {
  const child = fakeProcess({
    done: true,
    code: 0,
    stdout: 'Performing Streamed Install\nSuccess',
    stderr: '',
  });
  const recorded = [];
  const progress = [];
  const result = await executeAndroidInstallIntent({
    input: baseInput(),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => ({ known: true, installed: true, paths: ['package:/data/app/base.apk'] }),
    observe: async () => { throw new Error('must not inspect UI after process completion'); },
    perform: async () => { throw new Error('must not act'); },
    recordObservation: async (facts) => {
      recorded.push(facts);
      return {
        ok: true,
        references: {
          tree: null,
          screenshot: null,
          all: [{ factId: 'state-fact-1', stream: 'state', stored: true }],
        },
      };
    },
    emit: (event) => progress.push(event),
    sleep: async () => {},
    now: () => 42_000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.execution.metrics.observationPersistenceFailures, 0);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].observedAtMs, 42_000);
  assert.equal(recorded[0].evidence.length, 1);
  assert.equal(recorded[0].evidence[0].command, 'state');
  assert.deepEqual(recorded[0].evidence[0].result.items[0], {
    id: 'android-install-observation:42000:no-ui-generation:confirmed:done',
    timestampMs: 42_000,
    category: 'execution',
    name: 'android.install.observation',
    generation: null,
    coherent: true,
    observationMode: 'process-only',
    process: {
      done: true,
      code: 0,
      signal: null,
      error: null,
      stdout: 'Performing Streamed Install\nSuccess',
      stderr: '',
      adbSuccess: true,
      dispatch: 'confirmed',
    },
    installedAfter: { known: true, installed: true, pathCount: 1 },
    surface: {
      installer: false,
      market: false,
      finish: false,
      scanning: false,
      source: 'process_complete',
    },
  });
  assert(progress.some((event) => event.type === 'intent.observation.persisted'));
  assert.equal(progress.some((event) => event.type === 'intent.observation.persistence_failed'), false);
});

test('long-running adb install polls process state without hammering Android UI probes and verifies after completion', async () => {
  const child = fakeProcess({
    done: false,
    started: true,
    dispatch: 'in_progress',
    stdout: 'Performing Streamed Install',
    stderr: '',
  });
  let uiProbeCalls = 0;
  let packageStateCalls = 0;
  let completedWaits = 0;
  const waits = [];
  const progress = [];

  const result = await executeAndroidInstallIntent({
    input: baseInput({
      intervalMs: 700,
      installTimeoutMs: 30_000,
      progressHeartbeatMs: 2_000,
      installTransport: {
        requested: 'auto',
        selection: 'adb-negotiated',
        flag: null,
        apkBytes: 271 * 1024 * 1024,
      },
    }),
    process: child,
    packageBefore: { known: true, installed: false },
    readPackageState: async () => {
      packageStateCalls += 1;
      assert.equal(child.snapshot().done, true, 'package verification must wait for adb install completion');
      return { known: true, installed: true, paths: ['package:/data/app/base.apk'] };
    },
    observe: async () => {
      uiProbeCalls += 1;
      return {
        foreground: { packageName: 'com.example.launcher', activity: '.HomeActivity' },
        surface: { installer: false, market: false, finish: false, source: 'foreground_package' },
        elements: [],
        candidates: [],
        observationMode: 'foreground-only',
        retryAfterMs: 700,
      };
    },
    perform: async () => { throw new Error('must not act'); },
    emit: (event) => progress.push(event),
    sleep: async (waitMs) => {
      waits.push(waitMs);
      completedWaits += 1;
      if (completedWaits >= 22) {
        child.set({ done: true, code: 0, dispatch: 'confirmed', stdout: 'Performing Streamed Install\nSuccess' });
      }
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.execution.verification.packageVerified, true);
  assert.equal(packageStateCalls, 1);
  assert.equal(uiProbeCalls, 4, 'inactive UI probing should back off from 2s to 4s to 8s');
  assert(result.execution.metrics.observations > uiProbeCalls);
  assert(waits.every((waitMs) => waitMs <= 700), 'lightweight process completion remains responsive');
  assert(progress.some((event) => (
    (event.type === 'intent.observation.changed' || event.type === 'intent.observation.heartbeat')
    && event.observation?.ui?.observationMode === 'process-poll'
  )));
  assert(progress.some((event) => (
    event.type === 'intent.waiting'
    && event.reason === 'adb_install_in_progress'
  )));
});

function baseInput(overrides = {}) {
  return {
    apkPath: '/tmp/app.apk',
    packageName: 'com.example.app',
    installMode: 'new_install',
    intervalMs: 10,
    installTimeoutMs: 1_000,
    progressHeartbeatMs: 100,
    ...overrides,
  };
}

function candidate(id, intent, label, x, y) {
  return {
    id,
    key: `${id}:${x}:${y}`,
    intent,
    label,
    text: label,
    x,
    y,
    actionable: true,
    matched: { text: label, clickable: true },
  };
}

function fakeProcess(initial) {
  let state = { code: null, signal: null, error: null, ...initial };
  return {
    cancelled: false,
    snapshot: () => ({ ...state }),
    set: (next) => { state = { ...state, ...next }; },
    cancel() {
      this.cancelled = true;
      state = { ...state, done: true, code: null, signal: 'SIGTERM', error: 'cancelled' };
    },
    wait: async () => ({ ...state }),
  };
}
