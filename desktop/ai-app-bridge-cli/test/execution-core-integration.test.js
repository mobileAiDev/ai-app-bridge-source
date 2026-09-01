const assert = require('assert/strict');
const test = require('node:test');

const {
  ExecutionCore,
  targetFor,
} = require('../bin/execution-core');
const { executeCommand } = require('../bin/ai-app-bridge');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('keeps the raw provider executor as an internal diagnostic seam', async () => {
  assert.equal(typeof executeCommand, 'function');
  await assert.rejects(
    executeCommand('not-a-real-command', {}),
    /unknown command: not-a-real-command/,
  );
});

test('normalizes accepted argument aliases without losing empty input text or zero coordinates', async () => {
  const execution = new ExecutionCore();
  let received;

  const result = await execution.execute('input-text', {
    requestId: 'normalize-1',
    serial: 'android-1',
    packageName: 'com.example.one',
    text: '',
    x: 0,
    y: 0,
  }, async (command, args) => {
    received = { command, args };
    return { ok: true, action: 'input-text' };
  });

  assert.equal(received.command, 'input-text');
  assert.equal(received.args.text, '');
  assert.equal(received.args.targetText, '');
  assert.equal(received.args.tapX, 0);
  assert.equal(received.args.tapY, 0);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'input-text');
  assert.equal(result._feedback.status, 'completed');
  assert.deepEqual(result._feedback.evidence, []);
});

test('canonical arguments take precedence over aliases', async () => {
  const execution = new ExecutionCore();
  let received;

  await execution.execute('tap-text', {
    serial: 'android-1',
    packageName: 'com.example.one',
    text: 'alias',
    targetText: '',
    x: 1,
    tapX: 0,
    y: 2,
    tapY: 0,
  }, async (_command, args) => {
    received = args;
    return { ok: true };
  });

  assert.equal(received.targetText, '');
  assert.equal(received.tapX, 0);
  assert.equal(received.tapY, 0);
});

test('target identity includes Android serial and package, iOS device and bundle, and Web session and target', () => {
  const android = targetFor('tap', { serial: 'a-1', packageName: 'com.example.a' });
  const androidOtherDevice = targetFor('tap', { serial: 'a-2', packageName: 'com.example.a' });
  const androidOtherPackage = targetFor('tap', { serial: 'a-1', packageName: 'com.example.b' });
  assert.notEqual(android.key, androidOtherDevice.key);
  assert.notEqual(android.key, androidOtherPackage.key);
  assert.deepEqual(android, {
    kind: 'android',
    key: android.key,
    serial: 'a-1',
    packageName: 'com.example.a',
  });

  const ios = targetFor('ios-tap', { deviceId: 'ios-1', bundleId: 'com.example.ios' });
  const iosOtherDevice = targetFor('ios-tap', { deviceId: 'ios-2', bundleId: 'com.example.ios' });
  const iosOtherBundle = targetFor('ios-tap', { deviceId: 'ios-1', bundleId: 'com.example.other' });
  assert.notEqual(ios.key, iosOtherDevice.key);
  assert.notEqual(ios.key, iosOtherBundle.key);
  assert.deepEqual(ios, {
    kind: 'ios',
    key: ios.key,
    deviceId: 'ios-1',
    bundleId: 'com.example.ios',
  });

  const web = targetFor('web-click', { sessionId: 'session-1', targetId: 'target-1' });
  const webOtherSession = targetFor('web-click', { sessionId: 'session-2', targetId: 'target-1' });
  const webOtherTarget = targetFor('web-click', { sessionId: 'session-1', targetId: 'target-2' });
  assert.notEqual(web.key, webOtherSession.key);
  assert.notEqual(web.key, webOtherTarget.key);
  assert.deepEqual(web, {
    kind: 'web',
    key: web.key,
    sessionId: 'session-1',
    targetId: 'target-1',
  });

  const androidPort = targetFor('status', { port: 18080 });
  const androidOtherPort = targetFor('status', { port: 18081 });
  assert.notEqual(androidPort.key, androidOtherPort.key);

  const iosRuntime = targetFor('ios-status', { runtimeUrl: 'http://127.0.0.1:19000' });
  const iosOtherRuntime = targetFor('ios-status', { runtimeUrl: 'http://127.0.0.1:19001' });
  assert.notEqual(iosRuntime.key, iosOtherRuntime.key);
  assert.equal(
    iosRuntime.key,
    targetFor('ios-status', { runtimeUrl: 'http://127.0.0.1:19000/' }).key,
  );
  assert.equal(
    targetFor('ios-status', {
      bundleId: 'com.example.ios',
      runtimeUrl: 'http://127.0.0.1:19000',
    }).key,
    targetFor('ios-status', {
      bundleId: 'com.example.ios',
      runtimeUrl: 'http://127.0.0.1:19001',
    }).key,
  );

  const webDefaultTarget = targetFor('web-click', { sessionId: 'session-default' });
  const webExplicitMain = targetFor('web-click', { sessionId: 'session-default', targetId: 'main' });
  assert.equal(webDefaultTarget.key, webExplicitMain.key);
  assert.equal(webDefaultTarget.targetId, 'main');
  assert.equal(
    webDefaultTarget.key,
    targetFor('web-click', { sessionId: 'session-default', targetId: '   ' }).key,
  );
});

test('Web omitted targetId and explicit main share idempotency and dispatch arguments', async () => {
  const execution = new ExecutionCore();
  let runs = 0;
  let received;
  const runner = async (_command, args) => {
    runs += 1;
    received = args;
    return { ok: true };
  };

  const first = await execution.execute('web-click', {
    sessionId: 'session-main',
    requestId: 'web-main-idempotency',
  }, runner);
  const replay = await execution.execute('web-click', {
    sessionId: 'session-main',
    targetId: 'main',
    requestId: 'web-main-idempotency',
  }, runner);

  assert.equal(runs, 1);
  assert.equal(received.targetId, 'main');
  assert.strictEqual(replay, first);
});

test('fallback endpoint identities keep equal requestIds scoped to distinct targets', async () => {
  const execution = new ExecutionCore();
  let runs = 0;
  const runner = async () => ({ ok: true, run: ++runs });

  const androidFirst = await execution.execute('status', {
    port: 18080,
    requestId: 'fallback-request',
  }, runner);
  const androidSecond = await execution.execute('status', {
    port: 18081,
    requestId: 'fallback-request',
  }, runner);
  const iosFirst = await execution.execute('ios-status', {
    runtimeUrl: 'http://127.0.0.1:19000',
    requestId: 'fallback-request',
  }, runner);
  const iosSecond = await execution.execute('ios-status', {
    runtimeUrl: 'http://127.0.0.1:19001',
    requestId: 'fallback-request',
  }, runner);

  assert.equal(runs, 4);
  assert.notEqual(androidFirst._feedback.target.key, androidSecond._feedback.target.key);
  assert.notEqual(iosFirst._feedback.target.key, iosSecond._feedback.target.key);
});

test('runs one actor at a time for the same target', async () => {
  const execution = new ExecutionCore();
  const firstGate = deferred();
  const starts = [];

  const first = execution.execute('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'same-target-1',
  }, async () => {
    starts.push('first');
    await firstGate.promise;
    return { ok: true, order: 1 };
  });
  const second = execution.execute('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'same-target-2',
  }, async () => {
    starts.push('second');
    return { ok: true, order: 2 };
  });

  await nextTurn();
  assert.deepEqual(starts, ['first']);
  firstGate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(starts, ['first', 'second']);
  assert.equal(firstResult.order, 1);
  assert.equal(secondResult.order, 2);
  assert.equal(firstResult._feedback.dispatch.serializedByTarget, true);
  assert.equal(secondResult._feedback.timings.queueWaitMs >= 0, true);
});

test('runs actors for different targets in parallel', async () => {
  const execution = new ExecutionCore();
  const gate = deferred();
  const starts = [];

  const first = execution.execute('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
  }, async () => {
    starts.push('android-1');
    await gate.promise;
    return { ok: true };
  });
  const second = execution.execute('tap', {
    serial: 'android-2',
    packageName: 'com.example.app',
  }, async () => {
    starts.push('android-2');
    await gate.promise;
    return { ok: true };
  });

  await nextTurn();
  assert.deepEqual(new Set(starts), new Set(['android-1', 'android-2']));
  gate.resolve();
  await Promise.all([first, second]);
});

test('deduplicates in-flight and completed requests by requestId within a target', async () => {
  const execution = new ExecutionCore();
  const gate = deferred();
  let runs = 0;
  const args = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'idempotent-1',
  };
  const runner = async () => {
    runs += 1;
    await gate.promise;
    return { ok: true, run: runs };
  };

  const first = execution.execute('tap', args, runner);
  const duplicate = execution.execute('tap', args, runner);
  await nextTurn();
  assert.equal(runs, 1);
  gate.resolve();
  const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
  assert.equal(runs, 1);
  assert.strictEqual(firstResult, duplicateResult);

  const completedDuplicate = await execution.execute('tap', args, runner);
  assert.equal(runs, 1);
  assert.strictEqual(firstResult, completedDuplicate);
});

test('rejects reuse of one requestId for a different command on the same target', async () => {
  const execution = new ExecutionCore();
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'conflicting-command',
  };

  await execution.execute('tap', { ...base, tapX: 10, tapY: 20 }, async () => ({ ok: true }));

  await assert.rejects(
    execution.execute('swipe', {
      ...base,
      startX: 10,
      startY: 20,
      endX: 10,
      endY: 200,
    }, async () => ({ ok: true })),
    (error) => {
      assert.equal(error.code, 'request_id_conflict');
      assert.equal(error.requestId, 'conflicting-command');
      assert.equal(error.command, 'swipe');
      return true;
    },
  );
});

test('rejects reuse of one requestId for different arguments on the same command and target', async () => {
  const execution = new ExecutionCore();
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'conflicting-args',
  };

  await execution.execute('tap', { ...base, tapX: 10, tapY: 20 }, async () => ({ ok: true }));

  await assert.rejects(
    execution.execute('tap', { ...base, tapX: 30, tapY: 40 }, async () => ({ ok: true })),
    (error) => {
      assert.equal(error.code, 'request_id_conflict');
      assert.notEqual(error.existingFingerprint, error.fingerprint);
      return true;
    },
  );
});

test('does not collide equal requestIds that address different targets', async () => {
  const execution = new ExecutionCore();
  let runs = 0;
  const runner = async () => ({ ok: true, run: ++runs });

  const [first, second] = await Promise.all([
    execution.execute('tap', { serial: 'android-1', packageName: 'com.example.app', requestId: 'same-id' }, runner),
    execution.execute('tap', { serial: 'android-2', packageName: 'com.example.app', requestId: 'same-id' }, runner),
  ]);

  assert.equal(runs, 2);
  assert.notEqual(first.run, second.run);
});

test('reports verified, inconclusive, and failed object outcomes', async () => {
  const execution = new ExecutionCore();
  const base = { serial: 'android-1', packageName: 'com.example.app' };

  const verified = await execution.execute('tap', { ...base, requestId: 'status-verified' }, async () => ({ ok: true, verified: true }));
  const inconclusive = await execution.execute('tap', { ...base, requestId: 'status-inconclusive' }, async () => ({ inconclusive: true }));
  const failed = await execution.execute('tap', { ...base, requestId: 'status-failed' }, async () => ({ ok: false, error: 'not handled' }));

  assert.equal(verified._feedback.status, 'verified');
  assert.equal(inconclusive._feedback.status, 'inconclusive');
  assert.equal(failed._feedback.status, 'failed');
  assert.equal(typeof verified._feedback.timings.requestedAtMs, 'number');
  assert.equal(typeof verified._feedback.timings.startedAtMs, 'number');
  assert.equal(typeof verified._feedback.timings.completedAtMs, 'number');
  assert.equal(verified._feedback.target.key, targetFor('tap', base).key);
  assert.equal(verified._feedback.dispatch.command, 'tap');
});

test('normalizes every provider result into the canonical feedback envelope', async () => {
  const execution = new ExecutionCore();
  const base = { serial: 'android-1', packageName: 'com.example.app' };
  const buffer = Buffer.from('screenshot');
  const array = [{ id: 1 }];

  const stringResult = await execution.execute('tree', { ...base, requestId: 'raw-string' }, async () => 'raw tree');
  const bufferResult = await execution.execute('screenshot', { ...base, requestId: 'raw-buffer' }, async () => buffer);
  const arrayResult = await execution.execute('logs', { ...base, requestId: 'raw-array' }, async () => array);

  assert.equal(stringResult.ok, true);
  assert.equal(stringResult.value, 'raw tree');
  assert.equal(stringResult._feedback.dispatch.command, 'tree');
  assert.equal(bufferResult.ok, true);
  assert.equal(bufferResult.encoding, 'base64');
  assert.equal(bufferResult.byteLength, buffer.length);
  assert.equal(Buffer.from(bufferResult.data, 'base64').toString(), 'screenshot');
  assert.equal(bufferResult._feedback.dispatch.command, 'screenshot');
  assert.equal(arrayResult.ok, true);
  assert.deepEqual(arrayResult.items, array);
  assert.equal(arrayResult._feedback.dispatch.command, 'logs');
});

test('keeps runner failures throwable and attaches failed feedback to the error', async () => {
  const execution = new ExecutionCore();
  const failure = new Error('runner failed');

  await assert.rejects(
    execution.execute('tap', {
      serial: 'android-1',
      packageName: 'com.example.app',
      requestId: 'throws-1',
    }, async () => {
      throw failure;
    }),
    (error) => {
      assert.strictEqual(error, failure);
      assert.equal(error._feedback.status, 'failed');
      assert.deepEqual(error._feedback.evidence, []);
      return true;
    },
  );
});

test('bounds completed request idempotency entries by ttl and maximum count', async () => {
  let now = 1_000;
  let runs = 0;
  const execution = new ExecutionCore({
    requestTtlMs: 100,
    maxRequests: 2,
    now: () => now,
  });
  const base = { serial: 'android-1', packageName: 'com.example.app' };
  const runner = async () => ({ ok: true, run: ++runs });

  await execution.execute('tap', { ...base, requestId: 'one' }, runner);
  await execution.execute('tap', { ...base, requestId: 'two' }, runner);
  await execution.execute('tap', { ...base, requestId: 'three' }, runner);
  await execution.execute('tap', { ...base, requestId: 'one' }, runner);
  assert.equal(runs, 4, 'oldest completed entry should be evicted after maxRequests');

  now += 101;
  await execution.execute('tap', { ...base, requestId: 'three' }, runner);
  assert.equal(runs, 5, 'expired completed entry should execute again');
});

test('ExecutionCore never suppresses feedback metadata for object results', async () => {
  const execution = new ExecutionCore();
  const rawResult = { ok: true, action: 'tap' };
  const result = await execution.execute('tap', {
    serial: 'android-1',
    packageName: 'com.example.app',
    feedback: 'off',
  }, async () => rawResult);

  assert.notStrictEqual(result, rawResult);
  assert.equal(result._feedback.status, 'completed');
});

test('request replay keeps the same mandatory feedback shape', async () => {
  const execution = new ExecutionCore();
  const rawResult = { ok: true, action: 'tap' };
  let runs = 0;
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'feedback-shape-1',
  };
  const runner = async () => {
    runs += 1;
    return rawResult;
  };

  const withFeedback = await execution.execute('tap', base, runner);
  const replayed = await execution.execute('tap', { ...base, feedback: 'off' }, runner);

  assert.equal(runs, 1);
  assert.equal(withFeedback._feedback.status, 'completed');
  assert.equal(replayed._feedback.status, 'completed');
  assert.deepEqual(replayed, withFeedback);
});
