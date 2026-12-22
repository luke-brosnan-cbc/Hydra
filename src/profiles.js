import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export const AGENTS = ['claude', 'codex', 'agy'];

const OBSOLETE_MODELS = new Set(['gemini-3.8-flash-medium', 'claude-opus-4-6-thinking']);

export const MODEL_LABELS = {
  claude: {
    opus: 'Claude Opus (latest flagship)',
    'opus[1m]': 'Claude Opus · 1M context',
    sonnet: 'Claude Sonnet (fast balanced)',
    'sonnet[1m]': 'Claude Sonnet · 1M context',
    haiku: 'Claude Haiku (lightweight)',
    fable: 'Claude Fable',
    'claude-opus-5-6': 'Claude Opus 5.6',
    'claude-opus-5-5': 'Claude Opus 5.5',
    'claude-sonnet-5-5': 'Claude Sonnet 5.5',
    'claude-haiku-4-5': 'Claude Haiku 4.5',
  },
  codex: {
    'gpt-6.3-astra': 'GPT-6.3-Astra (flagship reasoning & coding)',
    'gpt-6.2-sol': 'GPT-6.2-Sol (default fast coding)',
    'gpt-6.2-astra': 'GPT-6.2-Astra (deep reasoning)',
    'gpt-6.1-terra': 'GPT-6.1 Terra',
    'gpt-6.1-sol': 'GPT-6.1-Sol',
    'gpt-6-astra': 'GPT-6-Astra',
    'gpt-6-sol': 'GPT-6-Sol',
    'gpt-6-luna': 'GPT-6-Luna (fast lightweight)',
    'gpt-5.6-sol': 'GPT-5.6-Sol',
    'gpt-5.6-terra': 'GPT-5.6-Terra',
    'gpt-5.6-luna': 'GPT-5.6-Luna',
  },
  agy: {
    'gemini-4-neon-high': 'Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
    'gemini-4-neon-low': 'Gemini 4 Neon (Low)',
    'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
    'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)',
    'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
    'gemini-helium-high': 'Gemini Helium (High)',
    'gemini-helium-xhigh': 'Gemini Helium (XHigh)',
    'gemini-helium-medium': 'Gemini Helium (Medium)',
    'gemini-helium-low': 'Gemini Helium (Low)',
    'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
    'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
    'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
    'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
    'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
    'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
    'claude-opus-5-5-low': 'Claude Opus 5.5 (Low)',
    'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
    'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
  },
};

// Hydra's defaults: each agent's best everyday model at medium effort. Change them with /default.
// A saved `null` model or effort falls back to these. Lists feed the pickers and merge with live CLI caches.
const DEFAULT_CONFIG = {
  defaults: { agent: 'claude', account: 'auto' },
  agents: {
    claude: {
      model: 'claude-opus-5-6',
      effort: 'medium',
      models: ['opus', 'opus[1m]', 'sonnet', 'sonnet[1m]', 'haiku', 'fable', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    codex: {
      model: 'gpt-6.2-sol',
      effort: 'medium',
      models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    },
    agy: {
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      models: [
        'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
        'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low',
        'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low',
        'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
        'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
        'claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low',
        'claude-sonnet-5-5-high', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low',
      ],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  },
  // Match is a case-insensitive regex tested against the prompt; higher priority wins when multiple match.
  routes: [
    { name: 'writing', match: '\\b(email|letter|draft|proofread|rewrite|reply to|blog|post|summari[sz]e)\\b', agent: 'claude', model: 'sonnet', effort: 'low', priority: 1 },
    { name: 'code', match: '\\b(fix|bug|error|test|refactor|implement|debug|build|architect|optimi[sz]e)\\b', agent: 'claude', model: 'claude-opus-5-6', effort: 'medium', priority: 2 },
  ],
  profiles: { claude: {}, codex: {}, agy: {} },
  projects: {},
};

export function getHydraHome(home = os.homedir()) {
  return process.env.HYDRA_HOME || path.join(home, '.hydra');
}

const uniq = (arr) => [...new Set(arr.filter(Boolean))];

// Reads live model caches written by Codex, Claude, and Hydra's `agy models` cache.
export function discoverModels({ hydraHome = getHydraHome(), home = os.homedir() } = {}) {
  const found = {
    claude: { models: [], efforts: [], labels: {} },
    codex: { models: [], efforts: [], labels: {} },
    agy: { models: [], efforts: [], labels: {} },
  };
  try {
    const claudeSettings = path.join(home, '.claude', 'settings.json');
    if (fs.existsSync(claudeSettings)) {
      const s = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
      if (s.model && typeof s.model === 'string') found.claude.models.push(s.model);
      for (const k of Object.keys(s.modelSettings || {})) found.claude.models.push(k);
    }
  } catch {}
  try {
    const codexCache = path.join(home, '.codex', 'models_cache.json');
    if (fs.existsSync(codexCache)) {
      const c = JSON.parse(fs.readFileSync(codexCache, 'utf8'));
      for (const m of c.models || []) {
        if (m.visibility && m.visibility !== 'list') continue;
        if (m.slug) {
          found.codex.models.push(m.slug);
          if (m.display_name) found.codex.labels[m.slug] = m.display_name;
        }
        for (const r of m.supported_reasoning_levels || []) {
          if (r?.effort) found.codex.efforts.push(r.effort);
        }
      }
    }
  } catch {}
  try {
    const agyCache = path.join(hydraHome, 'models-cache.json');
    if (fs.existsSync(agyCache)) {
      const a = JSON.parse(fs.readFileSync(agyCache, 'utf8'));
      for (const m of a.agy || []) {
        if (m.slug) {
          found.agy.models.push(m.slug);
          if (m.label) found.agy.labels[m.slug] = m.label;
        }
      }
    }
  } catch {}
  return found;
}

// Refreshes `~/.hydra/models-cache.json` from `agy models` in the background without blocking UI startup.
export function refreshLiveModels({ hydraHome = getHydraHome() } = {}) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('agy', ['models'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve([]));
    child.on('close', (code) => {
      if (code !== 0) return resolve([]);
      const agy = [];
      for (const line of out.split(/\r?\n/)) {
        const m = /^([a-z0-9._-]+)\t(.+)$/i.exec(line.trim());
        if (m) agy.push({ slug: m[1], label: m[2].trim() });
      }
      if (agy.length) {
        try {
          fs.mkdirSync(hydraHome, { recursive: true });
          fs.writeFileSync(path.join(hydraHome, 'models-cache.json'), JSON.stringify({ updatedAt: Date.now(), agy }, null, 2));
        } catch {}
      }
      resolve(agy);
    });
  });
}

export function modelLabel(agent, slug, cfg) {
  if (!slug) return 'Hydra default';
  return cfg?.modelLabels?.[agent]?.[slug] || MODEL_LABELS[agent]?.[slug] || '';
}

export function loadConfig(hydraHome = getHydraHome(), { home = os.homedir(), discover = hydraHome === path.join(home, '.hydra') } = {}) {
  const file = path.join(hydraHome, 'config.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const live = discover ? discoverModels({ hydraHome, home }) : null;
  const cfg = { ...structuredClone(DEFAULT_CONFIG), ...saved, modelLabels: structuredClone(MODEL_LABELS) };
  cfg.defaults = { ...DEFAULT_CONFIG.defaults, ...saved.defaults };
  for (const a of AGENTS) {
    const def = DEFAULT_CONFIG.agents[a];
    const usr = saved.agents?.[a] || {};
    const savedModels = (usr.models || []).filter((m) => !OBSOLETE_MODELS.has(m));
    const liveModels = live?.[a]?.models || [];
    const liveEfforts = live?.[a]?.efforts || [];
    cfg.agents[a] = {
      ...def,
      ...usr,
      model: usr.model ?? def.model,
      effort: usr.effort ?? def.effort,
      models: uniq([...liveModels, ...def.models, ...savedModels]),
      efforts: uniq([...def.efforts, ...liveEfforts, ...(usr.efforts || [])]),
    };
    if (live?.[a]?.labels) Object.assign(cfg.modelLabels[a], live[a].labels);
    cfg.profiles[a] ||= {};
  }
  return cfg;
}

export function saveConfig(cfg, hydraHome = getHydraHome()) {
  fs.mkdirSync(hydraHome, { recursive: true });
  const copy = { ...cfg };
  delete copy.modelLabels;
  fs.writeFileSync(path.join(hydraHome, 'config.json'), JSON.stringify(copy, null, 2) + '\n', 'utf8');
}

// Saves new defaults into config.json without writing the merged live model lists.
// `agents` is { claude: { model, effort } }; a null value restores Hydra's built-in default.
export function saveDefaults({ agent, agents = {} } = {}, hydraHome = getHydraHome()) {
  const file = path.join(hydraHome, 'config.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (agent) saved.defaults = { ...saved.defaults, agent };
  for (const [a, v] of Object.entries(agents)) saved.agents = { ...saved.agents, [a]: { ...saved.agents?.[a], ...v } };
  fs.mkdirSync(hydraHome, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(saved, null, 2) + '\n', 'utf8');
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
