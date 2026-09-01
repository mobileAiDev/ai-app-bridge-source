'use strict';

const crypto = require('crypto');

const {
  ExecutionSessionError,
  ExecutionSessionManager,
} = require('./execution-session');

/**
 * One control plane for long-running intents and scripts.
 *
 * Every Intent and Script runs through this controller. "Managed" versus
 * "autonomous" changes who chooses ordinary next steps; it never disables
 * progress, FactStore persistence, cancellation, or agent observation.
 */
class ManagedExecutionController {
  constructor({
    sessions = null,
    checkpointStore = null,
    createResumeToken,
    recordProgress = null,
    recordObservation = null,
    createOperationId = defaultOperationId,
  } = {}) {
    const sessionManager = sessions || new ExecutionSessionManager({
      checkpointStore,
      ...(createResumeToken ? { createResumeToken } : {}),
    });
    if (!sessionManager || typeof sessionManager.start !== 'function' || typeof sessionManager.status !== 'function') {
      throw new TypeError('sessions must be an ExecutionSessionManager');
    }
    if (recordProgress !== null && typeof recordProgress !== 'function') {
      throw new TypeError('recordProgress must be a function');
    }
    if (recordObservation !== null && typeof recordObservation !== 'function') {
      throw new TypeError('recordObservation must be a function');
    }
    if (typeof createOperationId !== 'function') throw new TypeError('createOperationId must be a function');
    this.sessions = sessionManager;
    this.recordProgress = recordProgress;
    this.recordObservation = recordObservation;
    this.createOperationId = createOperationId;
  }

  start({
    operationId,
    kind = 'intent',
    name,
    command,
    args = {},
    target = null,
    metadata = {},
    run,
  } = {}) {
    if (typeof run !== 'function') throw new TypeError('run is required');
    const id = String(operationId || args.requestId || this.createOperationId(kind)).trim();
    if (!id) throw new TypeError('operationId is required');
    const planRevision = positiveInteger(metadata.planRevision ?? 1, 'planRevision');
    const progressArgs = progressTargetArgs(args);
    return this.sessions.start({
      operationId: id,
      kind,
      name: name || command || kind,
      command,
      target,
      metadata: { ...metadata, planRevision },
      onEvent: this.recordProgress
        ? (event) => this.recordProgress({
          command: command || name || kind,
          args: progressArgs,
          event,
          actionId: id,
          rootActionId: id,
          stepActionId: event.stepActionId,
          planRevision: event.planRevision ?? planRevision,
        })
        : null,
      run: (sessionContext) => run(this.providerContext(sessionContext, {
        operationId: id,
        command: command || name || kind,
        args: progressArgs,
        target,
        planRevision,
      })),
    });
  }

  async control(args = {}, options = {}) {
    const operation = String(args.operation || args.action || 'status').trim().toLowerCase();
    const operationId = String(args.operationId || '').trim();
    if (!operationId) return failure('operation_id_required');
    try {
      if (operation === 'status') {
        return await this.sessions.status(operationId, {
          afterSequence: args.afterSequence ?? args.cursor ?? 0,
          limit: args.limit,
          waitMs: args.waitMs,
        });
      }
      if (operation === 'decide') {
        return this.sessions.decide(operationId, {
          decisionId: args.decisionId,
          decision: args.decision,
          choiceId: args.choiceId,
          reason: args.reason,
          payload: args.payload,
        });
      }
      if (operation === 'cancel') {
        return this.sessions.cancel(operationId, args.reason);
      }
      if (operation === 'pause') {
        return this.sessions.pause(operationId, args.reason);
      }
      if (operation === 'resume') {
        const status = await this.sessions.status(operationId, { afterSequence: 0, limit: 1, waitMs: 0 });
        if (status.state === 'interrupted') {
          if (!String(args.resumeToken || '').trim()) {
            return failure('resume_token_required', { operationId });
          }
          const continuation = options.continuation;
          if (!continuation || typeof continuation.run !== 'function') {
            return failure('resume_continuation_required', { operationId });
          }
          return this.resume({
            operationId,
            resumeToken: args.resumeToken,
            args: continuation.args,
            metadata: continuation.metadata,
            run: continuation.run,
          });
        }
        return this.sessions.resumePaused(operationId);
      }
      return failure('unknown_execution_operation', { operation });
    } catch (error) {
      if (error instanceof ExecutionSessionError || error instanceof TypeError) {
        return failure(error.code || error.message, compactErrorDetails(error));
      }
      throw error;
    }
  }

  resume({
    operationId,
    resumeToken,
    args = {},
    metadata = {},
    run,
  } = {}) {
    if (typeof run !== 'function') throw new TypeError('run is required');
    const id = String(operationId || '').trim();
    if (!id) throw new TypeError('operationId is required');
    const planRevision = positiveInteger(metadata.planRevision ?? 1, 'planRevision');
    const progressArgs = progressTargetArgs(args);
    return this.sessions.resume(id, {
      resumeToken,
      metadata: { ...metadata, planRevision },
      onEvent: this.recordProgress
        ? (event) => this.recordProgress({
          command: 'execution-resume',
          args: progressArgs,
          event,
          actionId: id,
          rootActionId: id,
          stepActionId: event.stepActionId,
          planRevision: event.planRevision ?? planRevision,
        })
        : null,
      run: (sessionContext) => run(this.providerContext(sessionContext, {
        operationId: id,
        command: 'execution-resume',
        args: progressArgs,
        target: null,
        planRevision,
      })),
    });
  }

  providerContext(sessionContext, {
    operationId,
    command,
    args,
    target,
    planRevision,
  }) {
    const recordObservation = this.recordObservation
      ? (observation = {}) => {
        const hasObservationArgs = observation.args
          && typeof observation.args === 'object'
          && !Array.isArray(observation.args);
        const observationArgs = progressTargetArgs({
          ...args,
          ...(hasObservationArgs ? observation.args : {}),
        });
        return this.recordObservation({
          ...observation,
          operationId,
          command: observation.command || command,
          args: observationArgs,
          target: observation.target
            || (hasObservationArgs ? executionTargetFromArgs(observationArgs) : target)
            || executionTargetFromArgs(observationArgs),
        });
      }
      : null;
    return Object.freeze({
      ...sessionContext,
      rootActionId: operationId,
      planRevision,
      decisionFactsRequired: Boolean(recordObservation),
      ...(recordObservation ? { recordObservation } : {}),
    });
  }

  close(reason = 'execution_manager_closed') {
    this.sessions.close?.(reason);
  }
}

function executionTargetFromArgs(args = {}) {
  const target = progressTargetArgs(args);
  return Object.keys(target).length > 0 ? target : null;
}

function progressTargetArgs(args) {
  const allowed = [
    'serial', 'packageName', 'port', 'deviceId', 'bundleId', 'iosHost', 'iosPort',
    'runtimeUrl', 'wdaUrl', 'sessionId', 'targetId', 'webPort', 'runtimeEpoch',
  ];
  return Object.fromEntries(allowed
    .filter((key) => args[key] !== undefined)
    .map((key) => [key, args[key]]));
}

function defaultOperationId(kind = 'execution') {
  const prefix = String(kind || 'execution').replace(/[^a-z0-9_.-]+/gi, '-').slice(0, 40) || 'execution';
  return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new TypeError(`${name} must be a positive integer`);
  return number;
}

function compactErrorDetails(error) {
  const details = {};
  for (const key of ['operationId', 'decisionId', 'choiceId', 'maxSessions']) {
    if (error[key] !== undefined) details[key] = error[key];
  }
  return details;
}

function failure(error, details = {}) {
  return { ok: false, error: String(error || 'execution_control_failed'), ...details };
}

module.exports = {
  ManagedExecutionController,
  defaultOperationId,
  progressTargetArgs,
};
