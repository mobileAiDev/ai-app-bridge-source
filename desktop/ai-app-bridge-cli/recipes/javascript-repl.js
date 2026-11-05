'use strict';

// A resident Script, not a second execution protocol. Each next cell is an
// ordinary askAgent decision, so requestId/revision prevent duplicate dispatch.
const repl = require('node:repl');
const { PassThrough, Writable } = require('node:stream');
const { createRequire } = require('node:module');
const path = require('node:path');
const { inspect } = require('node:util');
const { createHash } = require('node:crypto');
const { boundedText, errorDiagnostic } = require('../bin/script/script-diagnostics');
const { validateJsonValue } = require('../bin/extraction/json-value');

const MAX_CELL_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;

function outputOf(value) {
  if (value === undefined) return { kind: 'undefined' };
  try {
    const cloned = structuredClone(value);
    validateJsonValue(cloned);
    const json = JSON.stringify(cloned);
    if (Buffer.byteLength(json) <= MAX_OUTPUT_BYTES) return { kind: 'json', value: JSON.parse(json) };
  } catch { /* Non-JSON values have an explicitly labelled, bounded display. */ }
  const text = inspect(value, { depth: 4, maxArrayLength: 50, maxStringLength: 2000, customInspect: false, getters: false });
  return { kind: 'inspect', text: boundedText(text, MAX_OUTPUT_BYTES), partial: true };
}

function createSession(ctx) {
  const input = new PassThrough();
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  let active = null;
  let pendingFailure = null;
  let logs = [], logBytes = 0, logsTruncated = false;
  const pending = new Set();
  const tracked = Object.freeze(Object.fromEntries(Object.entries(ctx).map(([key, value]) => [key,
    typeof value !== 'function' ? value : (...args) => {
      if (!active) throw new Error('repl_cell_not_running');
      const result = value(...args);
      if (result && typeof result.then === 'function') {
        pending.add(result);
        result.then(() => pending.delete(result), error => { pending.delete(result); pendingFailure ||= error; });
      }
      return result;
    }])));
  const server = repl.start({ input, output, terminal: false, prompt: '', useGlobal: false,
    handleError(error) {
      // Node's default REPL routes runtime exceptions here rather than to eval's
      // callback. Keep an ordinary error in this cell; the next cell can inspect
      // existing state. Errors are not a rollback of prior effects.
      if (active) active.reject(error);
      else throw error;
      return 'ignore';
    } });
  Object.defineProperty(server.context, 'ctx', { value: tracked, writable: false, configurable: false });
  server.context.require = createRequire(path.join(process.cwd(), '__aab_repl__.js'));
  // Console output must never enter the Script RPC stdout channel.
  server.context.console = Object.freeze(Object.fromEntries(['log', 'info', 'debug', 'warn', 'error'].map(level => [level, (...values) => {
    const text = values.map(value => typeof value === 'string' ? value : inspect(value, { depth: 2, maxArrayLength: 20, maxStringLength: 1000, customInspect: false })).join(' ');
    const remaining = Math.max(0, 4096 - logBytes);
    const hasRoom = remaining > 0 && logs.length < 50;
    if (hasRoom) { const entry = boundedText(text, remaining); logs.push({ level, text: entry }); logBytes += Buffer.byteLength(entry); }
    if (!hasRoom || Buffer.byteLength(text) > remaining) logsTruncated = true;
  }])));

  async function evaluate(source, cellId) {
    logs = []; logBytes = 0; logsTruncated = false; pendingFailure = null;
    let value, error;
    try {
      value = await new Promise((resolve, reject) => {
        active = { reject };
        server.eval(`${source}\n`, server.context, `aab-cell-${cellId}.js`, (failure, result) => failure ? reject(failure) : resolve(result));
      });
    } catch (failure) { error = failure instanceof repl.Recoverable ? failure.err : failure; }
    // Calls submitted without await still belong to this cell. Drain them before
    // advertising the next decision; mutations retain Script's original order.
    try { while (pending.size) await Promise.all([...pending]); }
    catch (failure) { error ||= failure; }
    error ||= pendingFailure;
    active = null;
    return { ...(error ? { ok: false, error: { ...errorDiagnostic(error), ...(error.code ? { code: error.code } : {}) },
      ...(error.reply ? { reply: outputOf(error.reply) } : {}) } : { ok: true, output: outputOf(value) }),
      ...(logs.length || logsTruncated ? { console: logs, consoleTruncated: logsTruncated } : {}) };
  }
  return { evaluate, close() { server.close(); input.destroy(); output.destroy(); } };
}

async function main(ctx) {
  let session = createSession(ctx), cellId = 0, generation = 1, lastCell = null;
  try {
    while (true) {
      const decision = await ctx.askAgent({ kind: 'javascript-repl', generation, nextCellId: cellId + 1,
        ...(!lastCell ? { prompt: 'Continue with {action:"eval",source:"..."}, {action:"reset"} or {action:"close"}. Top-level await and variables persist. Use ctx.call for Bridge work. Errors do not undo effects; inspect original receipts before retrying.' } : {}),
        ...(lastCell ? { lastCell } : {}) });
      if (decision?.action === 'close') return { ok: true, cells: cellId, generations: generation, lastCell };
      if (decision?.action === 'reset' && Object.keys(decision).length === 1) {
        session.close(); session = createSession(ctx); generation++;
        lastCell = { reset: true, message: 'JavaScript bindings cleared; device state and original action records remain.' };
        continue;
      }
      if (decision?.action !== 'eval' || Object.keys(decision).some(key => !['action', 'source'].includes(key))
        || typeof decision.source !== 'string' || !decision.source.trim() || Buffer.byteLength(decision.source) > MAX_CELL_BYTES) {
        lastCell = { ok: false, error: { code: 'invalid_repl_cell', message: 'Use eval with 1–65536 UTF-8 bytes of source, reset, or close.' } };
        continue;
      }
      cellId++;
      const started = performance.now();
      lastCell = { cellId, generation, sourceSha256: createHash('sha256').update(decision.source).digest('hex'),
        ...await session.evaluate(decision.source, cellId), durationMs: Math.round((performance.now() - started) * 1000) / 1000 };
      await ctx.progress({ type: 'repl_cell', ...lastCell });
    }
  } finally { session.close(); }
}

exports.main = main;
exports.createSession = createSession;
