'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const zlib = require('node:zlib');
const {
  summarizeUiObservation,
  uiElementsFromTree,
  uiElementsFromUiaXml,
} = require('./ui-observation-summary');

async function runWithFeedbackProbe({
  command,
  args = {},
  runner,
  sleep = delay,
  maxWaitMs = 1_200,
  intervalMs = 100,
  stabilityWindowMs = 400,
} = {}) {
  if (typeof runner !== 'function') throw new TypeError('runner is required');
  const dispatchArgs = transportArgs(args);
  if (!isFullFeedback(args.feedback) || !isMutationCommand(command)) {
    return { result: await runner(command, dispatchArgs), observation: null, evidence: [] };
  }

  const eventCommand = eventCommandFor(command);
  const before = await safeRun(runner, eventCommand, { ...dispatchArgs, limit: 1 });
  let sinceId = latestId(before?.items);
  const captureScreenshot = args.feedbackScreenshot !== false && !String(command).startsWith('web-');
  const beforeScreenshot = captureScreenshot
    ? await safeRun(runner, screenshotCommandFor(command), feedbackScreenshotArgs(dispatchArgs))
    : null;
  const beforeScreenshotCapturedAtMs = beforeScreenshot ? Date.now() : null;
  const result = await runner(command, dispatchArgs);
  const evidence = [];
  const uiEvents = [];
  const semanticEvents = [];
  const renderEvents = [];
  const interactionEvents = [];
  const stableEvents = [];
  const attempts = Math.max(1, Math.ceil(maxWaitMs / Math.max(1, intervalMs)));
  let pollCount = 0;
  let lastChangeAtMs = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(intervalMs);
    pollCount += 1;
    const captured = await safeRun(runner, eventCommand, {
      ...dispatchArgs,
      sinceId,
      limit: 100,
    });
    if (!captured) continue;
    evidence.push({ command: eventCommand, result: captured });
    const items = Array.isArray(captured.items) ? captured.items : [];
    const unseenItems = items.filter((item) => {
      const id = Number(item?.id);
      return !Number.isFinite(id) || id > sinceId;
    });
    sinceId = Math.max(sinceId, latestId(items));
    const elapsedMs = Math.min(maxWaitMs, pollCount * intervalMs);
    for (const item of unseenItems.filter(isUiEvent)) {
      const kind = uiEventKind(item);
      if (kind === 'stable') {
        stableEvents.push(item);
        continue;
      }
      uiEvents.push(item);
      if (kind === 'semantic') semanticEvents.push(item);
      if (kind === 'render' || item?.data?.renderChanged === true) renderEvents.push(item);
      if (kind === 'interaction' || uiEventHasInteraction(item)) interactionEvents.push(item);
      if (kind === 'semantic' || kind === 'render') lastChangeAtMs = elapsedMs;
    }
    if (
      semanticEvents.length > 0
      && lastChangeAtMs !== null
      && elapsedMs - lastChangeAtMs >= stabilityWindowMs
    ) break;
  }

  const snapshot = await captureUiSnapshot({
    command,
    args: dispatchArgs,
    runner,
    captureScreenshot,
    beforeScreenshot,
    beforeScreenshotCapturedAtMs,
    evidence,
  });
  const expectedActionId = feedbackActionId(args);
  const correlatedInteractionEvents = expectedActionId
    ? interactionEvents.filter((item) => uiEventMatchesAction(item, expectedActionId))
    : [];
  const correlatedVisualTransition = correlatedInteractionEvents.length > 0
    && snapshot.visualTransition?.status === 'significant';
  if (snapshot.visualTransition) {
    snapshot.visualTransition.correlatedInteraction = correlatedInteractionEvents.length > 0;
    snapshot.visualTransition.interactionCorrelation = expectedActionId
      ? (correlatedInteractionEvents.length > 0 ? 'action_id_matched' : 'action_id_not_matched')
      : 'action_id_unavailable';
    snapshot.visualTransition.surfaceConflict = correlatedVisualTransition
      && semanticEvents.length === 0;
  }
  const semanticChanged = semanticEvents.length > 0 || correlatedVisualTransition;
  const semanticChangeSource = semanticEvents.length > 0
    ? 'runtime_event'
    : (correlatedVisualTransition ? 'correlated_visual_transition' : null);
  const renderChanged = renderEvents.length > 0
    || snapshot.visualTransition?.status === 'significant';
  const fallback = {
    ...(snapshot.tree ? { tree: snapshot.tree } : {}),
    ...(snapshot.screenshot ? { screenshot: snapshot.screenshot } : {}),
  };
  if (semanticChanged) {
    return {
      result,
      evidence,
      observation: {
        mode: 'full',
        changed: true,
        semanticChanged: true,
        semanticChangeSource,
        renderChanged,
        interactionObserved: interactionEvents.length > 0,
        correlatedInteractionObserved: correlatedInteractionEvents.length > 0,
        inconclusive: false,
        waitedMs: Math.min(maxWaitMs, pollCount * intervalMs),
        stableObserved: stableEvents.length > 0,
        stabilityWindowMs,
        events: uiEvents.slice(0, 20).map(summarizeUiEvent),
        fallback,
        snapshot,
      },
    };
  }
  return {
    result,
    evidence,
    observation: {
      mode: 'full',
      changed: renderChanged,
      semanticChanged: false,
      semanticChangeSource,
      renderChanged,
      interactionObserved: interactionEvents.length > 0,
      correlatedInteractionObserved: correlatedInteractionEvents.length > 0,
      inconclusive: true,
      waitedMs: Math.min(maxWaitMs, pollCount * intervalMs),
      stableObserved: stableEvents.length > 0,
      stabilityWindowMs,
      events: uiEvents.slice(0, 20).map(summarizeUiEvent),
      fallback,
      snapshot,
    },
  };
}

async function captureUiSnapshot({
  command,
  args,
  runner,
  captureScreenshot,
  beforeScreenshot,
  beforeScreenshotCapturedAtMs,
  evidence,
}) {
  const screenshotCommand = screenshotCommandFor(command);
  const firstCapture = await captureFeedbackTree({ command, args, runner });
  const firstTree = firstCapture.result;
  const screenshot = captureScreenshot
    ? await safeRun(runner, screenshotCommand, feedbackScreenshotArgs(args))
    : null;
  const secondCapture = await captureFeedbackTree({
    command,
    args,
    runner,
    preferredCommand: firstCapture.command,
  });
  const secondTree = secondCapture.result;
  const firstGeneration = semanticTreeGeneration(firstTree);
  const secondGeneration = semanticTreeGeneration(secondTree);
  const targetCoherent = screenshotTargetMatchesTree(screenshot, secondTree);
  const coherent = Boolean(
    firstTree
    && secondTree
    && firstCapture.command === secondCapture.command
    && firstGeneration === secondGeneration
    && targetCoherent,
  );
  const selectedTree = secondTree || firstTree;
  const selectedTreeCommand = secondTree ? secondCapture.command : firstCapture.command;
  const selectedInput = treeObservationInput(selectedTree);
  const generation = secondGeneration || firstGeneration;
  const observedAtMs = Date.now();
  const visualTransition = compareScreenshots(beforeScreenshot, screenshot, args);
  const beforeGeneration = screenshotFingerprint(beforeScreenshot);
  if (beforeScreenshot && beforeGeneration) {
    evidence.push({
      command: screenshotCommand,
      result: evidenceResult(beforeScreenshot, {
        id: `feedback:${beforeScreenshotCapturedAtMs}:${beforeGeneration}:before-screenshot`,
        generation: beforeGeneration,
        coherent: visualTransition.targetMatched,
        phase: 'before',
        updatedAtMs: beforeScreenshot.updatedAtMs ?? beforeScreenshotCapturedAtMs,
      }),
    });
  }
  if (!coherent && firstTree) {
    evidence.push({
      command: firstCapture.command,
      result: evidenceResult(firstTree, {
        id: `feedback:${observedAtMs}:${firstGeneration}:from-tree`,
        generation: firstGeneration,
        coherent: false,
        updatedAtMs: observedAtMs,
      }),
    });
  }
  if (selectedTree) {
    evidence.push({
      command: selectedTreeCommand,
      result: evidenceResult(selectedTree, {
        id: `feedback:${observedAtMs}:${generation}:tree`,
        generation,
        coherent,
        updatedAtMs: observedAtMs,
      }),
    });
  }
  if (screenshot) {
    evidence.push({
      command: screenshotCommand,
      result: evidenceResult(screenshot, {
        id: `feedback:${observedAtMs}:${generation}:screenshot`,
        generation,
        coherent,
        updatedAtMs: screenshot.updatedAtMs ?? observedAtMs,
      }),
    });
  }
  const transition = coherent ? null : {
    cause: 'autonomous',
    reason: firstTree && secondTree ? 'capture_generation_changed' : 'capture_incomplete',
    fromGeneration: firstGeneration,
    toGeneration: secondGeneration,
    fromTreeCommand: firstCapture.command,
    toTreeCommand: secondCapture.command,
    screenshotTargetMatched: targetCoherent,
  };
  const page = summarizeUiObservation({
    generation,
    observedAtMs,
    foreground: selectedInput.foreground || screenshot?.foreground || null,
    page: {
      title: selectedInput.title,
      surface: selectedInput.surface,
      nodeCount: selectedInput.nodeCount,
    },
    elements: selectedInput.elements,
    omittedElementCount: selectedInput.omittedElementCount,
    changes: coherent
      ? { coherent: true }
      : { ...transition, coherent: false },
  });
  return {
    coherent,
    generation,
    treeCommand: selectedTreeCommand,
    ...(transition ? { transition } : {}),
    page,
    visualTransition,
    beforeScreenshot: beforeScreenshot ? summarizeScreenshot(beforeScreenshot) : null,
    tree: selectedTree ? summarizeTree(selectedTree) : null,
    screenshot: screenshot ? summarizeScreenshot(screenshot) : null,
  };
}

function compareScreenshots(beforeScreenshot, afterScreenshot, args = {}) {
  const beforeFingerprint = screenshotFingerprint(beforeScreenshot);
  const afterFingerprint = screenshotFingerprint(afterScreenshot);
  if (!beforeScreenshot || !afterScreenshot || beforeScreenshot.ok === false || afterScreenshot.ok === false) {
    return visualTransitionUnavailable('screenshot_capture_incomplete', beforeFingerprint, afterFingerprint);
  }
  const target = matchingScreenshotTarget(beforeScreenshot, afterScreenshot, args);
  if (!target.matched) {
    return {
      ...visualTransitionUnavailable(target.reason, beforeFingerprint, afterFingerprint),
      targetMatched: false,
    };
  }
  if (beforeFingerprint && beforeFingerprint === afterFingerprint) {
    return {
      status: 'insignificant',
      reason: 'identical_frame',
      targetMatched: true,
      beforeGeneration: beforeFingerprint,
      afterGeneration: afterFingerprint,
      changedPixelRatio: 0,
      meanPixelDelta: 0,
    };
  }
  const before = decodePngScreenshot(beforeScreenshot);
  const after = decodePngScreenshot(afterScreenshot);
  if (!before || !after) {
    return {
      ...visualTransitionUnavailable('pixel_comparison_unavailable', beforeFingerprint, afterFingerprint),
      targetMatched: true,
    };
  }
  if (before.width !== after.width || before.height !== after.height) {
    return {
      ...visualTransitionUnavailable('frame_dimensions_changed', beforeFingerprint, afterFingerprint),
      targetMatched: true,
    };
  }
  const metrics = screenshotDeltaMetrics(before, after, args);
  // The post frame is captured only after the feedback polling window. Require
  // both broad coverage and meaningful colour distance so a hash-only change,
  // clock tick, spinner, or small overlay cannot prove a business transition.
  const significant = metrics.changedPixelRatio >= 0.06 && metrics.meanPixelDelta >= 8;
  return {
    status: significant ? 'significant' : 'insignificant',
    reason: significant ? 'large_settled_visual_transition' : 'localized_or_low_magnitude_change',
    targetMatched: true,
    beforeGeneration: beforeFingerprint,
    afterGeneration: afterFingerprint,
    ...metrics,
  };
}

function visualTransitionUnavailable(reason, beforeGeneration, afterGeneration) {
  return {
    status: 'unavailable',
    reason,
    targetMatched: false,
    beforeGeneration,
    afterGeneration,
  };
}

function matchingScreenshotTarget(before, after, args) {
  const beforePackage = String(before?.foreground?.packageName || '');
  const afterPackage = String(after?.foreground?.packageName || '');
  if (!beforePackage || !afterPackage) return { matched: false, reason: 'foreground_attribution_unavailable' };
  if (beforePackage !== afterPackage) return { matched: false, reason: 'foreground_target_changed' };
  const expectedPackage = String(args.packageName || '');
  if (expectedPackage && beforePackage !== expectedPackage) {
    return { matched: false, reason: 'foreground_target_mismatch' };
  }
  return { matched: true };
}

function screenshotFingerprint(screenshot) {
  const bytes = screenshotBytes(screenshot);
  if (!bytes) return null;
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`;
}

function screenshotBytes(screenshot) {
  if (!screenshot || typeof screenshot !== 'object') return null;
  const inline = screenshot.content?.dataBase64 || screenshot.dataBase64;
  if (typeof inline === 'string' && inline.length > 0) {
    try {
      return Buffer.from(inline, 'base64');
    } catch (_) {
      return null;
    }
  }
  if (typeof screenshot.path !== 'string' || screenshot.path.length === 0) return null;
  try {
    const stats = fs.statSync(screenshot.path);
    if (!stats.isFile() || stats.size <= 0 || stats.size > 64 * 1024 * 1024) return null;
    return fs.readFileSync(screenshot.path);
  } catch (_) {
    return null;
  }
}

function decodePngScreenshot(screenshot) {
  try {
    return decodePng(screenshotBytes(screenshot));
  } catch (_) {
    return null;
  }
}

function decodePng(buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(signature)) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  const compressed = [];
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    if (length > buffer.length - offset - 12) return null;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      if (data.length !== 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      compressed.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += length + 12;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels || bitDepth !== 8 || interlace !== 0 || width <= 0 || height <= 0) return null;
  if (width * height > 16_000_000 || compressed.length === 0) return null;
  const stride = width * channels;
  const inflated = zlib.inflateSync(Buffer.concat(compressed), {
    maxOutputLength: (stride + 1) * height,
  });
  if (inflated.length !== (stride + 1) * height) return null;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const sourceOffset = y * (stride + 1);
    const targetOffset = y * stride;
    const filter = inflated[sourceOffset];
    for (let x = 0; x < stride; x += 1) {
      const encoded = inflated[sourceOffset + 1 + x];
      const left = x >= channels ? pixels[targetOffset + x - channels] : 0;
      const up = y > 0 ? pixels[targetOffset - stride + x] : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[targetOffset - stride + x - channels] : 0;
      let decoded;
      if (filter === 0) decoded = encoded;
      else if (filter === 1) decoded = encoded + left;
      else if (filter === 2) decoded = encoded + up;
      else if (filter === 3) decoded = encoded + Math.floor((left + up) / 2);
      else if (filter === 4) decoded = encoded + paethPredictor(left, up, upperLeft);
      else return null;
      pixels[targetOffset + x] = decoded & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function paethPredictor(left, up, upperLeft) {
  const prediction = left + up - upperLeft;
  const leftDistance = Math.abs(prediction - left);
  const upDistance = Math.abs(prediction - up);
  const upperLeftDistance = Math.abs(prediction - upperLeft);
  if (leftDistance <= upDistance && leftDistance <= upperLeftDistance) return left;
  if (upDistance <= upperLeftDistance) return up;
  return upperLeft;
}

function screenshotDeltaMetrics(before, after, args) {
  const width = before.width;
  const height = before.height;
  const step = Math.max(1, Math.floor(Math.min(width, height) / 320));
  // Android/iOS status and gesture bars are device state, not app effect.
  const top = Math.floor(height * 0.045);
  const bottom = Math.ceil(height * 0.94);
  const touchX = Number(args.tapX ?? args.x);
  const touchY = Number(args.tapY ?? args.y);
  const hasTouch = Number.isFinite(touchX) && Number.isFinite(touchY);
  // Exclude a generous material-ripple region around the dispatched touch.
  const touchRadius = Math.max(48, Math.min(width, height) * 0.13);
  let sampleCount = 0;
  let changedPixelCount = 0;
  let totalDelta = 0;
  for (let y = top; y < bottom; y += step) {
    for (let x = 0; x < width; x += step) {
      if (hasTouch && ((x - touchX) ** 2 + (y - touchY) ** 2) <= touchRadius ** 2) continue;
      const beforeRgb = rgbAt(before, x, y);
      const afterRgb = rgbAt(after, x, y);
      const red = Math.abs(beforeRgb[0] - afterRgb[0]);
      const green = Math.abs(beforeRgb[1] - afterRgb[1]);
      const blue = Math.abs(beforeRgb[2] - afterRgb[2]);
      const maximum = Math.max(red, green, blue);
      sampleCount += 1;
      totalDelta += (red + green + blue) / 3;
      if (maximum >= 24) changedPixelCount += 1;
    }
  }
  return {
    changedPixelRatio: sampleCount > 0 ? changedPixelCount / sampleCount : 0,
    meanPixelDelta: sampleCount > 0 ? totalDelta / sampleCount : 0,
    sampleCount,
    excludedSystemBars: true,
    excludedTouchRegion: hasTouch,
    touchRadiusPx: hasTouch ? Math.round(touchRadius) : null,
  };
}

function rgbAt(image, x, y) {
  const offset = (y * image.width + x) * image.channels;
  if (image.channels === 1 || image.channels === 2) {
    const gray = image.pixels[offset];
    return [gray, gray, gray];
  }
  return [image.pixels[offset], image.pixels[offset + 1], image.pixels[offset + 2]];
}

function semanticTreeGeneration(tree) {
  const rawXml = rawUiaXml(tree);
  if (rawXml !== null) {
    return `sha256:${crypto.createHash('sha256').update(rawXml).digest('hex').slice(0, 24)}`;
  }
  if (!tree || typeof tree !== 'object') return null;
  const elements = treeObservationInput(tree).elements.map((element) => ({
    key: element.key,
    label: element.label,
    role: element.role,
    enabled: element.enabled,
    actionable: element.actionable,
    bounds: element.bounds,
  }));
  const payload = JSON.stringify({
    activity: tree.activity || tree.foreground?.activity || null,
    packageName: tree.packageName || tree.foreground?.packageName || null,
    targetId: tree.targetId || tree.sessionId || null,
    elements,
  });
  return `sha256:${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24)}`;
}

function screenshotTargetMatchesTree(screenshot, tree) {
  if (!screenshot || !tree) return true;
  const screenshotForeground = screenshot.foreground || {};
  const rawXml = rawUiaXml(tree);
  if (rawXml !== null) {
    const packages = new Set(
      uiElementsFromUiaXml(rawXml, { maxNodes: 10_000 }).elements
        .map((element) => element.packageName)
        .filter(Boolean),
    );
    return !screenshotForeground.packageName
      || packages.size === 0
      || packages.has(screenshotForeground.packageName);
  }
  const treeForeground = tree.foreground || tree;
  for (const key of ['packageName', 'activity', 'component']) {
    const left = screenshotForeground[key];
    const right = treeForeground[key];
    if (left && right && String(left) !== String(right)) return false;
  }
  return true;
}

function evidenceResult(value, metadata) {
  const rawXml = rawUiaXml(value);
  if (rawXml !== null) {
    return {
      ok: true,
      value: rawXml,
      rawBytes: Buffer.byteLength(rawXml, 'utf8'),
      ...metadata,
    };
  }
  if (!value || typeof value !== 'object') return value;
  return { ...value, ...metadata };
}

async function captureFeedbackTree({ command, args, runner, preferredCommand = null }) {
  const primary = preferredCommand || treeCommandFor(command);
  const candidates = [primary];
  if (primary === 'tree') candidates.push('uia-tree');
  for (const candidate of candidates) {
    const result = await safeRun(runner, candidate, args);
    if (usableTree(result)) return { command: candidate, result };
  }
  return { command: primary, result: null };
}

function usableTree(tree) {
  if (typeof tree === 'string') return tree.trim().length > 0;
  if (!tree || typeof tree !== 'object' || tree.ok === false) return false;
  if (typeof tree.value === 'string') return tree.value.trim().length > 0;
  return true;
}

function rawUiaXml(tree) {
  const value = typeof tree === 'string'
    ? tree
    : (tree && typeof tree === 'object' && typeof tree.value === 'string' ? tree.value : null);
  if (value === null || !/^\s*<(?:\?xml\b[^>]*>\s*)?hierarchy\b/i.test(value)) return null;
  return value;
}

function treeObservationInput(tree) {
  const rawXml = rawUiaXml(tree);
  if (rawXml !== null) {
    const parsed = uiElementsFromUiaXml(rawXml, { maxNodes: 10_000 });
    return {
      elements: parsed.elements,
      nodeCount: parsed.totalNodeCount,
      omittedElementCount: parsed.omittedElementCount,
      foreground: null,
      title: null,
      surface: 'android_foreground',
    };
  }
  return {
    elements: uiElementsFromTree(tree),
    nodeCount: Number.isFinite(Number(tree?.nodeCount))
      ? Number(tree.nodeCount)
      : uiElementsFromTree(tree).length,
    omittedElementCount: 0,
    foreground: tree?.foreground || null,
    title: tree?.title,
    surface: tree?.activity || tree?.windowType || tree?.targetId,
  };
}

function transportArgs(args) {
  const result = { ...args };
  delete result.feedback;
  delete result.feedbackScreenshot;
  delete result.verification;
  delete result.observer;
  delete result.observerChannels;
  return result;
}

function feedbackScreenshotArgs(args) {
  const result = { ...args };
  // A mutation's explicit output path belongs to that mutation. Reusing it for
  // the before/after frame pair would overwrite the baseline in place.
  delete result.outFile;
  return result;
}

function isFullFeedback(value) {
  return String(value || '').toLowerCase() === 'full';
}

function isMutationCommand(command) {
  const normalized = String(command || '').toLowerCase();
  const readOnly = new Set([
    'status', 'tree', 'uia-tree', 'page-summary', 'screenshot', 'logs', 'network', 'state', 'events',
    'logcat', 'keyboard-state', 'wait-text', 'flutter-tree', 'flutter-nodes', 'h5-dom',
    'flutter-h5-dom', 'webview-pages', 'webview-network', 'webview-console',
    'ios-status', 'ios-tree', 'ios-logs', 'ios-network', 'ios-state', 'ios-events',
    'ios-h5-dom', 'ios-flutter-tree', 'ios-flutter-nodes', 'ios-screenshot',
    'ios-uia-tree', 'ios-wda-status', 'ios-devices', 'ios-doctor',
    'web-provider-status', 'web-connect-info', 'web-sessions', 'web-status', 'web-dom',
    'web-logs', 'web-network', 'web-state', 'web-events', 'web-wait',
  ]);
  return !readOnly.has(normalized);
}

function eventCommandFor(command) {
  const normalized = String(command || '');
  if (normalized.startsWith('ios-')) return 'ios-events';
  if (normalized.startsWith('web-')) return 'web-events';
  return 'events';
}

function treeCommandFor(command) {
  const normalized = String(command || '');
  if (normalized.startsWith('ios-')) return 'ios-tree';
  if (normalized.startsWith('web-')) return 'web-dom';
  return 'tree';
}

function screenshotCommandFor(command) {
  return String(command || '').startsWith('ios-') ? 'ios-screenshot' : 'screenshot';
}

async function safeRun(runner, command, args) {
  try {
    return await runner(command, args);
  } catch (_) {
    return null;
  }
}

function latestId(items) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((latest, item) => {
    const id = Number(item?.id);
    return Number.isFinite(id) ? Math.max(latest, id) : latest;
  }, 0);
}

function isUiEvent(item) {
  const category = String(item?.category || '').toLowerCase();
  const name = String(item?.name || '').toLowerCase();
  return category === 'ui' || category.startsWith('ui.') || name.startsWith('ui.');
}

function uiEventKind(item) {
  const name = String(item?.name || '').toLowerCase();
  const data = item?.data && typeof item.data === 'object' ? item.data : {};
  if (name === 'ui.stable' || name.endsWith('.stable')) return 'stable';
  if (data.semanticChanged === true) return 'semantic';
  if (data.semanticChanged === false && data.renderChanged === true) return 'render';
  if (data.renderOnly === true) return 'render';
  if (name.includes('animation') || name.includes('frame') || name.includes('render')) return 'render';
  if (
    name === 'ui.changed'
    && String(data.platform || '').toLowerCase() === 'flutter'
    && (Number(data.frameCount) > 0 || Number(data.batchFrames) > 0)
  ) {
    return 'render';
  }
  if (
    name === 'ui.changed'
    && data.activeAnimations === true
    && Number(data.changedComponentCount || 0) === 0
  ) {
    return 'render';
  }
  if (name === 'batch' || name === 'ui.batch') return uiBatchKind(data.events);
  if (name.includes('interaction') || name.endsWith('.click') || name.endsWith('.tap')) {
    return 'interaction';
  }
  return 'semantic';
}

function uiBatchKind(events) {
  if (!Array.isArray(events) || events.length === 0) return 'semantic';
  let interactionOnly = true;
  for (const event of events) {
    const type = String(event?.type || '').toLowerCase();
    if (!type.startsWith('interaction.')) interactionOnly = false;
  }
  return interactionOnly ? 'interaction' : 'semantic';
}

function uiEventHasInteraction(item) {
  const name = String(item?.name || '').toLowerCase();
  if (name.includes('interaction') || name.endsWith('.click') || name.endsWith('.tap')) return true;
  const events = item?.data?.events;
  return Array.isArray(events) && events.some((event) => (
    String(event?.type || '').toLowerCase().startsWith('interaction.')
  ));
}

function feedbackActionId(args = {}) {
  const value = args.runtimeActionId ?? args.actionId;
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function uiEventMatchesAction(item, expectedActionId) {
  const expected = String(expectedActionId || '').trim();
  if (!expected || !item || typeof item !== 'object') return false;
  const direct = [item.actionId, item.data?.actionId];
  if (direct.some((value) => String(value ?? '').trim() === expected)) return true;
  const events = item.data?.events;
  return Array.isArray(events) && events.some((event) => (
    String(event?.actionId ?? event?.data?.actionId ?? '').trim() === expected
  ));
}

function summarizeUiEvent(item) {
  return {
    id: item?.id,
    name: item?.name,
    category: item?.category,
    timestampMs: item?.timestampMs,
    data: boundedObject(item?.data),
  };
}

function summarizeTree(tree) {
  const rawXml = rawUiaXml(tree);
  if (rawXml !== null) {
    return {
      ok: true,
      source: 'uiautomator',
      rawBytes: Buffer.byteLength(rawXml, 'utf8'),
    };
  }
  return pick(tree, [
    'ok', 'error', 'activity', 'nodeCount', 'windowCount', 'targetId', 'sessionId',
    'updatedAtMs',
  ]);
}

function summarizeScreenshot(screenshot) {
  return pick(screenshot, [
    'ok', 'error', 'path', 'outFile', 'format', 'width', 'height', 'deviceId',
    'updatedAtMs', 'foreground', 'targetPackageName',
  ]);
}

function pick(value, keys) {
  if (!value || typeof value !== 'object') return { value: String(value) };
  const result = {};
  for (const key of keys) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  return result;
}

function boundedObject(value) {
  if (!value || typeof value !== 'object') return value ?? null;
  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, 20)) {
    if (typeof child === 'string') result[key] = child.slice(0, 300);
    else if (child === null || typeof child !== 'object') result[key] = child;
  }
  return result;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  eventCommandFor,
  isMutationCommand,
  runWithFeedbackProbe,
  uiEventKind,
};
