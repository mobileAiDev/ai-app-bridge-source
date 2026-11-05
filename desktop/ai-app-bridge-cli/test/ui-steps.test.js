'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createUiaSteps } = require('../recipes/android-uia-steps');
const { createUiView } = require('../recipes/ui-view');
const { validateCommandArguments } = require('../bin/command-registry');

function uiaXml() {
  return `<hierarchy aab-schema="aab.uia.snapshot.v1" aab-boot-id="${randomUUID()}" aab-runtime-epoch="${randomUUID()}" aab-snapshot-id="${randomUUID()}" aab-truncated="false"><node aab-ref="${randomUUID()}" text="Save" package="sample.app" clickable="true"/></hierarchy>`;
}

test('UIA recipe binds the selected fresh node, checks ambiguity, and preserves uncertain receipts', async () => {
  const calls = [], target = { serial: 'phone', packageName: 'sample.app' };
  const steps = createUiaSteps({ call: async (command, args) => {
    validateCommandArguments(command, { ...target, ...args }); calls.push({ command, args });
    return command === 'uia-tree' ? { ok: true, result: uiaXml() } : { ok: false, ambiguous: true, executionReceipt: { actionId: 'original' } };
  } });
  const page = await steps.read(), node = steps.one(page, n => n.text === 'Save');
  assert.equal((await steps.wait(p => p.summary.nodes.length === 1, { initial: page })), page);
  await assert.rejects(steps.tap(page, node), error => error.reply.ambiguous && error.reply.executionReceipt.actionId === 'original');
  assert.deepEqual(calls[1].args.targetRef, node.targetRef); assert.equal(calls.length, 2);
  assert.throws(() => steps.bind({ ...page, summary: { nodes: [] } }, node), { code: 'uia_bound_observation_required' });
  assert.throws(() => steps.one({ summary: { nodes: [node, node] } }, () => true), { code: 'uia_element_ambiguous' });
});

test('preparing/reading observations does not implicitly advance an Agent delivery baseline', () => {
  const views = createUiView('uia-tree');
  const prepared = views.present(uiaXml());
  assert.equal(views.present(uiaXml()).view.reason, 'initial');
  prepared.acknowledge();
  assert.equal(views.present(uiaXml()).view.reason, 'stable_identity_unavailable');
  views.reset(); assert.equal(views.present(uiaXml()).view.reason, 'initial');
});

test('Web helpers retain filter scope, reject foreign controls and detach delivered snapshots', async () => {
  const { createWebSteps } = require('../recipes/web-steps');
  const schema = require('../bin/shared-kernel/web-dom-target').schema;
  const pageRef = { schemaVersion: schema, sessionId: 's', runtimeEpoch: 'r', targetId: 't', navigationId: 'n', url: 'http://fixture/' };
  const raw = { webTargetSchema: schema, pageRef, dom: { title: 'Fixture', readyState: 'complete', bodyText: '',
    truncated: false, bodyTextTruncated: false, controls: Array.from({ length: 20 }, (_, i) => ({ elementId: `e${i}`,
      tag: 'input', text: 'Value', ariaLabel: 'Name', value: 'original', disabled: false, editable: true, visible: true })) } };
  const web = createWebSteps({ call: async () => ({ ok: true, result: structuredClone(raw) }) });
  const first = await web.read({ selector: 'input' });
  assert.throws(() => web.bind(first, structuredClone(first.dom.controls[0])), { code: 'web_bound_observation_required' });
  const delivered = web.present(first);
  delivered.view.nodes[0].value = 'mutated-display'; first.dom.controls[0].value = 'mutated-local-data';
  delivered.acknowledge();
  const next = web.present(await web.read({ selector: 'input' }));
  assert.equal(next.view.mode, 'diff'); assert.deepEqual(next.view.updated, []);
  assert.equal(web.present(await web.read({ selector: 'button' })).view.reason, 'observation_scope_changed');
});
