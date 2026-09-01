const assert = require('assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const { runWithFeedbackProbe } = require('../bin/feedback-probe');

test('auto feedback keeps the fast path to one command call', async () => {
  const calls = [];
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'auto' },
    runner: async (command) => { calls.push(command); return { ok: true }; },
  });
  assert.deepEqual(calls, ['tap']);
  assert.equal(output.observation, null);
});

test('feedback validation options never enter the primary dispatch arguments', async () => {
  let dispatchedArgs;
  await runWithFeedbackProbe({
    command: 'tap',
    args: {
      packageName: 'com.example.app',
      tapX: 10,
      tapY: 20,
      feedback: 'full',
      feedbackScreenshot: false,
      verification: 'effect',
      observer: 'on',
      observerChannels: ['events'],
    },
    maxWaitMs: 1,
    intervalMs: 1,
    sleep: async () => {},
    runner: async (command, args) => {
      if (command === 'tap') dispatchedArgs = args;
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'tree') return { ok: true, nodeCount: 1 };
      return { ok: true };
    },
  });

  assert.deepEqual(dispatchedArgs, {
    packageName: 'com.example.app',
    tapX: 10,
    tapY: 20,
  });
});

test('full feedback correlates post-action UI change events', async () => {
  const calls = [];
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap-text',
    args: { feedback: 'full', packageName: 'com.example.app' },
    sleep: async () => {},
    runner: async (command, args) => {
      calls.push({ command, args });
      if (command === 'events') {
        eventRead += 1;
        if (eventRead === 1) return { ok: true, items: [{ id: 10, category: 'app', name: 'before' }] };
        if (eventRead === 2) return { ok: true, items: [{ id: 11, category: 'ui', name: 'ui.changed', data: { dialog: 'open' } }] };
        if (eventRead === 3) return { ok: true, items: [{ id: 12, category: 'ui', name: 'ui.stable' }] };
        return { ok: true, items: [] };
      }
      return { ok: true, action: 'tap-text' };
    },
  });

  assert.equal(output.result.ok, true);
  assert.equal(output.observation.changed, true);
  assert.equal(output.observation.events.length, 1);
  assert.equal(output.observation.stableObserved, true);
  assert.equal(calls.find((call) => call.command === 'events' && call.args.sinceId)?.args.sinceId, 10);
  assert.equal(calls.some((call) => call.command === 'tree'), true);
  assert.equal(calls.some((call) => call.command === 'screenshot'), true);
  assert.equal(output.observation.snapshot.coherent, true);
  assert.equal(output.evidence.some((item) => item.command === 'tree'), true);
  assert.equal(output.evidence.some((item) => item.command === 'screenshot'), true);
});

test('full feedback keeps observing after the first transition and captures a delayed overlay', async () => {
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'com.example.app' },
    maxWaitMs: 900,
    intervalMs: 100,
    stabilityWindowMs: 300,
    sleep: async () => {},
    runner: async (command) => {
      if (command !== 'events') return { ok: true, action: 'tap' };
      eventRead += 1;
      if (eventRead === 1) return { ok: true, items: [{ id: 10, category: 'app', name: 'before' }] };
      if (eventRead === 2) {
        return { ok: true, items: [{ id: 11, category: 'ui', name: 'ui.changed', data: { page: 'checkout' } }] };
      }
      if (eventRead === 4) {
        return { ok: true, items: [{ id: 12, category: 'ui', name: 'ui.changed', data: { dialog: 'consent' } }] };
      }
      if (eventRead === 5) return { ok: true, items: [{ id: 13, category: 'ui', name: 'ui.stable' }] };
      return { ok: true, items: [] };
    },
  });

  assert.equal(output.observation.semanticChanged, true);
  assert.deepEqual(output.observation.events.map((event) => event.data), [
    { page: 'checkout' },
    { dialog: 'consent' },
  ]);
  assert.equal(output.observation.stableObserved, true);
  assert.ok(output.observation.waitedMs >= 600);
});

test('full feedback captures current tree and screenshot when no UI change arrives', async () => {
  const calls = [];
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'com.example.app' },
    maxWaitMs: 100,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      calls.push(command);
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'tree') return { ok: true, activity: 'MainActivity', nodeCount: 12 };
      if (command === 'screenshot') return { ok: true, path: '/tmp/evidence.png' };
      return { ok: true };
    },
  });

  assert.equal(output.observation.changed, false);
  assert.equal(output.observation.inconclusive, true);
  assert.equal(output.observation.fallback.tree.nodeCount, 12);
  assert.equal(output.observation.fallback.screenshot.path, '/tmp/evidence.png');
  assert.equal(calls.includes('tree'), true);
  assert.equal(calls.includes('screenshot'), true);
});

test('full feedback falls back to exact UIAutomator evidence for an app without an in-app bridge', async () => {
  const calls = [];
  const xml = [
    '<hierarchy>',
    '<node class="android.widget.FrameLayout" package="org.example.unintegrated" bounds="[0,0][1080,2400]">',
    '<node text="系统弹窗" class="android.widget.TextView" package="org.example.unintegrated" bounds="[20,100][800,200]" />',
    '<node text="允许" class="android.widget.Button" package="org.example.unintegrated" clickable="true" bounds="[700,1800][1040,1960]" />',
    '</node>',
    '</hierarchy>',
  ].join('');
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'org.example.unintegrated' },
    maxWaitMs: 1,
    intervalMs: 1,
    sleep: async () => {},
    runner: async (command) => {
      calls.push(command);
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'tree') throw new Error('bridge unavailable');
      if (command === 'uia-tree') return xml;
      if (command === 'screenshot') {
        return {
          ok: true,
          path: '/tmp/unintegrated.png',
          foreground: { packageName: 'org.example.unintegrated', activity: '.MainActivity' },
        };
      }
      return { ok: true };
    },
  });

  assert.equal(output.observation.snapshot.coherent, true);
  assert.deepEqual(output.observation.snapshot.page.coreElements.map((item) => item.label), ['允许']);
  assert.deepEqual(output.observation.snapshot.page.contentPreview.map((item) => item.text), ['系统弹窗']);
  assert.equal(calls.filter((command) => command === 'tree').length, 1);
  assert.equal(calls.filter((command) => command === 'uia-tree').length, 2);
  const rawFacts = output.evidence.filter((item) => item.command === 'uia-tree');
  assert.equal(rawFacts.length, 1);
  assert.equal(rawFacts[0].result.value, xml);
});

test('full feedback reports a mixed-generation tree and screenshot as an autonomous transition', async () => {
  let treeRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'launch-app',
    args: { feedback: 'full', packageName: 'org.example.app' },
    maxWaitMs: 1,
    intervalMs: 1,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'tree') {
        treeRead += 1;
        return treeRead === 1
          ? {
            ok: true,
            activity: 'OldInstallerActivity',
            nodes: [{ text: '安装完成', className: 'android.widget.TextView' }],
          }
          : {
            ok: true,
            activity: 'MainActivity',
            nodes: [{ text: 'LocalSend', className: 'android.widget.TextView' }],
          };
      }
      if (command === 'screenshot') {
        return {
          ok: true,
          path: '/tmp/new-page.png',
          foreground: { packageName: 'org.example.app', activity: 'MainActivity' },
        };
      }
      return { ok: true, action: 'launch-app' };
    },
  });

  assert.equal(output.observation.snapshot.coherent, false);
  assert.equal(output.observation.snapshot.transition.cause, 'autonomous');
  assert.equal(output.observation.snapshot.transition.reason, 'capture_generation_changed');
  assert.notEqual(
    output.observation.snapshot.transition.fromGeneration,
    output.observation.snapshot.transition.toGeneration,
  );
  assert.equal(output.observation.snapshot.page.generation, output.observation.snapshot.transition.toGeneration);
  assert.deepEqual(output.observation.snapshot.page.contentPreview.map((item) => item.text), ['LocalSend']);
  assert.equal(output.evidence.filter((item) => item.command === 'tree').length, 2);
  assert.equal(output.evidence.some((item) => item.command === 'screenshot'), true);
});

test('full feedback returns one bounded coherent page summary after the UI settles', async () => {
  const nodes = [
    { text: '新闻标题', className: 'android.widget.TextView', bounds: { left: 20, top: 20, right: 1000, bottom: 120 } },
    ...Array.from({ length: 30 }, (_, index) => ({
      text: `正文 ${index + 1} ${'内容'.repeat(80)}`,
      className: 'android.widget.TextView',
      bounds: { left: 20, top: 140 + index * 60, right: 1000, bottom: 190 + index * 60 },
    })),
    { text: '分享', className: 'android.widget.Button', clickable: true, bounds: { left: 800, top: 2200, right: 1040, bottom: 2360 } },
  ];
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'org.example.news' },
    maxWaitMs: 1,
    intervalMs: 1,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'tree') return { ok: true, activity: 'ArticleActivity', nodes };
      if (command === 'screenshot') return { ok: true, path: '/tmp/article.png' };
      return { ok: true, action: 'tap' };
    },
  });

  assert.equal(output.observation.snapshot.coherent, true);
  assert.deepEqual(output.observation.snapshot.page.coreElements.map((item) => item.label), ['分享']);
  assert.equal(output.observation.snapshot.page.omission.omitted, true);
  assert.ok(output.observation.snapshot.page.contentPreview.some((item) => item.kind === 'omitted'));
  assert.equal(output.evidence.filter((item) => item.command === 'tree').length, 1);
});

test('full feedback does not mistake render-only or stable events for a semantic UI change', async () => {
  const calls = [];
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'com.example.app' },
    maxWaitMs: 100,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      calls.push(command);
      if (command === 'events') {
        eventRead += 1;
        if (eventRead === 1) return { ok: true, items: [{ id: 10, category: 'app', name: 'before' }] };
        if (eventRead === 2) {
          return {
            ok: true,
            items: [{
              id: 11,
              category: 'ui',
              name: 'ui.changed',
              data: { renderOnly: true, updatedNodeCount: 0 },
            }],
          };
        }
        return {
          ok: true,
          items: [{ id: 12, category: 'ui', name: 'ui.stable', data: { stableForMs: 250 } }],
        };
      }
      if (command === 'tree') return { ok: true, activity: 'MainActivity', nodeCount: 9 };
      if (command === 'screenshot') return { ok: true, path: '/tmp/render-only.png' };
      return { ok: true };
    },
  });

  assert.equal(eventRead, 3);
  assert.equal(output.observation.changed, true);
  assert.equal(output.observation.renderChanged, true);
  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.inconclusive, true);
  assert.equal(output.observation.events.length, 1);
  assert.equal(output.observation.events[0].data.renderOnly, true);
  assert.equal(output.observation.fallback.tree.nodeCount, 9);
  assert.equal(output.observation.fallback.screenshot.path, '/tmp/render-only.png');
  assert.equal(calls.includes('tree'), true);
  assert.equal(calls.includes('screenshot'), true);
});

test('full feedback treats Flutter animation-frame events as render evidence and keeps polling', async () => {
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'flutter-tap',
    args: { feedback: 'full', packageName: 'com.example.flutter', feedbackScreenshot: false },
    maxWaitMs: 100,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        if (eventRead === 1) return { ok: true, items: [] };
        if (eventRead === 2) {
          return {
            ok: true,
            items: [{
              id: 1,
              category: 'ui',
              name: 'ui.changed',
              data: { platform: 'flutter', frameCount: 3 },
            }],
          };
        }
        return {
          ok: true,
          items: [{ id: 2, category: 'ui', name: 'route.changed', data: { route: '/checkout' } }],
        };
      }
      if (command === 'tree') return { ok: true, nodeCount: 10 };
      return { ok: true };
    },
  });

  assert.equal(eventRead, 3);
  assert.equal(output.observation.changed, true);
  assert.equal(output.observation.renderChanged, true);
  assert.equal(output.observation.semanticChanged, true);
  assert.equal(output.observation.semanticChangeSource, 'runtime_event');
  assert.equal(output.observation.inconclusive, false);
  assert.equal(output.observation.events.length, 2);
});

test('full feedback reports input delivery separately when interaction has no UI outcome', async () => {
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'com.example.app', feedbackScreenshot: false },
    maxWaitMs: 50,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : { ok: true, items: [{ id: 1, category: 'ui', name: 'ui.interaction', data: { type: 'tap' } }] };
      }
      if (command === 'tree') return { ok: true, nodeCount: 3 };
      return { ok: true };
    },
  });

  assert.equal(output.observation.changed, false);
  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.renderChanged, false);
  assert.equal(output.observation.interactionObserved, true);
  assert.equal(output.observation.inconclusive, true);
  assert.equal(output.observation.fallback.tree.nodeCount, 3);
});

test('full feedback recognizes a Web UI batch with a DOM mutation as semantic', async () => {
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'web-click',
    args: { feedback: 'full', sessionId: 'web-1' },
    maxWaitMs: 50,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'web-events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 1,
                category: 'ui',
                name: 'batch',
                data: { events: [{ type: 'interaction.click' }, { type: 'dom.mutation' }] },
              }],
            };
      }
      return { ok: true };
    },
  });

  assert.equal(output.observation.semanticChanged, true);
  assert.equal(output.observation.interactionObserved, true);
  assert.equal(output.observation.inconclusive, false);
});

test('full feedback trusts explicit semantic/render flags for transform-only changes', async () => {
  let eventRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'com.example.app', feedbackScreenshot: false },
    maxWaitMs: 50,
    intervalMs: 50,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 7,
                category: 'ui',
                name: 'ui.changed',
                data: {
                  semanticChanged: false,
                  renderChanged: true,
                  renderOnly: false,
                  changes: [{ fields: ['alpha', 'translationX'] }],
                },
              }],
            };
      }
      if (command === 'tree') return { ok: true, nodeCount: 4 };
      return { ok: true };
    },
  });

  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.renderChanged, true);
  assert.equal(output.observation.inconclusive, true);
  assert.equal(output.observation.fallback.tree.nodeCount, 4);
});

test('full feedback trusts a correlated large screenshot transition when Flutter semantics stay on a stale route', async (t) => {
  const baselinePath = createPngFixture(t, 'settings.png', 240, 480, (x, y) => {
    if (y > 70 && y < 390 && ((y % 64) < 18) && x > 20 && x < 180) return [35, 35, 42, 255];
    return [250, 248, 250, 255];
  });
  const licensePath = createPngFixture(t, 'license.png', 240, 480, (x, y) => {
    if (y > 70 && y < 410 && ((y % 38) < 12) && x > 35 && x < 220) return [35, 35, 42, 255];
    return [250, 248, 250, 255];
  });
  let eventRead = 0;
  let screenshotRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: {
      feedback: 'full',
      packageName: 'org.example.flutter',
      tapX: 120,
      tapY: 210,
      runtimeActionId: 'license-open-action',
    },
    maxWaitMs: 400,
    intervalMs: 100,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 1,
                category: 'ui',
                name: 'ui.interaction',
                actionId: 'license-open-action',
                data: { type: 'tap' },
              }],
            };
      }
      if (command === 'screenshot') {
        screenshotRead += 1;
        return {
          ok: true,
          path: screenshotRead === 1 ? baselinePath : licensePath,
          width: 240,
          height: 480,
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      if (command === 'tree') {
        return {
          ok: true,
          activity: '.MainActivity',
          title: 'SettingsTab',
          nodeCount: 0,
          nodes: [],
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      return { ok: true, action: 'tap' };
    },
  });

  assert.equal(output.observation.interactionObserved, true);
  assert.equal(output.observation.correlatedInteractionObserved, true);
  assert.equal(output.observation.snapshot.page.page.title, 'SettingsTab');
  assert.equal(output.observation.snapshot.visualTransition.status, 'significant');
  assert.equal(output.observation.snapshot.visualTransition.interactionCorrelation, 'action_id_matched');
  assert.equal(output.observation.snapshot.visualTransition.surfaceConflict, true);
  assert.equal(output.observation.renderChanged, true);
  assert.equal(output.observation.semanticChanged, true);
  assert.equal(output.observation.semanticChangeSource, 'correlated_visual_transition');
  assert.equal(output.observation.inconclusive, false);
});

test('full feedback does not correlate another action interaction with a large visual transition', async (t) => {
  const baselinePath = createPngFixture(t, 'other-action-before.png', 240, 480, (x, y) => (
    y > 80 && y < 390 && x > 25 && x < 90 ? [35, 35, 42, 255] : [250, 248, 250, 255]
  ));
  const afterPath = createPngFixture(t, 'other-action-after.png', 240, 480, (x, y) => (
    y > 80 && y < 390 && x > 145 && x < 215 ? [35, 35, 42, 255] : [250, 248, 250, 255]
  ));
  let eventRead = 0;
  let screenshotRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: {
      feedback: 'full',
      packageName: 'org.example.flutter',
      runtimeActionId: 'current-action',
    },
    maxWaitMs: 400,
    intervalMs: 100,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : {
              ok: true,
              items: [{
                id: 1,
                category: 'ui',
                name: 'ui.interaction',
                actionId: 'another-action',
                data: { type: 'tap' },
              }],
            };
      }
      if (command === 'screenshot') {
        screenshotRead += 1;
        return {
          ok: true,
          path: screenshotRead === 1 ? baselinePath : afterPath,
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      if (command === 'tree') {
        return {
          ok: true,
          activity: '.MainActivity',
          nodes: [],
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      return { ok: true };
    },
  });

  assert.equal(output.observation.interactionObserved, true);
  assert.equal(output.observation.correlatedInteractionObserved, false);
  assert.equal(output.observation.snapshot.visualTransition.status, 'significant');
  assert.equal(output.observation.snapshot.visualTransition.correlatedInteraction, false);
  assert.equal(
    output.observation.snapshot.visualTransition.interactionCorrelation,
    'action_id_not_matched',
  );
  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.inconclusive, true);
});

test('full feedback keeps a touch ripple and status-bar noise inconclusive', async (t) => {
  const baselinePath = createPngFixture(t, 'still.png', 240, 480, (x, y) => (
    y > 70 && y < 410 && ((y % 55) < 14) && x > 25 && x < 210
      ? [40, 40, 45, 255]
      : [250, 248, 250, 255]
  ));
  const ripplePath = createPngFixture(t, 'ripple.png', 240, 480, (x, y) => {
    if (y < 24 && x > 155) return [20, 20, 20, 255];
    const distance = Math.hypot(x - 120, y - 210);
    if (distance < 28) return [190, 190, 195, 255];
    return y > 70 && y < 410 && ((y % 55) < 14) && x > 25 && x < 210
      ? [40, 40, 45, 255]
      : [250, 248, 250, 255];
  });
  let eventRead = 0;
  let screenshotRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: {
      feedback: 'full',
      packageName: 'org.example.flutter',
      tapX: 120,
      tapY: 210,
    },
    maxWaitMs: 400,
    intervalMs: 100,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') {
        eventRead += 1;
        return eventRead === 1
          ? { ok: true, items: [] }
          : { ok: true, items: [{ id: 1, category: 'ui', name: 'ui.interaction', data: { type: 'tap' } }] };
      }
      if (command === 'screenshot') {
        screenshotRead += 1;
        return {
          ok: true,
          path: screenshotRead === 1 ? baselinePath : ripplePath,
          width: 240,
          height: 480,
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      if (command === 'tree') {
        return {
          ok: true,
          activity: '.MainActivity',
          nodeCount: 2,
          nodes: [{ text: 'Unchanged page' }],
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      return { ok: true, action: 'tap' };
    },
  });

  assert.equal(output.observation.snapshot.visualTransition.status, 'insignificant');
  assert.equal(output.observation.renderChanged, false);
  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.inconclusive, true);
});

test('full feedback does not attribute an uncorrelated large visual transition to the action', async (t) => {
  const baselinePath = createPngFixture(t, 'uncorrelated-before.png', 240, 480, (x, y) => (
    y > 80 && y < 390 && x > 25 && x < 90 ? [35, 35, 42, 255] : [250, 248, 250, 255]
  ));
  const afterPath = createPngFixture(t, 'uncorrelated-after.png', 240, 480, (x, y) => (
    y > 80 && y < 390 && x > 145 && x < 215 ? [35, 35, 42, 255] : [250, 248, 250, 255]
  ));
  let screenshotRead = 0;
  const output = await runWithFeedbackProbe({
    command: 'tap',
    args: { feedback: 'full', packageName: 'org.example.flutter' },
    maxWaitMs: 400,
    intervalMs: 100,
    sleep: async () => {},
    runner: async (command) => {
      if (command === 'events') return { ok: true, items: [] };
      if (command === 'screenshot') {
        screenshotRead += 1;
        return {
          ok: true,
          path: screenshotRead === 1 ? baselinePath : afterPath,
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      if (command === 'tree') {
        return {
          ok: true,
          activity: '.MainActivity',
          nodes: [],
          foreground: { packageName: 'org.example.flutter', activity: '.MainActivity' },
        };
      }
      return { ok: true };
    },
  });

  assert.equal(output.observation.snapshot.visualTransition.status, 'significant');
  assert.equal(output.observation.snapshot.visualTransition.correlatedInteraction, false);
  assert.equal(output.observation.renderChanged, true);
  assert.equal(output.observation.semanticChanged, false);
  assert.equal(output.observation.inconclusive, true);
});

function createPngFixture(t, name, width, height, pixelAt) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-feedback-png-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (width * 4 + 1);
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x += 1) {
      const pixel = pixelAt(x, y);
      const offset = rowOffset + 1 + x * 4;
      raw[offset] = pixel[0];
      raw[offset + 1] = pixel[1];
      raw[offset + 2] = pixel[2];
      raw[offset + 3] = pixel[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const filePath = path.join(directory, name);
  fs.writeFileSync(filePath, png);
  return filePath;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
