'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { executeCommand } = require('../test-support/host-client');
const { createAdbHttpFixture } = require('../test-support/adb-http-fixture');

test('public READ_LOGS permission commands verify the grant before refreshing the matching SDK reader', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aab-read-logs-wire-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const serial = `read-logs-${randomUUID()}`, packageName = 'example.capture';
  const permission = 'android.permission.READ_LOGS';
  const stateFile = path.join(directory, 'state.json');
  const traceFile = path.join(directory, 'calls.jsonl');
  fs.writeFileSync(stateFile, JSON.stringify({ granted: false }));
  const requests = [];
  let rejectRefresh = false;
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); requests.push({ path: req.url, body });
    assert.equal(req.url, '/v1/logcat/refresh');
    assert.equal(body.uid, 1010488);
    assert.equal(body.granted, JSON.parse(fs.readFileSync(stateFile)).granted);
    res.end(JSON.stringify(rejectRefresh
      ? { ok: false, error: 'logcat_permission_state_changed' }
      : { ok: true, packageName, running: true, permissionGranted: body.granted, deviceAccessVerified: null }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const adb = createAdbHttpFixture({ directory, serial, port: server.address().port });
  const prelude = `
const fs = require('node:fs');
const shell = require(${JSON.stringify(require.resolve('../test-support/android-shell-fixture'))}).handleAndroidShellFixture(process.argv.slice(2));
if (shell.handled) process.exit(0);
const call = shell.args;
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(call)+'\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}));
if (call.includes('get-current-user')) { console.log('10'); process.exit(0); }
if (call.includes('dumpsys')) {
  console.log('Packages:\\n  Package [${packageName}] (abc):\\n    appId=10488\\n    requested permissions:\\n      ${permission}\\n    install permissions:\\n      ${permission}: granted='+state.granted+'\\n    User 10: installed=true');
  process.exit(0);
}
if (call.includes('pm')) {
  state.granted = call.includes('grant');
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state)); process.exit(0);
}
`;
  fs.writeFileSync(adb, fs.readFileSync(adb, 'utf8').replace('\n', '\n' + prelude));
  const args = { serial, packageName, permission, adb };
  const queried = await executeCommand('permission-state', args);
  assert.equal(queried.granted, false); assert.equal(requests.length, 0);
  const granted = await executeCommand('permission-grant', args);
  assert.equal(granted.verified, true, JSON.stringify(granted));
  assert.equal(granted.logcatCapture.running, true, JSON.stringify(granted));
  assert.equal(granted.logcatCapture.deviceAccessVerified, null);
  const revoked = await executeCommand('permission-revoke', args);
  assert.equal(revoked.verified, true); assert.equal(revoked.granted, false);
  assert.equal(revoked.logcatCapture.permissionGranted, false);
  rejectRefresh = true;
  const partial = await executeCommand('permission-grant', args);
  assert.equal(partial.verified, true); assert.equal(partial.granted, true);
  assert.equal(partial.logcatCapture.ok, false); assert.equal(partial.logcatCapture.error, 'logcat_permission_state_changed');
  assert.deepEqual(requests.map(row => row.body), [true, false, true].map(granted => ({ operation: 'refresh', uid: 1010488, granted })));
  const calls = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse).filter(call => call.includes('pm'));
  assert.equal(calls.length, 3, 'SDK failures must never replay a permission mutation');
  assert.ok(calls.every(call => call.includes('--user') && call.includes('10')));
});
