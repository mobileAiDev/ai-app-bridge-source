const assert = require('assert/strict');
const test = require('node:test');

const { ExecutionCore } = require('../bin/execution-core');

test('ExecutionCore is the one shared execution seam', () => {
  const core = new ExecutionCore();

  assert.equal(typeof core.execute, 'function');
  assert.equal(typeof core.deriveStepRequestId, 'function');
  assert.equal(typeof core.stepVerdict, 'function');
});

test('ExecutionCore derives deterministic and distinct requestIds for batch steps', () => {
  const core = new ExecutionCore();

  const first = core.deriveStepRequestId('batch-root', 'tap checkout');
  const duplicate = core.deriveStepRequestId('batch-root', 'tap checkout');
  const second = core.deriveStepRequestId('batch-root', 'take screenshot');

  assert.equal(first, duplicate);
  assert.notEqual(first, second);
  assert.match(first, /^batch-root\/step\//);
});

test('ExecutionCore fingerprints nested arguments independently of object key order', async () => {
  const core = new ExecutionCore();
  let runs = 0;
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'stable-fingerprint',
  };
  const runner = async () => ({ ok: true, run: ++runs });

  const first = await core.execute('web-command', {
    ...base,
    arguments: { alpha: 1, nested: { beta: 2, gamma: 3 } },
  }, runner);
  const duplicate = await core.execute('web-command', {
    ...base,
    arguments: { nested: { gamma: 3, beta: 2 }, alpha: 1 },
  }, runner);

  assert.equal(runs, 1);
  assert.strictEqual(duplicate, first);
});

test('ExecutionCore excludes execution correlation metadata from the idempotency fingerprint', async () => {
  const core = new ExecutionCore();
  let runs = 0;
  const base = {
    serial: 'android-1',
    packageName: 'com.example.app',
    requestId: 'same-physical-attempt',
    tapX: 20,
    tapY: 30,
  };
  const first = await core.execute('tap', {
    ...base,
    rootOperationId: 'root-a',
    rootActionId: 'root-a',
    stepActionId: 'root-a/revision/1/step/tap/attempt/1',
    planRevision: 1,
  }, async () => ({ ok: true, run: ++runs }));
  const duplicate = await core.execute('tap', {
    ...base,
    rootOperationId: 'root-b',
    rootActionId: 'root-b',
    stepActionId: 'root-b/revision/2/step/tap/attempt/1',
    planRevision: 2,
  }, async () => ({ ok: true, run: ++runs }));

  assert.equal(runs, 1);
  assert.strictEqual(duplicate, first);
});

test('ExecutionCore verdict keeps dispatch, effect, and goal separate', () => {
  const core = new ExecutionCore();
  const parsed = {
    isError: false,
    payload: {
      ok: true,
      transport: 'bridge',
      _feedback: { status: 'inconclusive' },
    },
  };

  assert.deepEqual(core.stepVerdict(parsed), {
    status: 'inconclusive',
    passed: false,
    mode: 'effect',
    layers: {
      dispatch: { status: 'completed', transport: 'bridge' },
      effect: { status: 'inconclusive' },
      goal: { status: 'not_evaluated' },
    },
  });
  assert.equal(core.stepVerdict(parsed, { verification: 'dispatch' }).status, 'passed');

  const ambiguous = core.stepVerdict({
    isError: false,
    payload: { ok: true, _feedback: { status: 'ambiguous' } },
  });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.passed, false);
});

test('ExecutionCore never downgrades an ambiguous dispatch to an ordinary failure', () => {
  const core = new ExecutionCore();
  const verdict = core.stepVerdict({
    isError: true,
    payload: {
      ok: false,
      error: 'request_ambiguous',
      _feedback: { status: 'ambiguous' },
    },
  });

  assert.equal(verdict.status, 'ambiguous');
  assert.equal(verdict.passed, false);
  assert.equal(verdict.layers.dispatch.status, 'ambiguous');
  assert.equal(verdict.layers.effect.status, 'ambiguous');
});

test('ExecutionCore effect verification passes only observed or verified effects', () => {
  const core = new ExecutionCore();
  const verdictFor = (feedback) => core.stepVerdict({
    isError: false,
    payload: {
      ok: true,
      ...(feedback === undefined ? {} : { _feedback: feedback }),
    },
  });

  for (const feedback of [undefined, { status: 'not_evaluated' }, { status: 'completed' }]) {
    const verdict = verdictFor(feedback);
    assert.equal(verdict.status, 'inconclusive');
    assert.equal(verdict.passed, false);
  }
  for (const status of ['effect_observed', 'verified']) {
    const verdict = verdictFor({ status });
    assert.equal(verdict.status, 'passed');
    assert.equal(verdict.passed, true);
  }
});
