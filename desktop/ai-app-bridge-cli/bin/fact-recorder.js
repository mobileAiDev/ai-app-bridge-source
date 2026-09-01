'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { targetFor } = require('./execution-core');

const UI_EVIDENCE_COMMANDS = new Set([
  'tree',
  'uia-tree',
  'page-summary',
  'flutter-tree',
  'flutter-nodes',
  'screenshot',
  'h5-dom',
  'web-dom',
  'ios-tree',
  'ios-uia-tree',
  'ios-screenshot',
  'ios-h5-dom',
  'ios-flutter-tree',
  'ios-flutter-nodes',
]);
const COMPLETE_UI_EVIDENCE_COMMANDS = new Set([
  'tree',
  'uia-tree',
  'flutter-tree',
  'flutter-nodes',
  'h5-dom',
  'web-dom',
  'ios-tree',
  'ios-uia-tree',
  'ios-h5-dom',
  'ios-flutter-tree',
  'ios-flutter-nodes',
]);

const REDACTED = '[REDACTED]';
const PRIVACY_PROJECTION_MAX_DEPTH = 32;
const PRIVACY_PROJECTION_MAX_NODES = 10_000;
const PRIVACY_PROJECTION_MAX_ARRAY_ITEMS = 2_000;
const PRIVACY_PROJECTION_MAX_OBJECT_KEYS = 500;
const MAX_SCREENSHOT_FACT_BYTES = 64 * 1024 * 1024;
const SECURE_TEXT_KEYS = new Set([
  'text',
  'value',
  'label',
  'accessibilityvalue',
  'accessibilitylabel',
  'contentdescription',
  'arialabel',
  'innertext',
  'bodytext',
  'rawtext',
  'rawvalue',
  'selectedtext',
  'editabletext',
  'semanticslabel',
  'semanticsvalue',
  'hint',
  'tooltip',
  'placeholder',
]);
const SECURE_FLAG_KEYS = new Set([
  'secure',
  'sensitive',
  'obscured',
  'ispassword',
  'password',
  'issecure',
  'issecuretextentry',
  'securetextentry',
  'isobscured',
]);

class FactRecorder {
  constructor({ store, now = Date.now, hostEpoch, actionCompletionGraceMs = 250 } = {}) {
    if (!store || typeof store.record !== 'function' || typeof store.read !== 'function') {
      throw new TypeError('FactStore with record/read is required');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    if (!Number.isFinite(actionCompletionGraceMs) || actionCompletionGraceMs < 0) {
      throw new TypeError('actionCompletionGraceMs must be a non-negative number');
    }
    this.store = store;
    this.now = now;
    this.actionCompletionGraceMs = actionCompletionGraceMs;
    this.hostEpoch = hostEpoch || `host-${process.pid}-${now()}`;
    this.runtimeEpochs = new Map();
    this.actionSequence = 0;
    this.seenEvidence = new Set();
    this.seenEvidenceOrder = [];
    this.maxSeenEvidence = 20_000;
    this.observationRanges = new Map();
    this.observationCursors = new Map();
    this.observationReferences = new Map();
    this.observationReferenceOrder = [];
    this.maxObservationReferences = 10_000;
  }

  recordExecution({ command, args = {}, result, error, feedback, actionId } = {}) {
    const target = targetFor(command, args);
    const resolvedActionId = actionId || args.requestId || this.nextActionId();
    const runtimeEpoch = this.observeRuntimeEpoch(target.key, result, args.runtimeEpoch);
    const observedAtMs = feedback?.timings?.completedAtMs || this.now();
    const appendResult = this.store.record({
      partition: 'action',
      targetKey: target.key,
      app: appIdentity(target, result),
      runtimeEpoch,
      actionId: resolvedActionId,
      dedupeKey: executionDedupeKey({
        targetKey: target.key,
        rootOperationId: resolvedActionId,
        stepActionId: args.stepActionId,
        requestId: args.requestId,
      }),
      timestamps: {
        occurredAtMs: feedback?.timings?.requestedAtMs || observedAtMs,
        observedAtMs,
      },
      payload: {
        kind: 'execution',
        command,
        status: feedback?.status || executionStatus(result, error),
        args: summarizeArgs(args),
        result: summarizeResult(result),
        ...(error ? { error: String(error.message || error).slice(0, 1_000) } : {}),
      },
    }).receipt;
    const reference = factReference({
      globalSeq: appendResult.globalSeq,
      partition: storedFactField(appendResult, 'partition', 'action'),
      stream: 'execution',
      targetKey: storedFactField(appendResult, 'targetKey', target.key),
      runtimeEpoch: storedFactField(appendResult, 'runtimeEpoch', runtimeEpoch),
      actionId: storedFactField(appendResult, 'actionId', String(resolvedActionId)),
      stored: appendResult.stored,
      deduplicated: appendResult.deduplicated,
    });
    return {
      ...appendResult,
      ...reference,
      targetKey: target.key,
    };
  }

  /**
   * Persist a sparse lifecycle event for a long-running Intent or Script.
   *
   * The root execution id is deliberately stored in FactStore's indexed
   * `actionId` column. Step ids remain payload metadata, so callers can read a
   * complete execution timeline without changing any storage adapter or mmap
   * index format. Event contents cross the same bounded/redacted projection as
   * execution arguments before reaching the durable store.
   */
  recordProgress({
    command,
    args = {},
    event = {},
    actionId,
    rootActionId,
    stepActionId,
    planRevision,
    runtimeEpoch,
    result,
  } = {}) {
    if (!event || typeof event !== 'object' || Array.isArray(event) || Buffer.isBuffer(event)) {
      throw new TypeError('event must be an object');
    }
    const resolvedCommand = requiredProgressString(command || event.command, 'command');
    const resolvedRootActionId = progressRootActionId({
      actionId,
      rootActionId,
      args,
      event,
    });
    const resolvedStepActionId = optionalProgressString(
      stepActionId ?? event.stepActionId,
      'stepActionId',
    );
    const resolvedPlanRevision = optionalProgressInteger(
      planRevision ?? event.planRevision,
      'planRevision',
    );
    const target = targetFor(resolvedCommand, args);
    const resolvedRuntimeEpoch = this.observeRuntimeEpoch(
      target.key,
      result,
      runtimeEpoch || args.runtimeEpoch,
    );
    const observedAtMs = this.now();
    const occurredAtMs = optionalTimestamp(event.timestampMs) ?? observedAtMs;
    const sequence = optionalProgressInteger(event.sequence, 'event.sequence');
    const normalizedEvent = summarizeArgs({
      ...event,
      type: String(event.type || 'execution.progress'),
    });
    const appended = this.store.record({
      partition: 'action',
      targetKey: target.key,
      app: appIdentity(target, result),
      runtimeEpoch: resolvedRuntimeEpoch,
      actionId: resolvedRootActionId,
      ...(sequence === null ? {} : {
        dedupeKey: JSON.stringify([
          'execution-progress',
          target.key,
          resolvedRuntimeEpoch,
          resolvedRootActionId,
          sequence,
        ]),
      }),
      timestamps: { occurredAtMs, observedAtMs },
      payload: {
        kind: 'execution-progress',
        command: resolvedCommand,
        rootActionId: resolvedRootActionId,
        ...(resolvedStepActionId === null ? {} : { stepActionId: resolvedStepActionId }),
        ...(resolvedPlanRevision === null ? {} : { planRevision: resolvedPlanRevision }),
        event: normalizedEvent,
      },
    }).receipt;
    return {
      ...appended,
      partition: 'action',
      targetKey: target.key,
      runtimeEpoch: resolvedRuntimeEpoch,
      actionId: resolvedRootActionId,
      rootActionId: resolvedRootActionId,
      ...(resolvedStepActionId === null ? {} : { stepActionId: resolvedStepActionId }),
      ...(resolvedPlanRevision === null ? {} : { planRevision: resolvedPlanRevision }),
    };
  }

  recordEvidence(command, args = {}, result, context = {}) {
    if (!result || typeof result !== 'object' || Buffer.isBuffer(result)) return [];
    const target = targetFor(command, args);
    const runtimeEpoch = this.observeRuntimeEpoch(
      target.key,
      result,
      context.runtimeEpoch || args.runtimeEpoch,
    );
    const descriptors = evidenceDescriptors(command, result);
    const references = [];
    for (const descriptor of descriptors) {
      const record = descriptor.record;
      let persistedRecord = record;
      if (String(descriptor.stream || '').includes('screenshot')) {
        persistedRecord = durableScreenshotRecord(persistedRecord);
      }
      if (shouldProjectPrivateUiEvidence(command, descriptor)) {
        persistedRecord = COMPLETE_UI_EVIDENCE_COMMANDS.has(String(command || '').toLowerCase())
          ? privacyProjectCompleteUiEvidence(record)
          : privacyProjectUiEvidence(persistedRecord);
      } else if (descriptor.stream === 'network') {
        // A direct `network` command may return bodies to its caller, but facts
        // are a long-lived observation database. Never let a raw body cross the
        // persistence seam, regardless of whether the record came from the
        // background collector, a batch postcondition, or an explicit query.
        persistedRecord = omitPersistedNetworkBodies(record);
      }
      const evidenceKey = record?.id === undefined || record?.id === null
        ? null
        : JSON.stringify([target.key, runtimeEpoch, descriptor.stream, String(record.id)]);
      if (evidenceKey && this.seenEvidence.has(evidenceKey)) continue;
      const evidenceTimestampMs = optionalTimestamp(
        record?.timestampMs ?? record?.updatedAtMs ?? result.updatedAtMs,
      );
      const observedAtMs = evidenceTimestampMs ?? this.now();
      const resolvedActionId = actionIdForEvidence({
        context,
        fallbackActionId: args.requestId,
        runtimeActionId: record?.actionId,
        evidenceTimestampMs,
        completionGraceMs: this.actionCompletionGraceMs,
      });
      const appended = this.store.record({
        partition: descriptor.partition,
        targetKey: target.key,
        app: appIdentity(target, result),
        runtimeEpoch,
        actionId: resolvedActionId,
        ...(evidenceKey ? { dedupeKey: evidenceKey } : {}),
        timestamps: {
          occurredAtMs: observedAtMs,
          observedAtMs,
        },
        payload: {
          kind: 'evidence',
          stream: descriptor.stream,
          record: persistedRecord,
        },
      }).receipt;
      references.push(factReference({
        partition: storedFactField(appended, 'partition', descriptor.partition),
        globalSeq: appended.globalSeq,
        stream: descriptor.stream,
        targetKey: storedFactField(appended, 'targetKey', target.key),
        runtimeEpoch: storedFactField(appended, 'runtimeEpoch', runtimeEpoch),
        actionId: storedFactField(appended, 'actionId', resolvedActionId),
        stored: appended.stored,
        ...(appended.deduplicated ? { deduplicated: true } : {}),
      }));
      if (evidenceKey) this.rememberEvidence(evidenceKey);
    }
    return references;
  }

  recordDeviceLog(args = {}, batch = {}, context = {}) {
    const command = 'logcat';
    const target = targetFor(command, args);
    const runtimeEpoch = this.observeRuntimeEpoch(
      target.key,
      null,
      context.runtimeEpoch || args.runtimeEpoch,
    );
    const evidenceTimestampMs = optionalTimestamp(batch.observedAtMs);
    const observedAtMs = evidenceTimestampMs ?? this.now();
    const appended = this.store.record({
      partition: 'device-log',
      targetKey: target.key,
      app: appIdentity(target, null),
      runtimeEpoch,
      actionId: actionIdForEvidence({
        context,
        evidenceTimestampMs,
        completionGraceMs: this.actionCompletionGraceMs,
      }),
      timestamps: { occurredAtMs: observedAtMs, observedAtMs },
      payload: {
        kind: 'evidence',
        stream: 'logcat',
        record: {
          lines: Array.isArray(batch.lines) ? batch.lines : [],
          count: Number(batch.count || batch.lines?.length || 0),
          dropped: Number(batch.dropped || 0),
          buffers: Array.isArray(batch.buffers) ? batch.buffers : [],
        },
      },
    }).receipt;
    return { ...appended, partition: 'device-log', targetKey: target.key };
  }

  /**
   * Persist the complete evidence for one coherent UI generation and return
   * the bounded query context embedded into live decision requests.
   */
  recordObservation({
    command,
    args = {},
    operationId,
    generation,
    observedAtMs,
    coherent,
    decisionReady: requestedDecisionReady,
    decisionBlockReason: requestedDecisionBlockReason,
    evidence = [],
  } = {}) {
    const resolvedOperationId = requiredProgressString(operationId, 'operationId');
    const resolvedCommand = requiredProgressString(command, 'command');
    const timestampMs = optionalTimestamp(observedAtMs) ?? this.now();
    const target = targetFor(resolvedCommand, args);
    const rangeKey = `${target.key}\u0000${resolvedOperationId}`;
    const evidenceList = Array.isArray(evidence) ? evidence : [];
    const observationCoherence = assessObservationCoherence({
      generation,
      coherent,
      evidence: evidenceList,
    });
    const referenceKey = `${rangeKey}\u0000${String(generation ?? '')}\u0000${observationEvidenceIdentity(evidenceList)}`;
    const cachedReferences = this.observationReferences.get(referenceKey);
    const references = cachedReferences ? cloneRecord(cachedReferences) : [];
    const warnings = [];
    if (!cachedReferences) {
      for (const descriptor of evidenceList) {
        if (!descriptor || typeof descriptor !== 'object') continue;
        const evidenceCommand = requiredProgressString(descriptor.command, 'evidence.command');
        const result = descriptor.result && typeof descriptor.result === 'object'
          ? { ...descriptor.result, updatedAtMs: descriptor.result.updatedAtMs ?? timestampMs }
          : descriptor.result;
        try {
          references.push(...this.recordEvidence(evidenceCommand, args, result, {
            actionId: resolvedOperationId,
          }));
        } catch (error) {
          warnings.push(`${evidenceCommand}:${error.message || String(error)}`);
        }
      }
      if (references.length > 0) this.rememberObservationReferences(referenceKey, references);
    }
    const byStream = {};
    for (const reference of references) {
      if (!reference?.stream) continue;
      if (
        reference.stream === 'uia-tree'
        || reference.stream === 'tree'
        || reference.stream === 'flutter-tree'
        || reference.stream === 'h5-dom'
        || reference.stream === 'ios-tree'
        || reference.stream === 'ios-uia-tree'
        || reference.stream === 'ios-flutter-tree'
        || reference.stream === 'web-dom'
      ) {
        byStream.tree = reference;
      } else if (reference.stream.includes('screenshot')) {
        byStream.screenshot = reference;
      }
    }
    const prior = this.observationRanges.get(rangeKey) || null;
    this.observationRanges.set(rangeKey, timestampMs);
    const queryRange = {
      actionId: resolvedOperationId,
      fromObservedAtMs: prior ?? timestampMs,
      toObservedAtMs: timestampMs,
      partitions: ['action', 'ui', 'network', 'app-log', 'state-event', 'device-log'],
      throughGlobalSeq: references.reduce((max, reference) => Math.max(max, Number(reference.globalSeq || 0)), 0) || null,
    };
    const targetScope = factQueryTarget(target);
    const scoped = {
      ...targetScope,
      history: true,
      actionId: resolvedOperationId,
      fromObservedAtMs: queryRange.fromObservedAtMs,
      toObservedAtMs: queryRange.toObservedAtMs,
    };
    const cursorScopes = {
      timeline: ['action', 'ui', 'state-event'],
      logs: ['app-log'],
      network: ['network'],
      state: ['state-event'],
      deviceLogs: ['device-log'],
    };
    const cursors = Object.fromEntries(Object.entries(cursorScopes).map(([name, partitions]) => [
      name,
      this.advanceObservationCursor({
        key: `${rangeKey}\u0000${name}`,
        targetKey: target.key,
        actionId: resolvedOperationId,
        partitions,
      }),
    ]));
    const query = (name, value) => ({
      ...value,
      ...(cursors[name].fromCursor ? { factCursor: cursors[name].fromCursor } : {}),
      throughCursor: cursors[name].throughCursor,
    });
    const persisted = warnings.length === 0
      && references.length > 0
      && references.every((reference) => reference.stored !== false);
    const hasDecisionEvidence = references.some((reference) => (
      reference?.factId
      && reference?.stored !== false
      && reference.partition !== 'action'
      && reference.stream !== 'execution'
      && reference.stream !== 'execution-progress'
    ));
    const decisionReady = requestedDecisionReady !== false
      && persisted
      && observationCoherence.coherent
      && hasDecisionEvidence;
    const explicitDecisionBlockReason = requestedDecisionReady === false
      && requestedDecisionBlockReason
      ? String(requestedDecisionBlockReason).slice(0, 300)
      : null;
    return {
      ok: persisted,
      operationId: resolvedOperationId,
      targetId: target.key,
      appId: args.packageName || args.bundleId || args.sessionId || args.targetId || null,
      generation: generation === undefined || generation === null ? null : String(generation),
      timestampMs,
      coherent: observationCoherence.coherent,
      decisionReady,
      ...(!decisionReady ? {
        decisionBlockReason: explicitDecisionBlockReason
          || (!observationCoherence.coherent
            ? 'observation_generation_incoherent'
            : (!persisted ? 'observation_not_persisted' : 'observation_evidence_unavailable')),
      } : {}),
      references: {
        tree: byStream.tree || null,
        screenshot: byStream.screenshot || null,
        all: references,
      },
      queryRange,
      queries: {
        tree: byStream.tree ? {
          command: byStream.tree.stream,
          ...targetScope,
          factId: byStream.tree.factId,
          history: true,
        } : null,
        screenshot: byStream.screenshot ? {
          command: byStream.screenshot.stream,
          ...targetScope,
          factId: byStream.screenshot.factId,
          history: true,
        } : null,
        timeline: query('timeline', { command: 'events', includeActions: true, ...scoped }),
        logs: query('logs', { command: 'logs', ...scoped }),
        network: query('network', { command: 'network', ...scoped }),
        state: query('state', { command: 'state', ...scoped }),
        deviceLogs: query('deviceLogs', { command: 'logcat', ...scoped }),
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  rememberObservationReferences(key, references) {
    this.observationReferences.set(key, cloneRecord(references));
    this.observationReferenceOrder.push(key);
    while (this.observationReferenceOrder.length > this.maxObservationReferences) {
      const oldest = this.observationReferenceOrder.shift();
      this.observationReferences.delete(oldest);
    }
  }

  advanceObservationCursor({ key, targetKey, actionId, partitions }) {
    const fromCursor = this.observationCursors.get(key) || null;
    let cursor = fromCursor;
    for (let page = 0; page < 1_000; page += 1) {
      const queried = this.store.read({
        partitions,
        targetKey,
        actionId,
        cursor,
        limit: 1_000,
      });
      if (!queried.ok) {
        return {
          fromCursor,
          throughCursor: null,
          error: queried.error || 'fact_cursor_unavailable',
        };
      }
      cursor = queried.cursor;
      if (!queried.hasMore) break;
    }
    if (cursor) this.observationCursors.set(key, cursor);
    return { fromCursor, throughCursor: cursor };
  }

  readHistory(command, args = {}) {
    const target = targetFor(command, args);
    const history = historyDescriptor(command, args);
    if (!history) {
      return { ok: false, error: 'fact_history_unsupported', command };
    }
    const actionFilter = historyActionFilter(args);
    if (!actionFilter.ok) {
      return {
        ok: false,
        error: actionFilter.error,
        message: actionFilter.message,
        command,
      };
    }
    if (args.factId !== undefined && args.factId !== null && args.factId !== '') {
      return this.readHistoryFactById({
        command,
        target,
        history,
        actionFilter,
        factId: args.factId,
      });
    }
    const queried = this.store.read({
      partitions: history.partitions,
      targetKey: target.key,
      cursor: args.factCursor ?? args.cursor ?? null,
      throughCursor: args.throughCursor ?? null,
      limit: args.limit === undefined ? 100 : Number(args.limit),
      ...(args.fromObservedAtMs === undefined ? {} : { fromObservedAtMs: args.fromObservedAtMs }),
      ...(args.toObservedAtMs === undefined ? {} : { toObservedAtMs: args.toObservedAtMs }),
      ...(actionFilter.actionId === null ? {} : { actionId: actionFilter.actionId }),
    });
    if (!queried.ok) {
      return {
        ...queried,
        type: history.type,
        _factStore: {
          history: true,
          gap: Boolean(queried.gap),
          cursorExpired: Boolean(queried.cursorExpired),
        },
      };
    }
    const matching = queried.items.filter((fact) => (
      history.streams.has(fact.payload?.stream)
      || (history.includeActions && isReadableActionFact(fact))
    ));
    const items = matching.map((fact) => ({
      ...cloneRecord(fact.partition === 'action' ? fact.payload : fact.payload.record),
      _fact: {
        factId: encodeFactId({
          globalSeq: fact.globalSeq,
          partition: fact.partition,
          stream: fact.payload?.stream || (fact.payload?.kind === 'execution-progress' ? 'execution-progress' : fact.payload?.kind),
          targetKey: fact.targetKey,
          runtimeEpoch: fact.runtimeEpoch,
          actionId: fact.actionId,
        }),
        globalSeq: fact.globalSeq,
        partition: fact.partition,
        runtimeEpoch: fact.runtimeEpoch,
        actionId: fact.actionId,
        timestamps: fact.timestamps,
      },
    }));
    return {
      ok: true,
      type: history.type,
      items,
      count: items.length,
      limit: args.limit === undefined ? 100 : Number(args.limit),
      updatedAtMs: this.now(),
      _factStore: {
        history: true,
        cursor: queried.cursor,
        gap: false,
        cursorExpired: false,
        hasMore: queried.hasMore,
        scannedCount: queried.count,
        targetKey: target.key,
        partitions: history.partitions,
      },
    };
  }

  readHistoryFactById({ command, target, history, actionFilter, factId }) {
    const decoded = decodeFactId(factId);
    if (!decoded.ok) {
      return { ok: false, error: 'invalid_fact_id', message: decoded.message, command };
    }
    const scopeMatches = decoded.targetHash === factTargetHash(target.key)
      && history.partitions.includes(decoded.partition)
      && (history.streams.has(decoded.stream) || (history.includeActions && decoded.partition === 'action'));
    if (!scopeMatches || (actionFilter.actionId !== null && actionFilter.actionId !== decoded.actionId)) {
      return { ok: false, error: 'fact_id_scope_mismatch', command };
    }
    let cursor = null;
    for (let page = 0; page < 1_000; page += 1) {
      const queried = this.store.read({
        partitions: [decoded.partition],
        targetKey: target.key,
        runtimeEpoch: decoded.runtimeEpoch,
        actionId: decoded.actionId,
        cursor,
        limit: 1_000,
      });
      if (!queried.ok) {
        return {
          ...queried,
          type: history.type,
          _factStore: { history: true, exact: true, factId: String(factId) },
        };
      }
      const fact = queried.items.find((candidate) => candidate.globalSeq === decoded.globalSeq);
      if (fact) {
        const stream = fact.payload?.stream
          || (fact.payload?.kind === 'execution-progress' ? 'execution-progress' : fact.payload?.kind);
        if (stream !== decoded.stream) return { ok: false, error: 'fact_id_scope_mismatch', command };
        const item = {
          ...cloneRecord(fact.partition === 'action' ? fact.payload : fact.payload.record),
          _fact: {
            factId: String(factId),
            globalSeq: fact.globalSeq,
            partition: fact.partition,
            runtimeEpoch: fact.runtimeEpoch,
            actionId: fact.actionId,
            timestamps: fact.timestamps,
          },
        };
        return {
          ok: true,
          type: history.type,
          items: [item],
          count: 1,
          limit: 1,
          updatedAtMs: this.now(),
          _factStore: {
            history: true,
            exact: true,
            factId: String(factId),
            cursor: queried.cursor,
            gap: false,
            cursorExpired: false,
            hasMore: false,
            targetKey: target.key,
            partitions: [decoded.partition],
          },
        };
      }
      if (!queried.hasMore) break;
      cursor = queried.cursor;
    }
    return { ok: false, error: 'fact_not_found', command, factId: String(factId) };
  }

  status() {
    return this.store.status();
  }

  observeRuntimeEpoch(targetKey, result, explicitEpoch) {
    const discovered = explicitEpoch
      || result?.debugBridge?.runtimeEpoch
      || result?.runtimeEpoch
      || (result?.session?.connectedAtMs
        ? `web-${result.session.connectedAtMs}`
        : null);
    if (discovered) this.runtimeEpochs.set(targetKey, String(discovered));
    if (!this.runtimeEpochs.has(targetKey)) {
      this.runtimeEpochs.set(targetKey, `${this.hostEpoch}:${targetKey}`);
    }
    return this.runtimeEpochs.get(targetKey);
  }

  nextActionId() {
    this.actionSequence += 1;
    return `action-${this.now()}-${this.actionSequence}`;
  }

  rememberEvidence(key) {
    this.seenEvidence.add(key);
    this.seenEvidenceOrder.push(key);
    while (this.seenEvidenceOrder.length > this.maxSeenEvidence) {
      this.seenEvidence.delete(this.seenEvidenceOrder.shift());
    }
  }
}

function evidenceDescriptors(command, result) {
  const normalized = String(command || '').toLowerCase();
  const stream = captureStream(normalized);
  if (stream) {
    const items = Array.isArray(result.items) ? result.items : [];
    return items.map((record) => ({
      partition: partitionForStream(stream, record),
      stream,
      record,
    }));
  }
  if (UI_EVIDENCE_COMMANDS.has(normalized)) {
    return [{ partition: 'ui', stream: normalized, record: result }];
  }
  if (normalized.endsWith('status')) {
    return [{ partition: 'state-event', stream: normalized, record: result }];
  }
  return [];
}

function captureStream(command) {
  if (command === 'logs' || command === 'ios-logs' || command === 'web-logs') return 'logs';
  if (command === 'network' || command === 'ios-network' || command === 'web-network') return 'network';
  if (command === 'state' || command === 'ios-state' || command === 'web-state') return 'state';
  if (command === 'events' || command === 'ios-events' || command === 'web-events') return 'events';
  return null;
}

function partitionForStream(stream, record) {
  if (stream === 'logs') return 'app-log';
  if (stream === 'network') return 'network';
  // UI transitions are high-frequency timeline facts, not snapshots. Keep
  // them under the state/event quota so they cannot evict complete trees,
  // screenshots, or page summaries from the UI evidence partition.
  return 'state-event';
}

function isUiRecord(record) {
  const category = String(record?.category || '').toLowerCase();
  const name = String(record?.name || '').toLowerCase();
  return category === 'ui'
    || category.startsWith('ui.')
    || name === 'ui.changed'
    || name === 'ui.stable'
    || name.startsWith('ui.');
}

function shouldProjectPrivateUiEvidence(command, descriptor) {
  const normalized = String(command || '').toLowerCase();
  return descriptor.partition === 'ui'
    || UI_EVIDENCE_COMMANDS.has(normalized)
    || normalized.endsWith('status');
}

function durableScreenshotRecord(record) {
  if (!record || typeof record !== 'object' || Buffer.isBuffer(record)) {
    throw new TypeError('screenshot evidence must be an object');
  }
  if (
    record.content?.encoding === 'base64'
    && typeof record.content.dataBase64 === 'string'
    && Number.isSafeInteger(Number(record.content.byteLength))
    && typeof record.content.sha256 === 'string'
  ) {
    return record;
  }
  const artifactPath = record.path || record.outFile;
  if (typeof artifactPath !== 'string' || artifactPath.length === 0) {
    const error = new Error('screenshot evidence has no artifact path');
    error.code = 'screenshot_content_unavailable';
    throw error;
  }
  let stat;
  let bytes;
  try {
    stat = fs.statSync(artifactPath);
    if (!stat.isFile()) throw new Error('artifact path is not a regular file');
    if (stat.size > MAX_SCREENSHOT_FACT_BYTES) {
      const tooLarge = new RangeError(`screenshot artifact exceeds ${MAX_SCREENSHOT_FACT_BYTES} bytes`);
      tooLarge.code = 'screenshot_content_too_large';
      throw tooLarge;
    }
    bytes = fs.readFileSync(artifactPath);
  } catch (error) {
    if (error?.code === 'screenshot_content_too_large') throw error;
    const unavailable = new Error(`screenshot artifact cannot be persisted: ${error.message}`);
    unavailable.code = 'screenshot_content_unavailable';
    unavailable.cause = error;
    throw unavailable;
  }
  return {
    ...record,
    content: {
      encoding: 'base64',
      mimeType: record.mimeType || 'image/png',
      byteLength: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      dataBase64: bytes.toString('base64'),
    },
  };
}

function privacyProjectUiEvidence(record) {
  return projectPrivateUiValue(record, {
    depth: 0,
    budget: { nodes: 0 },
    bounded: true,
    inheritedSecure: false,
    ancestors: new WeakSet(),
  });
}

function privacyProjectCompleteUiEvidence(record) {
  return projectPrivateUiValue(record, {
    depth: 0,
    budget: { nodes: 0 },
    bounded: false,
    inheritedSecure: false,
    ancestors: new WeakSet(),
  });
}

function omitPersistedNetworkBodies(record) {
  if (!record || typeof record !== 'object' || Buffer.isBuffer(record)) return record;
  const projected = { ...record };
  for (const key of ['requestBody', 'responseBody']) {
    if (!Object.prototype.hasOwnProperty.call(projected, key)) continue;
    const body = projected[key];
    delete projected[key];
    projected[`${key}Bytes`] = networkBodyByteLength(body);
    projected[`${key}Omitted`] = true;
  }
  return projected;
}

function networkBodyByteLength(value) {
  if (value === null || value === undefined) return 0;
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === 'string') return Buffer.byteLength(value);
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch (_error) {
    return Buffer.byteLength(String(value));
  }
}

function projectPrivateUiValue(value, state) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { type: 'buffer', byteLength: value.length };
  if (state.bounded && (
    state.depth >= PRIVACY_PROJECTION_MAX_DEPTH
    || state.budget.nodes >= PRIVACY_PROJECTION_MAX_NODES
  )) {
    return '[TRUNCATED]';
  }
  if (state.ancestors.has(value)) return '[CIRCULAR]';

  state.budget.nodes += 1;
  state.ancestors.add(value);
  if (Array.isArray(value)) {
    const projected = [];
    const itemCount = state.bounded
      ? Math.min(value.length, PRIVACY_PROJECTION_MAX_ARRAY_ITEMS)
      : value.length;
    for (let index = 0; index < itemCount; index += 1) {
      if (state.bounded && state.budget.nodes >= PRIVACY_PROJECTION_MAX_NODES) break;
      projected.push(projectPrivateUiValue(value[index], {
        ...state,
        depth: state.depth + 1,
      }));
    }
    if (state.bounded && projected.length < value.length) projected.push('[TRUNCATED]');
    state.ancestors.delete(value);
    return projected;
  }

  const secure = state.inheritedSecure
    || hasAndroidPasswordInputType(value.inputType)
    || hasPasswordType(value)
    || hasSensitiveInputIdentity(value)
    || isTruePrivacyFlag(value.input?.secure)
    || hasDirectSecureFlag(value)
    || /\bisobscured\b|\bobscured\b/i.test(String(value.flags || ''));
  const projected = {};
  const entries = Object.entries(value);
  const projectedEntries = state.bounded
    ? entries.slice(0, PRIVACY_PROJECTION_MAX_OBJECT_KEYS)
    : entries;
  for (const [key, childValue] of projectedEntries) {
    if (secure && isSecureTextKey(key)) {
      projected[key] = REDACTED;
      projected[`${key}Length`] = secureTextLength(value, key, childValue);
      continue;
    }
    projected[key] = projectPrivateUiValue(childValue, {
      ...state,
      depth: state.depth + 1,
      inheritedSecure: secure,
    });
  }
  if (state.bounded && entries.length > PRIVACY_PROJECTION_MAX_OBJECT_KEYS) {
    projected._privacyProjection = 'truncated';
  }
  if (secure) projected.secure = true;
  state.ancestors.delete(value);
  return projected;
}

function hasAndroidPasswordInputType(value) {
  const inputType = Number(value);
  if (!Number.isSafeInteger(inputType)) return false;
  const inputClass = inputType & 0x0f;
  const variation = inputType & 0x0ff0;
  return (inputClass === 0x01 && [0x80, 0x90, 0xe0].includes(variation))
    || (inputClass === 0x02 && variation === 0x10);
}

function hasPasswordType(value) {
  return normalizePrivacyKey(value?.type) === 'password'
    || /password|passcode|secure/i.test(String(value?.inputType || ''))
    || [value?.className, value?.simpleClassName, value?.type, value?.role]
      .some((candidate) => /securetext|passwordfield|passwordinput/i.test(String(candidate || '')));
}

function hasSensitiveInputIdentity(value) {
  const inputShape = [
    value?.className,
    value?.simpleClassName,
    value?.tag,
    value?.role,
    value?.type,
  ].some((candidate) => (
    /edittext|textfield|textinput|securefield|searchfield|^input$|^textarea$|textbox/i
      .test(String(candidate || ''))
  ));
  if (!inputShape) return false;
  return [
    value?.resourceName,
    value?.resourceId,
    value?.id,
    value?.name,
    value?.identifier,
    value?.autocomplete,
    value?.textContentType,
    value?.placeholder,
  ].some((candidate) => (
    /password|passwd|passcode|current-password|new-password|one-time-code|secret|\botp\b|\bpin\b|\bcvv\b|\bcvc\b/i
      .test(String(candidate || ''))
  ));
}

function isTruePrivacyFlag(value) {
  return value === true || value === 1 || String(value).toLowerCase() === 'true';
}

function hasDirectSecureFlag(value) {
  return Object.entries(value).some(([key, flag]) => (
    SECURE_FLAG_KEYS.has(normalizePrivacyKey(key)) && isTruePrivacyFlag(flag)
  ));
}

function isSecureTextKey(key) {
  return SECURE_TEXT_KEYS.has(normalizePrivacyKey(key));
}

function secureTextLength(container, key, value) {
  const explicit = Number(container?.[`${key}Length`]);
  if (Number.isSafeInteger(explicit) && explicit >= 0) return explicit;
  if (typeof value === 'string') {
    const encodedLength = /^\[secure:length=(\d+)]$/i.exec(value.trim());
    if (encodedLength) return Number(encodedLength[1]);
    return value === REDACTED ? 0 : value.length;
  }
  if (Array.isArray(value) || Buffer.isBuffer(value)) return value.length;
  return value === null || value === undefined ? 0 : String(value).length;
}

function normalizePrivacyKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function historyDescriptor(command, args = {}) {
  const normalized = String(command || '').toLowerCase();
  const stream = captureStream(normalized);
  if (stream === 'logs') return descriptor('logs', ['app-log'], ['logs']);
  if (stream === 'network') return descriptor('network', ['network'], ['network']);
  if (stream === 'state') return descriptor('state', ['state-event'], ['state']);
  if (stream === 'events') {
    const includeActions = args.includeActions === true || args.includeActions === 'true';
    return descriptor(
      'events',
      includeActions ? ['ui', 'state-event', 'action'] : ['ui', 'state-event'],
      ['events'],
      { includeActions },
    );
  }
  if (normalized === 'logcat') return descriptor('logcat', ['device-log'], ['logcat']);
  if (UI_EVIDENCE_COMMANDS.has(normalized)) return descriptor(normalized, ['ui'], [normalized]);
  return null;
}

function descriptor(type, partitions, streams, extra = {}) {
  return { type, partitions, streams: new Set(streams), ...extra };
}

function factReference({
  globalSeq,
  partition,
  stream,
  targetKey,
  runtimeEpoch,
  actionId,
  stored,
  deduplicated,
}) {
  return {
    factId: encodeFactId({ globalSeq, partition, stream, targetKey, runtimeEpoch, actionId }),
    partition,
    stream,
    globalSeq,
    runtimeEpoch,
    actionId: actionId ?? null,
    stored: stored !== false,
    ...(deduplicated ? { deduplicated: true } : {}),
  };
}

function storedFactField(receipt, key, fallback) {
  return receipt && Object.prototype.hasOwnProperty.call(receipt, key)
    ? receipt[key]
    : fallback;
}

function encodeFactId({ globalSeq, partition, stream, targetKey, runtimeEpoch, actionId }) {
  const sequence = Number(globalSeq);
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new TypeError('globalSeq must be a positive safe integer');
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    s: sequence,
    p: String(partition || ''),
    e: String(stream || ''),
    t: factTargetHash(targetKey),
    r: String(runtimeEpoch || ''),
    a: actionId === undefined || actionId === null ? null : String(actionId),
  })).toString('base64url');
  return `aibf1.${payload}`;
}

function decodeFactId(value) {
  const match = /^aibf1\.([A-Za-z0-9_-]+)$/.exec(String(value || ''));
  if (!match) return { ok: false, message: 'Fact id format is invalid.' };
  try {
    const payload = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    if (
      payload.v !== 1
      || !Number.isSafeInteger(payload.s)
      || payload.s < 1
      || typeof payload.p !== 'string'
      || !payload.p
      || typeof payload.e !== 'string'
      || !payload.e
      || typeof payload.t !== 'string'
      || !payload.t
      || typeof payload.r !== 'string'
      || (payload.a !== null && typeof payload.a !== 'string')
    ) {
      return { ok: false, message: 'Fact id payload is invalid.' };
    }
    return {
      ok: true,
      globalSeq: payload.s,
      partition: payload.p,
      stream: payload.e,
      targetHash: payload.t,
      runtimeEpoch: payload.r,
      actionId: payload.a,
    };
  } catch (_error) {
    return { ok: false, message: 'Fact id payload is invalid.' };
  }
}

function factTargetHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('base64url').slice(0, 16);
}

function observationEvidenceIdentity(evidence) {
  const payload = (Array.isArray(evidence) ? evidence : []).map((descriptor) => {
    const result = descriptor?.result;
    const itemDigests = Array.isArray(result?.items)
      ? result.items.map((item) => observationEvidenceDigest(item))
      : null;
    const identity = {
      command: String(descriptor?.command || ''),
      id: result?.id ?? null,
      generation: result?.generation ?? null,
      path: result?.path ?? result?.outFile ?? null,
      contentSha256: result?.content?.sha256 ?? result?.sha256 ?? null,
      items: itemDigests,
    };
    const hasExplicitIdentity = identity.id !== null
      || identity.generation !== null
      || identity.path !== null
      || identity.contentSha256 !== null
      || itemDigests !== null;
    return hasExplicitIdentity
      ? identity
      : { ...identity, resultDigest: observationEvidenceDigest(result) };
  });
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('base64url').slice(0, 22);
}

function observationEvidenceDigest(value) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (_) {
    encoded = String(value);
  }
  return crypto.createHash('sha256').update(encoded ?? 'null').digest('base64url').slice(0, 22);
}

function assessObservationCoherence({ generation, coherent, evidence }) {
  const declaredGeneration = generation === undefined || generation === null
    ? null
    : String(generation);
  const uiEvidence = (Array.isArray(evidence) ? evidence : []).filter((descriptor) => (
    UI_EVIDENCE_COMMANDS.has(String(descriptor?.command || '').toLowerCase())
  ));
  const generations = new Set();
  let explicitlyIncoherent = coherent === false;
  for (const descriptor of uiEvidence) {
    const result = descriptor?.result;
    if (!result || typeof result !== 'object') continue;
    if (result.coherent === false) explicitlyIncoherent = true;
    if (result.generation !== undefined && result.generation !== null) {
      generations.add(String(result.generation));
    }
  }
  if (declaredGeneration !== null && generations.size > 0 && !generations.has(declaredGeneration)) {
    explicitlyIncoherent = true;
  }
  if (generations.size > 1) explicitlyIncoherent = true;
  return { coherent: !explicitlyIncoherent };
}

function summarizeArgs(args, depth = 0, ancestors = new WeakSet()) {
  if (!args || typeof args !== 'object') return {};
  if (ancestors.has(args)) return '[circular]';
  ancestors.add(args);
  const result = {};
  for (const [key, value] of Object.entries(args || {})) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (['text', 'value', 'script', 'payload', 'requestbody', 'responsebody'].includes(normalized)) {
      result[`${key}Length`] = value === undefined || value === null ? 0 : String(value).length;
      continue;
    }
    result[key] = boundedValue(value, depth + 1, ancestors);
  }
  ancestors.delete(args);
  return result;
}

function boundedValue(value, depth, ancestors = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.slice(0, 300);
  if (typeof value !== 'object') return value;
  if (depth >= 3) return '[truncated]';
  if (ancestors.has(value)) return '[circular]';
  if (Array.isArray(value)) {
    ancestors.add(value);
    const result = value.slice(0, 20).map((item) => boundedValue(item, depth + 1, ancestors));
    ancestors.delete(value);
    return result;
  }
  return summarizeArgs(value, depth, ancestors);
}

function summarizeResult(result) {
  if (result === undefined || result === null) return null;
  if (typeof result !== 'object' || Buffer.isBuffer(result)) {
    return { type: Buffer.isBuffer(result) ? 'buffer' : typeof result };
  }
  const summary = {};
  for (const key of [
    'ok', 'error', 'message', 'action', 'source', 'transport', 'activity', 'component',
    'path', 'count', 'nodeCount', 'sessionId', 'targetId', 'packageName', 'bundleId',
    'textLength', 'matched', 'target', 'windowType', 'x', 'y', 'handledDown', 'handledUp',
    'verified', 'inconclusive',
  ]) {
    if (result[key] !== undefined) summary[key] = boundedValue(result[key], 0);
  }
  return summary;
}

function appIdentity(target, result) {
  return {
    ...(result?.app && typeof result.app === 'object' ? result.app : {}),
    kind: target.kind,
    ...(target.serial !== undefined ? { serial: target.serial } : {}),
    ...(target.packageName !== undefined ? { packageName: target.packageName } : {}),
    ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
    ...(target.bundleId !== undefined ? { bundleId: target.bundleId } : {}),
    ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
    ...(target.targetId !== undefined ? { targetId: target.targetId } : {}),
  };
}

function executionStatus(result, error) {
  if (error || result?.ok === false) return 'failed';
  if (result?.verified === true) return 'verified';
  if (result === undefined || result === null || result?.inconclusive === true) return 'inconclusive';
  return 'completed';
}

function executionDedupeKey({ targetKey, rootOperationId, stepActionId, requestId }) {
  return JSON.stringify([
    'execution',
    String(targetKey),
    String(rootOperationId),
    String(stepActionId ?? requestId ?? rootOperationId),
  ]);
}

function progressRootActionId({ actionId, rootActionId, args, event }) {
  const explicitRootActionId = optionalProgressString(rootActionId, 'rootActionId');
  const explicitActionId = optionalProgressString(actionId, 'actionId');
  if (
    explicitRootActionId !== null
    && explicitActionId !== null
    && explicitRootActionId !== explicitActionId
  ) {
    throw new TypeError('actionId and rootActionId must identify the same root execution');
  }
  return requiredProgressString(
    explicitRootActionId
      ?? explicitActionId
      ?? optionalProgressString(args.rootActionId, 'args.rootActionId')
      ?? optionalProgressString(args.actionId, 'args.actionId')
      ?? optionalProgressString(args.requestId, 'args.requestId')
      ?? optionalProgressString(event.rootActionId, 'event.rootActionId')
      ?? optionalProgressString(event.operationId, 'event.operationId'),
    'rootActionId',
  );
}

function historyActionFilter(args) {
  const actionId = optionalHistoryActionId(args.actionId);
  const rootActionId = optionalHistoryActionId(args.rootActionId);
  if (actionId !== null && rootActionId !== null && actionId !== rootActionId) {
    return {
      ok: false,
      error: 'action_filter_conflict',
      message: 'actionId and rootActionId must identify the same root execution.',
    };
  }
  return { ok: true, actionId: rootActionId ?? actionId };
}

function optionalHistoryActionId(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

function isReadableActionFact(fact) {
  return fact.partition === 'action'
    && (fact.payload?.kind === 'execution' || fact.payload?.kind === 'execution-progress');
}

function requiredProgressString(value, name) {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return String(value);
}

function optionalProgressString(value, name) {
  if (value === undefined || value === null) return null;
  if (String(value).trim() === '') throw new TypeError(`${name} must be a non-empty string`);
  return String(value);
}

function optionalProgressInteger(value, name) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return number;
}

function finiteTimestamp(value, fallback) {
  return optionalTimestamp(value) ?? fallback;
}

function optionalTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function actionIdForEvidence({
  context = {},
  fallbackActionId,
  runtimeActionId,
  evidenceTimestampMs,
  completionGraceMs,
}) {
  const explicitRuntimeActionId = nullableActionId(runtimeActionId);
  if (explicitRuntimeActionId !== null) return explicitRuntimeActionId;
  const timeline = normalizedActionTimeline(context.actionTimeline);
  const explicitActionId = context.actionId ?? fallbackActionId ?? null;
  if (evidenceTimestampMs === null) {
    return latestTimelineActionId(timeline) ?? nullableActionId(explicitActionId);
  }
  if (timeline.length === 0) return nullableActionId(explicitActionId);

  const exact = timeline.filter((action) => timestampInActionInterval(action, evidenceTimestampMs, timeline));
  if (exact.length === 1) return exact[0].actionId;
  if (exact.length > 1) return null;

  const grace = timeline.filter((action) => timestampInCompletionGrace(
    action,
    evidenceTimestampMs,
    timeline,
    completionGraceMs,
  ));
  return grace.length === 1 ? grace[0].actionId : null;
}

function factQueryTarget(target = {}) {
  if (target.kind === 'ios') {
    return compactDefined({
      deviceId: target.deviceId,
      bundleId: target.bundleId,
      runtimeUrl: target.runtimeUrl,
    });
  }
  if (target.kind === 'web') {
    return compactDefined({
      sessionId: target.sessionId,
      targetId: target.targetId,
    });
  }
  return compactDefined({
    serial: target.serial,
    packageName: target.packageName,
    port: target.port,
  });
}

function compactDefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => (
    item !== undefined && item !== null && String(item) !== ''
  )));
}

function normalizedActionTimeline(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate, index) => {
    const actionId = nullableActionId(candidate?.actionId);
    const requestedAtMs = optionalTimestamp(candidate?.requestedAtMs);
    const startedAtMs = optionalTimestamp(candidate?.startedAtMs);
    const completedAtMs = optionalTimestamp(candidate?.completedAtMs);
    const startAtMs = startedAtMs ?? (completedAtMs === null ? null : requestedAtMs);
    if (
      actionId === null
      || (requestedAtMs === null && startedAtMs === null && completedAtMs === null)
    ) return [];
    return [{
      actionId,
      requestedAtMs,
      startedAtMs,
      completedAtMs,
      startAtMs,
      order: index,
    }];
  });
}

function timestampInActionInterval(action, timestampMs, timeline) {
  if (action.startAtMs === null || timestampMs < action.startAtMs) return false;
  if (action.completedAtMs !== null) return timestampMs <= action.completedAtMs;
  const nextStartAtMs = nextActionStartAtMs(action, timeline);
  return nextStartAtMs === null || timestampMs < nextStartAtMs;
}

function timestampInCompletionGrace(action, timestampMs, timeline, completionGraceMs) {
  if (action.completedAtMs === null || timestampMs <= action.completedAtMs) return false;
  if (timestampMs > action.completedAtMs + completionGraceMs) return false;
  const nextStartAtMs = nextActionStartAtMs(action, timeline);
  return nextStartAtMs === null || timestampMs < nextStartAtMs;
}

function nextActionStartAtMs(action, timeline) {
  let next = null;
  for (const candidate of timeline) {
    if (
      candidate === action
      || candidate.startAtMs === null
      || candidate.startAtMs <= action.startAtMs
    ) continue;
    if (next === null || candidate.startAtMs < next) next = candidate.startAtMs;
  }
  return next;
}

function latestTimelineActionId(timeline) {
  let latest = null;
  for (const action of timeline) {
    const atMs = action.completedAtMs ?? action.startedAtMs ?? action.requestedAtMs;
    if (atMs === null) continue;
    if (!latest || atMs > latest.atMs || (atMs === latest.atMs && action.order > latest.order)) {
      latest = { actionId: action.actionId, atMs, order: action.order };
    }
  }
  return latest?.actionId ?? null;
}

function nullableActionId(value) {
  return value === undefined || value === null ? null : String(value);
}

function cloneRecord(record) {
  if (!record || typeof record !== 'object') return { value: record };
  return JSON.parse(JSON.stringify(record));
}

module.exports = {
  FactRecorder,
  captureStream,
  historyDescriptor,
  isUiRecord,
  summarizeArgs,
};
