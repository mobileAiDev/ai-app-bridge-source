'use strict';

const { isDeepStrictEqual: equal } = require('node:util');
const { summarizeTree } = require('./summary-transformer');
const { checksumOf } = require('./evidence-schema');
const web = require('./web-dom-target');
const providers = new Map([
  ['tree', 'native'], ['ios-tree', 'native'], ['uia-tree', 'uia'], ['ios-uia-tree', 'native'],
  ['flutter-tree', 'flutter'], ['flutter-nodes', 'flutter'], ['ios-flutter-tree', 'flutter'], ['ios-flutter-nodes', 'flutter'],
  ['h5-dom', 'h5'], ['flutter-h5-dom', 'h5'], ['ios-h5-dom', 'h5'], ['web-dom', 'h5'],
]);
const intents = new Set(['intent', 'install-apk', 'permission-dialog']);
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const bytes = value => Buffer.byteLength(JSON.stringify(value));

// Selection belongs to the observation, not to a process-global "last page".
// Keep explicit request scope even when a provider omits its filter in output.
function observationScope(command, args) {
  if (!providers.has(command)) return undefined;
  return pick(args, ['serial', 'packageName', 'deviceId', 'bundleId', 'sessionId', 'runtimeEpoch', 'targetId',
    'selector', 'query', 'offset', 'maxControls', 'textFilter', 'resourceIdFilter', 'classFilter', 'packageFilter', 'visibleOnly', 'compact', 'format', 'maxDepth', 'maxNodes']);
}

function projectUi(command, value, { rawTreeId, scope = {} } = {}) {
  let summary;
  if (intents.has(command)) {
    summary = value?.summary;
    if (!summary?.ok || !Array.isArray(summary.nodes)) throw new Error('ui_observation_unavailable');
  } else {
    const provider = providers.get(command);
    if (!provider) throw new Error('ui_command_unsupported');
    if (value?.ok === false) throw new Error('ui_observation_unavailable');
    // These command envelopes use result for provider payloads; arbitrary
    // Script return values are deliberately not treated as a UI observation.
    const rawTree = value?.result !== undefined ? value.result : value;
    if (rawTree == null || rawTree?.ok === false) throw new Error('ui_observation_unavailable');
    const treeShape = provider === 'uia' && (typeof rawTree === 'string' || typeof rawTree.xml === 'string' || typeof rawTree.hierarchy === 'string')
      || rawTree.root || Array.isArray(rawTree.windows) || Array.isArray(rawTree.nodes)
      || rawTree.operable || rawTree.layout || rawTree.dom || rawTree.documentElement || rawTree.nativeTargetSchema
      || typeof rawTree.tag === 'string' || typeof rawTree.className === 'string' || typeof rawTree.widgetType === 'string';
    if (!treeShape) throw new Error('ui_observation_shape_unsupported');
    summary = summarizeTree({ provider, rawTree, rawTreeId, hardLimitMs: Infinity });
    if (!summary.ok) throw new Error(summary.error);
    if (provider === 'h5' && rawTree.dom) scope = { ...scope, ...pick(rawTree.dom, ['query', 'offset']) };
  }
  const context = { scope, ...pick(summary, ['page', 'activity', 'executionTarget', 'foreground']),
    ...(intents.has(command) ? { observationTarget: value.observationTarget, uiObservation: value.uiObservation } : {}) };
  const nodes = summary.nodes.map(node => {
    const compact = { id: summary.page?.schemaVersion === web.schema ? node.elementId : `n${node.sourceIndex}`, role: node.role };
    // Null fields add no information. False, zero, empty values and duplicate
    // labels do; preserve them along with every current provider binding.
    Object.assign(compact, Object.fromEntries(Object.entries(pick(node, ['text', 'label', 'value', 'placeholder', 'hint', 'errorText',
      'textTruncated', 'labelTruncated', 'bounds', 'context', 'targetRef', 'target', 'resourceName', 'accessibilityId',
      'elementId', 'elementType', 'packageName'])).filter(([, value]) => value !== null)));
    compact.state = Object.fromEntries(Object.entries(pick(node, ['enabled', 'checked', 'selected', 'clickable', 'editable',
      'visible', 'effectiveVisible', 'focused', 'interaction'])).filter(([, value]) => value !== null));
    if (summary.page?.schemaVersion !== web.schema) { compact.sourceIndex = node.sourceIndex; compact.nodeId = node.nodeId; }
    return compact;
  });
  const coverage = structuredClone(summary.coverage);
  if (summary.page?.bodyTextTruncated && coverage?.projection) {
    coverage.projection.truncated = true;
    coverage.projection.reason ||= 'body_text_truncated';
  }
  return { provider: summary.provider, context, coverage,
    truncated: summary.truncated || summary.page?.bodyTextTruncated === true, nodes };
}

function compareUi(current, previous, { base, unavailable, rawTreeId } = {}) {
  const sha256 = checksumOf(current);
  const full = (reason, detail) => ({ format: 'aab.ui/v1', mode: 'full', reason, ...(detail ? { detail } : {}),
    rawTreeId, sha256, ...current });
  if (!base) return full('initial');
  if (!previous) return full('base_unavailable', unavailable || 'response_not_found');
  // Only Web publishes the cross-snapshot identity contract used here. UIA
  // refs expire per snapshot; neither labels nor positions are an identity.
  if (current.context.page?.schemaVersion !== web.schema || previous.context.page?.schemaVersion !== web.schema) return full('stable_identity_unavailable');
  const identity = view => ({ provider: view.provider, scope: view.context.scope,
    page: pick(view.context.page, web.pageSchema.required), observationTarget: view.context.observationTarget });
  if (!equal(identity(current), identity(previous))) return full('observation_scope_changed');
  const complete = view => view.coverage?.source?.status === 'complete'
    && view.coverage?.projection?.truncated === false && !view.truncated && !view.context.uiObservation?.stale;
  if (!complete(current) || !complete(previous)) return full('coverage_incomplete');
  const unique = view => view.nodes.every(node => typeof node.id === 'string' && node.id.length)
    && new Set(view.nodes.map(node => node.id)).size === view.nodes.length;
  if (!unique(current) || !unique(previous)) return full('stable_identity_unavailable');
  const before = new Map(previous.nodes.map(node => [node.id, node]));
  const after = new Map(current.nodes.map(node => [node.id, node]));
  const added = current.nodes.filter(node => !before.has(node.id));
  const updated = current.nodes.filter(node => before.has(node.id) && !equal(before.get(node.id), node));
  const removed = previous.nodes.filter(node => !after.has(node.id)).map(node => node.id);
  const naturalOrder = [...previous.nodes.filter(node => after.has(node.id)), ...added].map(node => node.id);
  const order = current.nodes.map(node => node.id);
  const { nodes, ...metadata } = current;
  const diff = { format: 'aab.ui/v1', mode: 'diff', rawTreeId, base, baseSha256: checksumOf(previous), sha256,
    ...metadata, added, updated, removed, ...(equal(order, naturalOrder) ? {} : { order }) };
  const baseline = full('diff_not_smaller');
  return bytes(diff) < bytes(baseline) ? diff : baseline;
}

function uiView(snapshot, baseSnapshot, ref, unavailable) {
  const project = source => projectUi(source.identity.command, source.value,
    { rawTreeId: source.identity.responseId, scope: source.control.observationScope });
  const current = project(snapshot);
  let previous;
  if (baseSnapshot && snapshot.identity.command === baseSnapshot.identity.command) {
    try { previous = project(baseSnapshot); } catch (error) { unavailable = error.message; }
  } else if (baseSnapshot) unavailable = 'base_command_changed';
  return compareUi(current, previous, { base: ref, unavailable, rawTreeId: snapshot.identity.responseId });
}

module.exports = { projectUi, compareUi, uiView, observationScope, providers };
