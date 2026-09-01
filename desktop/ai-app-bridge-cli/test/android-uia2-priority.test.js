'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { AndroidUia2Provider } = require('../bin/android-uia2-provider');
const { uiaTree } = require('../bin/ai-app-bridge');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('uiaTree is removed and never issues adb or attaches a helper', async () => {
  let adbCalls = 0;
  await assert.rejects(
    uiaTree({
      adb: 'adb',
      serial: 'priority-device',
      adbSerialPriority: 'foreground',
    }, {
      runAdb: async () => {
        adbCalls += 1;
        throw new Error('Android UIA must not issue adb');
      },
      uia2Provider: {
        source: async () => {
          throw new Error('Android UIA must not attach UiA2');
        },
      },
    }),
    (error) => error?.code === 'uia_removed',
  );
  assert.equal(adbCalls, 0);
});

test('provider queue lets foreground work overtake already queued background work', async () => {
  const provider = new AndroidUia2Provider({ runAdb: async () => ({ stdout: '' }) });
  const state = {
    active: false,
    enqueueSequence: 0,
    waiters: [],
  };
  const order = [];
  let releaseBlocker;
  let markBlockerStarted;
  const blockerStarted = new Promise((resolve) => {
    markBlockerStarted = resolve;
  });
  const blocker = provider.enqueue(state, async () => {
    order.push('blocker');
    markBlockerStarted();
    await new Promise((resolve) => { releaseBlocker = resolve; });
  });
  await blockerStarted;
  const background = provider.enqueue(state, () => order.push('background'), 'background');
  const foreground = provider.enqueue(state, () => order.push('foreground'), 'foreground');

  releaseBlocker();
  await Promise.all([blocker, background, foreground]);
  assert.deepEqual(order, ['blocker', 'foreground', 'background']);
});

test('aborted queued background sources leave the provider queue before foreground work arrives', async () => {
  const provider = new AndroidUia2Provider({ runAdb: async () => ({ stdout: '' }) });
  const calls = [];
  let releaseBlocker;
  let markBlockerStarted;
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  provider.sourceWithRestart = async (_state, ctx) => {
    calls.push(ctx.label);
    if (ctx.label === 'blocker') {
      markBlockerStarted();
      await new Promise((resolve) => { releaseBlocker = resolve; });
    }
    return `<hierarchy><node text="${ctx.label}" /></hierarchy>`;
  };

  const base = { adb: 'adb', serial: 'abort-queued-provider' };
  const blocker = provider.source({
    ...base,
    label: 'blocker',
    adbSerialPriority: 'foreground',
  });
  await blockerStarted;

  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const background = controllers.map((controller, index) => provider.source({
    ...base,
    label: `background-${index + 1}`,
    adbSerialPriority: 'background',
    signal: controller.signal,
  }));
  const settledBackground = Promise.allSettled(background);
  const state = provider.stateFor(base);
  assert.equal(state.waiters.length, 4);

  try {
    for (const controller of controllers) controller.abort(new Error('capture superseded'));
    const early = await Promise.race([
      settledBackground,
      delay(40).then(() => 'still-queued'),
    ]);
    assert.notEqual(early, 'still-queued', 'aborted background sources remained queued');
    assert.equal(early.every((outcome) => (
      outcome.status === 'rejected' && outcome.reason?.code === 'uia2_aborted'
    )), true);
    assert.equal(state.waiters.length, 0);

    const foreground = provider.source({
      ...base,
      label: 'foreground',
      adbSerialPriority: 'foreground',
    });
    releaseBlocker();
    await Promise.all([blocker, foreground]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ['blocker', 'foreground']);
  } finally {
    releaseBlocker?.();
    await Promise.allSettled([blocker, ...background]);
  }
});

test('provider close cleanup remains behind every source already queued for that state', async () => {
  const provider = new AndroidUia2Provider({ runAdb: async () => ({ stdout: '' }) });
  const state = provider.stateFor({ adb: 'adb', serial: 'closing-provider' });
  const order = [];
  let releaseBlocker;
  let markBlockerStarted;
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  provider.disposeState = async () => { order.push('cleanup'); };

  const blocker = provider.enqueue(state, async () => {
    order.push('blocker');
    markBlockerStarted();
    await new Promise((resolve) => { releaseBlocker = resolve; });
  });
  await blockerStarted;
  const background = provider.enqueue(state, () => order.push('background'), 'background');
  const closing = provider.closeAll();

  releaseBlocker();
  await Promise.all([blocker, background, closing]);
  assert.deepEqual(order, ['blocker', 'background', 'cleanup']);
});

test('request-owned background abort keeps the warm session reusable', async () => {
  const adbCalls = [];
  const controller = new AbortController();
  let sourceAttempts = 0;
  const provider = new AndroidUia2Provider({
    runAdb: async (_ctx, args) => {
      adbCalls.push([...args]);
      throw new Error(`warm session unexpectedly used ADB: ${args.join(' ')}`);
    },
    requestJson: async (request) => {
      assert.equal(request.pathname, '/session/warm-session/source');
      sourceAttempts += 1;
      if (sourceAttempts === 1) {
        controller.abort(new Error('page_summary_superseded'));
        const error = new Error('UiAutomator2 request was aborted');
        error.code = 'uia2_aborted';
        throw error;
      }
      return { value: '<hierarchy><node text="Reused" /></hierarchy>' };
    },
  });
  const base = { adb: 'adb', serial: 'warm-aborted-provider' };
  const state = provider.stateFor(base);
  state.forwardPort = 18240;
  state.sessionId = 'warm-session';

  await assert.rejects(
    provider.source({ ...base, adbSerialPriority: 'background', signal: controller.signal }),
    (error) => error?.code === 'uia2_aborted',
  );

  assert.equal(state.stale, false);
  assert.equal(state.livenessProbeRequired, false);
  assert.match(await provider.source({ ...base, adbSerialPriority: 'foreground' }), /Reused/);
  assert.equal(sourceAttempts, 2);
  assert.deepEqual(adbCalls, []);
});

test('slow background source probes liveness and reuses a healthy warm session', async () => {
  const adbCalls = [];
  let sourceAttempts = 0;
  let statusCalls = 0;
  const provider = new AndroidUia2Provider({
    runAdb: async (_ctx, args) => {
      adbCalls.push([...args]);
      throw new Error(`healthy warm session unexpectedly used ADB: ${args.join(' ')}`);
    },
    requestJson: async (request) => {
      if (request.pathname === '/status') {
        statusCalls += 1;
        return { value: { ready: true } };
      }
      assert.equal(request.pathname, '/session/warm-session/source');
      sourceAttempts += 1;
      if (sourceAttempts === 1) {
        const error = new Error('complex page source exceeded the background budget');
        error.code = 'uia2_http_timeout';
        throw error;
      }
      return { value: '<hierarchy><node text="Healthy" /></hierarchy>' };
    },
  });
  const base = { adb: 'adb', serial: 'warm-slow-provider' };
  const state = provider.stateFor(base);
  state.forwardPort = 18241;
  state.sessionId = 'warm-session';

  await assert.rejects(
    provider.source({ ...base, adbSerialPriority: 'background' }),
    (error) => error?.code === 'uia2_background_source_timeout',
  );

  assert.equal(state.stale, false);
  assert.equal(state.livenessProbeRequired, true);
  assert.match(await provider.source({ ...base, adbSerialPriority: 'foreground' }), /Healthy/);
  assert.equal(statusCalls, 1);
  assert.equal(sourceAttempts, 2);
  assert.equal(state.livenessProbeRequired, false);
  assert.deepEqual(adbCalls, []);
});

test('known-dead background source invalidates the warm provider for the next caller', async () => {
  const calls = [];
  let sourceNumber = 0;
  let nextPort = 18242;
  let nextSession = 1;
  let runtimeStarted = true;
  const provider = new AndroidUia2Provider({
    backgroundSourceTimeoutMs: 30,
    runAdb: async (ctx, args) => {
      calls.push({ kind: 'adb', ctx: { ...ctx }, args: [...args] });
      const command = args.join(' ');
      if (command === 'shell getprop ro.build.version.sdk') return { stdout: '35\n' };
      if (command === 'forward tcp:0 tcp:6790') return { stdout: `${nextPort++}\n` };
      if (args[0] === 'forward' && args[1] === '--remove') return { stdout: '' };
      if (
        args[0] === 'shell'
        && args[1] === 'am'
        && args[2] === 'instrument'
      ) {
        runtimeStarted = true;
        return { stdout: '' };
      }
      throw new Error(`unexpected adb call: ${command}`);
    },
    requestJson: async (request) => {
      calls.push({ kind: 'http', ...request });
      if (request.pathname === '/status') {
        if (!runtimeStarted) {
          const error = new Error('connect ECONNREFUSED');
          error.code = 'ECONNREFUSED';
          throw error;
        }
        return { value: { ready: true } };
      }
      if (request.pathname === '/session' && request.method === 'POST') {
        return { value: { sessionId: `warm-session-${nextSession++}` } };
      }
      if (/^\/session\/warm-session-\d+\/source$/.test(request.pathname)) {
        sourceNumber += 1;
        if (sourceNumber === 1) {
          return { value: '<hierarchy><node text="Warm" /></hierarchy>' };
        }
        if (sourceNumber === 2) {
          const error = new Error('simulated UiAutomator2 connection reset');
          error.code = 'ECONNRESET';
          throw error;
        }
        return { value: '<hierarchy><node text="Foreground" /></hierarchy>' };
      }
      if (/^\/session\/warm-session-\d+$/.test(request.pathname) && request.method === 'DELETE') {
        return { value: null };
      }
      throw new Error(`unexpected HTTP request: ${request.method} ${request.pathname}`);
    },
    loadServerPackage: async () => ({
      version: '10.6.2',
      serverApkPath: '/fixtures/server.apk',
      testApkPath: '/fixtures/server-test.apk',
      serverApkSha256: 'a'.repeat(64),
      testApkSha256: 'a'.repeat(64),
    }),
    sleep: async () => {},
  });

  const base = { adb: 'adb', serial: 'warm-provider' };
  assert.match(await provider.source(base), /Warm/);

  const background = provider.source({
    ...base,
    adbSerialPriority: 'background',
    adbTimeoutMs: 17,
    signal: new AbortController().signal,
  });
  await assert.rejects(background, (error) => error?.code === 'ECONNRESET');

  // A background evidence request must remain bounded: it marks the retained
  // session stale, but does not perform cleanup or a cold restart itself.
  assert.equal(calls.filter(isDetachedInstrumentationLaunch).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/session').length, 1);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.method === 'DELETE').length, 0);
  const [staleState] = provider.sessions.values();
  assert.equal(staleState.stale, true);

  const foreground = provider.source({
    ...base,
    adbSerialPriority: 'foreground',
    adbTimeoutMs: 5_000,
    signal: new AbortController().signal,
  });
  assert.match(await foreground, /Foreground/);

  const sourceRequests = calls.filter((call) => (
    call.kind === 'http' && /\/source$/.test(call.pathname)
  ));
  assert.ok(sourceRequests[1].timeoutMs <= 30, `background HTTP budget was ${sourceRequests[1].timeoutMs}ms`);
  assert.equal(calls.filter(isDetachedInstrumentationLaunch).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/session').length, 2);
  assert.equal(calls.filter((call) => (
    call.kind === 'adb' && call.args.slice(0, 3).join(' ') === 'shell am force-stop'
  )).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.method === 'DELETE').length, 1);
  const oldForwardRemovedAt = calls.findIndex((call) => (
    call.kind === 'adb' && call.args.join(' ') === 'forward --remove tcp:18242'
  ));
  const replacementForwardAt = calls.findIndex((call, index) => (
    index > oldForwardRemovedAt
    && call.kind === 'adb'
    && call.args.join(' ') === 'forward tcp:0 tcp:6790'
  ));
  assert.ok(oldForwardRemovedAt >= 0, 'stale forward was not removed');
  assert.ok(replacementForwardAt > oldForwardRemovedAt, 'replacement started before stale cleanup');

  const [state] = provider.sessions.values();
  assert.deepEqual(state.ctx, { adb: 'adb', serial: 'warm-provider' });
  assert.equal(state.sessionId, 'warm-session-2');
  assert.equal(state.stale, false);
});

function isDetachedInstrumentationLaunch(call) {
  return call.kind === 'adb'
    && call.args[0] === 'shell'
    && call.args[1] === 'am'
    && call.args[2] === 'instrument'
    && !call.args.includes('-w');
}
