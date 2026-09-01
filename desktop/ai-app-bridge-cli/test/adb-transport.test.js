const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { getEventListeners } = require('node:events');

const {
  adb,
  adbBinaryToFile,
  androidCommandContext,
  executeCommand,
} = require('../bin/ai-app-bridge');

function createFakeAdb(directory) {
  const executable = path.join(directory, 'fake-adb');
  fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const statePath = path.join(__dirname, 'state');
fs.appendFileSync(statePath + '.calls', JSON.stringify(args) + '\\n');

const hang = () => {
  process.on('SIGTERM', () => {
    fs.appendFileSync(statePath + '.signals', 'SIGTERM\\n');
  });
  setInterval(() => {}, 1000);
};

if (
  fs.existsSync(statePath + '.transport-wedged')
  && (args.includes('reconnect') || (args.includes('shell') && args.at(-1) === 'true'))
) {
  hang();
  return;
}

if (
  fs.existsSync(statePath + '.needs-reconnect')
  && args.includes('shell')
  && args.at(-1) === 'true'
) {
  hang();
  return;
}

if (fs.existsSync(statePath + '.needs-reconnect') && args.includes('reconnect')) {
  fs.unlinkSync(statePath + '.needs-reconnect');
  process.stdout.write('reconnecting');
  return;
}

if (args.includes('overlap')) {
  const lockPath = statePath + '.lock';
  let ownsLock = false;
  try {
    const descriptor = fs.openSync(lockPath, 'wx');
    fs.closeSync(descriptor);
    ownsLock = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    fs.writeFileSync(statePath + '.overlap', 'overlap');
  }
  setTimeout(() => {
    if (ownsLock) {
      try { fs.unlinkSync(lockPath); } catch (_) {}
    }
    process.stdout.write('ok');
  }, 180);
  return;
}

if (args.includes('linger')) {
  fs.writeFileSync(statePath + '.pid', String(process.pid));
  process.on('SIGTERM', () => {
    fs.appendFileSync(statePath + '.signals', 'SIGTERM\\n');
  });
  setTimeout(() => process.exit(0), 10000);
  return;
}

process.stdout.write('ok');
`, { mode: 0o755 });
  return executable;
}

function temporaryFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-adb-transport-'));
  return {
    directory,
    adbPath: createFakeAdb(directory),
    statePath: path.join(directory, 'state'),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    throw error;
  }
}

function supportsPosixChildSignals(t) {
  if (process.platform !== 'win32') return true;
  t.skip('the deterministic fake ADB and signal lifecycle fixture is POSIX-only');
  return false;
}

async function waitForFile(filePath, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function adbCalls(statePath) {
  if (!fs.existsSync(`${statePath}.calls`)) return [];
  return fs.readFileSync(`${statePath}.calls`, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('serializes shell and exec-out ADB work for the same Android serial', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const ctx = {
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    serial: 'SERIAL-ONE',
  };
  const screenshotPath = path.join(fixture.directory, 'screen.png');

  await Promise.all([
    adb(ctx, ['shell', 'overlap', fixture.statePath]),
    adbBinaryToFile(ctx, ['exec-out', 'overlap', fixture.statePath], screenshotPath),
  ]);

  assert.equal(fs.existsSync(`${fixture.statePath}.overlap`), false);
  assert.equal(fs.readFileSync(screenshotPath, 'utf8'), 'ok');
});

test('foreground mutations overtake queued background evidence on the same serial', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const base = {
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    serial: 'SERIAL-PRIORITY',
  };

  const blocker = adb(base, ['shell', 'overlap', fixture.statePath]);
  const background = adb({
    ...base,
    adbSerialPriority: 'background',
  }, ['exec-out', 'background-evidence']);
  const foreground = adb({
    ...base,
    adbSerialPriority: 'foreground',
  }, ['shell', 'input', 'tap', '1', '1']);

  await Promise.all([blocker, background, foreground]);
  const calls = adbCalls(fixture.statePath);
  const backgroundIndex = calls.findIndex((args) => args.includes('background-evidence'));
  const foregroundIndex = calls.findIndex((args) => args.includes('input'));
  assert.ok(foregroundIndex >= 0 && foregroundIndex < backgroundIndex, JSON.stringify(calls));
});

test('an idle grace keeps new background evidence from racing the next foreground mutation', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const base = {
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    adbBackgroundIdleMs: 120,
    serial: 'SERIAL-IDLE-GRACE',
  };

  const background = adb({
    ...base,
    adbSerialPriority: 'background',
  }, ['exec-out', 'background-after-idle']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const foreground = executeCommand('keyevent', {
    ...base,
    keyCode: 3,
  });

  await Promise.all([background, foreground]);
  const calls = adbCalls(fixture.statePath);
  const backgroundIndex = calls.findIndex((args) => args.includes('background-after-idle'));
  const foregroundIndex = calls.findIndex((args) => args.includes('keyevent'));
  assert.ok(foregroundIndex >= 0 && foregroundIndex < backgroundIndex, JSON.stringify(calls));
});

test('background evidence that cannot reach idle is deferred without dispatch', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const base = {
    adb: fixture.adbPath,
    // The foreground blocker is a Node-based fake ADB process. Under the full
    // parallel suite its process startup can exceed two seconds; keep the
    // background request's 60ms queue budget below as the actual assertion.
    adbTimeoutMs: 5_000,
    serial: 'SERIAL-DEFERRED-EVIDENCE',
  };

  const blocker = adb(base, ['shell', 'overlap', fixture.statePath]);
  await assert.rejects(
    adb({
      ...base,
      adbTimeoutMs: 60,
      adbSerialPriority: 'background',
    }, ['exec-out', 'deferred-evidence']),
    (error) => error?.code === 'adb_background_evidence_deferred'
      && error.deferred === true
      && error.mutationDispatched === false,
  );
  await blocker;
  assert.equal(adbCalls(fixture.statePath).some((args) => args.includes('deferred-evidence')), false);
});

test('a timed-out background evidence command never reconnects the shared device transport', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      // Background work first observes the idle grace. This fixture launches a
      // fresh Node process as fake ADB, so keep process-startup scheduling noise
      // out of the transport-recovery assertion under full-suite CPU load.
      adbTimeoutMs: 5_000,
      adbKillGraceMs: 120,
      adbTimeoutRecovery: true,
      adbTimeoutRecoveryMs: 1_000,
      adbSerialPriority: 'background',
      serial: 'SERIAL-BACKGROUND-TIMEOUT',
    }, ['shell', 'linger', fixture.statePath]),
    (error) => (
      error?.code === 'adb_timeout'
      && error.adbRecovery?.attempted === false
      && error.adbRecovery?.reason === 'background_evidence_must_not_reset_transport'
    ),
  );

  const calls = adbCalls(fixture.statePath);
  assert.equal(calls.filter((args) => args.includes('linger')).length, 1);
  assert.equal(calls.filter((args) => args.includes('reconnect')).length, 0);
  assert.equal(calls.filter((args) => args.includes('shell') && args.at(-1) === 'true').length, 0);
});

test('bounds the queued shell work for one serial', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const ctx = {
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    adbSerialQueueLimit: 1,
    serial: 'SERIAL-BOUNDED',
  };

  const first = adb(ctx, ['shell', 'overlap', fixture.statePath]);
  const second = adb(ctx, ['shell', 'overlap', fixture.statePath]);
  await assert.rejects(
    adb(ctx, ['shell', 'overlap', fixture.statePath]),
    (error) => error && error.code === 'adb_serial_queue_saturated',
  );
  await Promise.all([first, second]);
});

test('ADB timeout escalates TERM to KILL and rejects only after the child closes', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const startedAt = Date.now();

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 800,
      adbKillGraceMs: 120,
      adbTimeoutRecovery: false,
      serial: 'SERIAL-TIMEOUT',
    }, ['shell', 'linger', fixture.statePath]),
    (error) => error && error.code === 'adb_timeout',
  );

  const elapsedMs = Date.now() - startedAt;
  const pid = Number(fs.readFileSync(`${fixture.statePath}.pid`, 'utf8'));
  assert.match(fs.readFileSync(`${fixture.statePath}.signals`, 'utf8'), /SIGTERM/);
  assert.equal(processIsAlive(pid), false);
  assert.ok(elapsedMs >= 890, `expected TERM grace before KILL, got ${elapsedMs}ms`);
  assert.ok(elapsedMs < 1_400, `expected bounded cleanup, got ${elapsedMs}ms`);
});

test('ADB cancellation also gives TERM a grace period before KILL', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const controller = new AbortController();
  const pending = adb({
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    adbKillGraceMs: 100,
    serial: 'SERIAL-CANCEL',
    signal: controller.signal,
  }, ['shell', 'linger', fixture.statePath]);
  await waitForFile(`${fixture.statePath}.pid`);
  controller.abort(new Error('execution cancelled'));

  await assert.rejects(
    pending,
    (error) => error && error.code === 'ABORT_ERR',
  );

  const pid = Number(fs.readFileSync(`${fixture.statePath}.pid`, 'utf8'));
  assert.match(fs.readFileSync(`${fixture.statePath}.signals`, 'utf8'), /SIGTERM/);
  assert.equal(processIsAlive(pid), false);
});

test('explicit opt-in recovers a timed-out shell transport without replaying the command', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  fs.writeFileSync(`${fixture.statePath}.needs-reconnect`, 'wedged');

  let timeoutError;
  try {
    await adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 800,
      adbKillGraceMs: 120,
      adbTimeoutRecovery: true,
      adbTimeoutRecoveryMs: 2_000,
      serial: 'SERIAL-RECOVERY',
    }, ['shell', 'linger', fixture.statePath]);
    assert.fail('the original shell command must remain timed out');
  } catch (error) {
    timeoutError = error;
  }

  assert.equal(timeoutError.code, 'adb_timeout');
  assert.equal(timeoutError.adbRecovery?.attempted, true);
  assert.equal(timeoutError.adbRecovery?.ready, true);
  const calls = adbCalls(fixture.statePath);
  assert.equal(calls.filter((args) => args.includes('linger')).length, 1);
  const reconnectIndex = calls.findIndex((args) => args.at(-1) === 'reconnect');
  const preflightIndex = calls.findIndex((args) => args.includes('shell') && args.at(-1) === 'true');
  assert.ok(preflightIndex >= 0 && preflightIndex < reconnectIndex);
  assert.equal(calls.filter((args) => args.at(-1) === 'reconnect').length, 1);
  assert.ok(calls.some((args) => args.includes('shell') && args.at(-1) === 'true'));
  for (const args of calls.filter((value) => value.includes('reconnect') || value.at(-1) === 'true')) {
    assert.deepEqual(args.slice(0, 2), ['-s', 'SERIAL-RECOVERY']);
  }
});

test('does not reconnect when a post-timeout shell health probe is already ready', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 800,
      adbKillGraceMs: 120,
      adbTimeoutRecovery: true,
      adbTimeoutRecoveryMs: 1_000,
      serial: 'SERIAL-HEALTHY',
    }, ['shell', 'linger', fixture.statePath]),
    (error) => (
      error?.code === 'adb_timeout'
      && error.adbRecovery?.ready === true
      && error.adbRecovery?.reconnect?.attempted === false
    ),
  );

  const calls = adbCalls(fixture.statePath);
  assert.equal(calls.filter((args) => args.includes('linger')).length, 1);
  assert.equal(calls.filter((args) => args.includes('reconnect')).length, 0);
  assert.equal(calls.filter((args) => args.includes('shell') && args.at(-1) === 'true').length, 1);
});

test('bounds failed reconnect recovery and preserves the original timeout', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  fs.writeFileSync(`${fixture.statePath}.transport-wedged`, 'wedged');
  const startedAt = Date.now();

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 800,
      adbKillGraceMs: 120,
      adbTimeoutRecovery: true,
      adbTimeoutRecoveryMs: 500,
      serial: 'SERIAL-WEDGED',
    }, ['shell', 'linger', fixture.statePath]),
    (error) => (
      error?.code === 'adb_timeout'
      && error.adbRecovery?.attempted === true
      && error.adbRecovery?.ready === false
    ),
  );

  assert.ok(Date.now() - startedAt < 1_800, 'recovery must have its own bounded deadline');
  assert.equal(adbCalls(fixture.statePath).filter((args) => args.includes('linger')).length, 1);
});

test('queue wait and child execution share one end-to-end ADB budget', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const first = adb({
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    serial: 'SERIAL-DEADLINE',
  }, ['shell', 'overlap', fixture.statePath]);
  const startedAt = Date.now();

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 120,
      serial: 'SERIAL-DEADLINE',
    }, ['shell', 'must-not-start', fixture.statePath]),
    (error) => error?.code === 'adb_serial_queue_timeout',
  );

  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 90 && elapsedMs < 260, `queue exceeded one budget: ${elapsedMs}ms`);
  await first;
  assert.equal(adbCalls(fixture.statePath).some((args) => args.includes('must-not-start')), false);
});

test('partial queue wait is subtracted from the child timeout budget', async (t) => {
  if (!supportsPosixChildSignals(t)) return;
  const fixture = temporaryFixture();
  t.after(fixture.cleanup);
  const first = adb({
    adb: fixture.adbPath,
    adbTimeoutMs: 2_000,
    serial: 'SERIAL-SHARED-BUDGET',
  }, ['shell', 'overlap', fixture.statePath]);
  const startedAt = Date.now();

  await assert.rejects(
    adb({
      adb: fixture.adbPath,
      adbTimeoutMs: 1_200,
      adbKillGraceMs: 100,
      adbTimeoutRecovery: false,
      serial: 'SERIAL-SHARED-BUDGET',
    }, ['shell', 'linger', fixture.statePath]),
    (error) => ['adb_timeout', 'adb_serial_queue_timeout'].includes(error?.code),
  );

  assert.ok(Date.now() - startedAt < 1_500, 'queue wait and child execution used separate budgets');
  await first;
});

test('ADB timeout recovery is opt-in in the public Android command context', () => {
  const defaultContext = androidCommandContext();
  const optedInContext = androidCommandContext({ adbTimeoutRecovery: true });
  const modulePath = require.resolve('../bin/ai-app-bridge');
  const environmentOptIn = execFileSync(process.execPath, [
    '-e',
    `const { androidCommandContext } = require(${JSON.stringify(modulePath)}); process.stdout.write(String(androidCommandContext().adbTimeoutRecovery));`,
  ], {
    encoding: 'utf8',
    env: { ...process.env, AI_APP_BRIDGE_ADB_TIMEOUT_RECOVERY: 'true' },
  });

  assert.equal(defaultContext.adbTimeoutRecovery, false);
  assert.equal(optedInContext.adbTimeoutRecovery, true);
  assert.equal(environmentOptIn, 'true');
  defaultContext.releaseSignal();
  optedInContext.releaseSignal();
});

test('android command context preserves track, execution, and shutdown abort signals', () => {
  const track = new AbortController();
  const execution = new AbortController();
  const shutdown = new AbortController();
  const executionCtx = androidCommandContext({
    signal: track.signal,
    executionContext: { signal: execution.signal },
    shutdownSignal: shutdown.signal,
  });
  assert.equal(getEventListeners(track.signal, 'abort').length, 1);
  assert.equal(getEventListeners(execution.signal, 'abort').length, 1);
  assert.equal(getEventListeners(shutdown.signal, 'abort').length, 1);

  execution.abort(new Error('execution cancelled'));
  assert.equal(executionCtx.signal.aborted, true);
  assert.equal(getEventListeners(track.signal, 'abort').length, 0);
  assert.equal(getEventListeners(execution.signal, 'abort').length, 0);
  assert.equal(getEventListeners(shutdown.signal, 'abort').length, 0);
  executionCtx.releaseSignal();

  const anotherTrack = new AbortController();
  const anotherExecution = new AbortController();
  const anotherShutdown = new AbortController();
  const trackCtx = androidCommandContext({
    signal: anotherTrack.signal,
    executionContext: { signal: anotherExecution.signal },
    shutdownSignal: anotherShutdown.signal,
  });
  anotherTrack.abort(new Error('capture superseded'));
  assert.equal(trackCtx.signal.aborted, true);
  trackCtx.releaseSignal();

  const cleanupTrack = new AbortController();
  const cleanupExecution = new AbortController();
  const cleanupShutdown = new AbortController();
  const cleanupCtx = androidCommandContext({
    signal: cleanupTrack.signal,
    executionContext: { signal: cleanupExecution.signal },
    shutdownSignal: cleanupShutdown.signal,
  });
  cleanupCtx.releaseSignal();
  assert.equal(getEventListeners(cleanupTrack.signal, 'abort').length, 0);
  assert.equal(getEventListeners(cleanupExecution.signal, 'abort').length, 0);
  assert.equal(getEventListeners(cleanupShutdown.signal, 'abort').length, 0);

  const shutdownTrack = new AbortController();
  const shutdownExecution = new AbortController();
  const shutdownController = new AbortController();
  const shutdownCtx = androidCommandContext({
    signal: shutdownTrack.signal,
    executionContext: { signal: shutdownExecution.signal },
    shutdownSignal: shutdownController.signal,
  });
  shutdownController.abort(new Error('server stopping'));
  assert.equal(shutdownCtx.signal.aborted, true);
  shutdownCtx.releaseSignal();
});
