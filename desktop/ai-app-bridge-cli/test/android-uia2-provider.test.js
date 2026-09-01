const assert = require('node:assert/strict');
const test = require('node:test');

const {
  AndroidUia2Provider,
} = require('../bin/android-uia2-provider');
const { uiaTree } = require('../bin/ai-app-bridge');

function providerHarness(options = {}) {
  const calls = [];
  let nextPort = 18200;
  let nextSession = 1;
  const serverVersion = options.serverVersion || '10.6.2';
  const serverInstalled = options.serverInstalled !== false;
  const testInstalled = options.testInstalled !== false;
  const expectedServerSha256 = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
  const expectedTestSha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const installedServerSha256 = options.installedServerSha256 === undefined
    ? expectedServerSha256
    : options.installedServerSha256;
  const installedTestSha256 = options.installedTestSha256 === undefined
    ? expectedTestSha256
    : options.installedTestSha256;
  const sdk = options.sdk || 35;
  let sourceFailures = Number(options.sourceFailures || 0);
  let setupLeaseActive = 0;
  let runtimeStarted = options.helperReady !== false;

  const runAdb = async (ctx, args) => {
    calls.push({
      kind: 'adb',
      args: [...args],
      ctx: { ...ctx },
      setupLeaseActive: setupLeaseActive > 0,
    });
    if (args.join(' ') === 'shell getprop ro.build.version.sdk') {
      return { stdout: `${sdk}\n`, stderr: '' };
    }
    if (args.join(' ') === 'shell pm path io.appium.uiautomator2.server') {
      return serverInstalled
        ? { stdout: 'package:/data/app/uia2/base.apk\n', stderr: '' }
        : { stdout: '', stderr: '' };
    }
    if (args.join(' ') === 'shell pm path io.appium.uiautomator2.server.test') {
      return testInstalled
        ? { stdout: 'package:/data/app/uia2-test/base.apk\n', stderr: '' }
        : { stdout: '', stderr: '' };
    }
    if (args[0] === 'shell' && args[1] === 'sha256sum') {
      const hash = String(args[2] || '').includes('uia2-test')
        ? installedTestSha256
        : installedServerSha256;
      return { stdout: `${hash}  ${args[2]}\n`, stderr: '' };
    }
    if (args[0] === 'install') {
      if (options.installFailure) throw new Error('INSTALL_FAILED_TEST_ONLY');
      return { stdout: 'Success\n', stderr: '' };
    }
    if (args[0] === 'forward' && args[1] === 'tcp:0') {
      const port = nextPort++;
      return { stdout: `${port}\n`, stderr: '' };
    }
    if (args[0] === 'forward' && args[1] === '--remove') {
      if (options.hangCleanupAdb) return new Promise(() => {});
      return { stdout: '', stderr: '' };
    }
    if (
      args[0] === 'shell'
      && args[1] === 'am'
      && args[2] === 'instrument'
    ) {
      runtimeStarted = true;
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected adb call: ${args.join(' ')}`);
  };

  const requestJson = async ({ method = 'GET', port, pathname, body }) => {
    calls.push({ kind: 'http', method, port, pathname, body, setupLeaseActive: setupLeaseActive > 0 });
    if (pathname === '/status') {
      if (!runtimeStarted) {
        const error = new Error('connect ECONNREFUSED');
        error.code = 'ECONNREFUSED';
        throw error;
      }
      return { value: { ready: true } };
    }
    if (pathname === '/session' && method === 'POST') {
      return { value: { sessionId: `session-${nextSession++}`, capabilities: {} } };
    }
    if (/^\/session\/session-\d+\/source$/.test(pathname)) {
      if (sourceFailures > 0) {
        sourceFailures -= 1;
        const error = new Error('socket hang up');
        error.code = options.sourceFailureCode || 'ECONNRESET';
        throw error;
      }
      return { value: '<hierarchy rotation="0"><node text="Ready" /></hierarchy>' };
    }
    if (/^\/session\/session-\d+$/.test(pathname) && method === 'DELETE') {
      return { value: null };
    }
    throw new Error(`unexpected HTTP call: ${method} ${pathname}`);
  };

  const serverPackage = {
    version: serverVersion,
    serverApkPath: '/fixtures/appium-uiautomator2-server.apk',
    testApkPath: '/fixtures/appium-uiautomator2-server-test.apk',
    serverApkSha256: expectedServerSha256,
    testApkSha256: expectedTestSha256,
  };

  return {
    calls,
    serverPackage,
    provider: new AndroidUia2Provider({
      runAdb,
      requestJson,
      sleep: async () => {},
      withSetupLease: async (ctx, action) => {
        if (options.rejectAbortedLease && ctx.signal?.aborted) {
          throw new Error('setup lease rejected an aborted command signal');
        }
        setupLeaseActive += 1;
        calls.push({ kind: 'lease-enter' });
        try {
          return await action({ ...ctx, uia2SetupLease: true });
        } finally {
          calls.push({ kind: 'lease-exit' });
          setupLeaseActive -= 1;
        }
      },
      withCleanupLease: async (ctx, action) => {
        calls.push({ kind: 'cleanup-lease-enter', ctx: { ...ctx } });
        return action({ ...ctx, uia2CleanupLease: true });
      },
      cleanupAdbTimeoutMs: options.cleanupAdbTimeoutMs,
      cleanupAdbKillGraceMs: options.cleanupAdbKillGraceMs,
      cleanupHttpTimeoutMs: options.cleanupHttpTimeoutMs,
      loadServerPackage: async () => serverPackage,
    }),
  };
}

function isInstrumentationLaunch(call) {
  return call.kind === 'adb'
    && call.args[0] === 'shell'
    && call.args[1] === 'am'
    && call.args[2] === 'instrument';
}

function isForceStop(call) {
  return call.kind === 'adb' && call.args.slice(0, 3).join(' ') === 'shell am force-stop';
}

function isPackageInspect(call) {
  if (call.kind !== 'adb') return false;
  const command = call.args.join(' ');
  return command.startsWith('shell dumpsys package')
    || command.startsWith('shell pm path ')
    || call.args[0] === 'shell' && call.args[1] === 'sha256sum'
    || call.args[0] === 'install';
}

test('uia2 source reuses one warm device session across repeated snapshots', async () => {
  const { provider, calls } = providerHarness();
  const ctx = { adb: 'adb', serial: 'device-1', adbTimeoutMs: 5_000 };

  const first = await provider.source(ctx);
  const second = await provider.source(ctx);

  assert.equal(first, '<hierarchy rotation="0"><node text="Ready" /></hierarchy>');
  assert.equal(second, first);
  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'adb' && call.args[0] === 'install').length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/session').length, 1);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname.endsWith('/source')).length, 2);
  assert.equal(calls.filter(isForceStop).length, 0);
  assert.equal(calls.filter(isPackageInspect).length, 0);
});

test('uia2 source attaches to a live helper without launching instrumentation', async () => {
  const { provider, calls } = providerHarness();

  await provider.source({ adb: 'adb', serial: 'device-attach-only' });

  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/status').length, 1);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/session').length, 1);
});

test('uia2 source fails closed when the helper is not serving HTTP', async () => {
  const { provider, calls } = providerHarness({ helperReady: false });

  await assert.rejects(
    provider.source({ adb: 'adb', serial: 'device-helper-down' }),
    (error) => error.code === 'uia2_helper_not_running' && error.permanent === true,
  );

  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
});

test('uia2 updates both server packages only when the installed server APK changed', async () => {
  const { provider, calls, serverPackage } = providerHarness({
    installedServerSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  });

  await provider.ensureServerPackages({ adb: 'adb', serial: 'device-version' }, serverPackage);

  const installs = calls.filter((call) => call.kind === 'adb' && call.args[0] === 'install');
  assert.deepEqual(installs.map((call) => call.args.at(-1)), [
    '/fixtures/appium-uiautomator2-server.apk',
    '/fixtures/appium-uiautomator2-server-test.apk',
  ]);
});

test('uia2 installs only the missing test package when the server APK already matches', async () => {
  const { provider, calls, serverPackage } = providerHarness({ testInstalled: false });

  await provider.ensureServerPackages({ adb: 'adb', serial: 'device-test-missing' }, serverPackage);

  const installs = calls.filter((call) => call.kind === 'adb' && call.args[0] === 'install');
  assert.deepEqual(installs.map((call) => call.args.at(-1)), [
    '/fixtures/appium-uiautomator2-server-test.apk',
  ]);
});

test('uia2 replaces a stale test APK whose device checksum does not match the bundled APK', async () => {
  const { provider, calls, serverPackage } = providerHarness({
    installedTestSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  });

  await provider.ensureServerPackages({ adb: 'adb', serial: 'device-test-stale' }, serverPackage);

  const installs = calls.filter((call) => call.kind === 'adb' && call.args[0] === 'install');
  assert.deepEqual(installs.map((call) => call.args.at(-1)), [
    '/fixtures/appium-uiautomator2-server-test.apk',
  ]);
});

test('uia2 holds the setup lease through session creation but warm source reads stay off the ADB gate', async () => {
  const { provider, calls } = providerHarness();
  const ctx = { adb: 'adb', serial: 'device-lease' };

  await provider.source(ctx);
  await provider.source(ctx);

  assert.equal(calls.filter((call) => call.kind === 'lease-enter').length, 1);
  assert.equal(calls.find((call) => call.kind === 'http' && call.pathname === '/status').setupLeaseActive, true);
  assert.equal(calls.find((call) => call.kind === 'http' && call.pathname === '/session').setupLeaseActive, true);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname.endsWith('/source')).every((call) => !call.setupLeaseActive), true);
});

test('uia2 restarts one broken warm session and returns the fresh source', async () => {
  const { provider, calls } = providerHarness({ sourceFailures: 1 });

  const xml = await provider.source({ adb: 'adb', serial: 'device-restart' });

  assert.equal(xml, '<hierarchy rotation="0"><node text="Ready" /></hierarchy>');
  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
  assert.equal(calls.filter((call) => call.kind === 'http' && call.pathname === '/session').length, 2);
  assert.equal(calls.filter(isPackageInspect).length, 0);
  assert.equal(calls.filter(isForceStop).length, 0);
});

test('uia2 removes a broken instrumentation forward before starting its replacement', async () => {
  const { provider, calls } = providerHarness({ sourceFailures: 1 });
  const ctx = { adb: 'adb', serial: 'device-exited-forward' };

  await provider.source(ctx);

  const firstForward = calls.findIndex((call) => (
    call.kind === 'adb'
    && call.args[0] === 'forward'
    && call.args[1] === 'tcp:0'
  ));
  const removedFirstForward = calls.findIndex((call) => (
    call.kind === 'adb'
    && call.args.join(' ') === 'forward --remove tcp:18200'
  ));
  const secondForward = calls.findIndex((call, index) => (
    index > firstForward
    && call.kind === 'adb'
    && call.args[0] === 'forward'
    && call.args[1] === 'tcp:0'
  ));
  assert.ok(firstForward >= 0);
  assert.ok(removedFirstForward > firstForward, 'exited instrumentation forward was not removed');
  assert.ok(secondForward > removedFirstForward, 'replacement forward started before stale cleanup');

  await provider.closeAll();
});

test('uia2 does not restart instrumentation after the source request was aborted', async () => {
  const { provider, calls } = providerHarness({
    sourceFailures: 1,
    sourceFailureCode: 'uia2_aborted',
  });

  await assert.rejects(
    provider.source({ adb: 'adb', serial: 'device-source-abort' }),
    (error) => error.code === 'uia2_aborted',
  );

  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
});

test('uia2 rejects unsupported Android API without installing or starting instrumentation', async () => {
  const { provider, calls } = providerHarness({ sdk: 25 });

  await assert.rejects(
    provider.source({ adb: 'adb', serial: 'device-old' }),
    (error) => error.code === 'uia2_unsupported_android_api',
  );

  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'install'), false);
  assert.equal(calls.some(isInstrumentationLaunch), false);
});

test('uia2 exposes installation failure without attempting instrumentation startup', async () => {
  const { provider, calls, serverPackage } = providerHarness({ serverInstalled: false, installFailure: true });

  await assert.rejects(
    provider.ensureServerPackages({ adb: 'adb', serial: 'device-install-failure' }, serverPackage),
    (error) => error.code === 'uia2_install_failed' && /INSTALL_FAILED_TEST_ONLY/.test(error.message),
  );

  assert.equal(calls.some(isInstrumentationLaunch), false);
});

test('uia2 source attaches without inspecting or installing helper packages', async () => {
  const { provider, calls } = providerHarness({ serverInstalled: false, testInstalled: false });

  await provider.source({ adb: 'adb', serial: 'device-source-no-inspect' });

  assert.equal(calls.filter(isInstrumentationLaunch).length, 0);
  assert.equal(calls.filter(isPackageInspect).length, 0);
});

test('uia2 close removes the session and forward without stopping the device helper', async () => {
  const { provider, calls } = providerHarness();
  await provider.source({ adb: 'adb', serial: 'device-close' });

  await provider.closeAll();

  assert.equal(calls.some((call) => call.kind === 'http' && call.method === 'DELETE'), true);
  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'forward' && call.args[1] === '--remove'), true);
  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'uninstall'), false);
  assert.equal(calls.filter(isForceStop).length, 0);
  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'shell' && call.args[1] === 'pidof'), false);
});

test('uia2 host shutdown drops session forwards without force-stopping the device helper', async () => {
  const { provider, calls } = providerHarness();
  await provider.source({ adb: 'adb', serial: 'device-shutdown' });

  await provider.closeAll({ stopInstrumentation: false });

  assert.equal(calls.some((call) => call.kind === 'http' && call.method === 'DELETE'), true);
  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'forward' && call.args[1] === '--remove'), true);
  assert.equal(calls.filter(isForceStop).length, 0);
  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'shell' && call.args[1] === 'pidof'), false);
});

test('uia2 close uses a cleanup lease even when the original command signal is already aborted', async () => {
  const controller = new AbortController();
  const { provider, calls } = providerHarness({ rejectAbortedLease: true });
  await provider.source({ adb: 'adb', serial: 'device-aborted-close', signal: controller.signal });
  controller.abort();

  await provider.closeAll();

  assert.equal(calls.some((call) => call.kind === 'adb' && call.args[0] === 'forward' && call.args[1] === '--remove'), true);
});

test('uia2 close bounds a hung device cleanup and still removes the host forward', async () => {
  const { provider, calls } = providerHarness({
    hangCleanupAdb: true,
    cleanupAdbTimeoutMs: 25,
    cleanupAdbKillGraceMs: 10,
    cleanupHttpTimeoutMs: 10,
  });
  await provider.source({
    adb: 'adb',
    serial: 'device-hung-cleanup',
    adbTimeoutMs: 60_000,
    adbTimeoutRecovery: true,
  });

  const outcome = await Promise.race([
    provider.closeAll().then(() => 'settled', () => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('timed-out'), 200)),
  ]);

  assert.equal(outcome, 'settled');
  assert.equal(calls.some((call) => call.kind === 'cleanup-lease-enter'), true);
  const cleanupForward = calls.findLast((call) => (
    call.kind === 'adb' && call.args[0] === 'forward' && call.args[1] === '--remove'
  ));
  assert.ok(cleanupForward);
  assert.ok(cleanupForward.ctx.adbTimeoutMs <= 25);
  assert.equal(cleanupForward.ctx.adbTimeoutRecovery, false);
  assert.equal(calls.filter(isForceStop).length, 0);
});

test('uia-tree is removed and never issues adb or attaches a helper', async () => {
  let adbCalls = 0;
  await assert.rejects(
    uiaTree({ adb: 'adb', serial: 'device-provider-first' }, {
      uia2Provider: {
        source: async () => {
          throw new Error('Android UIA must not attach UiA2');
        },
      },
      runAdb: async () => {
        adbCalls += 1;
        throw new Error('Android UIA must not issue adb');
      },
    }),
    (error) => error?.code === 'uia_removed',
  );
  assert.equal(adbCalls, 0);
});
