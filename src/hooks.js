import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHydraHome, loadConfig } from './profiles.js';
import { recordClaudeUsage, readUsage, loadOf } from './usage.js';
import { matchRoute } from './route.js';
import { notifyWindows } from './watch.js';

// Claude Code hook entry points. Each reads the event JSON from stdin.
// Docs: https://code.claude.com/docs/en/statusline and https://code.claude.com/docs/en/hooks

const stateDir = (hydraHome) => path.join(hydraHome, 'state');
const stateFile = (hydraHome, id) => path.join(stateDir(hydraHome), `${id}.json`);

function readState(hydraHome, id) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(hydraHome, id), 'utf8'));
  } catch {
    return null;
  }
}

function writeState(hydraHome, id, patch) {
  fs.mkdirSync(stateDir(hydraHome), { recursive: true });
  fs.writeFileSync(stateFile(hydraHome, id), JSON.stringify({ ...readState(hydraHome, id), ...patch }));
}

// Which Hydra account this Claude process runs as.
export function currentAccount(cfg = loadConfig(), env = process.env) {
  if (env.HYDRA_ACCOUNT) return env.HYDRA_ACCOUNT;
  const dir = env.CLAUDE_CONFIG_DIR && path.resolve(env.CLAUDE_CONFIG_DIR).toLowerCase();
  const hit = Object.entries(cfg.profiles.claude || {}).find(([, d]) => path.resolve(d).toLowerCase() === dir);
  return hit ? hit[0] : 'default';
}

// Status line: save the real context and usage numbers, show model, folder, context, usage and route hint.
export function statusline(input, { hydraHome = getHydraHome(), account = currentAccount() } = {}) {
  const cw = input.context_window || {};
  const ctx = {
    tokens: cw.total_input_tokens || 0,
    contextWindow: cw.context_window_size || 0,
    pct: cw.used_percentage ?? 0,
    cwd: input.cwd || '',
    model: input.model?.id || '',
    account,
    updatedAt: new Date().toISOString(),
  };
  if (input.session_id && ctx.contextWindow) writeState(hydraHome, input.session_id, ctx);
  if (input.rate_limits) recordClaudeUsage(account, input.rate_limits, { hydraHome });

  const parts = [input.model?.display_name || '', path.basename(input.workspace?.current_dir || input.cwd || ''), `ctx ${ctx.pct}%`];
  const rl = input.rate_limits || {};
  const use = [['5h', rl.five_hour], ['7d', rl.seven_day]].filter(([, w]) => w).map(([l, w]) => `${l} ${Math.round(w.used_percentage)}%`);
  parts.push(`${account}${use.length ? ' ' + use.join(' ') : ''}`);
  const hint = input.session_id && readState(hydraHome, input.session_id)?.routeHint;
  if (hint) parts.push(hint);
  return parts.filter(Boolean).join(' · ');
}

// Route hint for the status line when the prompt suits another model or agent better.
export function routeHint(route, modelId = '') {
  if (!route) return '';
  if (route.agent !== 'claude') return `→ ${route.agent} (${route.name})`;
  if (route.model && !modelId.toLowerCase().includes(route.model.replace(/\[.*\]/, '').toLowerCase())) {
    return `→ ${route.model} (${route.name}): /model ${route.model}`;
  }
  return '';
}

// UserPromptSubmit: route hint, plus one nudge per session when context or account usage runs high.
export function promptNudge(input, { hydraHome = getHydraHome(), threshold = Number(process.env.HYDRA_THRESHOLD || 70), cfg = loadConfig(), env = process.env } = {}) {
  if (!input.session_id) return '';
  const state = readState(hydraHome, input.session_id);
  if (!state) return ''; // status line not installed or no reading yet
  writeState(hydraHome, input.session_id, { routeHint: routeHint(matchRoute(input.prompt, cfg), state.model) });

  const supervised = Boolean(env.HYDRA_SIGNAL);
  const usageLoad = loadOf(readUsage('claude', state.account || 'default', { cfg, hydraHome }));
  const marker = path.join(stateDir(hydraHome), `${input.session_id}.nudged`);
  if (fs.existsSync(marker)) return '';

  if (supervised && usageLoad >= 90) {
    fs.writeFileSync(marker, 'usage');
    return (
      `[hydra] This account is at ${usageLoad}% of its usage limit. Finish the current small step, use the handoff skill ` +
      'to write HANDOFF.md, then run `hydra switch next`. Hydra restarts this task on the account with the most room left.'
    );
  }
  if (state.pct < threshold) return '';
  fs.writeFileSync(marker, String(state.pct));
  return supervised
    ? `[hydra] Context is at ${state.pct}%. Finish the current small step, use the handoff skill to write HANDOFF.md, ` +
        'then run `hydra switch fresh`. Hydra restarts you in a fresh session that loads it.'
    : `[hydra] Context is at ${state.pct}%. Finish the current small step, then use the handoff skill: ` +
        'write HANDOFF.md in the repo root, and tell the user to start a fresh session (any agent). ' +
        'The next session loads HANDOFF.md automatically.';
}

// SessionStart: load a recent HANDOFF.md into a fresh session.
export function sessionStart(input, { maxAgeHours = 72 } = {}) {
  const file = path.join(input.cwd || process.cwd(), 'HANDOFF.md');
  if (!fs.existsSync(file)) return '';
  const ageH = (Date.now() - fs.statSync(file).mtimeMs) / 3_600_000;
  if (ageH > maxAgeHours) return '';
  // Claude Code caps hook context at 10,000 characters.
  const body = fs.readFileSync(file, 'utf8').slice(0, 9000);
  return (
    `[hydra] A previous session left HANDOFF.md (${ageH.toFixed(1)}h old). ` +
    'Check it against the current git state before acting on it. Delete it once the work it describes is done.\n\n' +
    body
  );
}

// Notification: a Windows toast when Claude needs permission or has been waiting for input.
export function notify(input) {
  notifyWindows(`Claude · ${path.basename(input.cwd || '')}`, input.message || 'Claude needs your attention');
  return '';
}

export function hooksSnippet() {
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hydra.js').replace(/\\/g, '/');
  const cmd = (sub) => `node "${bin}" hook ${sub}`;
  return {
    statusLine: { type: 'command', command: cmd('statusline') },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd('prompt') }] }],
      SessionStart: [{ matcher: 'startup|clear', hooks: [{ type: 'command', command: cmd('session-start') }] }],
      Notification: [{ matcher: 'permission_prompt|idle_prompt', hooks: [{ type: 'command', command: cmd('notify') }] }],
    },
  };
}

export function runHook(name) {
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    // Bad input must never break the user's session.
  }
  const handlers = { statusline, prompt: promptNudge, 'session-start': sessionStart, notify };
  if (!handlers[name]) throw new Error(`Unknown hook: ${name}. Use statusline, prompt, session-start or notify.`);
  const out = handlers[name](input);
  if (out) process.stdout.write(out);
}
