#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { transform } from 'esbuild';

const { values } = parseArgs({ options: { kind: { type: 'string' }, output: { type: 'string' } } });
assert(['cli', 'web'].includes(values.kind), '--kind must be cli or web');
assert(values.output, '--output is required');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = path.join(project, values.kind === 'cli' ? 'desktop/ai-app-bridge-cli' : 'web/ai-app-bridge-web');
const output = path.resolve(values.output);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(output);
const raw = path.join(output, 'raw');
const stage = path.join(output, 'package');
fs.mkdirSync(raw);
fs.mkdirSync(stage);

function pack(directory, destination) {
  return JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destination],
    { cwd: directory, encoding: 'utf8' }))[0];
}

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

const original = pack(source, raw);
execFileSync('tar', ['-xzf', path.join(raw, original.filename), '-C', stage, '--strip-components=1']);
const removed = [];
if (values.kind === 'cli') {
  const nativeRoot = path.join(stage, 'node_modules/@mobileaidev/segmented-fact-store-native');
  const allowedNativeFiles = new Set(['package.json', 'index.js', 'binding-path.js', 'install.js', 'prebuilds', 'LICENSE', 'NOTICE']);
  for (const entry of fs.readdirSync(nativeRoot)) {
    if (!allowedNativeFiles.has(entry)) {
      removed.push(path.relative(stage, path.join(nativeRoot, entry)));
      fs.rmSync(path.join(nativeRoot, entry), { recursive: true });
    }
  }
  const nativeManifestPath = path.join(nativeRoot, 'package.json');
  const nativeManifest = JSON.parse(fs.readFileSync(nativeManifestPath, 'utf8'));
  nativeManifest.files = [...allowedNativeFiles].filter(name => name !== 'package.json');
  nativeManifest.scripts = { install: 'node install.js' };
  fs.writeFileSync(nativeManifestPath, JSON.stringify(nativeManifest, null, 2) + '\n');
  for (const relative of ['bin/power/android/PowerLease.java', 'bin/power/android/build.js']) {
    const file = path.join(stage, relative);
    assert(fs.existsSync(file), `Expected packaged development file ${relative}`);
    fs.unlinkSync(file);
    removed.push(relative);
  }
}

const transformed = [];
for (const file of files(stage)) {
  const relative = path.relative(stage, file).split(path.sep).join('/');
  if (!file.endsWith('.js') || relative.startsWith('recipes/') || relative.startsWith('examples/')) continue;
  const input = fs.readFileSync(file, 'utf8');
  const result = await transform(input, {
    loader: 'js',
    minify: true,
    keepNames: true,
    sourcemap: false,
    legalComments: 'inline',
    target: values.kind === 'cli' ? 'node26' : 'es2020',
    ...(values.kind === 'cli' ? { format: 'cjs' } : {}),
  });
  fs.writeFileSync(file, result.code);
  transformed.push({ path: relative, sourceBytes: Buffer.byteLength(input), outputBytes: Buffer.byteLength(result.code) });
}

const manifestPath = path.join(stage, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.repository = { type: 'git', url: 'git+https://github.com/mobileAiDev/ai-app-bridge.git' };
manifest.scripts = values.kind === 'cli' ? { postinstall: 'node setup/postinstall.js' } : {};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
assert(files(stage).every(file => !file.endsWith('.map')), 'Source maps must remain private');
const packed = pack(stage, output);
const archive = path.join(output, packed.filename);
const report = {
  name: packed.name, version: packed.version, artifact: packed.filename,
  sha256: createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),
  bytes: fs.statSync(archive).size, files: packed.files.map(file => file.path),
  transformed, removed,
  publicRuntimeCode: values.kind === 'cli'
    ? ['minified JavaScript', 'recipes', 'Python Script SDK', 'Gradle preparation script', 'WDA signing/build integration']
    : ['minified browser JavaScript', 'usage examples'],
};
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ name: report.name, version: report.version, files: report.files.length,
  transformed: transformed.length, removed: removed.length, bytes: report.bytes, sha256: report.sha256 }, null, 2));
