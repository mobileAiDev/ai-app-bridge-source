'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { publicReply, finishReply } = require('../bin/public-reply');
const { createResponseStore } = require('../bin/response-store');
const { createMemoryEvidenceAdapter } = require('../bin/shared-kernel/evidence-adapters');
const { checksumOf } = require('../bin/shared-kernel/evidence-schema');
const { schema } = require('../bin/shared-kernel/web-dom-target');
const host = require('../bin/execution-host');
test.after(() => host.close());

function page(count = 40) {
  const pageRef = { schemaVersion: schema, sessionId: 'test-browser', runtimeEpoch: 'epoch', targetId: 'main',
    navigationId: 'document', url: 'https://example.test/form' };
  return { ok: true, webTargetSchema: schema, pageRef, dom: { targetSchema: schema, pageRef, url: pageRef.url,
    title: '权限', readyState: 'complete', bodyText: '用户管理', truncated: false, bodyTextTruncated: false,
    controls: Array.from({ length: count }, (_, index) => ({ elementId: `e${index}`, tag: 'input', id: `field-${index}`, name: '',
      type: 'text', role: 'textbox', ariaLabel: '名称', placeholder: '输入名称', href: '', text: '', value: `值${index}`,
      disabled: false, visible: true, editable: true, checked: null, focused: index === 0,
      context: { text: `区域 ${index}` }, bounds: { left: 0, top: index * 40, right: 100, bottom: index * 40 + 30 } })) } };
}

function fixture(adapter = createMemoryEvidenceAdapter()) {
  const store = createResponseStore({ adapter });
  const run = (value, base, { command = 'web-dom', args = {}, output } = {}) => finishReply({
    body: publicReply({ command, reply: { value }, args }), extract: { mode: 'ui', ...(base ? { base } : {}) },
    getStore: () => store, output });
  return { store, run };
}

// Independent consumer: a readable diff replaces whole changed nodes and
// optionally order; removal means absent from this same complete view only.
function applyView(before, next) {
  const metadata = value => Object.fromEntries(['provider', 'context', 'coverage', 'truncated'].map(key => [key, value[key]]));
  if (next.mode === 'full') return { ...metadata(next), nodes: next.nodes };
  assert.equal(checksumOf(before), next.baseSha256);
  const nodes = new Map(before.nodes.map(node => [node.id, node]));
  for (const id of next.removed) { assert(nodes.has(id)); nodes.delete(id); }
  for (const node of next.updated) { assert(nodes.has(node.id)); nodes.set(node.id, node); }
  for (const node of next.added) { assert(!nodes.has(node.id)); nodes.set(node.id, node); }
  const result = { ...metadata(next), nodes: next.order ? next.order.map(id => nodes.get(id)) : [...nodes.values()] };
  assert.equal(checksumOf(result), next.sha256);
  return result;
}

test('UI preserves duplicate labels, values, focus, context, bindings and the original raw capture', async () => {
  const f = fixture(), raw = page(), first = await f.run(raw);
  assert.equal(first.extraction.partial, true);
  assert.equal(first.value.mode, 'full'); assert.equal(first.value.reason, 'initial');
  assert.equal(first.value.nodes.length, 40);
  const node = first.value.nodes[0];
  assert.equal(node.label, '名称'); assert.equal(node.value, '值0'); assert.equal(node.state.focused, true);
  assert.equal(node.target.element.elementId, 'e0'); assert.deepEqual(node.context, { text: '区域 0' });
  assert.deepEqual(f.store.read(first.control.source.ref).snapshot.value, raw);
  assert.equal(first.value.coverage.source.status, 'complete');
  const next = structuredClone(raw);
  next.dom.controls[0].value = '';
  next.dom.controls[0].disabled = true;
  next.dom.controls.splice(4, 1);
  next.dom.controls.push({ ...raw.dom.controls[1], elementId: 'new' });
  next.dom.controls.reverse();
  const changed = await f.run(next, first.control.source.ref);
  assert.equal(changed.value.mode, 'diff');
  assert.deepEqual(changed.value.removed, ['e4']);
  assert.equal(changed.value.updated[0].value, '');
  assert.equal(changed.value.updated[0].state.enabled, false);
  const rebuilt = applyView(applyView(null, first.value), changed.value);
  const full = await f.run(next);
  assert.deepEqual(rebuilt, applyView(null, full.value));
});

test('explicit bases isolate two callers, including a saved response read without another device command', async () => {
  const f = fixture(); let calls = 0;
  const dependencies = { responseStore: f.store, factRecorder: null, observationCollector: null,
    rawRunner: async () => { calls++; return page(); } };
  const first = (await host.run({ command: 'web-dom', arguments: { sessionId: 'browser', runtimeEpoch: 'epoch' }, extract: { mode: 'ui' } }, dependencies)).value;
  assert.equal(first.extraction.status, 'succeeded', JSON.stringify(first));
  const other = page(); other.pageRef.navigationId = 'other-document';
  await f.run(other);
  const read = (await host.run({ command: 'response', arguments: { operation: 'read', ref: first.control.source.ref },
    extract: { mode: 'ui', base: first.control.source.ref } }, dependencies)).value;
  assert.equal(read.value.mode, 'diff');
  assert.deepEqual(read.value.added, []); assert.deepEqual(read.value.updated, []); assert.deepEqual(read.value.removed, []);
  assert.equal(calls, 1);
});

test('navigation, filters, coverage gaps, missing bases and unavailable stable IDs explicitly resync', async () => {
  const f = fixture(), raw = page(), first = await f.run(raw);
  for (const [change, reason] of [
    [p => { p.pageRef.runtimeEpoch = 'new'; }, 'observation_scope_changed'],
    [p => { p.pageRef.navigationId = 'new'; }, 'observation_scope_changed'],
    [p => { p.dom.truncated = true; p.dom.controls.length = 1; }, 'coverage_incomplete'],
    [p => { p.dom.bodyTextTruncated = true; }, 'coverage_incomplete'],
    [p => { p.dom.controls[1].elementId = p.dom.controls[0].elementId; }, 'stable_identity_unavailable'],
  ]) {
    const next = structuredClone(raw); change(next);
    const result = await f.run(next, first.control.source.ref);
    assert.equal(result.value.mode, 'full'); assert.equal(result.value.reason, reason); assert.equal(result.value.removed, undefined);
  }
  const filtered = await f.run(raw, first.control.source.ref, { args: { selector: 'button' } });
  assert.equal(filtered.value.reason, 'observation_scope_changed');
  const expired = await f.run(raw, { ...first.control.source.ref, evidenceId: 'missing' });
  assert.equal(expired.value.reason, 'base_unavailable'); assert.equal(expired.execution.ok, true);
  const tiny = await f.run(page(0), first.control.source.ref);
  assert.equal(tiny.value.reason, 'diff_not_smaller');
});

test('UIA always delivers fresh snapshot-local bindings, never fuzzy removals or rebinding', async () => {
  const f = fixture(), boot = randomUUID(), epoch = randomUUID();
  const xml = () => `<hierarchy aab-schema="aab.uia.snapshot.v1" aab-boot-id="${boot}" aab-runtime-epoch="${epoch}" aab-snapshot-id="${randomUUID()}" aab-truncated="false"><node aab-ref="${randomUUID()}" text="保存" package="sample.app" clickable="true" focused="true"/></hierarchy>`;
  const first = await f.run(xml(), null, { command: 'uia-tree' });
  const next = await f.run(xml(), first.control.source.ref, { command: 'uia-tree' });
  assert.equal(next.value.reason, 'stable_identity_unavailable');
  assert.notEqual(first.value.nodes[0].targetRef.snapshotId, next.value.nodes[0].targetRef.snapshotId);
  assert.equal(next.value.nodes[0].packageName, 'sample.app'); assert.equal(next.value.nodes[0].state.focused, true);
});

test('Native/Flutter/H5 views retain known provider identity without inventing click references', async () => {
  for (const [command, file] of [['tree', 'summary-native'], ['flutter-nodes', 'summary-flutter'], ['h5-dom', 'summary-h5']]) {
    const raw = require(`./fixtures/${file}.json`).rawTree;
    const result = await fixture().run(raw, null, { command });
    assert.equal(result.extraction.status, 'succeeded'); assert(result.value.nodes.length > 0);
    assert(Number.isInteger(result.value.nodes[0].sourceIndex));
    assert.equal(typeof result.value.nodes[0].nodeId, 'string');
    if (command === 'flutter-nodes') assert.equal(result.value.nodes[0].target.selector.nodeId, raw.operable.nodes[0].id);
  }
});

test('unsupported Script returns and extraction failures never hide execution uncertainty or replay', async () => {
  const f = fixture();
  const result = await f.run({ ok: false, error: 'outcome_unknown', dispatched: true, ambiguous: true, operationId: 'job', revision: 3 }, null, { command: 'intent' });
  assert.equal(result.execution.ambiguous, true); assert.equal(result.control.revision, 3); assert.equal(result.failureStage, 'execution');
  assert.equal(result.extraction.error, 'ui_observation_unavailable');
  const script = await f.run({ ok: true, result: page() }, null, { command: 'script' });
  assert.equal(script.extraction.error, 'ui_command_unsupported'); assert.equal(script.failureStage, 'extraction');
  const missing = await f.run({ ok: true });
  assert.equal(missing.extraction.error, 'ui_observation_shape_unsupported');
});

test('compact native/UIA captures retain their original coverage, controls and checkable state', async () => {
  const { compactBridgeTree, compactUiaTree } = require('../bin/device-provider');
  const native = compactBridgeTree({ coverage: { status: 'unknown' }, root: { className: 'FrameLayout', children: [
    { className: 'Button', text: 'Save', targetRef: { viewId: 'native-save' }, clickable: true },
  ] } });
  const nativeReply = await fixture().run(native, null, { command: 'tree' });
  const save = nativeReply.value.nodes.find(n => n.text === 'Save');
  assert(save); assert.equal(save.targetRef.viewId, 'native-save');
  assert.equal(nativeReply.value.coverage.source.status, 'unknown');
  const xml = '<hierarchy aab-truncated="false"><node text="Option" package="example.app" checkable="true" checked="false" bounds="[0,0][100,100]"><node text="Other" bounds="[0,0][100,100]"/></node></hierarchy>';
  const compact = compactUiaTree(xml, { maxNodes: 1, visibleOnly: false });
  const reply = await fixture().run(compact, null, { command: 'uia-tree' });
  assert.equal(reply.value.coverage.source.status, 'complete');
  assert.equal(reply.value.coverage.projection.truncated, true);
  assert.equal(reply.value.nodes[0].state.checked, false);
  assert.equal(reply.value.nodes[0].packageName, 'example.app');
});

test('storage and delivery limits never advertise absent source refs or partial diffs', async () => {
  const failedStore = fixture(createMemoryEvidenceAdapter({ fault: 'enospc' }));
  const inline = await failedStore.run(page());
  assert.equal(inline.value.mode, 'full'); assert.equal(inline.control.source.persisted, false);
  assert.equal(inline.control.source.ref, undefined);
  const f = fixture(), big = page(500);
  const limited = await f.run(big, null, { output: { maxBytes: 16384 } });
  assert.equal(limited.delivery.status, 'reference'); assert.equal(limited.value, undefined);
  assert.equal(limited.execution.ok, true);
  assert.deepEqual(f.store.read(limited.control.source.ref).snapshot.value, big);
});

