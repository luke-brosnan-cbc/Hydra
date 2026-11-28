import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export const AGENTS = ['claude', 'codex', 'agy'];

// `null` model or effort means "the agent's own default". Lists feed the pickers; edit them in config.json.
const DEFAULT_CONFIG = {
  defaults: { agent: 'claude', account: 'auto' },
  agents: {
    claude: { model: null, effort: null, models: ['opus', 'sonnet', 'haiku', 'opus[1m]'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    codex: { model: null, effort: null, models: ['gpt-6.2-sol', 'gpt-6-luna'], efforts: ['low', 'medium', 'high', 'xhigh'] },
    agy: {
      model: null,
      effort: null,
      models: ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-3.8-flash-medium', 'claude-opus-4-6-thinking'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  },
  // First match wins. `match` is a case-insensitive regex tested against the prompt.
  routes: [
    { name: 'writing', match: '\\b(email|letter|draft|proofread|rewrite|reply to|blog|post|summari[sz]e)\\b', agent: 'claude', model: 'sonnet', effort: 'low' },
    { name: 'code', match: '\\b(fix|bug|error|test|refactor|implement|debug|build)\\b', agent: 'claude', model: 'opus', effort: 'high' },
  ],
  profiles: { claude: {}, codex: {}, agy: {} },
  projects: {},
};

export function getHydraHome(home = os.homedir()) {
  return process.env.HYDRA_HOME || path.join(home, '.hydra');
}

export function loadConfig(hydraHome = getHydraHome()) {
  const file = path.join(hydraHome, 'config.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg = { ...structuredClone(DEFAULT_CONFIG), ...saved };
  cfg.defaults = { ...DEFAULT_CONFIG.defaults, ...saved.defaults };
  for (const a of AGENTS) {
    cfg.agents[a] = { ...DEFAULT_CONFIG.agents[a], ...saved.agents?.[a] };
    cfg.profiles[a] ||= {};
  }
  return cfg;
}

export function saveConfig(cfg, hydraHome = getHydraHome()) {
  fs.mkdirSync(hydraHome, { recursive: true });
  fs.writeFileSync(path.join(hydraHome, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function assertAgent(agent) {
  if (!AGENTS.includes(agent)) throw new Error(`Unknown agent "${agent}". Use ${AGENTS.join(', ')}.`);
}

// A new account starts with the main account's instructions, so it behaves the same.
function inheritSetup(agent, dir, home = os.homedir()) {
  if (agent === 'claude') {
    const md = path.join(dir, 'CLAUDE.md');
    if (!fs.existsSync(md)) fs.writeFileSync(md, '@~/.claude/CLAUDE.md\n');
    // Share the main account's installed plugins, so enabledPlugins (see claudeLaunchSettings) finds them.
    const plugins = path.join(dir, 'plugins');
    const main = path.join(home, '.claude', 'plugins');
    if (fs.existsSync(main) && !fs.existsSync(plugins)) fs.symlinkSync(main, plugins, 'junction');
  } else if (agent === 'codex') {
    for (const f of ['config.toml', 'AGENTS.md']) {
      const src = path.join(home, '.codex', f);
      const dest = path.join(dir, f);
      if (fs.existsSync(src) && !fs.existsSync(dest)) fs.copyFileSync(src, dest);
    }
  }
  // agy: its home is `dir` itself (see accountEnv), and it starts empty.
}

export function addProfile(agent, name, { hydraHome = getHydraHome() } = {}) {
  assertAgent(agent);
  if (name === 'default' || name === 'auto') throw new Error(`"${name}" is reserved.`);
  const dir = path.join(hydraHome, 'profiles', agent, name);
  fs.mkdirSync(dir, { recursive: true });
  inheritSetup(agent, dir);
  const cfg = loadConfig(hydraHome);
  cfg.profiles[agent][name] = dir;
  saveConfig(cfg, hydraHome);
  return dir;
}

// "default" is the agent's normal login in your home folder.
export function listAccounts(agent, cfg = loadConfig()) {
  return ['default', ...Object.keys(cfg.profiles[agent] || {})];
}

// Env vars that point an agent at an account's config folder.
export function accountEnv(agent, account, cfg = loadConfig()) {
  if (!account || account === 'default') return {};
  const dir = cfg.profiles[agent]?.[account];
  if (!dir) throw new Error(`Account "${account}" not found for ${agent}. Run: hydra profile add ${agent} ${account}`);
  if (agent === 'claude') return { CLAUDE_CONFIG_DIR: dir };
  if (agent === 'codex') return { CODEX_HOME: dir };
  // shortcut: agy has no config-dir variable, so we move its home folder. Tools it runs see that home too.
  return { USERPROFILE: dir, HOME: dir };
}

export function setProjectProfile(agent, name, cwd = process.cwd(), { hydraHome = getHydraHome() } = {}) {
  const cfg = loadConfig(hydraHome);
  if (!cfg.profiles?.[agent]?.[name]) {
    throw new Error(`Profile "${name}" not found for ${agent}. Run: hydra profile add ${agent} ${name}`);
  }
  const key = projectKey(cwd);
  cfg.projects[key] ||= {};
  cfg.projects[key][agent] = name;
  saveConfig(cfg, hydraHome);
  return cfg.projects[key];
}

// Windows paths are case-insensitive, so store and compare them lower-cased.
function projectKey(dir) {
  const p = path.resolve(dir);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// Binding for cwd or the nearest bound parent folder.
export function findBoundProfile(cfg, agent, cwd) {
  const bound = new Map(Object.entries(cfg.projects || {}).map(([k, v]) => [projectKey(k), v]));
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const name = bound.get(projectKey(dir))?.[agent];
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

export function resolveProfileEnv(agent, explicitName, cwd = process.cwd(), { hydraHome = getHydraHome() } = {}) {
  const cfg = loadConfig(hydraHome);
  const name = explicitName || findBoundProfile(cfg, agent, cwd);
  if (!name) return { profileName: null, profileDir: null, env: { ...process.env } };
  const env = accountEnv(agent, name, cfg);
  return { profileName: name, profileDir: cfg.profiles[agent][name], env: { ...process.env, ...env } };
}
