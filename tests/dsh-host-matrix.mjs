#!/usr/bin/env node
/**
 * Real DSH host compatibility matrix for dsh-an-shore.
 *
 * Usage: npm run test:dsh-matrix
 *
 * For every supported DSH 0.3.0 rc (rc.1..rc.4) this script:
 *   1. installs the real @deepseek-ai/dsh-host-webserver,
 *      @deepseek-ai/dsh-client-connection, @deepseek-ai/dsh-scope and matching
 *      @deepseek-ai/cordis into an isolated cache dir;
 *   2. packs the current checkout with npm pack and installs that tarball, so
 *      the tested code is exactly the distributable package (including Config);
 *   3. runs tests/dsh-host-matrix-runner.mjs inside that version's node_modules.
 *
 * The cache defaults to <repo>/.matrix (gitignored) and can be moved with
 * DSH_MATRIX_DIR. The optional image dependency sharp is installed in the cache
 * root as well so /thumb -> console/photo is exercised, not skipped.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const cacheRoot = resolve(process.env.DSH_MATRIX_DIR || join(repoRoot, '.matrix'));
const runnerSource = join(here, 'dsh-host-matrix-runner.mjs');
const MATRIX = [
  { version: '0.3.0-rc.1', cordis: '4.2.0' },
  { version: '0.3.0-rc.2', cordis: '4.2.0' },
  { version: '0.3.0-rc.3', cordis: '4.2.1' },
  { version: '0.3.0-rc.4', cordis: '4.2.1' },
  { version: '0.4.0-rc.1', cordis: '4.3.0' },
];
const selected = process.env.DSH_MATRIX_ONLY
  ? MATRIX.filter(item => process.env.DSH_MATRIX_ONLY.split(',').map(s => s.trim()).includes(item.version))
  : MATRIX;
if (!selected.length) {
  console.error('DSH_MATRIX_ONLY selected no supported versions; choose from: ' + MATRIX.map(x => x.version).join(', '));
  process.exit(2);
}

const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const versionDir = item => join(cacheRoot, `v-${item.version}`);
const readVersion = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')).version; } catch { return undefined; }
};
const ensurePackageJson = (dir, value) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'package.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

function npm(args, { cwd, timeout = 300_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const npmCli = process.env.npm_execpath;
    const useCli = npmCli && existsSync(npmCli);
    const command = useCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const argv = useCli ? [npmCli, ...args] : args;
    const child = spawn(command, argv, {
      cwd,
      env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' },
      windowsHide: true,
      shell: !useCli && process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`npm ${args.join(' ')} timed out after ${timeout}ms`));
    }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise({ stdout, stderr });
      else reject(new Error(`npm ${args.join(' ')} exited ${code}\n${(stderr || stdout).trim().slice(-2000)}`));
    });
  });
}

function hostInstalled(item) {
  const modules = join(versionDir(item), 'node_modules');
  return readVersion(join(modules, '@deepseek-ai/dsh-host-webserver/package.json')) === item.version
    && readVersion(join(modules, '@deepseek-ai/dsh-client-connection/package.json')) === item.version
    && readVersion(join(modules, '@deepseek-ai/dsh-scope/package.json')) === item.version
    && readVersion(join(modules, '@deepseek-ai/cordis/package.json')) === item.cordis;
}

async function ensureHost(item) {
  if (hostInstalled(item)) return;
  const dir = versionDir(item);
  ensurePackageJson(dir, { name: `dsh-an-shore-matrix-${item.version}`, private: true, type: 'module' });
  console.log(`[matrix] installing real DSH ${item.version} host packages (cordis ${item.cordis})...`);
  await npm([
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    `@deepseek-ai/cordis@${item.cordis}`,
    `@deepseek-ai/dsh-host-webserver@${item.version}`,
    `@deepseek-ai/dsh-client-connection@${item.version}`,
    `@deepseek-ai/dsh-scope@${item.version}`,
  ], { cwd: dir });
  if (!hostInstalled(item)) throw new Error(`host packages for ${item.version} did not install at the expected versions`);
}

async function ensureSharp() {
  const dir = cacheRoot;
  if (readVersion(join(dir, 'node_modules/sharp/package.json'))) return;
  ensurePackageJson(dir, { name: 'dsh-an-shore-matrix-cache', private: true });
  console.log('[matrix] installing optional sharp in cache root for /thumb coverage...');
  await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--no-save', 'sharp'], { cwd: dir });
  if (!readVersion(join(dir, 'node_modules/sharp/package.json'))) throw new Error('sharp did not install');
}

async function packLocal() {
  console.log('[matrix] packing current dsh-an-shore checkout...');
  const result = await npm(['pack', '--ignore-scripts', '--json', '--pack-destination', cacheRoot], { cwd: repoRoot });
  let filename;
  try {
    const parsed = JSON.parse(result.stdout.trim());
    filename = Array.isArray(parsed) ? parsed[0]?.filename : parsed?.filename;
  } catch { /* fall back to package name below */ }
  filename = filename || `${packageJson.name}-${packageJson.version}.tgz`;
  const tarball = join(cacheRoot, filename);
  if (!existsSync(tarball)) throw new Error(`npm pack did not produce ${tarball}`);
  return tarball;
}

async function main() {
  mkdirSync(cacheRoot, { recursive: true });
  mkdirSync(join(cacheRoot, 'node_modules'), { recursive: true });
  await Promise.all([ensureSharp(), ...selected.map(ensureHost)]);

  const tarball = await packLocal();
  await Promise.all(selected.map(async item => {
    const dir = versionDir(item);
    rmSync(join(dir, 'node_modules/dsh-an-shore'), { recursive: true, force: true });
    await npm([
      'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--no-save', tarball,
    ], { cwd: dir });
    const installed = readVersion(join(dir, 'node_modules/dsh-an-shore/package.json'));
    if (installed !== packageJson.version) throw new Error(`installed dsh-an-shore ${installed} != ${packageJson.version}`);
    copyFileSync(runnerSource, join(dir, 'runner.mjs'));
  }));

  let failed = 0;
  const results = [];
  for (const item of selected) {
    const dir = versionDir(item);
    console.log(`\n[matrix] running real host tests: DSH ${item.version} (cordis ${item.cordis})`);
    const run = spawnSync(process.execPath, ['runner.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, DSH_MATRIX_REQUIRE_SHARP: '1' },
    });
    const output = `${run.stdout || ''}${run.stderr || ''}`.trim();
    const line = (run.stdout || '').split(/\r?\n/).find(l => l.startsWith('DSH_MATRIX_RESULT '));
    if (run.status === 0 && line) {
      const result = JSON.parse(line.slice('DSH_MATRIX_RESULT '.length));
      results.push(result);
      console.log(`PASS  DSH ${item.version} | cordis ${result.cordis} | ${result.checks.length} checks | thumb=${result.thumb}`);
      for (const check of result.checks) console.log(`      ✓ ${check}`);
    } else {
      failed++;
      console.log(`FAIL  DSH ${item.version} | exit=${run.status} signal=${run.signal || ''}`);
      if (run.error) console.log('      ' + run.error.message);
      for (const outLine of output.split(/\r?\n/).slice(-30)) console.log('      ' + outLine);
    }
  }
  console.log(`\nDSH host matrix: ${selected.length - failed}/${selected.length} versions passed (package dsh-an-shore@${packageJson.version}).`);
  process.exitCode = failed ? 1 : 0;
}

main().catch(error => {
  console.error('[matrix] fatal: ' + (error?.stack || error));
  process.exitCode = 1;
});
