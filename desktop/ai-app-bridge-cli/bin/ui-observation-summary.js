'use strict';

const crypto = require('node:crypto');
const { visitAndroidUiHierarchyTags } = require('./android-uia-xml');

const DEFAULT_BUDGET = Object.freeze({
  maxCoreElements: 24,
  maxContentBlocks: 8,
  maxTextCharacters: 800,
  maxTextBlockCharacters: 240,
});

/**
 * Produce the bounded materialized view carried by live decision events.
 *
 * The full tree and screenshot live in FactStore. This value deliberately
 * contains only controls and a head/tail sample of dense text, with explicit
 * omission accounting so a caller never mistakes a preview for the source.
 */
function summarizeUiObservation(observation = {}, options = {}) {
  const budget = normalizeBudget(options);
  const source = Array.isArray(observation.elements)
    ? observation.elements
    : uiElementsFromTree(observation.tree);
  const semantic = source.filter(isSemanticElement);
  const controls = semantic.filter(isCoreControl);
  const textBlocks = semantic.filter((element) => !isCoreControl(element) && elementText(element));
  const ignoredElementCount = Math.max(0, source.length - semantic.length)
    + nonNegativeInteger(observation.omittedElementCount);

  const controlPreview = coreControlPreview(controls, budget.maxCoreElements);
  const contentPreview = textContentPreview(textBlocks, budget);
  const omittedElementCount = ignoredElementCount + controlPreview.omittedCount;
  const omittedTextBlockCount = contentPreview.omittedBlocks;
  const omittedCharacterCount = contentPreview.omittedCharacters;

  return {
    schemaVersion: 1,
    generation: nullableString(observation.generation),
    observedAtMs: finiteTimestamp(observation.observedAtMs),
    foreground: compactForeground(observation.foreground),
    page: compactPage(observation.page),
    coreElements: controlPreview.items,
    contentPreview: contentPreview.items,
    omission: {
      omitted: omittedElementCount > 0 || omittedTextBlockCount > 0 || omittedCharacterCount > 0,
      elementCount: omittedElementCount,
      textBlockCount: omittedTextBlockCount,
      characterCount: omittedCharacterCount,
    },
    changes: compactChanges(observation.changes),
    evidence: compactEvidence(observation.evidence),
  };
}

/**
 * Parse a raw UIAutomator XML document into semantic summary input.
 *
 * This never replaces the raw document. Callers keep the XML as the
 * authoritative evidence fact and use these elements only for page-summary.
 */
function uiElementsFromUiaXml(xml, options = {}) {
  const text = String(xml || '');
  const maxNodes = boundedInteger(options.maxNodes, 10_000, 1, 100_000);
  const elements = [];
  let totalNodeCount = 0;
  visitAndroidUiHierarchyTags(text, ({ tag, tagName, closing }) => {
    if (closing) return;
    totalNodeCount += 1;
    if (totalNodeCount > maxNodes) return;
    const attrs = parseXmlAttributes(tag);
    const className = nullableString(attrs.class || (tagName.toLowerCase() === 'node' ? null : tagName));
    const resourceId = nullableString(attrs['resource-id']);
    const packageName = nullableString(attrs.package);
    const secure = attrs.password === 'true';
    const rawText = secure ? '' : normalizedNodeText(attrs.text);
    const contentDescription = secure ? '' : normalizedNodeText(attrs['content-desc']);
    const enabled = attrs.enabled !== 'false';
    const clickable = attrs.clickable === 'true';
    const focusable = attrs.focusable === 'true';
    const nodeShape = { clickable, tappable: clickable, enabled };
    const role = normalizeRole(null, className, nodeShape);
    const bounds = normalizeNodeBounds(attrs.bounds);
    const actionable = enabled && (
      clickable
      || focusable && role === 'textbox'
      || ['button', 'link', 'textbox', 'switch', 'checkbox', 'radio', 'tab', 'menuitem'].includes(role)
    );
    const label = secure
      ? resourceId || role
      : rawText || contentDescription || resourceId || (actionable ? role : '');
    if (!label && role === 'container') return;
    const key = stableElementKey([
      resourceId,
      secure ? '[secure]' : rawText,
      secure ? '[secure]' : contentDescription,
      className,
      bounds?.left ?? null,
      bounds?.top ?? null,
      bounds?.right ?? null,
      bounds?.bottom ?? null,
    ]);
    elements.push({
      id: `uia-${totalNodeCount}`,
      key,
      label,
      text: rawText || null,
      contentDescription: contentDescription || null,
      resourceId,
      packageName,
      className,
      role,
      enabled,
      clickable,
      actionable,
      secure,
      bounds,
    });
  });
  return {
    elements,
    totalNodeCount,
    omittedElementCount: Math.max(0, totalNodeCount - maxNodes),
    truncated: totalNodeCount > maxNodes,
  };
}

/**
 * Project a complete Flutter layout snapshot into the same bounded semantic
 * vocabulary used by page-summary. Operable nodes are authoritative for
 * actions; semantics contributes non-operable page content. The complete
 * Flutter layout remains a separate FactStore record.
 */
function uiElementsFromFlutterTree(tree, options = {}) {
  const maxNodes = boundedInteger(options.maxNodes, 10_000, 1, 100_000);
  const layout = tree && typeof tree === 'object' && !Array.isArray(tree) ? tree : {};
  const operable = layout.operable && typeof layout.operable === 'object'
    ? layout.operable
    : {};
  const viewport = operable.viewport && typeof operable.viewport === 'object'
    ? operable.viewport
    : {};
  const dpr = positiveFiniteNumber(viewport.devicePixelRatio, 1);
  const viewportBounds = flutterViewportBounds(viewport, dpr);
  const generation = nullableString(
    options.generation ?? layout.generation ?? operable.pageGeneration,
  ) || flutterPageGeneration(layout);
  const elements = [];
  const operableLabelCounts = new Map();
  const representedOperableTargets = new Set();
  const operableNodes = Array.isArray(operable.nodes) ? operable.nodes : [];

  for (let index = 0; index < operableNodes.length && elements.length < maxNodes; index += 1) {
    const node = operableNodes[index];
    if (!node || typeof node !== 'object') continue;
    const element = flutterElementFromNode(node, {
      id: `flutter-operable-${node.id ?? index + 1}`,
      source: 'operable',
      dpr,
      viewportBounds,
      generation,
    });
    if (!element) continue;
    elements.push(element);
    const representation = flutterRepresentationIdentity(element);
    if (representation && !representedOperableTargets.has(representation)) {
      representedOperableTargets.add(representation);
      const label = normalizedFlutterLabel(element.label);
      operableLabelCounts.set(label, (operableLabelCounts.get(label) || 0) + 1);
    }
  }

  const semantics = layout.semantics && typeof layout.semantics === 'object'
    ? layout.semantics
    : {};
  const queue = semantics.root && typeof semantics.root === 'object' ? [semantics.root] : [];
  const seen = new Set();
  let semanticsVisited = 0;
  while (queue.length > 0 && semanticsVisited < maxNodes) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    semanticsVisited += 1;
    if (Array.isArray(node.children)) queue.push(...node.children);
    const element = flutterElementFromNode(node, {
      id: `flutter-semantics-${node.nodeId ?? semanticsVisited}`,
      source: 'semantics',
      dpr,
      // SemanticsData.rect is local to its node. The current Flutter wire
      // format does not carry the ancestor transform needed to turn it into a
      // screen coordinate, so never use it for viewport filtering or expose it
      // as a physical position.
      viewportBounds: null,
      generation,
    });
    if (!element) continue;
    const normalizedLabel = normalizedFlutterLabel(element.label);
    const representedByOperable = (operableLabelCounts.get(normalizedLabel) || 0) > 0;
    if (representedByOperable) {
      operableLabelCounts.set(normalizedLabel, operableLabelCounts.get(normalizedLabel) - 1);
    }
    if (!representedByOperable && elements.length < maxNodes) elements.push(element);
  }

  const declaredNodeCount = Math.max(
    nonNegativeInteger(operable.visitedCount),
    nonNegativeInteger(semantics.nodeCount),
    operableNodes.length,
    semanticsVisited,
    elements.length,
  );
  const sourceTruncated = operable.truncated === true
    || semantics.truncated === true
    || queue.length > 0
    || operableNodes.length > maxNodes;
  return {
    elements,
    generation,
    totalNodeCount: declaredNodeCount,
    omittedElementCount: Math.max(0, declaredNodeCount - elements.length),
    truncated: sourceTruncated,
  };
}

function flutterRepresentationIdentity(element) {
  const label = normalizedFlutterLabel(element?.label);
  const bounds = compactBounds(element?.bounds);
  if (!label || !bounds) return null;
  return JSON.stringify([
    label,
    bounds.left,
    bounds.top,
    bounds.right,
    bounds.bottom,
  ]);
}

function flutterElementFromNode(node, {
  id,
  source,
  dpr,
  viewportBounds,
  generation,
}) {
  const flags = String(node.flags || '');
  const secure = /\bisobscured\b/i.test(flags)
    || node.secure === true
    || /^\[secure:length=\d+]$/i.test(String(node.value || '').trim());
  const rawText = secure ? '' : normalizedNodeText(node.text ?? node.label);
  const rawValue = secure ? '' : normalizedNodeText(node.value);
  const hint = secure ? '' : normalizedNodeText(node.hint ?? node.tooltip);
  const actions = Array.isArray(node.actions)
    ? node.actions.map((action) => String(action).trim().toLowerCase()).filter(Boolean)
    : [];
  const actionable = actions.some(isFlutterActionableAction);
  const className = nullableString(node.widgetType ?? node.className ?? node.type);
  const role = normalizeFlutterRole(node.role, className, actions, actionable);
  const bounds = source === 'operable'
    ? scaleFlutterBounds(
      normalizeNodeBounds(node.tap?.bounds ?? node.input?.bounds ?? node.bounds ?? node.rect ?? node.frame),
      dpr,
    )
    : null;
  const resourceId = nullableString(node.identifier ?? node.resourceId ?? node.id);
  const label = rawText || rawValue || hint || resourceId || (actionable ? role : '');
  if (!label && role === 'container') return null;
  const key = stableElementKey([
    generation,
    source,
    resourceId,
    secure ? '[secure]' : rawText,
    secure ? '[secure]' : rawValue,
    className,
    role,
    actions,
    bounds?.left ?? null,
    bounds?.top ?? null,
    bounds?.right ?? null,
    bounds?.bottom ?? null,
  ], 'flutter');
  return {
    id,
    key,
    label: secure ? resourceId || role : label,
    text: rawText || rawValue || hint || null,
    contentDescription: null,
    resourceId,
    className,
    role,
    enabled: node.enabled !== false,
    clickable: actions.includes('tap') || actions.includes('longpress'),
    actionable,
    secure,
    bounds,
    viewportVisibility: flutterViewportVisibility(bounds, viewportBounds),
    semanticHint: source === 'operable' ? 'flutter_operable' : 'flutter_semantics',
    semanticConfidence: source === 'operable' ? 'high' : 'medium',
  };
}

function normalizeFlutterRole(explicit, className, actions, actionable) {
  const role = String(explicit || '').trim().toLowerCase().split('.').at(-1);
  const aliases = {
    header: 'heading',
    textfield: 'textbox',
    searchfield: 'textbox',
    togglebutton: 'button',
  };
  if (role && role !== 'generic' && role !== 'none' && role !== 'unknown') {
    return aliases[role] || role;
  }
  if (actions.includes('settext') || actions.includes('input')) return 'textbox';
  const normalized = normalizeRole(null, className, {
    clickable: actions.includes('tap') || actions.includes('longpress'),
    tappable: actions.includes('tap'),
  });
  if (normalized !== 'container' && !(actionable && normalized === 'text')) return normalized;
  return actionable ? 'control' : normalized;
}

function isFlutterActionableAction(action) {
  return [
    'tap', 'longpress', 'settext', 'input', 'focus', 'increase', 'decrease',
    'scrollup', 'scrolldown', 'scrollleft', 'scrollright', 'showonscreen',
  ].includes(action);
}

function scaleFlutterBounds(bounds, dpr) {
  if (!bounds) return null;
  return Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Number(value) * dpr]));
}

function flutterViewportBounds(viewport, dpr) {
  const width = positiveFiniteNumber(
    viewport.physicalWidth,
    positiveFiniteNumber(viewport.logicalWidth, 0) * dpr,
  );
  const height = positiveFiniteNumber(
    viewport.physicalHeight,
    positiveFiniteNumber(viewport.logicalHeight, 0) * dpr,
  );
  if (!(width > 0) || !(height > 0)) return null;
  return { left: 0, top: 0, right: width, bottom: height };
}

function flutterViewportVisibility(bounds, viewportBounds) {
  if (!bounds || !viewportBounds) return 'unknown';
  return bounds.right > viewportBounds.left
    && bounds.left < viewportBounds.right
    && bounds.bottom > viewportBounds.top
    && bounds.top < viewportBounds.bottom
    ? 'visible'
    : 'offscreen';
}

function normalizedFlutterLabel(value) {
  return normalizedNodeText(value).toLocaleLowerCase();
}

function positiveFiniteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function stableElementKey(parts, prefix = 'uia') {
  return `${prefix}:${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16)}`;
}

function flutterPageGeneration(tree) {
  const semanticTree = {
    operable: tree?.operable ?? null,
    semantics: tree?.semantics ?? null,
    privacy: tree?.privacy ?? null,
  };
  return `sha256:${crypto.createHash('sha256').update(stableGenerationJson(semanticTree)).digest('hex').slice(0, 24)}`;
}

function stableGenerationJson(value) {
  if (value === null || value === undefined) return JSON.stringify(value ?? null);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableGenerationJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => !/^(?:updated|observed|captured|timestamp|created)AtMs$/i.test(key))
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableGenerationJson(value[key])}`).join(',')}}`;
}

function parseXmlAttributes(tag) {
  const attrs = {};
  const attrRegex = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
  let match;
  while ((match = attrRegex.exec(String(tag || ''))) !== null) {
    attrs[match[1]] = decodeXmlAttribute(match[2]);
  }
  return attrs;
}

function decodeXmlAttribute(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function textContentPreview(elements, budget) {
  const uniqueEntries = deduplicatedTextEntries(elements);
  const eligibleEntries = uniqueEntries.filter((entry) => (
    entry.element.viewportVisibility !== 'offscreen'
  ));
  const offscreenEntries = uniqueEntries.filter((entry) => (
    entry.element.viewportVisibility === 'offscreen'
  ));
  eligibleEntries.sort((left, right) => (
    textVisibilityPriority(left.element) - textVisibilityPriority(right.element)
    || left.order - right.order
  ));
  const visibleEntries = eligibleEntries.filter((entry) => (
    entry.element.viewportVisibility === 'visible'
  ));
  const previewEntries = visibleEntries.length >= budget.maxContentBlocks
    ? visibleEntries
    : eligibleEntries;
  const previewEntrySet = new Set(previewEntries);
  const deprioritizedEntries = eligibleEntries.filter((entry) => !previewEntrySet.has(entry));
  const projected = [];
  let totalProjectedCharacters = 0;
  for (const entry of previewEntries) {
    const { element, original } = entry;
    const remaining = Math.max(0, budget.maxTextCharacters - totalProjectedCharacters);
    if (remaining === 0) {
      projected.push({ element, original, text: '' });
      continue;
    }
    const allowed = Math.min(budget.maxTextBlockCharacters, remaining);
    const text = original.slice(0, allowed);
    totalProjectedCharacters += text.length;
    projected.push({ element, original, text });
  }

  const visible = projected.filter((entry) => entry.text);
  const preview = middleOmittedPreview(
    visible,
    budget.maxContentBlocks,
    (entry) => textPreviewItem(entry),
    'text',
  );
  const includedEntries = new Set(preview.items
    .filter((item) => item.kind === 'text')
    .map((item) => item[TEXT_PREVIEW_ENTRY]));
  const excludedEntries = [...offscreenEntries, ...deprioritizedEntries];
  const omittedBlocks = projected.filter((entry) => !includedEntries.has(entry)).length
    + excludedEntries.length;
  const omittedCharacters = projected.reduce((sum, entry) => (
    sum + (includedEntries.has(entry) ? entry.original.length - entry.text.length : entry.original.length)
  ), 0) + excludedEntries.reduce((sum, entry) => sum + entry.original.length, 0);

  if (preview.marker) {
    preview.marker.textBlockCount = omittedBlocks;
    preview.marker.characterCount = omittedCharacters;
  } else if (omittedBlocks > 0 || omittedCharacters > 0) {
    const marker = {
      kind: 'omitted',
      scope: 'text',
      textBlockCount: omittedBlocks,
      characterCount: omittedCharacters,
      reason: 'content_budget',
    };
    const split = Math.max(1, Math.ceil(preview.items.length / 2));
    preview.items.splice(split, 0, marker);
  }
  return { items: preview.items, omittedBlocks, omittedCharacters };
}

const TEXT_PREVIEW_ENTRY = Symbol('textPreviewEntry');

function textPreviewItem(entry) {
  const item = {
    kind: 'text',
    key: entry.element.key || null,
    role: entry.element.role || 'text',
    text: entry.text,
    bounds: compactBounds(entry.element.bounds),
    truncated: entry.text.length < entry.original.length,
    originalCharacterCount: entry.original.length,
  };
  Object.defineProperty(item, TEXT_PREVIEW_ENTRY, { value: entry });
  return item;
}

function deduplicatedTextEntries(elements) {
  const entries = [];
  const seen = new Set();
  for (let order = 0; order < elements.length; order += 1) {
    const element = elements[order];
    const original = elementText(element);
    if (!original) continue;
    const bounds = compactBounds(element.bounds);
    if (bounds) {
      const identity = JSON.stringify([
        original,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
      ]);
      if (seen.has(identity)) continue;
      seen.add(identity);
    }
    entries.push({ element, original, order });
  }
  return entries;
}

function coreControlPreview(elements, limit) {
  const unique = deduplicatedPhysicalControls(elements);
  const eligible = unique.filter((entry) => entry.element.viewportVisibility !== 'offscreen');
  const excludedCount = unique.length - eligible.length;
  eligible.sort((left, right) => (
    textVisibilityPriority(left.element) - textVisibilityPriority(right.element)
    || left.order - right.order
  ));
  const preview = middleOmittedPreview(
    eligible.map((entry) => entry.element),
    limit,
    compactElement,
    'elements',
  );
  return {
    ...preview,
    omittedCount: preview.omittedCount + excludedCount,
  };
}

function deduplicatedPhysicalControls(elements) {
  const entries = [];
  const seen = new Set();
  for (let order = 0; order < elements.length; order += 1) {
    const element = elements[order];
    const bounds = compactBounds(element.bounds);
    if (bounds) {
      const identity = JSON.stringify([
        element.label || elementText(element),
        String(element.role || '').toLowerCase(),
        element.enabled !== false,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
      ]);
      if (seen.has(identity)) continue;
      seen.add(identity);
    }
    entries.push({ element, order });
  }
  return entries;
}

function textVisibilityPriority(element) {
  if (element?.viewportVisibility === 'visible') return 0;
  if (element?.viewportVisibility === 'offscreen') return 2;
  return 1;
}

function middleOmittedPreview(values, limit, project, scope) {
  if (values.length <= limit) {
    return { items: values.map(project), omittedCount: 0, marker: null };
  }
  const headCount = Math.max(1, Math.ceil(limit * 2 / 3));
  const tailCount = Math.max(1, limit - headCount);
  const omittedCount = values.length - headCount - tailCount;
  const marker = {
    kind: 'omitted',
    scope,
    elementCount: scope === 'elements' ? omittedCount : undefined,
    textBlockCount: scope === 'text' ? omittedCount : undefined,
    characterCount: 0,
    reason: scope === 'text' ? 'dense_content' : 'element_budget',
  };
  return {
    items: [
      ...values.slice(0, headCount).map(project),
      marker,
      ...values.slice(values.length - tailCount).map(project),
    ],
    omittedCount,
    marker,
  };
}

function isSemanticElement(element) {
  if (!element || typeof element !== 'object') return false;
  if (isCoreControl(element)) return true;
  if (elementText(element)) return true;
  return ['image', 'status', 'heading'].includes(String(element.role || '').toLowerCase())
    && Boolean(element.label || element.contentDescription || element.resourceId);
}

function uiElementsFromTree(tree) {
  if (!tree || typeof tree !== 'object') return [];
  const flat = [];
  const queue = Array.isArray(tree.nodes)
    ? [...tree.nodes]
    : [tree.root, tree.tree, tree.document].filter(Boolean);
  const seen = new Set();
  while (queue.length > 0 && flat.length < 10_000) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const children = [node.children, node.childNodes, node.nodes]
      .filter(Array.isArray)
      .flat();
    if (children.length > 0) queue.push(...children);
    const text = normalizedNodeText(node.text ?? node.label ?? node.value ?? node.innerText);
    const contentDescription = normalizedNodeText(
      node.contentDescription ?? node.contentDesc ?? node.accessibilityLabel ?? node.ariaLabel,
    );
    const resourceId = nullableString(
      node.resourceId ?? node.resourceName ?? node.id ?? node.testId ?? node.accessibilityId,
    );
    const className = nullableString(node.className ?? node.class ?? node.type ?? node.tagName);
    const role = normalizeRole(node.role, className, node);
    const bounds = normalizeNodeBounds(node.bounds ?? node.rect ?? node.frame);
    const actionable = node.actionable === true
      || node.clickable === true
      || node.tappable === true
      || node.enabled !== false && ['button', 'link', 'textbox', 'switch', 'checkbox', 'radio', 'tab', 'menuitem'].includes(role);
    const label = text || contentDescription || resourceId || (actionable ? role : '');
    if (!label && role === 'container') continue;
    const key = String(node.key || node.path || JSON.stringify([
      resourceId,
      text,
      contentDescription,
      className,
      bounds?.left ?? null,
      bounds?.top ?? null,
      bounds?.right ?? null,
      bounds?.bottom ?? null,
    ])).slice(0, 2_000);
    flat.push({
      id: node.id || node.path || key,
      key,
      label,
      text: text || null,
      contentDescription: contentDescription || null,
      resourceId,
      className,
      role,
      enabled: node.enabled !== false,
      clickable: node.clickable === true || node.tappable === true,
      actionable,
      bounds,
    });
  }
  return flat;
}

function normalizeRole(explicit, className, node) {
  const role = String(explicit || '').trim().toLowerCase();
  if (role && role !== 'generic' && role !== 'none') return role;
  const type = String(className || '').toLowerCase();
  if (type.includes('imagebutton') || type.endsWith('button') || type === 'button') return 'button';
  if (type.includes('edittext') || type === 'input' || type === 'textarea') return 'textbox';
  if (type.includes('switch')) return 'switch';
  if (type.includes('checkbox')) return 'checkbox';
  if (type.includes('radio')) return 'radio';
  if (type === 'a' || type.includes('link')) return 'link';
  if (type.includes('image') || type === 'img') return 'image';
  if (type.includes('text') || type === 'p' || /^h[1-6]$/.test(type)) return /^h[1-6]$/.test(type) ? 'heading' : 'text';
  if (node?.clickable === true || node?.tappable === true) return 'control';
  return 'container';
}

function normalizeNodeBounds(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const match = /\[?(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\]?\s*\[?(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\]?/.exec(value);
    if (!match) return null;
    return { left: Number(match[1]), top: Number(match[2]), right: Number(match[3]), bottom: Number(match[4]) };
  }
  if (typeof value !== 'object') return null;
  const left = Number(value.left ?? value.x ?? value.minX);
  const top = Number(value.top ?? value.y ?? value.minY);
  const right = Number(value.right ?? value.maxX ?? (Number.isFinite(left) ? left + Number(value.width) : NaN));
  const bottom = Number(value.bottom ?? value.maxY ?? (Number.isFinite(top) ? top + Number(value.height) : NaN));
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  return { left, top, right, bottom };
}

function normalizedNodeText(value) {
  if (value === undefined || value === null || typeof value === 'object') return '';
  return String(value).trim().replace(/\s+/g, ' ').slice(0, 10_000);
}

function isCoreControl(element) {
  if (!element || typeof element !== 'object') return false;
  if (element.actionable === true || element.clickable === true) return true;
  return new Set(['button', 'link', 'textbox', 'switch', 'checkbox', 'radio', 'tab', 'menuitem', 'slider'])
    .has(String(element.role || '').toLowerCase());
}

function compactElement(element) {
  return {
    kind: 'element',
    id: element.id || element.key || null,
    key: element.key || null,
    label: limitedText(element.label || elementText(element) || element.resourceId, 240),
    role: element.role || 'control',
    enabled: element.enabled !== false,
    actionable: element.actionable !== false,
    resourceId: nullableString(element.resourceId),
    bounds: compactBounds(element.bounds),
    ...(element.secure === true ? { secure: true } : {}),
    ...(element.semanticHint ? { semanticHint: String(element.semanticHint) } : {}),
    ...(element.semanticConfidence ? { semanticConfidence: String(element.semanticConfidence) } : {}),
  };
}

function nonNegativeInteger(value) {
  const number = Number(value || 0);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function compactBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const values = ['left', 'top', 'right', 'bottom'];
  if (!values.every((key) => Number.isFinite(Number(bounds[key])))) return null;
  return Object.fromEntries(values.map((key) => [key, Number(bounds[key])]));
}

function compactForeground(value) {
  if (!value || typeof value !== 'object') return value || null;
  return {
    packageName: nullableString(value.packageName),
    activity: nullableString(value.activity),
    component: nullableString(value.component),
    source: nullableString(value.source),
  };
}

function compactPage(value) {
  if (!value || typeof value !== 'object') return null;
  const page = {};
  for (const key of ['title', 'dialog', 'surface', 'state', 'summary']) {
    if (value[key] !== undefined && value[key] !== null) page[key] = limitedText(value[key], 300);
  }
  if (Number.isFinite(Number(value.nodeCount))) page.nodeCount = Number(value.nodeCount);
  return Object.keys(page).length > 0 ? page : null;
}

function compactChanges(value) {
  if (!value || typeof value !== 'object') return value || null;
  const result = {};
  for (const key of ['cause', 'trigger', 'reason', 'fromGeneration', 'toGeneration']) {
    if (value[key] !== undefined && value[key] !== null) result[key] = limitedText(value[key], 300);
  }
  if (typeof value.coherent === 'boolean') result.coherent = value.coherent;
  return Object.keys(result).length > 0 ? result : null;
}

function compactEvidence(value) {
  if (!value || typeof value !== 'object') return { tree: null, screenshot: null };
  return {
    tree: compactFactReference(value.tree),
    screenshot: compactFactReference(value.screenshot),
    ...(value.cursor ? { cursor: String(value.cursor) } : {}),
    ...(value.query ? { query: cloneBounded(value.query) } : {}),
  };
}

function compactFactReference(value) {
  if (!value || typeof value !== 'object') return value || null;
  const result = {};
  for (const key of ['factId', 'stream', 'partition', 'runtimeEpoch', 'actionId']) {
    if (value[key] !== undefined && value[key] !== null) result[key] = String(value[key]).slice(0, 512);
  }
  if (Number.isSafeInteger(Number(value.globalSeq))) result.globalSeq = Number(value.globalSeq);
  return Object.keys(result).length > 0 ? result : null;
}

function cloneBounded(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.slice(0, 512);
  if (typeof value !== 'object') return value;
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => cloneBounded(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 64).map(([key, item]) => [key, cloneBounded(item, depth + 1)]));
}

function elementText(element) {
  return limitedText(element?.text || element?.contentDescription || (
    String(element?.role || '').toLowerCase() === 'text' ? element?.label : ''
  ), 10_000);
}

function normalizeBudget(options) {
  return {
    maxCoreElements: boundedInteger(options.maxCoreElements, DEFAULT_BUDGET.maxCoreElements, 2, 256),
    maxContentBlocks: boundedInteger(options.maxContentBlocks, DEFAULT_BUDGET.maxContentBlocks, 2, 64),
    maxTextCharacters: boundedInteger(options.maxTextCharacters, DEFAULT_BUDGET.maxTextCharacters, 64, 20_000),
    maxTextBlockCharacters: boundedInteger(options.maxTextBlockCharacters, DEFAULT_BUDGET.maxTextBlockCharacters, 32, 2_000),
  };
}

function boundedInteger(value, fallback, min, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new TypeError('invalid UI summary budget');
  return number;
}

function limitedText(value, limit) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, limit);
}

function nullableString(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value).slice(0, 512);
}

function finiteTimestamp(value) {
  return Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

module.exports = {
  DEFAULT_BUDGET,
  flutterPageGeneration,
  summarizeUiObservation,
  uiElementsFromFlutterTree,
  uiElementsFromTree,
  uiElementsFromUiaXml,
};
