'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { runBridgeChecked, runGeneric } = require('../bin/mcp-server');

test('generic MCP run forwards top-level full page-summary mode and shaping budgets', async () => {
  let captured = null;
  const result = await runGeneric({
    command: 'page-summary',
    serial: 'device-1',
    packageName: 'com.example.app',
    captureMode: 'full',
    strictCoherence: false,
    fastCaptureDeadlineMs: 321,
    maxCoreElements: 5,
    maxContentBlocks: 6,
    maxTextCharacters: 700,
    maxTextBlockCharacters: 80,
  }, {
    executionCore: {
      execute: async (_command, args) => {
        captured = args;
        return { ok: true };
      },
    },
    rawRunner: async () => {
      assert.fail('the MCP argument-boundary test does not invoke provider capture');
    },
  });

  assert.equal(result.isError, false);
  assert.equal(captured.captureMode, 'full');
  assert.equal(captured.strictCoherence, false);
  assert.equal(captured.fastCaptureDeadlineMs, 321);
  assert.equal(captured.maxCoreElements, 5);
  assert.equal(captured.maxContentBlocks, 6);
  assert.equal(captured.maxTextCharacters, 700);
  assert.equal(captured.maxTextBlockCharacters, 80);
});

test('page-summary normalizes its default and decision aliases to the device-side fast contract', async () => {
  assert.equal(await capturedMode({}), 'fast');
  assert.equal(await capturedMode({ captureMode: 'decision' }), 'fast');
});

test('page-summary normalizes audit aliases and legacy strict coherence to full capture', async () => {
  assert.equal(await capturedMode({ captureMode: 'audit' }), 'full');
  assert.equal(await capturedMode({ strictCoherence: true }), 'full');
});

test('page-summary rejects unknown and contradictory capture modes before provider work', async () => {
  let executions = 0;
  const dependencies = {
    executionCore: {
      execute: async () => {
        executions += 1;
        return { ok: true };
      },
    },
    rawRunner: async () => {
      assert.fail('invalid capture mode must not reach the provider');
    },
  };

  const unknown = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'device-1',
    packageName: 'com.example.app',
    captureMode: 'host-compact',
  }, dependencies));
  assert.equal(unknown.error, 'invalid_page_summary_capture_mode');

  const contradictory = payloadOf(await runBridgeChecked('page-summary', {
    serial: 'device-1',
    packageName: 'com.example.app',
    captureMode: 'fast',
    strictCoherence: true,
  }, dependencies));
  assert.equal(contradictory.error, 'page_summary_capture_mode_conflict');
  assert.equal(executions, 0);
});

async function capturedMode(arguments_) {
  let captured = null;
  const result = await runBridgeChecked('page-summary', {
    serial: 'device-1',
    packageName: 'com.example.app',
    ...arguments_,
  }, {
    executionCore: {
      execute: async (_command, args) => {
        captured = args.captureMode;
        return { ok: true };
      },
    },
    rawRunner: async () => {
      assert.fail('the argument-boundary test does not invoke provider capture');
    },
  });
  assert.equal(result.isError, false);
  return captured;
}

function payloadOf(result) {
  return JSON.parse(result.content[0].text);
}
