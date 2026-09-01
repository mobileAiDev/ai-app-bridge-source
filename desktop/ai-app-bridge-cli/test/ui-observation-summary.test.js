'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  flutterPageGeneration,
  summarizeUiObservation,
  uiElementsFromFlutterTree,
  uiElementsFromUiaXml,
} = require('../bin/ui-observation-summary');

test('dense article summary keeps controls and marks omitted middle content explicitly', () => {
  const paragraphs = Array.from({ length: 40 }, (_, index) => ({
    key: `paragraph-${index + 1}`,
    label: `第 ${index + 1} 段 ${'正文内容'.repeat(20)}`,
    text: `第 ${index + 1} 段 ${'正文内容'.repeat(20)}`,
    role: 'text',
    actionable: false,
    enabled: true,
    bounds: { left: 24, top: 180 + index * 80, right: 1056, bottom: 240 + index * 80 },
  }));
  const summary = summarizeUiObservation({
    generation: 'sha256:article-v1',
    observedAtMs: 1_000,
    foreground: { packageName: 'org.example.news', activity: '.ArticleActivity' },
    elements: [
      { key: 'outer', label: 'container', role: 'container', actionable: false, bounds: { left: 0, top: 0, right: 1080, bottom: 2400 } },
      { key: 'back', label: '返回', role: 'button', actionable: true, enabled: true, bounds: { left: 0, top: 0, right: 120, bottom: 160 } },
      { key: 'title', label: '一篇很长的新闻', text: '一篇很长的新闻', role: 'text', actionable: false, enabled: true, bounds: { left: 140, top: 20, right: 900, bottom: 140 } },
      ...paragraphs,
      { key: 'share', label: '分享', role: 'button', actionable: true, enabled: true, bounds: { left: 850, top: 2200, right: 1050, bottom: 2350 } },
    ],
    changes: { cause: 'navigation_completed' },
    evidence: {
      tree: { factId: 'aibf1.tree', stream: 'uia-tree' },
      screenshot: { factId: 'aibf1.screen', stream: 'screenshot' },
    },
  }, {
    maxCoreElements: 12,
    maxContentBlocks: 6,
    maxTextCharacters: 420,
  });

  assert.equal(summary.generation, 'sha256:article-v1');
  assert.equal(summary.observedAtMs, 1_000);
  assert.deepEqual(summary.coreElements.map((element) => element.label), ['返回', '分享']);
  assert.equal(summary.coreElements.some((element) => element.role === 'container'), false);
  assert.ok(summary.contentPreview.some((block) => block.kind === 'omitted'));
  const omission = summary.contentPreview.find((block) => block.kind === 'omitted');
  assert.ok(omission.textBlockCount > 0);
  assert.ok(omission.characterCount > 0);
  assert.ok(summary.omission.textBlockCount >= omission.textBlockCount);
  assert.ok(summary.contentPreview.filter((block) => block.kind === 'text').length <= 6);
  assert.ok(summary.contentPreview.reduce((sum, block) => sum + String(block.text || '').length, 0) <= 420);
  assert.deepEqual(summary.evidence.tree, { factId: 'aibf1.tree', stream: 'uia-tree' });
  assert.deepEqual(summary.evidence.screenshot, { factId: 'aibf1.screen', stream: 'screenshot' });
  assert.equal(summary.changes.cause, 'navigation_completed');
});

test('small dialog summary is complete and reports no omission', () => {
  const summary = summarizeUiObservation({
    generation: 'dialog-v2',
    observedAtMs: 2_000,
    elements: [
      { key: 'message', label: '是否允许访问照片？', text: '是否允许访问照片？', role: 'text', actionable: false, bounds: { left: 80, top: 500, right: 1000, bottom: 760 } },
      { key: 'deny', label: '拒绝', role: 'button', actionable: true, enabled: true, bounds: { left: 80, top: 800, right: 500, bottom: 950 } },
      { key: 'allow', label: '允许', role: 'button', actionable: true, enabled: true, bounds: { left: 580, top: 800, right: 1000, bottom: 950 } },
    ],
  });

  assert.deepEqual(summary.coreElements.map((element) => element.label), ['拒绝', '允许']);
  assert.deepEqual(summary.contentPreview.map((block) => block.text), ['是否允许访问照片？']);
  assert.deepEqual(summary.omission, {
    omitted: false,
    elementCount: 0,
    textBlockCount: 0,
    characterCount: 0,
  });
});

test('Flutter summary prioritizes visible scroll content over stale offscreen tree order', () => {
  const tree = {
    operable: {
      viewport: {
        devicePixelRatio: 3,
        logicalWidth: 360,
        logicalHeight: 792,
        physicalWidth: 1080,
        physicalHeight: 2376,
      },
      nodes: [
        { id: 1, widgetType: 'Text', text: '设置', actions: ['scroll'] },
        { id: 2, widgetType: 'RichText', text: '设置', actions: ['scroll'] },
        { id: 3, widgetType: 'Text', text: '通用', actions: ['scroll'] },
        { id: 4, widgetType: 'Text', text: '主题', actions: ['scroll'] },
        {
          id: 5,
          widgetType: 'Text',
          text: '接收',
          actions: ['scroll'],
          bounds: { left: 34, top: 102, right: 80, bottom: 126 },
        },
        {
          id: 6,
          widgetType: 'RichText',
          text: '接收',
          actions: ['scroll'],
          bounds: { left: 34, top: 102, right: 80, bottom: 126 },
        },
        {
          id: 7,
          widgetType: 'Text',
          text: '自动保存',
          actions: ['scroll'],
          bounds: { left: 34, top: 151, right: 166, bottom: 171 },
        },
        {
          id: 8,
          widgetType: 'RichText',
          text: '自动保存',
          actions: ['scroll'],
          bounds: { left: 34, top: 151, right: 166, bottom: 171 },
        },
        {
          id: 9,
          widgetType: 'Text',
          text: '保存目录',
          actions: ['scroll'],
          bounds: { left: 34, top: 356, right: 166, bottom: 376 },
        },
        {
          id: 10,
          widgetType: 'Text',
          text: '网络',
          actions: ['scroll'],
          bounds: { left: 34, top: 639, right: 80, bottom: 663 },
        },
        {
          id: 11,
          widgetType: 'Text',
          text: '已滚出页面',
          actions: ['scroll'],
          bounds: { left: 34, top: 900, right: 166, bottom: 930 },
        },
        { id: 12, widgetType: 'Text', text: '更新日志', actions: ['scroll'] },
      ],
      visitedCount: 12,
    },
  };
  const projected = uiElementsFromFlutterTree(tree);
  const summary = summarizeUiObservation({
    generation: 'sha256:scrolled',
    elements: projected.elements,
    omittedElementCount: projected.omittedElementCount,
  }, {
    maxContentBlocks: 4,
    maxTextCharacters: 200,
  });

  assert.deepEqual(
    summary.contentPreview.filter((block) => block.kind === 'text').map((block) => block.text),
    ['接收', '自动保存', '保存目录', '网络'],
  );
  assert.equal(summary.contentPreview.some((block) => block.text === '主题'), false);
  assert.equal(summary.contentPreview.some((block) => block.text === '已滚出页面'), false);
});

test('Flutter summary only collapses duplicate text when both render nodes share physical bounds', () => {
  const summary = summarizeUiObservation({
    elements: [
      { key: 'message-1', text: '重复消息', role: 'text', actionable: false },
      { key: 'message-2', text: '重复消息', role: 'text', actionable: false },
      {
        key: 'wrapper-text',
        text: '只显示一次',
        role: 'text',
        actionable: false,
        bounds: { left: 10, top: 20, right: 200, bottom: 60 },
      },
      {
        key: 'wrapper-rich-text',
        text: '只显示一次',
        role: 'text',
        actionable: false,
        bounds: { left: 10, top: 20, right: 200, bottom: 60 },
      },
    ],
  });

  assert.deepEqual(
    summary.contentPreview.filter((item) => item.kind === 'text').map((item) => item.text),
    ['重复消息', '重复消息', '只显示一次'],
  );
});

test('Flutter summary deduplicates wrapper controls that resolve to one physical tap target', () => {
  const sharedTap = { bounds: { left: 20, top: 40, right: 180, bottom: 88 } };
  const projected = uiElementsFromFlutterTree({
    operable: {
      viewport: { devicePixelRatio: 2, physicalWidth: 720, physicalHeight: 1600 },
      nodes: [
        { id: 1, widgetType: 'Text', text: '继续', actions: ['tap'], tap: sharedTap },
        { id: 2, widgetType: 'RichText', text: '继续', actions: ['tap'], tap: sharedTap },
      ],
    },
  });
  const summary = summarizeUiObservation({ elements: projected.elements });

  assert.equal(summary.coreElements.length, 1);
  assert.equal(summary.coreElements[0].label, '继续');
});

test('Flutter summary omission characters count each hidden character exactly once', () => {
  const texts = ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50)];
  const summary = summarizeUiObservation({
    elements: texts.map((text, index) => ({
      key: `text-${index}`,
      text,
      role: 'text',
      actionable: false,
    })),
  }, {
    maxContentBlocks: 2,
    maxTextCharacters: 64,
    maxTextBlockCharacters: 32,
  });

  assert.equal(summary.omission.textBlockCount, 1);
  assert.equal(summary.omission.characterCount, 86);
});

test('Flutter semantics local rects are not treated as global viewport coordinates', () => {
  const projected = uiElementsFromFlutterTree({
    operable: {
      viewport: {
        devicePixelRatio: 2,
        logicalWidth: 360,
        logicalHeight: 800,
        physicalWidth: 720,
        physicalHeight: 1600,
      },
      nodes: [],
    },
    semantics: {
      root: {
        nodeId: 1,
        label: '',
        rect: { left: 0, top: 0, right: 360, bottom: 800 },
        children: [{
          nodeId: 2,
          label: '局部坐标文本',
          rect: { left: 10, top: 900, right: 200, bottom: 940 },
        }],
      },
    },
  });
  const semantic = projected.elements.find((element) => element.label === '局部坐标文本');

  assert.equal(semantic.viewportVisibility, 'unknown');
});

test('Flutter projection does not repeat semantics already represented by one physical operable label', () => {
  const projected = uiElementsFromFlutterTree({
    operable: {
      viewport: {
        devicePixelRatio: 2,
        physicalWidth: 720,
        physicalHeight: 1600,
      },
      nodes: [
        {
          id: 1,
          widgetType: 'Text',
          text: '自动保存',
          actions: ['scroll'],
          bounds: { left: 20, top: 100, right: 180, bottom: 140 },
        },
        {
          id: 2,
          widgetType: 'RichText',
          text: '自动保存',
          actions: ['scroll'],
          bounds: { left: 20, top: 100, right: 180, bottom: 140 },
        },
      ],
    },
    semantics: {
      root: {
        nodeId: 10,
        children: [{
          nodeId: 11,
          label: '自动保存',
          rect: { left: 20, top: 100, right: 180, bottom: 140 },
        }],
      },
    },
  });
  const summary = summarizeUiObservation({ elements: projected.elements });

  assert.deepEqual(
    summary.contentPreview.filter((item) => item.kind === 'text').map((item) => item.text),
    ['自动保存'],
  );
});

test('Flutter page generation changes when semantics change behind identical controls', () => {
  const operable = {
    viewport: { devicePixelRatio: 2, physicalWidth: 720, physicalHeight: 1600 },
    nodes: [{
      id: 1,
      widgetType: 'Text',
      text: '继续',
      actions: ['tap'],
      tap: { bounds: { left: 20, top: 40, right: 180, bottom: 88 } },
    }],
  };
  const first = {
    operable,
    semantics: { root: { nodeId: 1, label: '步骤一', children: [] } },
  };
  const second = {
    operable,
    semantics: { root: { nodeId: 1, label: '步骤二', children: [] } },
  };

  assert.notEqual(flutterPageGeneration(first), flutterPageGeneration(second));
  assert.notEqual(
    uiElementsFromFlutterTree(first).elements[0].key,
    uiElementsFromFlutterTree(second).elements[0].key,
  );
});

test('UIAutomator XML becomes semantic summary input without exposing password text', () => {
  const parsed = uiElementsFromUiaXml([
    '<hierarchy rotation="0">',
    '<node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]">',
    '<node text="登录" resource-id="com.example:id/title" class="android.widget.TextView" package="com.example" clickable="false" enabled="true" bounds="[40,80][400,160]" />',
    '<node text="secret-value" resource-id="com.example:id/password" class="android.widget.EditText" package="com.example" password="true" clickable="true" enabled="true" bounds="[40,300][1000,440]" />',
    '<node text="继续" resource-id="com.example:id/continue" class="android.widget.Button" package="com.example" clickable="true" enabled="true" bounds="[40,500][1000,640]" />',
    '</node>',
    '</hierarchy>',
  ].join(''));

  assert.equal(parsed.totalNodeCount, 4);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.elements.some((element) => element.label === 'secret-value'), false);
  assert.equal(parsed.elements.find((element) => element.resourceId === 'com.example:id/password').secure, true);
  assert.deepEqual(
    parsed.elements.filter((element) => element.actionable).map((element) => element.role),
    ['textbox', 'button'],
  );
});

test('Appium UiAutomator2 class-name XML becomes semantic summary input', () => {
  const parsed = uiElementsFromUiaXml([
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>",
    '<hierarchy index="0" class="hierarchy" rotation="3" width="2414" height="1080">',
    '<android.widget.FrameLayout index="0" class="android.widget.FrameLayout" package="org.example" bounds="[0,0][2414,1080]">',
    '<android.view.View text="更多" content-desc="" resource-id="org.example:id/more" class="android.view.View" package="org.example" clickable="true" enabled="true" bounds="[2100,80][2300,220]" />',
    '<android.widget.EditText text="secret-value" content-desc="private password" resource-id="org.example:id/password" class="android.widget.EditText" package="org.example" password="true" clickable="true" enabled="true" bounds="[40,300][1000,440]" />',
    '</android.widget.FrameLayout>',
    '</hierarchy>',
  ].join(''));

  assert.equal(parsed.totalNodeCount, 3);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.elements.some((element) => element.label === 'secret-value'), false);
  assert.equal(parsed.elements.find((element) => element.resourceId === 'org.example:id/password').secure, true);
  assert.deepEqual(
    parsed.elements.filter((element) => element.actionable).map((element) => element.label),
    ['更多', 'org.example:id/password'],
  );
});
