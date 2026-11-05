'use strict';

const { summarizeTree } = require('../bin/shared-kernel/summary-transformer');
const { createUiView } = require('./ui-view');

function createUiaSteps(ctx) {
  const views = createUiView('uia-tree');
  let sequence = 0;
  const fail = (code, details) => Object.assign(new Error(code), { code, ...details });
  async function call(command, args) {
    const reply = await ctx.call(command, args);
    if (!reply.ok) throw fail('uia_call_failed', { command, reply });
    return reply;
  }
  async function read(args = {}) {
    const reply = await call('uia-tree', args);
    const summary = summarizeTree({ provider: 'uia', rawTree: reply.result, rawTreeId: `uia-local-${++sequence}` });
    if (!summary.ok) throw fail(summary.error, { reply });
    return { raw: reply.result, summary, reply, arguments: { ...args } };
  }
  function one(page, predicate) {
    const candidates = page.summary.nodes.filter(predicate);
    if (candidates.length !== 1) throw fail(candidates.length ? 'uia_element_ambiguous' : 'uia_element_not_found', { candidates, coverage: page.summary.coverage });
    return candidates[0];
  }
  function bind(page, node) {
    if (!page.summary.nodes.includes(node) || !node.targetRef) throw fail('uia_bound_observation_required');
    return { targetRef: node.targetRef };
  }
  const tap = (page, node, args = {}) => call('tap-uia', { ...args,
    ...Object.fromEntries(['serial', 'packageName'].filter(key => page.arguments[key] !== undefined).map(key => [key, page.arguments[key]])),
    ...bind(page, node) });
  async function wait(predicate, { initial, timeoutMs = 15000, intervalMs = 150, arguments: args } = {}) {
    for (const [name, value] of Object.entries({ timeoutMs, intervalMs })) {
      if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw new Error(`${name} must be a positive integer in milliseconds, at most 2147483647.`);
    }
    const deadline = Date.now() + timeoutMs;
    let page = initial;
    while (true) {
      if (page && await predicate(page)) return page;
      if (page) await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw fail('uia_condition_timeout', { timeoutMs, observation: page });
      page = await read({ ...(args ?? page?.arguments), timeoutMs: Math.min(30000, remaining) });
    }
  }
  return { read, one, bind, tap, wait, present: page => views.present(page.raw,
    require('../bin/shared-kernel/ui-view').observationScope('uia-tree', page.arguments)), resetView: views.reset };
}

exports.createUiaSteps = createUiaSteps;
exports.main = async ctx => {
  const uia = createUiaSteps(ctx);
  return uia.present(await uia.read()).view;
};
