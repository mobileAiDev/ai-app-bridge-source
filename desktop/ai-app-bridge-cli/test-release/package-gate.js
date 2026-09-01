'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..');
const requestedArtifactRoot = process.env.AI_APP_BRIDGE_PACKAGE_GATE_DIR;
const artifactRoot = requestedArtifactRoot
  ? path.resolve(requestedArtifactRoot)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'ai-app-bridge-package-gate-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

fs.mkdirSync(artifactRoot, { recursive: true });

try {
  const packed = JSON.parse(childProcess.execFileSync(npm, [
    'pack',
    '--pack-destination', artifactRoot,
    '--json',
  ], {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }));
  assert.equal(packed.length, 1);
  assert.ok(
    packed[0].bundled.includes('@mobileaidev/segmented-fact-store-native'),
    'CLI tarball must bundle the native segmented backend',
  );

  const tarball = path.join(artifactRoot, packed[0].filename);
  const cleanRoot = path.join(artifactRoot, 'clean-install');
  fs.rmSync(cleanRoot, { recursive: true, force: true });
  fs.mkdirSync(cleanRoot, { recursive: true });
  childProcess.execFileSync(npm, [
    'install',
    '--prefix', cleanRoot,
    '--package-lock=false',
    '--ignore-scripts=false',
    tarball,
  ], {
    cwd: cleanRoot,
    stdio: 'inherit',
  });

  const installedRoot = path.join(
    cleanRoot,
    'node_modules',
    '@mobileaidev',
    'ai-app-bridge',
  );
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'target-identity.js')).isFile());
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'batch-executor.js')).isFile());
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'execution-recipe.js')).isFile());
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'mmap-scan-index.js')).isFile());
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'android-uia-xml.js')).isFile());
  assert.ok(fs.statSync(path.join(installedRoot, 'bin', 'ui-observation-summary.js')).isFile());
  const installedPackage = JSON.parse(fs.readFileSync(path.join(installedRoot, 'package.json'), 'utf8'));
  assert.deepEqual(installedPackage.bin, {
    'ai-app-bridge-mcp': 'bin/mcp-server.js',
  });
  const installedSkill = fs.readFileSync(
    path.join(installedRoot, 'skills', 'ai-app-bridge-use', 'SKILL.md'),
    'utf8',
  );
  assert.match(installedSkill, /MCP 产品面只定义 `capabilities` 与 `run`/);
  assert.doesNotMatch(installedSkill, /full\/legacy|MCP_SURFACE|`smoke`|兼容入口|兼容层/);
  // Load the public CLI in the clean install. This catches a runtime helper
  // accidentally omitted from package.json's explicit `files` allowlist.
  childProcess.execFileSync(process.execPath, [
    '-e',
    "require(process.argv[1]);",
    path.join(installedRoot, 'bin', 'ai-app-bridge.js'),
  ], {
    cwd: cleanRoot,
    stdio: 'inherit',
  });
  const installedHelp = childProcess.execFileSync(process.execPath, [
    path.join(installedRoot, 'bin', 'mcp-server.js'),
    '--help',
  ], {
    cwd: cleanRoot,
    encoding: 'utf8',
  });
  assert.match(installedHelp, /Usage: ai-app-bridge-mcp/);
  const bundledNativeRoot = path.join(
    installedRoot,
    'node_modules',
    '@mobileaidev',
    'segmented-fact-store-native',
  );
  assert.ok(fs.statSync(path.join(bundledNativeRoot, 'bindings', 'node', 'sfs_node.c')).isFile());
  assert.equal(fs.existsSync(path.join(bundledNativeRoot, 'bindings', 'node', 'test')), false);
  const { createFactStore } = require(path.join(installedRoot, 'bin', 'fact-store.js'));
  const store = createFactStore({
    directory: path.join(artifactRoot, 'fact-store'),
    profile: '64mb',
  });
  let status;
  try {
    assert.equal(typeof store.record, 'function');
    assert.equal(typeof store.read, 'function');
    assert.equal(typeof store.append, 'undefined');
    assert.equal(typeof store.query, 'undefined');
    const recorded = store.record({
      partition: 'action',
      targetKey: 'package-gate:host',
      app: { platform: 'host' },
      runtimeEpoch: 'package-gate',
      actionId: 'package-gate-1',
      timestamps: { occurredAtMs: 1, observedAtMs: 1 },
      payload: { kind: 'package-gate' },
    });
    assert.equal(recorded.receipt.ok, true);
    assert.equal(store.read({ targetKey: 'package-gate:host' }).count, 1);
    status = store.status();
    assert.equal(status.adapter, 'segmented-mmap');
  } finally {
    store.close();
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    tarball: packed[0].filename,
    bundled: packed[0].bundled,
    adapter: status.adapter,
    profile: status.profile,
  }, null, 2)}\n`);
} finally {
  if (!requestedArtifactRoot) fs.rmSync(artifactRoot, { recursive: true, force: true });
}
