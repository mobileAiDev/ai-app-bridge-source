'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createSession } = require('../recipes/javascript-repl');
const { createScriptSupervisor } = require('../bin/script/script-supervisor');
const { createScriptEvidenceStore } = require('../bin/script/script-evidence-store');
const { createMemoryEvidenceAdapter } = require('../bin/shared-kernel/evidence-adapters');

test('resident cells retain lexical variables/functions and await Bridge calls; sessions are isolated', async t => {
  const calls = [];
  const ctx = { target: { platform: 'android', serial: 'isolated' }, call: async (command, args) => {
    await new Promise(resolve => setTimeout(resolve, 5)); calls.push({ command, args }); return { ok: true, result: 41 };
  } };
  const a = createSession(ctx), b = createSession(ctx);
  t.after(() => { a.close(); b.close(); });
  assert.equal((await a.evaluate('var value = await ctx.call("state", {}); function plus(x) { return x + 1; }; value.result', 1)).output.value, 41);
  const next = await a.evaluate('plus(value.result)', 2);
  assert.equal(next.output.value, 42); assert.equal(calls.length, 1);
  assert.equal((await b.evaluate('typeof value', 1)).output.value, 'undefined');
  const object = await a.evaluate('({unicode:"权限", empty:"", yes:false, zero:0})', 3);
  assert.equal(object.output.kind, 'json'); assert.deepEqual(object.output.value, { unicode: '权限', empty: '', yes: false, zero: 0 });
});

test('errors preserve prior effects; incomplete input, console and non-JSON/large displays are bounded', async t => {
  const session = createSession({}); t.after(() => session.close());
  await session.evaluate('var count = 1', 1);
  const failed = await session.evaluate('count++; throw new Error("cell failed")', 2);
  assert.equal(failed.ok, false); assert.equal(failed.error.message, 'cell failed');
  assert.equal((await session.evaluate('count', 3)).output.value, 2);
  assert.equal((await session.evaluate('function unfinished(', 4)).ok, false);
  assert.equal((await session.evaluate('await Promise.reject(new Error("async failed"))', 5)).ok, false);
  const logged = await session.evaluate('console.log("hello"); console.warn("x".repeat(9000)); ({n:count})', 6);
  assert.equal(logged.output.value.n, 2); assert.equal(logged.console[0].text, 'hello'); assert.equal(logged.consoleTruncated, true);
  for (const source of ['1n', 'var cyclic={}; cyclic.self=cyclic; cyclic', '"x".repeat(100000)']) {
    const result = await session.evaluate(source, 7);
    assert.equal(result.output.kind, 'inspect'); assert.equal(result.output.partial, true);
    assert(Buffer.byteLength(JSON.stringify(result)) < 18000);
  }
});

test('a cell drains unawaited Bridge calls before accepting another cell', async t => {
  let done = false;
  const session = createSession({ call: async () => { await new Promise(resolve => setTimeout(resolve, 20)); done = true; return { ok: true }; } });
  t.after(() => session.close());
  const result = await session.evaluate('ctx.call("runtime", {operation:"status"}); 42', 1);
  assert.equal(result.output.value, 42); assert.equal(done, true);
});

function fixture(t, timeoutMs = 10000) {
  const supervisor = createScriptSupervisor();
  const store = createScriptEvidenceStore({ adapter: createMemoryEvidenceAdapter() });
  t.after(() => supervisor.cancelAll());
  const spec = { schemaVersion: 'aab.code-script/v1', language: 'javascript', sourcePath: path.resolve(__dirname, '../recipes/javascript-repl.js'),
    target: null, policy: { timeoutMs, restartPolicy: 'none' } };
  const start = () => supervisor.handle({ operation: 'start', script: spec, store, actions: async () => ({ ok: true }), waitMs: 2000 });
  const answer = (status, decision, waitMs = 2000) => ({ operation: 'decide', operationId: status.operationId,
    requestId: status.pendingQuestion.requestId, revision: status.pendingQuestion.revision, decision, waitMs });
  return { supervisor, store, start, answer };
}

test('real Script child resumes each cell exactly once, reattaches, resets and persists its close result', async t => {
  const f = fixture(t);
  let current = await f.start();
  assert.equal(current.status, 'waiting_for_agent', JSON.stringify(current));
  const request = f.answer(current, { action: 'eval', source: 'var count=0; count++; count' });
  current = await f.supervisor.handle(request);
  assert.equal(current.pendingQuestion.request.lastCell.output.value, 1);
  const duplicate = await f.supervisor.handle({ ...request, waitMs: 0 });
  assert.equal(duplicate.pendingQuestion.request.lastCell.output.value, 1);
  current = await f.supervisor.handle({ operation: 'status', operationId: current.operationId });
  current = await f.supervisor.handle(f.answer(current, { action: 'eval', source: 'count++; count' }));
  assert.equal(current.pendingQuestion.request.lastCell.output.value, 2);
  current = await f.supervisor.handle(f.answer(current, { action: 'reset' }));
  assert.equal(current.pendingQuestion.request.generation, 2);
  current = await f.supervisor.handle(f.answer(current, { action: 'eval', source: 'typeof count' }));
  assert.equal(current.pendingQuestion.request.lastCell.output.value, 'undefined');
  current = await f.supervisor.handle(f.answer(current, { action: 'close' }));
  assert.equal(current.status, 'completed'); assert.equal(current.persisted, true);
  assert.equal(current.result.cells, 3); assert.equal(current.result.generations, 2);
  assert.deepEqual((await f.supervisor.handle({ operation: 'result', operationId: current.operationId })).result, current.result);
});

test('cancel interrupts a CPU-bound resident cell without executing it again', async t => {
  const f = fixture(t), started = await f.start();
  const running = await f.supervisor.handle(f.answer(started, { action: 'eval', source: 'while(true) {}' }, 0));
  await new Promise(resolve => setTimeout(resolve, 80));
  const cancelled = await f.supervisor.handle({ operation: 'cancel', operationId: running.operationId });
  assert.equal(cancelled.status, 'cancelled');
  const result = await f.supervisor.handle({ operation: 'result', operationId: running.operationId });
  assert.equal(result.error, 'result_unavailable');
});

test('session lifetime ends waiting or running cells and never restores their variables', async t => {
  const f = fixture(t, 600), started = await f.start();
  const running = await f.supervisor.handle(f.answer(started, { action: 'eval', source: 'await new Promise(() => {})' }, 0));
  const ended = await f.supervisor.handle({ operation: 'wait', operationId: running.operationId, afterSequence: running.eventSequence, waitMs: 2000 });
  assert.equal(ended.status, 'failed'); assert.equal(ended.error, 'timeout');
});
