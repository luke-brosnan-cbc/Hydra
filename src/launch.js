import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AGENTS, getHydraHome, loadConfig, accountEnv, listAccounts, spawnAgent } from './profiles.js';
import { resolveTarget } from './route.js';
import { readUsage, loadOf } from './usage.js';
import { listSessions } from './adapters.js';
import { writeHandoff } from './handoff.js';
import { hostAgent, MENU } from './host.js';

export const HANDOFF_PROMPT =
  'Continue the task in HANDOFF.md, written by the previous session. Check it against the current git state first.';

// Claude settings for Hydra-launched sessions: never auto-compact (Hydra hands off instead).
// Extra accounts also get the main account's status line, hooks and plugins.
export function claudeLaunchSettings(account, hydraHome, home = os.homedir()) {
  const settings = { autoCompactEnabled: false };
  if (account !== 'default') {
    try {
      const main = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      if (main.statusLine) settings.statusLine = main.statusLine;
      if (main.hooks) settings.hooks = main.hooks;
      if (main.enabledPlugins) settings.enabledPlugins = main.enabledPlugins;
      if (main.extraKnownMarketplaces) settings.extraKnownMarketplaces = main.extraKnownMarketplaces;
    } catch {
      // no main settings yet
    }
  }
  const file = path.join(hydraHome, 'launch', `claude-${account}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

// Command line for one agent. `resume` is a native session id for that same agent and account.
export function buildLaunch(target, { prompt = '', resume = null, cfg = loadConfig(), hydraHome = getHydraHome() } = {}) {
  const { agent, account, model, effort } = target;
  const args = [];
  if (agent === 'claude') {
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push('--settings', claudeLaunchSettings(account, hydraHome));
    if (resume) args.push('--resume', resume);
    if (prompt) args.push(prompt);
  } else if (agent === 'codex') {
    if (resume) args.push('resume', resume);
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    if (prompt) args.push(prompt);
  } else if (agent === 'agy') {
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resume) args.push('--conversation', resume);
    if (prompt) args.push('-i', prompt);
  } else {
    throw new Error(`Unknown agent: ${agent}`);
  }
  const env = { ...process.env, ...accountEnv(agent, account, cfg), HYDRA_AGENT: agent, HYDRA_ACCOUNT: account };
  return { cmd: agent, args, env };
}

// What a `hydra switch ...` request turns into, relative to the session that asked.
export function resolveSwitch(req, current, { cfg = loadConfig(), cwd = process.cwd(), usageOf } = {}) {
  if (req.route) {
    const route = cfg.routes.find((r) => r.name === req.route);
    if (!route) throw new Error(`No route named "${req.route}".`);
    req = { agent: route.agent, model: route.model, effort: route.effort, ...req };
  }
  const agent = req.agent || current.agent;
  const sameAgent = agent === current.agent;
  let account = req.account;
  if (account === 'next') {
    const others = listAccounts(agent, cfg).filter((a) => !(sameAgent && a === current.account));
    const load = (a) => loadOf((usageOf || ((x) => readUsage(agent, x, { cfg })))(a));
    account = others.sort((a, b) => load(a) - load(b))[0] || current.account;
  }
  if (!account) account = sameAgent ? current.account : resolveTarget({ cwd, cfg, override: { agent } }).account;
  return {
    agent,
    account,
    model: req.model ?? (sameAgent ? current.model : cfg.agents[agent].model),
    effort: req.effort ?? (sameAgent ? current.effort : cfg.agents[agent].effort),
    route: req.route || null,
  };
}

// Called by `hydra switch` from inside an agent's shell.
export function requestSwitch(req, signalFile = process.env.HYDRA_SIGNAL) {
  if (!signalFile) throw new Error('Not running inside Hydra. Start the agent with `hydra` to switch.');
  if (req.agent && !AGENTS.includes(req.agent)) throw new Error(`Unknown agent "${req.agent}".`);
  fs.writeFileSync(signalFile, JSON.stringify(req));
}

// Hydra's bar under a hosted agent: agent, account, model, effort and usage, in the agent's colour.
const BAR_COLORS = { claude: ['217;119;87', '0;0;0'], codex: ['229;231;235', '0;0;0'], agy: ['66;133;244', '255;255;255'] };
let usageCache = { key: '', at: 0, text: '' };
function usageText(target, cfg) {
  const key = `${target.agent}/${target.account}`;
  if (usageCache.key !== key || Date.now() - usageCache.at > 10000) {
    const u = readUsage(target.agent, target.account, { cfg });
    const now = Date.now() / 1000;
    const text = (u?.windows || []).map((w) => `${w.label} ${w.resetsAt && w.resetsAt < now ? 0 : Math.round(w.usedPct)}%`).join(' ');
    usageCache = { key, at: Date.now(), text };
  }
  return usageCache.text;
}
export function barText(target, cols, menu, cfg) {
  const [bg, fg] = BAR_COLORS[target.agent] || ['80;80;80', '255;255;255'];
  const plain = menu
    ? ` HYDRA  switch: ${MENU.map(([k, , label]) => `[${k}] ${label}`).join('  ')}  [h] home  · other key cancels`
    : ` HYDRA  ${[target.agent, target.account, target.model || 'default model', target.effort].filter(Boolean).join(' · ')}   ${usageText(target, cfg)}`;
  const hint = menu ? '' : 'Ctrl+] switch ';
  const room = Math.max(0, cols - hint.length);
  const line = plain.length > room ? plain.slice(0, room) : plain.padEnd(room);
  return `\x1b[48;2;${bg}m\x1b[38;2;${fg}m\x1b[1m${line.slice(0, 7)}\x1b[22m${line.slice(7)}${hint}`;
}

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

// A killed full-screen agent can leave the terminal in raw mode, alternate screen or mouse mode.
export function resetTerminal() {
  process.stdout.write('\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[?1049l\r\n');
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.setRawMode(false);
  }
}

function waitForExitOrSignal(child, signalFile) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!fs.existsSync(signalFile)) return;
      let req = {};
      try {
        req = JSON.parse(fs.readFileSync(signalFile, 'utf8'));
      } catch {
        return; // half-written, try again next tick
      }
      fs.rmSync(signalFile, { force: true });
      clearInterval(timer);
      resolve(req);
    }, 400);
    child.on('exit', () => {
      clearInterval(timer);
      resolve(null);
    });
  });
}

// If the agent did not write HANDOFF.md during its run, write the mechanical one from its transcript.
function ensureHandoff(target, cwd, startedMs) {
  const file = path.join(cwd, 'HANDOFF.md');
  if (fs.existsSync(file) && fs.statSync(file).mtimeMs >= startedMs) return;
  const same = (a, b) => a && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const session = listSessions({ provider: target.agent, limit: 10 }).find((s) => s.account === target.account && same(s.cwd, cwd))
    || listSessions({ provider: target.agent, limit: 1 })[0];
  if (session) writeHandoff(session, { repoDir: cwd, note: 'Written by Hydra because the agent did not write one before the switch.' });
}

// Run agents one after another until one exits without asking for a switch.
// host: run the agent inside Hydra's own terminal with Hydra's bar (default when attached to a terminal).
export async function supervise(first, { cwd = process.cwd(), prompt = '', resume = null, cfg = loadConfig(), hydraHome = getHydraHome(), log = console.log, build = buildLaunch, host = Boolean(process.stdout.isTTY && process.stdin.isTTY) } = {}) {
  let target = first;
  while (target) {
    const started = Date.now();
    const signalFile = path.join(hydraHome, 'run', `${process.pid}-${started}.json`);
    fs.mkdirSync(path.dirname(signalFile), { recursive: true });
    const { cmd, args, env } = build(target, { prompt, resume, cfg, hydraHome });
    const agentEnv = { ...env, HYDRA_SIGNAL: signalFile };
    const current = target;
    const child = host
      ? hostAgent({ cmd, args, cwd, env: agentEnv, bar: (cols, menu) => barText(current, cols, menu, cfg) })
      : spawnAgent(cmd, args, { cwd, env: agentEnv, stdio: 'inherit' });
    const req = await waitForExitOrSignal(child, signalFile);
    if (!req) return target;
    await new Promise((r) => setTimeout(r, 300)); // let the agent's last tool call finish writing
    killTree(child);
    if (process.stdout.isTTY) resetTerminal();
    ensureHandoff(target, cwd, started);
    const next = resolveSwitch(req, target, { cfg, cwd });
    log(`hydra: ${target.agent}/${target.account} → ${next.agent}/${next.account}${next.model ? ` (${next.model})` : ''}`);
    target = next;
    prompt = HANDOFF_PROMPT;
    resume = null;
  }
  return null;
}
