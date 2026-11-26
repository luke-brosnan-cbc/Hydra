import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHydraHome } from './profiles.js';

// Claude Code hook entry points. Each reads the event JSON from stdin.
// Docs: https://code.claude.com/docs/en/statusline and https://code.claude.com/docs/en/hooks

const stateDir = (hydraHome) => path.join(hydraHome, 'state');

// Status line: save the real context numbers so `status`, `watch` and the prompt hook can use them.
export function statusline(input, { hydraHome = getHydraHome() } = {}) {
  const cw = input.context_window || {};
  const state = {
    tokens: cw.total_input_tokens || 0,
    contextWindow: cw.context_window_size || 0,
    pct: cw.used_percentage ?? 0,
    cwd: input.cwd || '',
    updatedAt: new Date().toISOString(),
  };
  if (input.session_id && state.contextWindow) {
    fs.mkdirSync(stateDir(hydraHome), { recursive: true });
    fs.writeFileSync(path.join(stateDir(hydraHome), `${input.session_id}.json`), JSON.stringify(state));
  }
  const dir = path.basename(input.workspace?.current_dir || input.cwd || '');
  return `${input.model?.display_name || ''} · ${dir} · ctx ${state.pct}%`;
}

// UserPromptSubmit: once per session, past the threshold, tell the agent to write the handoff.
export function promptNudge(input, { hydraHome = getHydraHome(), threshold = Number(process.env.HYDRA_THRESHOLD || 70) } = {}) {
  if (!input.session_id) return '';
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(stateDir(hydraHome), `${input.session_id}.json`), 'utf8'));
  } catch {
    return ''; // status line not installed or no reading yet
  }
  const marker = path.join(stateDir(hydraHome), `${input.session_id}.nudged`);
  if (state.pct < threshold || fs.existsSync(marker)) return '';
  fs.writeFileSync(marker, String(state.pct));
  return (
    `[hydra] Context is at ${state.pct}%. Finish the current small step, then use the handoff skill: ` +
    'write HANDOFF.md in the repo root, and tell the user to start a fresh session (any agent). ' +
    'The next session loads HANDOFF.md automatically.'
  );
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

export function hooksSnippet() {
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hydra.js').replace(/\\/g, '/');
  const cmd = (sub) => `node "${bin}" hook ${sub}`;
  return {
    statusLine: { type: 'command', command: cmd('statusline') },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd('prompt') }] }],
      SessionStart: [{ matcher: 'startup|clear', hooks: [{ type: 'command', command: cmd('session-start') }] }],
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
  const handlers = { statusline, prompt: promptNudge, 'session-start': sessionStart };
  if (!handlers[name]) throw new Error(`Unknown hook: ${name}. Use statusline, prompt or session-start.`);
  const out = handlers[name](input);
  if (out) process.stdout.write(out);
}
