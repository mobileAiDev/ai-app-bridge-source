'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  normalizePersistentFact,
  sanitizePersistentValue,
} = require('../bin/fact-codec');

test('canonical fact normalization removes credentials before any storage Adapter', () => {
  const normalized = normalizePersistentFact({
    partition: 'network',
    targetKey: 'android:device:com.example',
    app: { platform: 'android', token: 'app-token-secret' },
    runtimeEpoch: 'runtime-1',
    actionId: 'action-1',
    dedupeKey: 'capture-1',
    timestamps: { occurredAtMs: 100, observedAtMs: 110 },
    payload: {
      url: 'https://url-user:url-password@example.test/tokenpluginfile.php/path-token-secret/orders?token=url-secret&code=otp-secret&signature=sig-secret&view=summary',
      headers: {
        Authorization: 'Bearer header-secret',
        'X-API-Key': 'x-api-key-secret',
        Accept: 'application/json',
      },
      log: 'Cookie: session=cookie-secret',
      json: '{"password":"json-secret","safe":"retained"}',
      requestBody: '{"privateNote":"raw-request-secret"}',
      nested: { response_body: Buffer.from('raw-response-secret') },
    },
  }, 120);

  const encoded = JSON.stringify(normalized);
  assert.doesNotMatch(
    encoded,
    /app-token-secret|url-user|url-password|path-token-secret|url-secret|otp-secret|sig-secret|header-secret|x-api-key-secret|cookie-secret|json-secret|raw-request-secret|raw-response-secret/,
  );
  assert.match(normalized.payload.url, /tokenpluginfile\.php\/(?:\[|%5B)REDACTED(?:\]|%5D)/i);
  assert.equal(normalized.app.token, '[REDACTED]');
  assert.match(normalized.payload.url, /token=%5BREDACTED%5D/);
  assert.match(normalized.payload.url, /code=%5BREDACTED%5D/);
  assert.match(normalized.payload.url, /signature=%5BREDACTED%5D/);
  assert.equal(normalized.payload.headers.Authorization, '[REDACTED]');
  assert.equal(normalized.payload.headers['X-API-Key'], '[REDACTED]');
  assert.equal(normalized.payload.headers.Accept, 'application/json');
  assert.equal(JSON.parse(normalized.payload.json).safe, 'retained');
  assert.equal(normalized.payload.requestBody, undefined);
  assert.equal(normalized.payload.requestBodyOmitted, true);
  assert.equal(normalized.payload.requestBodyBytes, 36);
  assert.equal(normalized.payload.nested.response_body, undefined);
  assert.equal(normalized.payload.nested.responseBodyOmitted, true);
  assert.equal(normalized.payload.nested.responseBodyBytes, 19);
  assert.equal(normalized.timestamps.ingestedAtMs, 120);
  assert.match(normalized.dedupeKey, /^[A-Za-z0-9_-]{43}$/);
});

test('canonical URL projection redacts relative marker paths and unlabeled JWT segments', () => {
  const projected = sanitizePersistentValue({
    url: '/auth/code/path-code-secret/continue?view=summary',
    redirectUri: '/callback/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature-secret/done',
  });
  const encoded = JSON.stringify(projected);

  assert.doesNotMatch(encoded, /path-code-secret|eyJhbGci|eyJzdWI|signature-secret/);
  assert.match(projected.url, /\/auth\/code\/\[REDACTED\]\//);
  assert.match(projected.redirectUri, /\/callback\/\[REDACTED\]\/done/);
});

test('canonical projection converts buffers to metadata and rejects cycles', () => {
  assert.deepEqual(sanitizePersistentValue({ body: Buffer.from('private bytes') }), {
    body: { type: 'buffer', byteLength: 13 },
  });
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => sanitizePersistentValue(cyclic), /without cycles/);
});

test('canonical projection redacts secure Appium UiAutomator2 class-name XML', () => {
  const source = [
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>",
    '<hierarchy index="0" class="hierarchy" rotation="0" width="1080" height="2400">',
    '<android.widget.FrameLayout class="android.widget.FrameLayout" package="org.example" bounds="[0,0][1080,2400]">',
    '<android.widget.EditText class="android.widget.EditText" resource-id="org.example:id/password" text="real-password-secret" content-desc="private password" password="true" clickable="true" bounds="[40,300][1000,440]" />',
    '</android.widget.FrameLayout>',
    '</hierarchy>',
  ].join('');

  const projected = sanitizePersistentValue({ value: source });

  assert.doesNotMatch(projected.value, /real-password-secret|private password/);
  assert.match(projected.value, /text="\[REDACTED\]"/);
  assert.match(projected.value, /content-desc="\[REDACTED\]"/);
  assert.match(projected.value, /password="true"/);
});
