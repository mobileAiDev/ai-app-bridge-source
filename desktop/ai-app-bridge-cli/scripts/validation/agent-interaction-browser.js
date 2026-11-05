'use strict';

// Reproducible isolated MCP/browser exercise, not a model first-use benchmark.
// AAB_PLAYWRIGHT_MODULE and AAB_CHROMIUM_EXECUTABLE must already exist.
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const { createMcpClient, replyOf } = require('./mcp-jsonrpc-client');
const outputDir = path.resolve(process.argv[2]);
fs.mkdirSync(outputDir, { recursive: false });
const { chromium } = require(process.env.AAB_PLAYWRIGHT_MODULE);
const env = { AI_APP_BRIDGE_RUNTIME_HOME: path.join(outputDir, 'runtime'), AI_APP_BRIDGE_FACT_STORE_DIR: path.join(outputDir, 'facts'),
  AI_APP_BRIDGE_DEVICE_OWNERSHIP_DIR: path.join(outputDir, 'ownership') };
const connect = suffix => createMcpClient({ serverPath: path.resolve(__dirname, '../../bin/mcp-server.js'), env,
  transcriptPath: path.join(outputDir, `mcp${suffix}.jsonl`), stderrPath: path.join(outputDir, `mcp${suffix}.stderr`), timeoutMs: 70000 });
let client = connect('');
let browser, page, target, calls = 0, responseBytes = 0;
const report = { kind: 'isolated-browser-mcp', node: process.version, bridgeVersion: require('../../package.json').version,
  runsPerCase: 5, firstUseAgentMeasured: false, output: [], workflows: [], checks: [] };
// Decode complete auto tables locally: a benchmark caller must not add a raw
// response read merely because it ignored the existing delivery contract.
function original(reply) {
  let view = structuredClone(reply.value);
  if (!view?.format?.startsWith('aab.response-tables/')) return view;
  const set = (root, pointer, value) => {
    if (pointer === '') return structuredClone(value);
    const keys = pointer.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
    let parent = root;
    for (const key of keys.slice(0, -1)) {
      if (!Object.hasOwn(parent, key)) Object.defineProperty(parent, key, { value: {}, enumerable: true, configurable: true, writable: true });
      parent = parent[key];
    }
    Object.defineProperty(parent, keys.at(-1), { value: structuredClone(value), enumerable: true, configurable: true, writable: true });
    return root;
  };
  for (const shared of view.sharedTexts || []) for (const pointer of shared.paths) view = set(view, pointer, shared.text);
  let result = view.data;
  for (const table of view.tables) {
    const rows = table.rows.map(cells => {
      let row = {};
      for (const [pointer, value] of Object.entries(table.constants)) row = set(row, pointer, value);
      table.columns.forEach((pointer, index) => { row = set(row, pointer, cells[index]); });
      return row;
    });
    for (const [pointer, entries] of Object.entries(table.sparseColumns || {})) for (const [index, value] of entries) rows[index] = set(rows[index], pointer, value);
    result = set(result, table.path, rows);
  }
  return result;
}
const html = `<!doctype html><meta charset="utf-8"><title>Bridge test form</title><body>
<form id="form"><label>Name<input id="name" aria-label="Name"></label><label>Code<input id="code" aria-label="Code"></label><button id="save">Save</button></form>
<p id="result">Ready</p><div id="rows">${Array.from({ length: 35 }, (_, i) => `<label>Row ${i}<input id="r${i}" aria-label="Repeated" value="${i}"></label>`).join('')}</div>
<script>window.submits=0; form.addEventListener('submit', e=>{e.preventDefault();window.submits++;document.querySelector('#result').textContent='Saved '+window.submits;});</script>`;
const server = http.createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end(html); });
const call = async (command, args = {}, extract = null) => {
  const response = await client.request('tools/call', { name: 'run', arguments: { command, arguments: args, extract } });
  calls++; responseBytes += Buffer.byteLength(JSON.stringify(response));
  const reply = replyOf(response);
  if (command === 'intent' && args.operation === 'cancel') assert.equal(reply.control.status, 'cancelled');
  else assert.equal(reply.failureStage, undefined, JSON.stringify({ command, execution: reply.execution, extraction: reply.extraction }));
  return reply;
};
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted.at(-1) };
}
async function measured(action) {
  const beforeCalls = calls, beforeBytes = responseBytes, started = performance.now();
  await action();
  return { calls: calls - beforeCalls, responseBytes: responseBytes - beforeBytes, ms: Math.round((performance.now() - started) * 1000) / 1000 };
}
async function main() {
  await client.initialize();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const connected = (await call('web-session-start', { webPort: 0 })).value;
  browser = await chromium.launch({ executablePath: process.env.AAB_CHROMIUM_EXECUTABLE, headless: true });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.addInitScript({ path: path.resolve(__dirname, '../../../../web/ai-app-bridge-web/src/index.js') });
  await context.addInitScript(config => document.addEventListener('DOMContentLoaded', () => {
    window.bridge = window.AiAppBridgeWeb.createAiAppBridge(config).start();
  }), { endpoint: connected.endpoint, token: connected.token, sessionId: 'agent-interaction-fixture', appName: 'Isolated development fixture' });
  page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.bridge?.isConnected());
  const sessions = (await call('web-sessions')).value.sessions;
  const session = sessions.find(s => s.sessionId === 'agent-interaction-fixture'); assert(session);
  target = { sessionId: session.sessionId, runtimeEpoch: session.runtimeEpoch, targetId: session.targetId };
  fs.writeFileSync(path.join(outputDir, 'initial-web-dom.json'), JSON.stringify((await call('web-dom', target)).value));
  for (const mode of ['auto', 'delta', 'ui']) {
    const first = await call('web-dom', target, { mode });
    let base = first.control.source.ref;
    const samples = [];
    for (let i = 0; i < 5; i++) {
      let current;
      samples.push(await measured(async () => { current = await call('web-dom', target, { mode, ...(mode !== 'auto' ? { base } : {}) }); }));
      base = current.control.source.ref;
      if (mode === 'ui') { assert.equal(current.value.mode, 'diff'); assert.deepEqual(current.value.removed, []); }
    }
    report.output.push({ mode, firstReplyBytes: Buffer.byteLength(JSON.stringify(first)), samples,
      responseBytes: stats(samples.map(s => s.responseBytes)), ms: stats(samples.map(s => s.ms)) });
  }
  const baseline = await call('web-dom', target, { mode: 'ui' });
  // Fixture mutation only; App actions being evaluated below all use Bridge.
  await page.evaluate(() => { document.querySelector('#r0').remove(); document.querySelector('#r1').disabled = true; });
  const changed = await call('web-dom', target, { mode: 'ui', base: baseline.control.source.ref });
  assert.equal(changed.value.mode, 'diff'); assert.equal(changed.value.removed.length, 1); assert(changed.value.updated.length);
  report.checks.push('readable changes and removal from same complete Web view');
  const filtered = await call('web-dom', { ...target, query: { css: 'input' }, maxControls: 1 }, { mode: 'ui', base: changed.control.source.ref });
  assert.equal(filtered.value.mode, 'full'); assert.equal(filtered.value.removed, undefined);
  const expired = await call('web-dom', target, { mode: 'ui', base: { ...baseline.control.source.ref, evidenceId: 'expired' } });
  assert.equal(expired.value.reason, 'base_unavailable');
  await page.evaluate(() => history.pushState({}, '', '/changed'));
  const navigated = await call('web-dom', target, { mode: 'ui', base: baseline.control.source.ref });
  assert.equal(navigated.value.reason, 'observation_scope_changed');
  report.checks.push('filter/truncation, expired baseline and navigation resync without inferred removal');
  const intent = await call('intent', { operation: 'start', goal: 'Inspect the isolated fixture without actions', provider: 'h5',
    target: { platform: 'web', ...target } }, { mode: 'ui' });
  assert.equal(intent.value.mode, 'full');
  const observed = await call('intent', { operation: 'observe', operationId: intent.control.operationId,
    basedOnRevision: intent.control.revision }, { mode: 'ui', base: intent.control.source.ref });
  assert.equal(observed.value.mode, 'diff'); assert(observed.control.revision > intent.control.revision);
  await call('intent', { operation: 'cancel', operationId: intent.control.operationId });
  report.checks.push('Intent readable initial observation and explicit-base diff retain live continuation revision');

  const recipe = (await call('script', { operation: 'recipes', name: 'web-steps' })).value.recipe;
  const helperPath = JSON.stringify(recipe.sourcePath);
  const functionSource = `async function submitForm(name) {
    let p = await web.read();
    await web.action('web-input',p,web.one(p,c=>c.id==='name'),{value:name});
    await web.action('web-input',p,web.one(p,c=>c.id==='code'),{value:'42'});
    await web.action('web-click',p,web.one(p,c=>c.id==='save'));
    p=await web.wait(p=>p.dom.bodyText.includes('Saved'));
    return {saved:p.dom.bodyText.match(/Saved \\d+/)[0]};
  }`;
  for (const mode of ['direct-auto', 'one-shot-script', 'resident-repl']) {
    const samples = [];
    let resident;
    const answer = async decision => {
      resident = await call('script', { operation: 'decide', operationId: resident.control.operationId,
        requestId: resident.control.pendingQuestion.requestId, revision: resident.control.pendingQuestion.revision, decision, waitMs: 60000 });
      if (decision.action === 'eval') assert.equal(resident.control.pendingQuestion.request.lastCell.ok, true, JSON.stringify(resident));
    };
    let setup;
    if (mode === 'resident-repl') setup = await measured(async () => {
      const repl = (await call('script', { operation: 'recipes', name: 'javascript-repl' })).value.recipe;
      resident = await call('script', { ...repl.start.arguments, script: { ...repl.start.arguments.script, target: { platform: 'web', ...target } } });
      await answer({ action: 'eval', source: `var web = require(${helperPath}).createWebSteps(ctx); ${functionSource}` });
    });
    for (let i = 0; i < 5; i++) {
      const before = await page.evaluate(() => window.submits);
      samples.push(await measured(async () => {
        if (mode === 'direct-auto') {
          const p = original(await call('web-dom', target, { mode: 'auto' }));
          for (const [id, command, args] of [['name', 'web-input', { value: `Run ${i}` }], ['code', 'web-input', { value: '42' }], ['save', 'web-click', {}]]) {
            const element = p.dom.controls.find(c => c.id === id); assert(element);
            await call(command, { ...target, ...args, selector: { elementId: element.elementId }, expectedTarget: { pageRef: p.pageRef, element } });
          }
          const complete = original(await call('web-dom', target, { mode: 'auto' }));
          assert(complete.dom.bodyText.includes('Saved'));
        } else if (mode === 'one-shot-script') {
          const result = await call('script', { operation: 'start', waitMs: 60000,
            script: { schemaVersion: 'aab.code-script/v1', language: 'javascript', target: { platform: 'web', ...target },
              source: `exports.main = async ctx => { const web=require(${helperPath}).createWebSteps(ctx); ${functionSource}; return submitForm('Run ${i}'); };` } });
          assert.equal(result.control.status, 'completed'); assert(result.value.result.saved);
        } else await answer({ action: 'eval', source: `await submitForm('Run ${i}')` });
      }));
      assert.equal(await page.evaluate(() => window.submits), before + 1);
      assert.equal(await page.locator('#name').inputValue(), `Run ${i}`);
    }
    if (resident) { await answer({ action: 'close' }); assert.equal(resident.control.status, 'completed'); }
    report.workflows.push({ mode, ...(setup ? { setup } : {}), samples, ms: stats(samples.map(s => s.ms)), responseBytes: stats(samples.map(s => s.responseBytes)) });
  }
  report.checks.push('15 real form submissions, exactly one submit per attempt; reusable REPL function and persisted close result');
  const replRecipe = (await call('script', { operation: 'recipes', name: 'javascript-repl' })).value.recipe;
  let resident = await call('script', replRecipe.start.arguments);
  const next = decision => ({ operation: 'decide', operationId: resident.control.operationId,
    requestId: resident.control.pendingQuestion.requestId, revision: resident.control.pendingQuestion.revision, decision, waitMs: 60000 });
  const originalCell = next({ action: 'eval', source: 'var retained = 41; retained' });
  resident = await call('script', originalCell);
  const operationId = resident.control.operationId;
  await client.close({ stopRuntime: false });
  client = connect('-reconnected'); await client.initialize();
  resident = await call('script', { operation: 'status', operationId });
  assert.equal(resident.control.pendingQuestion.request.lastCell.output.value, 41);
  const duplicate = await call('script', { ...originalCell, waitMs: 0 });
  assert.equal(duplicate.control.pendingQuestion.request.lastCell.cellId, 1);
  resident = await call('script', next({ action: 'eval', source: '++retained' }));
  assert.equal(resident.control.pendingQuestion.request.lastCell.output.value, 42);
  resident = await call('script', next({ action: 'close' }));
  assert.equal(resident.control.status, 'completed');
  report.checks.push('MCP disconnect/reconnect retains resident bindings; duplicate decision never reexecutes a cell');
  report.ok = true;
}

main().catch(error => { report.ok = false; report.error = error.stack; process.exitCode = 1; console.error(error); })
  .finally(async () => {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    try { await client.close(); } catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
    fs.writeFileSync(path.join(outputDir, 'result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  });
