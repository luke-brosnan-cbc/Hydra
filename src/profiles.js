import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export function getHydraHome(home = os.homedir()) {
  return process.env.HYDRA_HOME || path.join(home, '.hydra');
}

export function loadConfig(hydraHome = getHydraHome()) {
  const file = path.join(hydraHome, 'config.json');
  if (!fs.existsSync(file)) {
    return { profiles: { claude: {}, codex: {} }, projects: {} };
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function saveConfig(cfg, hydraHome = getHydraHome()) {
  fs.mkdirSync(hydraHome, { recursive: true });
  fs.writeFileSync(path.join(hydraHome, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

export function addProfile(provider, name, { hydraHome = getHydraHome() } = {}) {
  if (provider !== 'claude' && provider !== 'codex') {
    throw new Error(`Profiles are supported for claude and codex, got: ${provider}`);
  }
  const dir = path.join(hydraHome, 'profiles', provider, name);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = loadConfig(hydraHome);
  cfg.profiles[provider] ||= {};
  cfg.profiles[provider][name] = dir;
  saveConfig(cfg, hydraHome);
  return dir;
}

export function setProjectProfile(provider, name, cwd = process.cwd(), { hydraHome = getHydraHome() } = {}) {
  const cfg = loadConfig(hydraHome);
  if (!cfg.profiles?.[provider]?.[name]) {
    throw new Error(`Profile "${name}" not found for ${provider}. Run: hydra profile add ${provider} ${name}`);
  }
  const key = projectKey(cwd);
  cfg.projects ||= {};
  cfg.projects[key] ||= {};
  cfg.projects[key][provider] = name;
  saveConfig(cfg, hydraHome);
  return cfg.projects[key];
}

// Windows paths are case-insensitive, so store and compare them lower-cased.
function projectKey(dir) {
  const p = path.resolve(dir);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// Binding for cwd or the nearest bound parent folder.
function findBoundProfile(cfg, provider, cwd) {
  const bound = new Map(Object.entries(cfg.projects || {}).map(([k, v]) => [projectKey(k), v]));
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const name = bound.get(projectKey(dir))?.[provider];
    if (name) return name;
    if (path.dirname(dir) === dir) return null;
  }
}

// Windows needs a shell to run the .cmd shims npm installs, and a shell does not quote args, so we do.
export function spawnAgent(cmd, args, opts) {
  if (process.platform !== 'win32') return spawn(cmd, args, opts);
  const quoted = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
  return spawn([cmd, ...quoted].join(' '), { ...opts, shell: true });
}

export function resolveProfileEnv(provider, explicitName, cwd = process.cwd(), { hydraHome = getHydraHome() } = {}) {
  const cfg = loadConfig(hydraHome);
  const name = explicitName || findBoundProfile(cfg, provider, cwd);
  if (!name) return { profileName: null, profileDir: null, env: { ...process.env } };
  const dir = cfg.profiles?.[provider]?.[name];
  if (!dir) {
    throw new Error(`Profile "${name}" not found for ${provider}.`);
  }
  const envVar = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  return {
    profileName: name,
    profileDir: dir,
    env: { ...process.env, [envVar]: dir },
  };
}

export async function runWithProfile(provider, explicitName, args = [], { cwd = process.cwd(), hydraHome = getHydraHome() } = {}) {
  const { env, profileName } = resolveProfileEnv(provider, explicitName, cwd, { hydraHome });
  if (profileName) {
    console.log(`Using ${provider} profile: ${profileName}`);
  }
  const child = spawnAgent(provider, args, { cwd, env, stdio: 'inherit' });
  return new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 0)));
}
