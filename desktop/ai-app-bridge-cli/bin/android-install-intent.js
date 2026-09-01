'use strict';

const { IntentRuntime } = require('./intent-runtime');
const { summarizeUiObservation } = require('./ui-observation-summary');

/**
 * Provider-neutral Android installation intent.
 *
 * ADB process ownership and UI collection are injected adapters. This module
 * owns the bounded observe/plan/act policy and the install-apk result,
 * so other OEM installers can be added without another polling command loop.
 */
async function executeAndroidInstallIntent({
  input = {},
  process,
  packageBefore,
  initialObservation = null,
  observe,
  perform,
  readPackageState,
  emit,
  requestDecision,
  checkpoint,
  safePoint,
  recordObservation,
  requireDecisionFacts = false,
  signal,
  now = Date.now,
  sleep,
} = {}) {
  validateDependencies({ process, observe, perform, readPackageState });
  const pollIntervalMs = boundedInteger(input.intervalMs ?? 700, 10, 30_000, 'invalid_installer_interval');
  const maxDurationMs = boundedInteger(input.installTimeoutMs ?? 180_000, 1, 30 * 60_000, 'invalid_install_timeout');
  const decisionTimeoutMs = boundedInteger(
    input.decisionTimeoutMs ?? 60_000,
    1,
    5 * 60_000,
    'invalid_installer_decision_timeout',
  );
  const decisionPolicy = normalizeDecisionPolicy(input.decisionPolicy);
  const runtime = new IntentRuntime({ now, ...(sleep ? { sleep } : {}) });
  const state = {
    installerActions: [],
    postInstallActions: [],
    installedAfter: null,
    lastPackageReadAtMs: null,
    lastUi: null,
    initialObservation,
    lightPollsBeforeUiProbe: 0,
    inactiveUiProbeDelayMs: null,
  };

  const inactiveUiProbeInitialMs = Math.max(pollIntervalMs, 2_000);
  const inactiveUiProbeMaxMs = Math.max(inactiveUiProbeInitialMs, 10_000);

  const adapter = {
    observe: async (context) => {
      const processState = process.snapshot();
      let installedAfter = state.installedAfter;
      if (processState.done) {
        installedAfter = await readPackageState();
        state.installedAfter = installedAfter;
        state.lastPackageReadAtMs = now();
      }
      context.memory.androidInstallProcess = summarizeProcess(processState);
      let ui;
      if (processState.done) {
        ui = {
          foreground: null,
          surface: { installer: false, market: false, finish: false, source: 'process_complete' },
          elements: [],
          candidates: [],
          observationMode: 'process-only',
        };
      } else {
        const observedAtMs = now();
        if (state.initialObservation !== null) {
          ui = state.initialObservation;
          state.initialObservation = null;
          // The preflight baseline is continuity evidence, not a post-dispatch
          // probe. Observe the real foreground on the next runtime cadence.
          state.lightPollsBeforeUiProbe = 0;
        } else if (state.lightPollsBeforeUiProbe > 0) {
          ui = runningProcessObservation({
            observedAtMs,
            lightPollsBeforeUiProbe: state.lightPollsBeforeUiProbe,
            pollIntervalMs,
          });
          state.lightPollsBeforeUiProbe -= 1;
        } else {
          ui = await observe(context);
          if (installerUiNeedsRapidPolling(ui)) {
            state.inactiveUiProbeDelayMs = null;
            state.lightPollsBeforeUiProbe = 0;
          } else {
            state.inactiveUiProbeDelayMs = state.inactiveUiProbeDelayMs === null
              ? inactiveUiProbeInitialMs
              : Math.min(inactiveUiProbeMaxMs, state.inactiveUiProbeDelayMs * 2);
            state.lightPollsBeforeUiProbe = Math.max(
              0,
              Math.ceil(state.inactiveUiProbeDelayMs / pollIntervalMs) - 1,
            );
          }
        }
      }
      state.lastUi = ui;
      const transition = ui?.transition || null;
      return {
        process: summarizeProcess(processState),
        installedAfter,
        ui,
        ...(transition ? { transition, coherent: false } : { coherent: true }),
      };
    },
    observationKey: (observation) => stableObservationKey(observation),
    observationFacts: (observation) => androidInstallObservationFacts(observation, now()),
    summarizeObservation: (observation, context) => summarizeObservation(observation, context),
    summarizeTransition: (transition) => summarizeUiTransition(transition),
    summarizeAction: (action) => summarizeAction(action),
    summarizeReceipt: (receipt) => summarizeReceipt(receipt),
    perform: async (action, context) => {
      const processWasDone = process.snapshot().done;
      const receipt = await perform(action, context);
      const entry = {
        ...summarizeReceipt(receipt),
        action: action.type || 'tap',
        candidate: summarizeCandidate(action.candidate),
      };
      if (processWasDone) state.postInstallActions.push(entry);
      else state.installerActions.push(entry);
      if (receipt?.ok !== false) context.memory.lastPerformedCandidateKey = action.candidate?.key || null;
      return receipt;
    },
    verify: async () => verifyInstall({ process, readPackageState, state }),
    close: async (_context, terminal) => {
      if (!process.snapshot().done && terminal.state !== 'completed') {
        process.cancel?.(terminal.reason || terminal.state);
      }
      await boundedProcessWait(process, 2_000);
      if (state.installedAfter === null) {
        state.installedAfter = await readPackageState();
        state.lastPackageReadAtMs = now();
      }
    },
  };

  const runtimeResult = await runtime.run({
    intent: {
      name: 'android.install_apk',
      version: '1',
      input: {
        packageName: input.packageName || null,
        installMode: input.installMode,
        installTransport: input.installTransport?.requested || 'auto',
      },
      pollIntervalMs,
      progressHeartbeatMs: boundedInteger(input.progressHeartbeatMs ?? 2_000, 100, 60_000, 'invalid_installer_heartbeat'),
      decisionTimeoutMs,
      ...(input.decisionHardTimeoutMs === undefined || input.decisionHardTimeoutMs === null
        ? {}
        : {
          decisionHardTimeoutMs: boundedInteger(
            input.decisionHardTimeoutMs,
            decisionTimeoutMs,
            24 * 60 * 60_000,
            'invalid_installer_decision_hard_timeout',
          ),
        }),
      limits: {
        maxDurationMs,
        maxActions: boundedInteger(input.maxInstallerActions ?? 20, 0, 100, 'invalid_installer_action_budget'),
        maxObservations: boundedInteger(
          input.maxInstallerObservations ?? Math.min(20_000, Math.ceil(maxDurationMs / pollIntervalMs) + 5),
          1,
          20_000,
          'invalid_installer_observation_budget',
        ),
        maxReplans: boundedInteger(input.maxInstallerReplans ?? 100, 0, 10_000, 'invalid_installer_replan_budget'),
      },
    },
    adapter,
    planner: ({ observation, context }) => planAndroidInstall({ observation, context, decisionPolicy }),
    emit,
    requestDecision,
    checkpoint,
    safePoint,
    recordObservation,
    requireDecisionFacts,
    signal,
  });

  const finalProcess = summarizeProcess(process.snapshot());
  const installedAfter = state.installedAfter || await readPackageState();
  const error = installError(runtimeResult, finalProcess, installedAfter);
  const installTransport = summarizeInstallTransport(input.installTransport, finalProcess);
  return {
    ok: runtimeResult.ok === true,
    action: 'install-apk',
    transport: 'adb',
    installTransport,
    apkPath: input.apkPath,
    packageName: input.packageName || null,
    installMode: input.installMode,
    installedBefore: packageBefore,
    installedAfter,
    process: {
      ...finalProcess,
      timedOut: runtimeResult.reason === 'intent_deadline_exceeded',
    },
    installerActions: state.installerActions,
    postInstallActions: state.postInstallActions,
    error,
    execution: runtimeResult,
  };
}

function androidInstallObservationFacts(observation, fallbackObservedAtMs) {
  const source = observation && typeof observation === 'object' ? observation : {};
  const ui = source.ui && typeof source.ui === 'object' ? source.ui : {};
  const observedAtMs = finiteTimestamp(
    source.observedAtMs
      ?? ui.observedAtMs
      ?? ui.treeCapturedAtMs
      ?? fallbackObservedAtMs,
  );
  const generation = source.generation ?? ui.generation ?? null;
  const processState = source.process && typeof source.process === 'object'
    ? summarizeProcess(source.process)
    : null;
  const installedAfter = source.installedAfter && typeof source.installedAfter === 'object'
    ? summarizeInstalledState(source.installedAfter)
    : null;
  const surface = ui.surface && typeof ui.surface === 'object'
    ? {
      installer: Boolean(ui.surface.installer),
      market: Boolean(ui.surface.market),
      finish: Boolean(ui.surface.finish),
      scanning: Boolean(ui.surface.scanning),
      source: ui.surface.source || null,
    }
    : null;
  const stateIdentity = [
    observedAtMs,
    generation || 'no-ui-generation',
    processState?.dispatch || 'unknown',
    processState?.done === true ? 'done' : 'running',
  ].join(':');
  const stateEvidence = {
    command: 'state',
    result: {
      ok: true,
      updatedAtMs: observedAtMs,
      items: [{
        id: `android-install-observation:${stateIdentity}`,
        timestampMs: observedAtMs,
        category: 'execution',
        name: 'android.install.observation',
        generation: generation === null ? null : String(generation),
        coherent: source.coherent !== false,
        observationMode: ui.observationMode || null,
        process: processState,
        installedAfter,
        surface,
      }],
    },
  };
  return {
    generation,
    observedAtMs,
    coherent: source.coherent !== false,
    evidence: [
      ...(Array.isArray(ui.evidence) ? ui.evidence : []),
      stateEvidence,
    ],
  };
}

function summarizeInstalledState(value) {
  return {
    known: value.known === true,
    installed: value.known === true ? value.installed === true : null,
    pathCount: Array.isArray(value.paths) ? value.paths.length : 0,
    ...(value.error ? { error: String(value.error).split('\n', 1)[0].slice(0, 500) } : {}),
  };
}

function finiteTimestamp(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : Date.now();
}

function planAndroidInstall({ observation, context, decisionPolicy = 'trusted-auto' } = {}) {
  const processState = observation?.process || {};
  const installedAfter = observation?.installedAfter;
  if (processState.done) {
    if (processState.dispatch === 'ambiguous') {
      return { kind: 'inconclusive', reason: 'adb_install_dispatch_ambiguous' };
    }
    if (processState.dispatch === 'cancelled') {
      return { kind: 'cancel', reason: 'install_cancelled' };
    }
    if (processState.error || processState.code !== 0 || !processState.adbSuccess) {
      return { kind: 'fail', reason: 'adb_install_failed', error: processState.error || processState.stderr || null };
    }
    if (installedAfter?.known && installedAfter.installed !== true) {
      return { kind: 'fail', reason: 'package_not_verified' };
    }
    return { kind: 'complete', reason: 'install_verified' };
  }

  const ui = observation?.ui || {};
  if (ui.observationMode === 'process-poll') {
    return {
      kind: 'wait',
      // Keep the semantic plan stable with a real non-installer UI probe so
      // lightweight polls do not consume the replan budget on long installs.
      plan: 'await_installer',
      reason: 'adb_install_in_progress',
      waitMs: ui.retryAfterMs,
    };
  }
  if (ui.operationCorrelation?.status === 'unrelated') {
    return {
      kind: 'wait',
      plan: 'await_correlated_installer',
      reason: 'installer_not_correlated_to_operation',
      waitMs: ui.retryAfterMs,
    };
  }
  if (ui.transition?.reason === 'capture_generation_changed' || ui.observationMode === 'transient-ui-changed') {
    return {
      kind: 'wait',
      plan: 'await_stable_installer_surface',
      reason: 'installer_ui_changed_during_observation',
      waitMs: ui.retryAfterMs,
    };
  }
  if (ui.probeError) {
    return { kind: 'wait', plan: 'retry_observation', reason: 'installer_probe_failed', waitMs: ui.retryAfterMs };
  }
  const surface = ui.surface || {};
  if (surface.market) {
    context.memory.marketObservations = Number(context.memory.marketObservations || 0) + 1;
    if (context.memory.marketObservations >= 3) {
      return { kind: 'inconclusive', reason: 'unexpected_market_surface' };
    }
    return { kind: 'wait', plan: 'ignore_market', reason: 'unexpected_market_surface', waitMs: ui.retryAfterMs };
  }
  context.memory.marketObservations = 0;
  if (!surface.installer) {
    return { kind: 'wait', plan: 'await_installer', reason: 'installer_surface_not_visible', waitMs: ui.retryAfterMs };
  }
  if (surface.finish) {
    return { kind: 'wait', plan: 'await_adb_completion', reason: 'installer_finish_surface', waitMs: ui.retryAfterMs };
  }

  const candidates = Array.isArray(ui.candidates) ? ui.candidates.filter((candidate) => candidate?.actionable !== false) : [];
  const lastPerformedCandidateKey = context.memory.lastPerformedCandidateKey || null;
  const unseen = candidates.filter((candidate) => candidate.key !== lastPerformedCandidateKey);
  // Managed execution never repeats a tap on its own, so keeping an
  // acknowledged-but-still-visible control in the next decision is safe and
  // gives the Agent an explicit retry/wait choice. Autonomous execution keeps
  // the prior suppression to prevent an uncontrolled tap loop.
  const decisionCandidates = decisionPolicy === 'agent' ? candidates : unseen;
  const knownConfirms = decisionCandidates.filter((candidate) => candidate.intent === 'confirm');
  if (surface.scanning && knownConfirms.length === 0) {
    return {
      kind: 'wait',
      plan: 'await_security_scan',
      reason: 'security_scan_in_progress',
      waitMs: ui.retryAfterMs,
    };
  }
  if (decisionCandidates.length === 0) {
    return {
      kind: 'wait',
      plan: surface.scanning ? 'await_security_scan' : 'await_installer_action',
      reason: surface.scanning ? 'security_scan_in_progress' : 'installer_button_not_ready',
      waitMs: ui.retryAfterMs,
    };
  }

  const confirms = unseen.filter((candidate) => (
    candidate.intent === 'confirm'
    && (candidate.semanticConfidence === 'high' || candidate.semanticConfidence === undefined)
  ));
  const trusted = surface.source === 'installer_package';
  if (decisionPolicy === 'trusted-auto' && trusted && confirms.length === 1) {
    return {
      kind: 'action',
      plan: 'trusted_installer_confirmation',
      action: candidateAction(confirms[0]),
    };
  }

  const includesPreviouslyAttempted = decisionCandidates.some(
    (candidate) => candidate.key === lastPerformedCandidateKey,
  );

  return {
    kind: 'decision',
    plan: includesPreviouslyAttempted ? 'installer_redecision' : 'installer_decision',
    reason: includesPreviouslyAttempted
      ? 'installer_action_reassessment_required'
      : (trusted ? 'installer_confirmation_required' : 'untrusted_installer_surface'),
    evidence: {
      foreground: summarizeForeground(ui.foreground),
      surface,
      page: summarizeInstallerPage(ui, context.facts),
      candidates: decisionCandidates.map((candidate) => ({
        ...summarizeCandidate(candidate),
        previouslyAttempted: candidate.key === lastPerformedCandidateKey,
      })),
      ...(includesPreviouslyAttempted ? {
        previousAction: {
          action: summarizeAction(context.lastAction),
          receipt: summarizeReceipt(context.lastReceipt),
        },
      } : {}),
      screenshot: summarizeScreenshotEvidence(ui.screenshot),
      tree: summarizeTreeEvidence(ui.tree),
      treePath: ui.treePath || null,
    },
    choices: [
      ...decisionCandidates.map((candidate) => ({
        id: candidate.id || candidate.key,
        label: candidate.label || candidate.text || candidate.intent,
        description: installerChoiceDescription(candidate, {
          previouslyAttempted: candidate.key === lastPerformedCandidateKey,
        }),
        action: candidateAction(candidate),
      })),
      { id: 'wait', label: 'Wait', description: 'Observe the installer again without tapping.', kind: 'wait', waitMs: ui.retryAfterMs },
    ],
  };
}

function runningProcessObservation({ observedAtMs, lightPollsBeforeUiProbe, pollIntervalMs }) {
  return {
    foreground: null,
    surface: { installer: false, market: false, finish: false, source: 'process_snapshot' },
    elements: [],
    candidates: [],
    observationMode: 'process-poll',
    observedAtMs,
    uiProbeAfterPolls: lightPollsBeforeUiProbe,
    // Keep every lightweight iteration on the original cadence. Shortening a
    // wait to hit the exact UI probe deadline would add iterations and can
    // exhaust maxObservations before maxDurationMs on very long installs.
    retryAfterMs: pollIntervalMs,
  };
}

function installerUiNeedsRapidPolling(ui) {
  if (!ui || typeof ui !== 'object') return false;
  const surface = ui.surface || {};
  return Boolean(
    surface.installer
    || surface.market
    || surface.finish
    || surface.scanning
    || ui.transition
    || (Array.isArray(ui.candidates) && ui.candidates.length > 0),
  );
}

async function verifyInstall({ process, readPackageState, state }) {
  const processState = process.snapshot();
  if (!processState.done) return { ok: false, reason: 'adb_install_still_running' };
  if (processState.error || processState.code !== 0 || !adbSucceeded(processState)) {
    return { ok: false, inconclusive: false, reason: 'adb_install_failed' };
  }
  const installedAfter = state.installedAfter || await readPackageState();
  state.installedAfter = installedAfter;
  if (installedAfter?.known && installedAfter.installed !== true) {
    return { ok: false, inconclusive: false, reason: 'package_not_verified' };
  }
  return {
    ok: true,
    packageVerified: installedAfter?.known ? installedAfter.installed === true : null,
    packageState: installedAfter,
  };
}

function candidateAction(candidate) {
  return {
    type: 'tap-installer-candidate',
    candidate: {
      id: candidate.id,
      key: candidate.key,
      intent: candidate.intent,
      semanticHint: candidate.semanticHint,
      semanticConfidence: candidate.semanticConfidence,
      label: candidate.label || candidate.text,
      role: candidate.role,
      resourceId: candidate.resourceId,
      bounds: candidate.bounds,
      x: candidate.x,
      y: candidate.y,
      matched: candidate.matched,
    },
  };
}

function summarizeObservation(observation, context = {}) {
  return {
    process: observation?.process,
    installedAfter: observation?.installedAfter,
    coherent: observation?.coherent,
    ui: {
      foreground: summarizeForeground(observation?.ui?.foreground),
      surface: observation?.ui?.surface,
      page: summarizeInstallerPage(observation?.ui, context.facts),
      candidates: (observation?.ui?.candidates || []).map(summarizeCandidate),
      screenshot: summarizeScreenshotEvidence(observation?.ui?.screenshot),
      tree: summarizeTreeEvidence(observation?.ui?.tree),
      treePath: observation?.ui?.treePath || null,
      probeError: observation?.ui?.probeError || null,
      observationMode: observation?.ui?.observationMode || null,
      operationCorrelation: observation?.ui?.operationCorrelation || null,
      transientUiChanged: observation?.ui?.transientUiChanged || null,
      transition: summarizeUiTransition(observation?.ui?.transition),
    },
  };
}

function summarizeInstallerPage(ui = {}, facts = null) {
  return summarizeUiObservation({
    generation: ui.generation ?? facts?.generation ?? null,
    observedAtMs: ui.observedAtMs ?? facts?.timestampMs ?? null,
    foreground: summarizeForeground(ui.foreground),
    page: {
      surface: installerSurfaceName(ui.surface),
      state: ui.surface?.scanning ? 'scanning' : (ui.surface?.finish ? 'finished' : 'ready'),
      nodeCount: Array.isArray(ui.tree?.nodes) ? ui.tree.nodes.length : null,
    },
    elements: ui.elements || [],
    changes: ui.transition ? {
      cause: ui.transition.trigger || ui.transition.cause,
      reason: ui.transition.reason,
      coherent: false,
      fromGeneration: ui.transition.from?.pageSignature,
      toGeneration: ui.transition.to?.pageSignature,
    } : { coherent: true },
    evidence: {
      tree: facts?.references?.tree || null,
      screenshot: facts?.references?.screenshot || null,
      cursor: facts?.queries?.timeline?.throughCursor || null,
      query: facts?.queries || null,
    },
  });
}

function installerSurfaceName(surface = {}) {
  if (surface.market) return 'market';
  if (!surface.installer) return 'outside_installer';
  if (surface.finish) return 'installer_finish';
  if (surface.scanning) return 'installer_scanning';
  return 'installer';
}

function summarizeForeground(foreground) {
  if (!foreground || typeof foreground !== 'object') return foreground || null;
  return {
    ok: foreground.ok !== false,
    source: foreground.source || null,
    packageName: foreground.packageName || null,
    activity: foreground.activity || null,
    component: foreground.component || null,
    ...(foreground.ok === false ? { error: foreground.error || foreground.message || null } : {}),
  };
}

function summarizeScreenshotEvidence(screenshot) {
  if (!screenshot) return null;
  if (typeof screenshot === 'string') return screenshot.slice(0, 2_000);
  if (typeof screenshot !== 'object') return null;
  return {
    path: screenshot.path || screenshot.file || null,
    width: Number.isFinite(Number(screenshot.width)) ? Number(screenshot.width) : null,
    height: Number.isFinite(Number(screenshot.height)) ? Number(screenshot.height) : null,
    capturedAtMs: Number.isFinite(Number(screenshot.capturedAtMs)) ? Number(screenshot.capturedAtMs) : null,
    foreground: summarizeForeground(screenshot.foreground),
    ...(screenshot.error ? { error: String(screenshot.error).slice(0, 500) } : {}),
  };
}

function summarizeTreeEvidence(tree) {
  if (!tree) return null;
  if (typeof tree !== 'object') return { error: String(tree).slice(0, 500) };
  const nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
  const visibleText = [];
  const seen = new Set();
  for (const node of nodes) {
    for (const value of [node?.text, node?.contentDescription]) {
      const text = String(value || '').trim().replace(/\s+/g, ' ').slice(0, 160);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      visibleText.push(text);
      if (visibleText.length >= 24) break;
    }
    if (visibleText.length >= 24) break;
  }
  return {
    ok: tree.ok !== false,
    source: tree.source || null,
    compact: Boolean(tree.compact),
    rawBytes: Number.isFinite(Number(tree.rawBytes)) ? Number(tree.rawBytes) : null,
    nodeCount: nodes.length,
    visibleText,
    viewport: tree.viewport || null,
    truncated: Boolean(tree.truncated || nodes.length >= Number(tree.options?.maxNodes || Infinity)),
    ...(tree.error ? { error: String(tree.error).slice(0, 500) } : {}),
  };
}

function summarizeUiTransition(transition) {
  if (!transition || typeof transition !== 'object') return transition || null;
  const evidence = transition.evidence && typeof transition.evidence === 'object'
    ? {
      tree: summarizeTreeEvidence(transition.evidence.tree),
      nextTree: summarizeTreeEvidence(transition.evidence.nextTree),
      screenshot: summarizeScreenshotEvidence(transition.evidence.screenshot),
    }
    : null;
  return {
    trigger: transition.trigger || transition.cause || 'unknown',
    reason: transition.reason || null,
    from: transition.from || null,
    to: transition.to || null,
    ...(evidence ? { evidence } : {}),
  };
}

function summarizeCandidate(candidate) {
  if (!candidate) return null;
  return {
    id: candidate.id || candidate.key,
    key: candidate.key,
    intent: candidate.intent,
    semanticHint: candidate.semanticHint || null,
    semanticConfidence: candidate.semanticConfidence || null,
    label: candidate.label || candidate.text || candidate.matched?.text || candidate.matched?.contentDescription,
    role: candidate.role || null,
    resourceId: candidate.resourceId || candidate.matched?.resourceId || null,
    bounds: candidate.bounds || null,
    x: candidate.x,
    y: candidate.y,
    matched: candidate.matched,
  };
}

function summarizeElement(element) {
  if (!element) return null;
  return {
    id: element.id || element.key,
    key: element.key,
    label: element.label || element.text || element.contentDescription || element.resourceId,
    role: element.role || null,
    text: element.text || null,
    contentDescription: element.contentDescription || null,
    resourceId: element.resourceId || null,
    enabled: element.enabled !== false,
    clickable: Boolean(element.clickable),
    focusable: Boolean(element.focusable),
    scrollable: Boolean(element.scrollable),
    actionable: Boolean(element.actionable),
    bounds: element.bounds || null,
  };
}

function installerChoiceDescription(candidate, { previouslyAttempted = false } = {}) {
  const priorAttempt = previouslyAttempted
    ? 'A tap of this control was previously acknowledged, but the control remains visible; choose it again only for an explicit retry. '
    : '';
  if (candidate?.intent === 'confirm') return `${priorAttempt}Continue the requested APK installation.`;
  if (candidate?.intent === 'cancel') return `${priorAttempt}Cancel the requested APK installation.`;
  const role = candidate?.role || 'control';
  const resource = candidate?.resourceId ? ` (${candidate.resourceId})` : '';
  return `${priorAttempt}Use the visible ${role}${resource}; no install meaning is assumed.`;
}

function summarizeAction(action) {
  return { type: action?.type, candidate: summarizeCandidate(action?.candidate) };
}

function summarizeReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return { ok: false, error: String(receipt) };
  return {
    ok: receipt.ok !== false,
    source: receipt.source,
    x: receipt.x,
    y: receipt.y,
    matched: receipt.matched,
    error: receipt.error,
    reason: receipt.reason,
  };
}

function summarizeProcess(snapshot = {}) {
  const stdout = String(snapshot.stdout || '');
  const stderr = String(snapshot.stderr || '');
  const done = Boolean(snapshot.done);
  const code = snapshot.code ?? null;
  const adbSuccess = done && code === 0 && /Success/i.test(`${stdout}\n${stderr}`);
  const packageManagerRejected = done && code !== 0 && /\bFailure\s*\[[^\]\r\n]+\]/i.test(`${stdout}\n${stderr}`);
  return {
    done,
    code,
    signal: snapshot.signal ?? null,
    error: snapshot.error || null,
    stdout: stdout.slice(0, 20_000),
    stderr: stderr.slice(0, 20_000),
    adbSuccess,
    dispatch: installDispatch(snapshot, { done, adbSuccess, packageManagerRejected }),
  };
}

function installDispatch(snapshot, { done, adbSuccess, packageManagerRejected }) {
  const explicit = String(snapshot.dispatch || '').trim().toLowerCase();
  if (['starting', 'in_progress', 'not_dispatched', 'ambiguous', 'confirmed', 'cancelled', 'rejected'].includes(explicit)) {
    return explicit;
  }
  if (!done) return 'in_progress';
  if (adbSuccess) return 'confirmed';
  if (packageManagerRejected) return 'rejected';
  if (
    snapshot.signal
    || snapshot.cancelReason
    || /cancel/i.test(String(snapshot.error || ''))
  ) return 'cancelled';
  if (snapshot.started === false) return 'not_dispatched';
  return 'ambiguous';
}

function summarizeInstallTransport(value, processState) {
  const requested = ['auto', 'streaming', 'no-streaming'].includes(value?.requested)
    ? value.requested
    : 'auto';
  const defaultSelection = requested === 'auto' ? 'adb-negotiated' : requested;
  return {
    requested,
    selection: value?.selection || defaultSelection,
    observed: observedAdbInstallMode(processState),
    flag: value?.flag || null,
    apkBytes: Number.isSafeInteger(value?.apkBytes) ? value.apkBytes : null,
    attempts: 1,
    dispatch: processState.dispatch,
    automaticRetry: false,
    retryDisposition: installRetryDisposition(processState.dispatch),
  };
}

function observedAdbInstallMode(processState) {
  const output = `${processState.stdout || ''}\n${processState.stderr || ''}`;
  if (/Performing\s+Streamed\s+Install/i.test(output)) return 'streaming';
  if (/Performing\s+Incremental\s+Install/i.test(output)) return 'incremental';
  if (/Performing\s+(?:Push|Non[- ]?Streamed)\s+Install/i.test(output)) return 'push';
  return 'not-reported';
}

function installRetryDisposition(dispatch) {
  if (dispatch === 'ambiguous') return 'verify-before-retry';
  if (dispatch === 'not_dispatched') return 'safe-to-retry';
  if (dispatch === 'in_progress' || dispatch === 'starting') return 'await-result';
  if (dispatch === 'confirmed') return 'not-needed';
  if (dispatch === 'cancelled') return 'cancelled';
  if (dispatch === 'rejected') return 'fix-before-retry';
  return 'verify-before-retry';
}

function stableObservationKey(observation) {
  const ui = observation?.ui || {};
  return JSON.stringify({
    process: observation?.process,
    installedAfter: observation?.installedAfter,
    foreground: summarizeForeground(ui.foreground),
    surface: ui.surface,
    elements: (ui.elements || []).map((element) => element.key),
    candidates: (ui.candidates || []).map((candidate) => candidate.key),
    probeError: ui.probeError || null,
    observationMode: ui.observationMode || null,
    operationCorrelation: ui.operationCorrelation || null,
    transition: summarizeUiTransition(ui.transition),
  });
}

function installError(runtimeResult, processState, installedAfter) {
  if (runtimeResult.ok) return null;
  if (runtimeResult.reason === 'intent_deadline_exceeded') return 'install_timeout';
  if (runtimeResult.reason === 'adb_install_dispatch_ambiguous' || processState.dispatch === 'ambiguous') {
    return 'adb_install_ambiguous';
  }
  if (runtimeResult.reason === 'package_not_verified' || (processState.adbSuccess && installedAfter?.known && !installedAfter.installed)) {
    return 'package_not_verified';
  }
  if (runtimeResult.status === 'cancelled') return 'install_cancelled';
  if (runtimeResult.reason === 'agent_decision_hard_timeout') return 'installer_decision_timeout';
  if (runtimeResult.reason === 'installer_confirmation_required' || runtimeResult.reason === 'untrusted_installer_surface') {
    return 'installer_decision_required';
  }
  if (!processState.adbSuccess) return 'adb_install_failed';
  return runtimeResult.reason || 'install_inconclusive';
}

function adbSucceeded(snapshot) {
  return snapshot.done === true
    && snapshot.code === 0
    && /Success/i.test(`${snapshot.stdout || ''}\n${snapshot.stderr || ''}`);
}

async function boundedProcessWait(process, timeoutMs) {
  if (typeof process.wait !== 'function' || process.snapshot().done) return;
  let timer;
  await Promise.race([
    Promise.resolve().then(() => process.wait()),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

function normalizeDecisionPolicy(value) {
  const normalized = String(value || 'trusted-auto').trim().toLowerCase();
  if (normalized === 'trusted-auto' || normalized === 'agent') return normalized;
  throw new TypeError('decisionPolicy must be trusted-auto or agent');
}

function boundedInteger(value, min, max, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    const error = new TypeError(code);
    error.code = code;
    throw error;
  }
  return number;
}

function validateDependencies({ process, observe, perform, readPackageState }) {
  if (!process || typeof process.snapshot !== 'function') throw new TypeError('process.snapshot is required');
  if (typeof observe !== 'function') throw new TypeError('observe is required');
  if (typeof perform !== 'function') throw new TypeError('perform is required');
  if (typeof readPackageState !== 'function') throw new TypeError('readPackageState is required');
}

module.exports = {
  executeAndroidInstallIntent,
  planAndroidInstall,
  summarizeCandidate,
};
