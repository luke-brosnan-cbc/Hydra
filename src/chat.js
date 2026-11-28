import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { AGENTS, accountEnv, getHydraHome, loadConfig, listAccounts } from './profiles.js';
import { accountRoots, parseCodexSession } from './adapters.js';
import { claudeLaunchSettings } from './launch.js';
import { recordClaudeUsage, readUsage, loadOf, pickAccount } from './usage.js';

// Hydra's own chat: each message runs the agent headless (no screen of its own) and streams events back.
// Tool approvals cannot be asked in this mode, so each agent runs in its automatic mode.
// shortcut: approval modes are fixed below; add a config key if someone needs a stricter one.

// Headless command line for one turn. claude and agy are .exe files, so the prompt goes in as an argument
// with no shell. codex is a .cmd shim that needs a shell, so its prompt goes in on stdin.
export function turnCommand(target, { prompt, resume = null, cfg = loadConfig(), hydraHome = getHydraHome(), signalFile }) {
  const { agent, account, model, effort } = target;
  const env = { ...process.env, ...accountEnv(agent, account, cfg), HYDRA_AGENT: agent, HYDRA_ACCOUNT: account, HYDRA_SIGNAL: signalFile };
  if (agent === 'claude') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'auto', '--settings', claudeLaunchSettings(account, hydraHome)];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resume) args.push('--resume', resume);
    return { cmd: 'claude', args: [...args, '--', prompt], env };
  }
  if (agent === 'codex') {
    const args = ['exec', '--json', '--skip-git-repo-check', '--approve-for-me'];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    if (resume) args.push('resume', resume);
    return { cmd: 'codex', args, env, stdin: prompt, shell: process.platform === 'win32' };
  }
  if (agent === 'agy') {
    const args = ['--output-format', 'stream-json', '--mode', 'auto'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resume) args.push('--conversation', resume);
    return { cmd: 'agy', args: [...args, `--print=${prompt}`], env };
  }
  throw new Error(`Unknown agent: ${agent}`);
}

const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function toolDetail(input = {}) {
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '';
  return short(String(v).replace(/\s+/g, ' '));
}

// One JSON line from an agent -> Hydra events: { session }, { text }, { tool, detail }, { error }, { usage }, { context }, { done }.
// `state` carries what a parser must remember between lines (agy reports a step more than once).
export function parseEvent(agent, o, state = {}) {
  if (agent === 'claude') {
    if (o.type === 'system' && o.subtype === 'init') return [{ session: o.session_id }];
    if (o.type === 'stream_event' && o.event?.delta?.type === 'text_delta') return [{ text: o.event.delta.text }];
    if (o.type === 'assistant') {
      const out = (o.message?.content || []).filter((p) => p.type === 'tool_use').map((p) => ({ tool: p.name, detail: toolDetail(p.input) }));
      const u = o.message?.usage;
      if (u && !o.parent_tool_use_id) out.push({ context: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0) });
      return out;
    }
    if (o.type === 'rate_limit_event') return [{ usage: o.rate_limit_info }];
    if (o.type === 'result') {
      const out = (o.permission_denials || []).map((d) => ({ error: `not allowed: ${d.tool_name}` }));
      if (o.is_error) out.push({ error: String(o.result || o.subtype || 'failed') });
      return [...out, { session: o.session_id, done: true }];
    }
    return [];
  }
  if (agent === 'codex') {
    if (o.type === 'thread.started') return [{ session: o.thread_id }];
    const it = o.item;
    if (o.type === 'item.completed' && it?.type === 'agent_message') return [{ text: `${it.text}\n` }];
    if (o.type === 'item.started' && it?.type === 'command_execution') return [{ tool: 'shell', detail: short(String(it.command || '')) }];
    if (o.type === 'item.completed' && it?.type === 'file_change') return [{ tool: 'edit', detail: short((it.changes || []).map((c) => c.path).join(', ')) }];
    if (o.type === 'turn.failed') return [{ error: o.error?.message || 'turn failed' }, { done: true }];
    if (o.type === 'turn.completed') return [{ done: true }];
    return [];
  }
  if (agent === 'agy') {
    if (o.event === 'init') return [{ session: o.conversation_id }];
    const s = o.step_update;
    if (s) {
      if (s.step_type === 'agent_response') {
        const out = s.text_delta ? [{ text: s.text_delta }] : [];
        if (s.usage?.input_tokens) out.push({ context: s.usage.input_tokens + (s.usage.output_tokens || 0) });
        return out;
      }
      state.seen ??= new Set();
      if (!['user_input', 'system_message'].includes(s.step_type) && !state.seen.has(s.step_index)) {
        state.seen.add(s.step_index);
        return [{ tool: s.step_type, detail: '' }];
      }
      return [];
    }
    if (o.event === 'result') {
      const r = o.result || {};
      return [...(r.status && r.status !== 'SUCCESS' ? [{ error: r.error || r.status }] : []), { session: r.conversation_id, done: true }];
    }
    return [];
  }
  return [];
}

// Runs one turn. Emits 'event' (parsed events, as above) and 'exit'. Call stop() to end it early.
export function runTurn(target, { prompt, resume, cwd, cfg = loadConfig(), hydraHome = getHydraHome(), signalFile }) {
  const { cmd, args, env, stdin, shell } = turnCommand(target, { prompt, resume, cfg, hydraHome, signalFile });
  // With a shell, Node wants one command string. The shell args here are flags, ids and model names only.
  const child = spawn(shell ? [cmd, ...args].join(' ') : cmd, shell ? [] : args, { cwd, env, shell, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
  const turn = new EventEmitter();
  const state = {};
  let done = false;
  let sid = resume;
  let errText = '';
  if (stdin != null) child.stdin.end(stdin);
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return; // not an event, such as "Reading additional input from stdin..."
    }
    for (const e of parseEvent(target.agent, o, state)) {
      if (e.usage && target.agent === 'claude') recordUsage(target.account, e.usage, hydraHome);
      if (e.session) sid = e.session;
      // Codex's headless events carry no context size. Its transcript does, with the model's window.
      if (e.done && target.agent === 'codex') {
        const ctx = codexContext(sid, target.account, cfg);
        if (ctx) turn.emit('event', ctx);
      }
      if (e.done) done = true;
      turn.emit('event', e);
    }
  });
  child.stderr.on('data', (d) => (errText = (errText + d).slice(-2000)));
  child.on('error', (err) => turn.emit('event', { error: `could not start ${cmd}: ${err.message}` }));
  child.on('close', (code) => {
    if (!done && code) turn.emit('event', { error: errText.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with code ${code}` });
    turn.emit('exit', code);
  });
  turn.stop = () => {
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill();
  };
  return turn;
}

// rate_limit_event -> the same usage file the status line hook writes.
function recordUsage(account, info, hydraHome) {
  const w = info?.unifiedWindows || {};
  const pick = (k) => w[k] && { used_percentage: (w[k].utilization ?? 0) * 100, resets_at: w[k].resetsAt };
  recordClaudeUsage(account, { five_hour: pick('five_hour'), seven_day: pick('seven_day') }, { hydraHome });
}

// Transcript entries as plain text for another model. Tool calls stay as one short line each.
export function transcriptText(entries) {
  return entries
    .map((e) => (e.kind === 'user' ? `User: ${e.text.trim()}` : e.kind === 'text' ? `Assistant: ${e.text.trim()}` : e.kind === 'tool' ? `(tool: ${e.tool}${e.detail ? ` ${e.detail}` : ''})` : ''))
    .filter(Boolean)
    .join('\n\n');
}

// The rolling handover note. After each reply, a cheap model folds the new messages into the note, so a
// switch never waits and never sends the whole chat. It runs with no tools, no saved session and no hooks.
// shortcut: always Claude Haiku on the Claude account with most room; if that fails, the note just lags.
const NOTE_SYSTEM = `You keep a running handover note for a conversation between a user and an AI agent. A different agent with no other context will use it to take over at any moment.
Output only the updated note, in Markdown, under 350 words, with these headings: Objective, Decisions, Done, Files, Open problems, Next step.
Keep exact names, paths, numbers, commands and the user's stated preferences. Remove what is out of date. Do not invent anything.`;
export function updateNote({ note = '', entries, cfg = loadConfig(), account = pickAccount('claude', { cfg }), cwd = os.tmpdir() }) {
  const text = transcriptText(entries).slice(-30000);
  if (!text) return Promise.resolve(null);
  const prompt = `Current note:\n<note>\n${note || '(none yet)'}\n</note>\n\nNew messages:\n<messages>\n${text}\n</messages>`;
  const args = ['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence', '--setting-sources', 'local', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt', NOTE_SYSTEM, '--output-format', 'json', '--', prompt];
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('claude', args, { cwd, env: { ...process.env, ...accountEnv('claude', account, cfg) }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(null));
    child.on('close', () => {
      try {
        const j = JSON.parse(out);
        resolve(!j.is_error && j.result?.trim() ? j.result.trim() : null);
      } catch {
        resolve(null);
      }
    });
  });
}

function gitState(cwd) {
  const git = (...a) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });
  const status = git('status', '--short', '--branch');
  if (status.status !== 0) return '';
  return `${status.stdout.split('\n').slice(0, 30).join('\n').trim()}\n${git('log', '--oneline', '-3').stdout.trim()}`.trim();
}

// What a new agent or a fresh session gets with the user's message: the handover note, the messages the note
// does not cover yet (at least the last 3 exchanges word for word), and the git state.
// With no note yet (a short chat, or the note-writer failed), the last 40k characters of the chat instead.
export function handoffPrompt({ entries, note = '', noteUpTo = 0 }, prompt, { cwd, recentChars = 12000, tailChars = 40000 } = {}) {
  const users = entries.map((e, i) => (e.kind === 'user' ? i : -1)).filter((i) => i >= 0);
  const from = note ? Math.min(noteUpTo, users[users.length - 3] ?? 0) : 0;
  const recent = transcriptText(entries.slice(from)).slice(-(note ? recentChars : tailChars));
  if (!note && !recent) return prompt;
  const git = cwd ? gitState(cwd) : '';
  return [
    'This conversation started with another agent or session. You are taking over.',
    note && `Handover note:\n<handover_note>\n${note}\n</handover_note>`,
    recent && `${note ? 'Latest messages' : 'The conversation so far'}:\n<messages>\n${recent}\n</messages>`,
    git && `Git state now:\n<git>\n${git}\n</git>`,
    `Continue it. The user's new message:\n\n${prompt}`,
  ].filter(Boolean).join('\n\n');
}

// Fallback when the agent does not report its window. Codex usually does (see codexContext).
export const contextWindow = (target, tokens) =>
  target.agent === 'claude' ? (/\[1m\]/.test(target.model || '') || tokens > 200_000 ? 1_000_000 : 200_000)
  : target.agent === 'codex' ? 272_000
  : 1_000_000;

// { context, window } from a Codex session's transcript, or null if it cannot be found.
export function codexContext(id, account, cfg = loadConfig(), home) {
  const file = id && sessionFile('codex', id, account, cfg, home);
  const s = file && parseCodexSession(file);
  return s?.tokens ? { context: s.tokens, window: s.contextWindow } : null;
}

// The native transcript of session `id` under an account, or null.
function sessionFile(agent, id, account, cfg, home) {
  const dir = accountRoots(agent, cfg, home).find((r) => r.account === account)?.dir;
  const find = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'subagents') {
        const hit = find(f);
        if (hit) return hit;
      } else if (e.name.endsWith('.jsonl') && e.name.includes(id)) return f;
    }
    return null;
  };
  return dir && fs.existsSync(dir) ? find(dir) : null;
}

// `hydra switch ...` run by the agent writes this file. Read and clear it after each turn.
export function takeSignal(signalFile) {
  try {
    const req = JSON.parse(fs.readFileSync(signalFile, 'utf8'));
    fs.rmSync(signalFile, { force: true });
    return req;
  } catch {
    return null;
  }
}
export const signalPath = (hydraHome = getHydraHome()) => path.join(hydraHome, 'signals', `chat-${process.pid}.json`);

// Copies a native session file into another account of the same agent, so that account resumes it with
// the full history. Claude and Codex keep sessions as plain files under the account folder; agy does not.
// Returns false when it cannot, and the caller falls back to passing the conversation in the prompt.
export function moveSession(agent, id, from, to, { cfg = loadConfig(), home } = {}) {
  if (!['claude', 'codex'].includes(agent) || !id || from === to) return false;
  const roots = accountRoots(agent, cfg, home);
  const src = roots.find((r) => r.account === from)?.dir;
  const dst = roots.find((r) => r.account === to)?.dir;
  const file = src && dst && sessionFile(agent, id, from, cfg, home);
  if (!file) return false;
  const rel = path.relative(src, file); // claude: <project>/<id>.jsonl, codex: YYYY/MM/DD/rollout-...-<id>.jsonl
  fs.mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true });
  fs.copyFileSync(file, path.join(dst, rel));
  // Claude keeps subagent transcripts and large tool results in a folder named after the session.
  const side = file.replace(/\.jsonl$/, '');
  if (fs.existsSync(side)) fs.cpSync(side, path.join(dst, rel.replace(/\.jsonl$/, '')), { recursive: true, force: true });
  return true;
}

// Where the next message goes when the account is automatic. Stays on the last account until it is near
// its limit (each move loses the prompt cache), then takes the account of the same agent with the most room.
// When every account of that agent is full and the user did not pin the agent, moves to another agent.
// `full` holds accounts that just failed on a limit: { 'claude/work': epoch ms }.
export function nextTarget(t, { last = null, auto = true, agentPinned = false, full = {}, cfg = loadConfig(), ceiling = 90, usageOf = (agent, a) => readUsage(agent, a, { cfg }), now = Date.now() } = {}) {
  if (!auto) return t;
  const load = (agent, a) => (now - (full[`${agent}/${a}`] || 0) < 30 * 60_000 ? 100 : loadOf(usageOf(agent, a)));
  const best = (agent) => listAccounts(agent, cfg).map((a) => [a, load(agent, a)]).filter(([, l]) => l < ceiling).sort((x, y) => x[1] - y[1])[0]?.[0];
  if (last?.agent === t.agent && load(t.agent, last.account) < ceiling) return { ...t, account: last.account };
  const account = best(t.agent);
  if (account) return { ...t, account };
  if (agentPinned) return t;
  for (const agent of AGENTS) {
    const a = agent !== t.agent && best(agent);
    if (a) return { agent, account: a, model: cfg.agents[agent].model, effort: cfg.agents[agent].effort, route: null };
  }
  return t;
}

// Errors that mean "this account is out of usage", so the message should go to another account.
export const isLimitError = (msg) => /rate.?limit|usage limit|limit reached|quota|exhausted|\b429\b|out of (credits|usage)/i.test(msg || '');
