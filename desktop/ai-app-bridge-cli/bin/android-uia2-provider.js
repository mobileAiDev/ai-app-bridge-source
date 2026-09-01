const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const MIN_ANDROID_API = 26;
const DEVICE_PORT = 6790;
const SERVER_PACKAGE_ID = 'io.appium.uiautomator2.server';
const SERVER_TEST_PACKAGE_ID = 'io.appium.uiautomator2.server.test';

class AndroidUia2Provider {
  constructor(options = {}) {
    this.runAdb = options.runAdb;
    this.requestJson = options.requestJson || requestJson;
    this.loadServerPackage = options.loadServerPackage || loadServerPackage;
    this.withSetupLease = options.withSetupLease || (async (ctx, action) => action(ctx));
    this.withCleanupLease = options.withCleanupLease || this.withSetupLease;
    this.httpTimeoutMs = positiveInteger(options.httpTimeoutMs, 10_000);
    this.backgroundSourceTimeoutMs = positiveInteger(options.backgroundSourceTimeoutMs, 750);
    this.livenessProbeTimeoutMs = positiveInteger(options.livenessProbeTimeoutMs, 250);
    this.cleanupAdbTimeoutMs = positiveInteger(options.cleanupAdbTimeoutMs, 750);
    this.cleanupAdbKillGraceMs = positiveInteger(options.cleanupAdbKillGraceMs, 100);
    this.cleanupHttpTimeoutMs = positiveInteger(options.cleanupHttpTimeoutMs, 250);
    this.sessions = new Map();
  }

  async source(ctx = {}) {
    if (typeof this.runAdb !== 'function') {
      throw providerError('uia2_provider_unavailable', 'UiAutomator2 provider requires an ADB runner');
    }
    const state = this.stateFor(ctx);
    const callCtx = { ...ctx };
    return this.enqueue(
      state,
      () => this.sourceWithRestart(state, callCtx),
      providerPriority(callCtx.adbSerialPriority),
      callCtx.signal,
    );
  }

  async closeAll() {
    const states = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(states.map((state) => (
      this.enqueue(
        state,
        () => this.disposeState(state),
        'background',
      )
    )));
  }

  stateFor(ctx) {
    const key = [String(ctx.adb || 'adb'), String(ctx.serial || '')].join('\0');
    let state = this.sessions.get(key);
    if (!state) {
      state = {
        key,
        // Only transport identity is retained between calls. Request-scoped
        // signals, timeouts, serial leases and priorities must never leak from
        // a background observation into a later foreground action or cleanup.
        ctx: providerStateContext(ctx),
        active: false,
        enqueueSequence: 0,
        waiters: [],
        forwardPort: null,
        sessionId: null,
        stale: false,
        livenessProbeRequired: false,
      };
      this.sessions.set(key, state);
    }
    return state;
  }

  enqueue(state, action, priority = 'normal', signal = null) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        action,
        priority: providerPriority(priority),
        sequence: state.enqueueSequence++,
        abort: null,
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      };
      const cleanup = () => {
        if (signal && waiter.abort) signal.removeEventListener('abort', waiter.abort);
      };
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      };
      waiter.abort = () => {
        const index = state.waiters.indexOf(waiter);
        // Once drain removes a waiter, its action owns cancellation through
        // the same signal. Never release the provider's active serial slot
        // while that action is still unwinding.
        if (index < 0) return;
        state.waiters.splice(index, 1);
        waiter.reject(providerError(
          'uia2_aborted',
          'UiAutomator2 source was aborted before provider dispatch',
          signal?.reason instanceof Error ? signal.reason : undefined,
        ));
        this.drain(state);
      };
      state.waiters.push(waiter);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', waiter.abort, { once: true });
        // Abort events are not replayed for a listener attached after abort.
        if (signal.aborted) waiter.abort();
      }
      if (settled) return;
      this.drain(state);
    });
  }

  drain(state) {
    if (state.active) return;
    const waiter = highestPriorityProviderWaiter(state.waiters);
    if (!waiter) return;
    state.waiters.splice(state.waiters.indexOf(waiter), 1);
    state.active = true;
    Promise.resolve()
      .then(waiter.action)
      .then(waiter.resolve, waiter.reject)
      .finally(() => {
        state.active = false;
        this.drain(state);
      });
  }

  async sourceWithRestart(state, ctx) {
    const background = providerPriority(ctx.adbSerialPriority) === 'background';
    let firstError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.ensureSession(state, ctx);
        const payload = await this.requestJson({
          method: 'GET',
          port: state.forwardPort,
          pathname: `/session/${encodeURIComponent(state.sessionId)}/source`,
          timeoutMs: background
            ? Math.min(
              this.httpTimeoutMs,
              positiveInteger(ctx.uia2BackgroundSourceTimeoutMs, this.backgroundSourceTimeoutMs),
            )
            : this.httpTimeoutMs,
          signal: ctx.signal,
        });
        const xml = payload?.value;
        if (typeof xml !== 'string' || !/^\s*(?:<\?xml\b[^>]*>\s*)?<hierarchy(?:\s|>)/i.test(xml)) {
          throw providerError('uia2_invalid_source', 'UiAutomator2 server returned an invalid hierarchy');
        }
        return xml;
      } catch (error) {
        if (background) {
          // Request cancellation says nothing about server health. A slow
          // source is also ambiguous, so defer one short /status probe to the
          // next caller. Only definite protocol/transport/response failures
          // invalidate the retained session immediately.
          const health = backgroundFailureHealth(error);
          if (health === 'stale') {
            state.stale = true;
            state.livenessProbeRequired = false;
          } else if (health === 'probe') {
            state.livenessProbeRequired = true;
          }
          const timedOut = isProviderSourceTimeout(error);
          const wrapped = providerError(
            timedOut ? 'uia2_background_source_timeout' : (error.code || 'uia2_provider_unavailable'),
            timedOut
              ? `Background UiAutomator2 source exceeded its ${Math.min(
                this.httpTimeoutMs,
                positiveInteger(ctx.uia2BackgroundSourceTimeoutMs, this.backgroundSourceTimeoutMs),
              )}ms budget`
              : `Background UiAutomator2 source failed; restart was deferred to the next caller: ${error.message || String(error)}`,
            error,
          );
          wrapped.deferred = true;
          throw wrapped;
        }
        if (isPermanentProviderError(error) || attempt > 0) {
          const wrapped = providerError(
            error.code || 'uia2_provider_unavailable',
            `UiAutomator2 provider could not capture a source: ${error.message || String(error)}`,
            error,
          );
          if (error.permanent) wrapped.permanent = true;
          throw wrapped;
        }
        firstError = error;
        await this.disposeState(state);
      }
    }
    throw providerError('uia2_provider_unavailable', 'UiAutomator2 provider could not capture a source', firstError);
  }

  async ensureSession(state, ctx) {
    if (state.sessionId && state.forwardPort && !state.stale) {
      if (!state.livenessProbeRequired) return;
      if (await this.retainedSessionIsAlive(state, ctx)) {
        state.livenessProbeRequired = false;
        return;
      }
      state.stale = true;
      state.livenessProbeRequired = false;
    }
    // Tear down every retained runtime handle before allocating a replacement,
    // otherwise startSession overwrites forwardPort and leaks the old forward.
    if (state.sessionId || state.forwardPort) {
      await this.disposeState(state);
    }
    await this.withSetupLease(ctx, async (leasedCtx) => {
      if (state.sessionId && state.forwardPort && !state.stale && !state.livenessProbeRequired) return;
      await this.startSession(state, leasedCtx);
    });
  }

  async retainedSessionIsAlive(state, ctx) {
    try {
      await this.requestJson({
        method: 'GET',
        port: state.forwardPort,
        pathname: '/status',
        timeoutMs: Math.min(
          this.httpTimeoutMs,
          positiveInteger(ctx.uia2LivenessProbeTimeoutMs, this.livenessProbeTimeoutMs),
        ),
        signal: ctx.signal,
      });
      return true;
    } catch (error) {
      // Preserve a request-owned cancellation and leave the health probe
      // pending for a future caller; it must not trigger teardown.
      if (isProviderRequestAbort(error)) throw error;
      return false;
    }
  }

  async startSession(state, ctx) {
    const serverPackage = await this.loadServerPackage();
    const sdk = await this.androidApiLevel(ctx);
    if (sdk < MIN_ANDROID_API) {
      const error = providerError(
        'uia2_unsupported_android_api',
        `UiAutomator2 server ${serverPackage.version} requires Android API ${MIN_ANDROID_API}+; device reports API ${sdk}`,
      );
      error.permanent = true;
      throw error;
    }

    const forward = await this.runAdb(ctx, ['forward', 'tcp:0', `tcp:${DEVICE_PORT}`]);
    const forwardPort = Number(String(forward?.stdout || '').trim());
    if (!Number.isInteger(forwardPort) || forwardPort <= 0) {
      throw providerError('uia2_forward_failed', 'ADB did not return a dynamic UiAutomator2 host port');
    }
    state.forwardPort = forwardPort;
    try {
      // Observation and action only attach to a helper that is already
      // serving HTTP. `am instrument`, force-stop, dumpsys, and `pm path`
      // all occupy OPPO adbd on this serial.
      if (!await this.retainedSessionIsAlive(state, ctx)) {
        const error = providerError(
          'uia2_helper_not_running',
          'UiAutomator2 helper is not serving HTTP; Bridge will not start instrumentation',
        );
        error.permanent = true;
        throw error;
      }
      const created = await this.requestJson({
        method: 'POST',
        port: state.forwardPort,
        pathname: '/session',
        timeoutMs: this.httpTimeoutMs,
        signal: ctx.signal,
        body: {
          capabilities: {
            firstMatch: [{}],
            alwaysMatch: {},
          },
        },
      });
      state.sessionId = sessionIdFrom(created);
      if (!state.sessionId) {
        throw providerError('uia2_session_failed', 'UiAutomator2 server did not return a session id');
      }
      state.stale = false;
      state.livenessProbeRequired = false;
    } catch (error) {
      await this.disposeState(state);
      throw error;
    }
  }

  async androidApiLevel(ctx) {
    let result;
    try {
      result = await this.runAdb(ctx, ['shell', 'getprop', 'ro.build.version.sdk']);
    } catch (error) {
      throw providerError('uia2_provider_unavailable', `Cannot read Android API level: ${error.message || error}`, error);
    }
    const sdk = Number(String(result?.stdout || '').trim());
    if (!Number.isInteger(sdk) || sdk <= 0) {
      throw providerError('uia2_provider_unavailable', 'Cannot determine Android API level');
    }
    return sdk;
  }

  async ensureServerPackages(ctx, serverPackage) {
    const mainMatches = await this.isPackageCurrent(
      ctx,
      SERVER_PACKAGE_ID,
      serverPackage.serverApkSha256,
    );
    const testMatches = await this.isPackageCurrent(
      ctx,
      SERVER_TEST_PACKAGE_ID,
      serverPackage.testApkSha256,
    );
    try {
      if (!mainMatches) {
        await this.installApk(ctx, serverPackage.serverApkPath);
      }
      if (!mainMatches || !testMatches) {
        await this.installApk(ctx, serverPackage.testApkPath);
      }
    } catch (error) {
      const wrapped = providerError(
        'uia2_install_failed',
        `Cannot install UiAutomator2 server ${serverPackage.version}: ${error.message || String(error)}`,
        error,
      );
      wrapped.permanent = true;
      throw wrapped;
    }
  }

  async isPackageCurrent(ctx, packageId, expectedSha256) {
    if (!expectedSha256) return false;
    try {
      const result = await this.runAdb(ctx, ['shell', 'pm', 'path', packageId]);
      const devicePath = /^package:(.+)$/m.exec(String(result?.stdout || ''))?.[1]?.trim();
      if (!devicePath) return false;
      const digest = await this.runAdb(ctx, ['shell', 'sha256sum', devicePath]);
      const installedSha256 = /^([a-fA-F0-9]{16,})\s/.exec(String(digest?.stdout || ''))?.[1];
      return installedSha256?.toLowerCase() === String(expectedSha256).toLowerCase();
    } catch (_) {
      return false;
    }
  }

  async installApk(ctx, apkPath) {
    const result = await this.runAdb(ctx, ['install', '-r', '-t', apkPath]);
    if (!/Success/i.test(String(result?.stdout || ''))) {
      throw new Error(String(result?.stderr || result?.stdout || 'adb install failed').trim());
    }
  }

  async disposeState(state) {
    const sessionId = state.sessionId;
    const forwardPort = state.forwardPort;
    const cleanupCtx = {
      ...state.ctx,
      signal: null,
      adbTimeoutMs: this.cleanupAdbTimeoutMs,
      adbKillGraceMs: this.cleanupAdbKillGraceMs,
      adbSerialQueueWaitMs: this.cleanupAdbTimeoutMs,
      adbSerialPriority: 'normal',
      adbTimeoutRecovery: false,
    };
    state.sessionId = null;
    state.forwardPort = null;
    state.stale = false;
    state.livenessProbeRequired = false;
    if (sessionId && forwardPort) {
      try {
        await this.requestJson({
          method: 'DELETE',
          port: forwardPort,
          pathname: `/session/${encodeURIComponent(sessionId)}`,
          timeoutMs: Math.min(this.httpTimeoutMs, this.cleanupHttpTimeoutMs),
        });
      } catch (_) {
        // The server may already be gone; host-forward cleanup still runs.
      }
    }
    let closeError = null;
    if (forwardPort) {
      try {
        await this.withCleanupLease(cleanupCtx, async (leasedCtx) => {
          await this.runCleanupAdb(leasedCtx, ['forward', '--remove', `tcp:${forwardPort}`]);
        });
      } catch (error) {
        closeError ||= error;
      }
    }
    if (closeError) throw closeError;
  }

  async runCleanupAdb(ctx, args) {
    const controller = new AbortController();
    const commandCtx = {
      ...ctx,
      signal: controller.signal,
      adbTimeoutMs: this.cleanupAdbTimeoutMs,
      adbKillGraceMs: this.cleanupAdbKillGraceMs,
      adbTimeoutRecovery: false,
    };
    const operation = Promise.resolve().then(() => this.runAdb(commandCtx, args));
    const first = await settleWithin(operation, this.cleanupAdbTimeoutMs);
    if (first.status === 'fulfilled') return first.value;
    if (first.status === 'rejected') throw first.reason;

    controller.abort(providerError(
      'uia2_cleanup_timeout',
      `UiAutomator2 cleanup ADB timed out after ${this.cleanupAdbTimeoutMs}ms`,
    ));
    const terminated = await settleWithin(
      operation,
      this.cleanupAdbKillGraceMs + 50,
    );
    throw providerError(
      'uia2_cleanup_timeout',
      `UiAutomator2 cleanup ADB timed out after ${this.cleanupAdbTimeoutMs}ms`,
      terminated.status === 'rejected' ? terminated.reason : undefined,
    );
  }

}

function providerStateContext(ctx = {}) {
  return {
    adb: ctx.adb || 'adb',
    serial: ctx.serial || '',
  };
}

function providerPriority(value) {
  const normalized = String(value || 'normal').trim().toLowerCase();
  return normalized === 'foreground' || normalized === 'background' ? normalized : 'normal';
}

function providerPriorityRank(priority) {
  if (priority === 'foreground') return 2;
  if (priority === 'background') return 0;
  return 1;
}

function highestPriorityProviderWaiter(waiters) {
  let selected = null;
  for (const waiter of waiters) {
    if (
      !selected
      || providerPriorityRank(waiter.priority) > providerPriorityRank(selected.priority)
      || (
        providerPriorityRank(waiter.priority) === providerPriorityRank(selected.priority)
        && waiter.sequence < selected.sequence
      )
    ) {
      selected = waiter;
    }
  }
  return selected;
}

function isProviderSourceTimeout(error) {
  return error?.code === 'uia2_http_timeout'
    || error?.code === 'ETIMEDOUT'
    || /timed?\s*out|timeout/i.test(String(error?.message || ''));
}

function isProviderRequestAbort(error) {
  return error?.code === 'uia2_aborted'
    || error?.code === 'ABORT_ERR'
    || error?.name === 'AbortError';
}

function backgroundFailureHealth(error) {
  if (isProviderRequestAbort(error)) return 'unchanged';
  if (isProviderSourceTimeout(error)) return 'probe';
  return 'stale';
}

function settleWithin(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    Promise.resolve(promise).then(
      (value) => finish({ status: 'fulfilled', value }),
      (reason) => finish({ status: 'rejected', reason }),
    );
  });
}

async function loadServerPackage() {
  const server = await import('appium-uiautomator2-server');
  return {
    version: server.version,
    serverApkPath: server.SERVER_APK_PATH,
    testApkPath: server.TEST_APK_PATH,
    serverApkSha256: await sha256File(server.SERVER_APK_PATH),
    testApkSha256: await sha256File(server.TEST_APK_PATH),
  };
}

async function sha256File(filePath) {
  const contents = await fs.promises.readFile(filePath);
  return crypto.createHash('sha256').update(contents).digest('hex');
}

function requestJson({ method = 'GET', port, pathname, body, timeoutMs = 10_000, signal = null }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(providerError('uia2_aborted', 'UiAutomator2 request was aborted'));
      return;
    }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    let abort = null;
    const cleanup = () => {
      if (signal && abort) signal.removeEventListener('abort', abort);
    };
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: payload ? {
        'content-type': 'application/json',
        'content-length': payload.length,
      } : undefined,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        cleanup();
        const text = Buffer.concat(chunks).toString('utf8');
        if ((response.statusCode || 500) >= 400) {
          const error = new Error(`UiAutomator2 HTTP ${response.statusCode}: ${text}`);
          error.code = 'uia2_http_error';
          reject(error);
          return;
        }
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch (error) {
          reject(providerError('uia2_invalid_json', 'UiAutomator2 returned invalid JSON', error));
        }
      });
      response.on('error', (error) => {
        cleanup();
        reject(error);
      });
    });
    abort = () => request.destroy(providerError('uia2_aborted', 'UiAutomator2 request was aborted'));
    if (signal) signal.addEventListener('abort', abort, { once: true });
    request.setTimeout(timeoutMs, () => request.destroy(providerError('uia2_http_timeout', `UiAutomator2 HTTP timed out after ${timeoutMs}ms`)));
    request.on('error', (error) => {
      cleanup();
      reject(error);
    });
    if (payload) request.write(payload);
    request.end();
  });
}

function sessionIdFrom(payload) {
  return payload?.sessionId
    || payload?.value?.sessionId
    || payload?.value?.capabilities?.sessionId
    || null;
}

function isPermanentProviderError(error) {
  return error?.permanent === true
    || error?.code === 'uia2_unsupported_android_api'
    || error?.code === 'uia2_aborted'
    || error?.code === 'uia2_helper_not_running';
}

function providerError(code, message, cause = undefined) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

module.exports = {
  AndroidUia2Provider,
  DEVICE_PORT,
  MIN_ANDROID_API,
  SERVER_PACKAGE_ID,
  SERVER_TEST_PACKAGE_ID,
};
