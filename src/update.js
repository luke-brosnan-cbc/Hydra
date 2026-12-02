import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const repository = 'luke-brosnan-cbc/Hydra';
const assetName = 'hydra.tar.gz';
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const run = promisify(execFile);
const runShell = promisify(exec);

function compareVersions(left, right) {
  const a = left.split('.');
  const b = right.split('.');
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return a[i].length - b[i].length;
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function readVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

function hasRelease(root, version) {
  try {
    return readVersion(root) === version &&
      fs.statSync(path.join(root, 'bin', 'cli.js')).isFile() &&
      fs.statSync(path.join(root, 'node_modules')).isDirectory();
  } catch {
    return false;
  }
}

async function github(args, options = {}) {
  return run('gh', args, {
    windowsHide: true, timeout: 6000, ...options,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  });
}

async function latestRelease() {
  const { stdout } = await github(['api', '--hostname', 'github.com', 'repos/' + repository + '/releases/latest']);
  const release = JSON.parse(stdout);
  const version = release.tag_name?.slice(1);
  const asset = release.assets?.find(({ name }) => name === assetName);
  if (release.draft || release.prerelease || release.tag_name !== 'v' + version ||
      !stableVersion.test(version) || !asset) {
    throw new Error('Invalid stable release');
  }
  return { version, digest: asset.digest };
}

async function prepareRelease({ version, digest }, root, staging) {
  const archive = path.join(staging, assetName);
  await github(['release', 'download', 'v' + version, '--repo', 'github.com/' + repository,
    '--pattern', assetName, '--output', archive], { timeout: 30000 });
  if (digest) {
    const downloaded = 'sha256:' + createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (downloaded !== digest) throw new Error('Release checksum mismatch');
  }
  const options = { cwd: root, windowsHide: true, timeout: 15000 };
  await run('tar', ['-xzf', archive], options);
  if (readVersion(root) !== version) throw new Error('Release version mismatch');
  const npmArgs = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
  const npmOptions = { ...options, timeout: 180000 };
  if (process.platform === 'win32') await runShell('npm.cmd ' + npmArgs.join(' '), npmOptions);
  else await run('npm', npmArgs, npmOptions);
  await run(process.execPath, ['--input-type=module', '-e',
    "await import('./bin/cli.js'); await import('./src/ui.js');"], options);
}

async function installRelease(release, cache, prepare) {
  fs.mkdirSync(cache, { recursive: true });
  const staging = fs.mkdtempSync(path.join(cache, '.download-'));
  const root = path.join(staging, 'hydra');
  const destination = path.join(cache, release.version);
  try {
    fs.mkdirSync(root);
    await prepare(release, root, staging);
    if (!hasRelease(root, release.version)) throw new Error('Incomplete Hydra install');
    try {
      fs.renameSync(root, destination);
    } catch (error) {
      if (!hasRelease(destination, release.version)) throw error;
    }
    return destination;
  } finally {
    fs.rmSync(staging, { force: true, recursive: true, maxRetries: 3 });
  }
}

export async function selectRelease({
  bundled, cache, check = true, enabled = true,
  latest = latestRelease, prepare = prepareRelease, onDownload = () => {},
}) {
  const version = readVersion(bundled);
  let active = { version, root: bundled };
  if (!enabled) return { ...active, message: 'Hydra v' + version + ' · Release updates disabled' };

  let installed = [];
  try {
    installed = fs.readdirSync(cache, { withFileTypes: true });
  } catch {
    // A missing or unreadable cache still allows the bundled copy to start.
  }
  for (const entry of installed) {
    const root = path.join(cache, entry.name);
    if (entry.isDirectory() && stableVersion.test(entry.name) &&
        compareVersions(entry.name, active.version) > 0 && hasRelease(root, entry.name)) {
      active = { version: entry.name, root };
    }
  }
  if (!check) return active;

  let release;
  try {
    release = await latest();
    const order = compareVersions(release.version, active.version);
    if (order === 0) return { ...active, message: 'Hydra v' + active.version + ' · Latest stable release' };
    if (order < 0) {
      return { ...active, message: 'Hydra v' + active.version + ' · Latest stable is v' + release.version };
    }
    onDownload(release.version);
    const root = await installRelease(release, cache, prepare);
    return { root, version: release.version, message: 'Hydra v' + release.version + ' · Updated to the latest stable release' };
  } catch {
    const reason = release ? 'Install of v' + release.version + ' failed' : 'GitHub release check unavailable';
    return { ...active, failed: true, message: 'Hydra v' + active.version + ' · ' + reason };
  }
}
