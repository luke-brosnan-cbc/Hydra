import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { AGENTS, accountEnv, getHydraHome, loadConfig, listAccounts } from './profiles.js';
import { accountRoots, parseCodexSession } from './adapters.js';
import { claudeLaunchSettings } from './launch.js';
import { recordClaudeUsage, readUsage, effectiveLoad, pickAccount, rankAccounts } from './usage.js';

// Hydra's own chat: each message runs the agent headless (no screen of its own) and streams events back.
// Tool approvals cannot be asked in this mode, so each agent runs in its automatic mode.
// shortcut: approval modes are fixed below; add a config key if someone needs a stricter one.

const quoteCmd = (a) => (/[\s"&|<>^]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : String(a));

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
    const args = ['--output-format', 'stream-json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resume) args.push('--conversation', resume);
    return { cmd: 'agy', args: [...args, `--print=${prompt}`], env };
  }
  throw new Error(`Unknown agent: ${agent}`);
}

const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const AGY_TOOL_NAMES = {
  run_command: 'Run',
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  sed_file: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  grep_search: 'Grep',
  find_by_name: 'Find',
  list_dir: 'LS',
  search_web: 'Web',
  read_url_content: 'Web',
  invoke_subagent: 'Subagent',
  manage_subagents: 'Subagent',
  manage_task: 'Task',
  command_status: 'Task',
  update_steps: 'Plan',
};

function toolDetail(input = {}) {
  const v =
    input.command ??
    input.CommandLine ??
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.DirectoryPath ??
    input.SearchPath ??
    input.path ??
    input.pattern ??
    input.Pattern ??
    input.Query ??
    input.query ??
    input.url ??
    input.Url ??
    input.toolSummary ??
    input.Role ??
    input.description ??
    input.Description ??
    '';
  return short(String(v).replace(/\s+/g, ' ').trim());
}

// One JSON line from an agent -> Hydra events: { session }, { text }, { tool, detail }, { status }, { error }, { usage }, { context, tokens }, { done }.
// `state` carries what a parser must remember between lines (agy reports a step more than once).
export function parseEvent(agent, o, state = {}) {
  if (agent === 'claude') {
    if (o.type === 'system' && o.subtype === 'init') return [{ session: o.session_id, ...(o.model && { model: o.model }) }];
    if (o.type === 'stream_event') {
      const ev = o.event;
      if (ev?.delta?.type === 'text_delta') return [{ text: ev.delta.text }];
      if (ev?.delta?.type === 'thinking_delta') return [{ status: 'Thinking…' }];
      if (ev?.type === 'content_block_start' && ev.content_block?.type === 'thinking') return [{ status: 'Thinking…' }];
      if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') return [{ status: `Running ${ev.content_block.name}…` }];
      return [];
    }
    if (o.type === 'assistant') {
      const uses = (o.message?.content || []).filter((p) => p.type === 'tool_use');
      const out = uses.map((p) => ({ tool: p.name, detail: toolDetail(p.input) }));
      const todo = !o.parent_tool_use_id && uses.find((p) => p.name === 'TodoWrite' && Array.isArray(p.input?.todos));
      if (todo) {
        const status = { completed: 'done', in_progress: 'active' };
        out.push({ todos: todo.input.todos.map((t) => ({ text: (t.status === 'in_progress' && t.activeForm) || t.content, status: status[t.status] || 'todo' })) });
      }
      const u = o.message?.usage;
      if (u && !o.parent_tool_use_id) {
        const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        const cached = u.cache_read_input_tokens || 0;
        const output = u.output_tokens || 0;
        out.push({ context: input + cached + output, tokens: { input, cached, output } });
      }
      return out;
    }
    // A tool result for the main agent: its tool call has finished, a safe point to add a message.
    if (o.type === 'user' && !o.parent_tool_use_id && (o.message?.content || []).some?.((p) => p.type === 'tool_result')) return [{ toolDone: true }];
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
    if (o.type === 'turn.started') return [{ status: 'Thinking…' }];
    const it = o.item;
    if (o.type === 'item.started' && it?.type === 'reasoning') return [{ status: 'Thinking…' }];
    if (it?.type === 'todo_list' && Array.isArray(it.items)) {
      const next = it.items.findIndex((i) => !i.completed);
      return [{ todos: it.items.map((i, n) => ({ text: i.text, status: i.completed ? 'done' : n === next ? 'active' : 'todo' })) }];
    }
    if (o.type === 'item.completed' && it?.type === 'agent_message') return [{ text: `${it.text}\n` }];
    if (o.type === 'item.started' && it?.type === 'command_execution') return [{ tool: 'shell', detail: short(String(it.command || '')) }];
    if (o.type === 'item.completed' && it?.type === 'file_change') return [{ tool: 'edit', detail: short((it.changes || []).map((c) => c.path).join(', ')) }, { toolDone: true }];
    if (o.type === 'item.completed' && ['command_execution', 'mcp_tool_call', 'web_search'].includes(it?.type)) return [{ toolDone: true }];
    if (o.type === 'item.started' && it?.type === 'mcp_tool_call') return [{ tool: `MCP:${it.tool || 'call'}`, detail: toolDetail(it.arguments || {}) }];
    if (o.type === 'item.started' && it?.type === 'web_search') return [{ tool: 'Web', detail: short(String(it.query || '')) }];
    if (o.type === 'turn.failed') return [{ error: o.error?.message || 'turn failed' }, { done: true }];
    if (o.type === 'turn.completed') return [{ done: true }];
    return [];
  }
  if (agent === 'agy') {
    if (o.event === 'init') return [{ session: o.conversation_id, ...(o.model && { model: o.model }) }];
    const s = o.step_update;
    if (s) {
      if (s.step_type === 'agent_response') {
        // The model is responding again, so the tool step before it has finished.
        const after = state.toolOpen ? [{ toolDone: true }] : [];
        state.toolOpen = false;
        const out = s.text_delta ? [{ text: s.text_delta }] : s.state === 'ACTIVE' ? [{ status: 'Thinking…' }] : [];
        const u = s.usage;
        if (u && (u.input_tokens || u.cache_read_tokens)) {
          const input = u.input_tokens || 0;
          const cached = u.cache_read_tokens || 0;
          const output = u.output_tokens || 0;
          out.push({ context: input + cached + output, tokens: { input, cached, output, thinking: u.thinking_tokens || 0 } });
        }
        return [...after, ...out];
      }
      state.seen ??= new Set();
      if (!['user_input', 'system_message'].includes(s.step_type) && !state.seen.has(s.step_index)) {
        state.seen.add(s.step_index);
        state.toolOpen = true;
        const rawName = s.tool_name || s.tool_info?.name || s.step_type;
        const name = AGY_TOOL_NAMES[rawName] || rawName;
        const detail = toolDetail(s.tool_info?.parameters || s.input || {});
        return [{ tool: name, detail }];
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
  const command = shell ? [cmd, ...args.map(quoteCmd)].join(' ') : cmd;
  const child = spawn(command, shell ? [] : args, { cwd, env, shell, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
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
    if (!done && code && !turn.stopped) turn.emit('event', { error: errText.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with code ${code}` });
    turn.emit('exit', code);
  });
  turn.stop = () => {
    turn.stopped = true;
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill();
  };
  return turn;
}

// rate_limit_event -> the same usage file the status line hook writes.
function recordUsage(account, info, hydraHome) {
  const w = info?.unifiedWindows || {};
  const pick = (k) => w[k] && { used_percentage: (w[k].utilization ?? 0) * 100, resets_at: w[k].resetsAt };
  const limits = { five_hour: pick('five_hour'), seven_day: pick('seven_day') };
  if (!limits.five_hour && !limits.seven_day && info?.rateLimitType && info.utilization != null) {
    limits[info.rateLimitType] = { used_percentage: info.utilization * 100, resets_at: info.resetsAt ?? 0 };
  }
  recordClaudeUsage(account, limits, { hydraHome });
}

// Transcript entries as plain text for another model. Collapses repeated consecutive tool calls to save tokens.
export function transcriptText(entries) {
  const blocks = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === 'user') blocks.push(`User: ${e.text.trim().slice(-8000)}`);
    else if (e.kind === 'text') blocks.push(`Assistant: ${e.text.trim().slice(-12000)}`);
    else if (e.kind === 'tool') {
      const line = `${e.tool}${e.detail ? ` ${e.detail}` : ''}`;
      let count = 1;
      while (i + 1 < entries.length && entries[i + 1].kind === 'tool' && `${entries[i + 1].tool}${entries[i + 1].detail ? ` ${entries[i + 1].detail}` : ''}` === line) {
        count++;
        i++;
      }
      blocks.push(count > 1 ? `(tool: ${line} ×${count})` : `(tool: ${line})`);
    }
  }
  return blocks.filter(Boolean).join('\n\n');
}

// Deterministic fallback note when no LLM note-writer is available or accounts are at limit.
export function extractiveNote(entries, prevNote = '') {
  const users = entries.filter((e) => e.kind === 'user').map((e) => e.text.trim());
  const tools = entries.filter((e) => e.kind === 'tool');
  const files = [...new Set(tools.filter((t) => /Edit|Write|edit/i.test(t.tool) && t.detail).map((t) => t.detail))].slice(-12);
  const cmds = [...new Set(tools.filter((t) => /Bash|Run|shell/i.test(t.tool) && t.detail).map((t) => t.detail))].slice(-8);
  const errs = entries.filter((e) => e.kind === 'error').map((e) => e.text.trim()).slice(-3);
  const replies = entries.filter((e) => e.kind === 'text').map((e) => e.text.trim());
  if (!users.length && !replies.length) return prevNote || null;
  return [
    `## Objective\n${(users[0] || prevNote || '').slice(0, 400)}`,
    files.length ? `## Files\n${files.map((f) => `- ${f}`).join('\n')}` : '',
    cmds.length ? `## Done\n${cmds.map((c) => `- Ran: ${c}`).join('\n')}` : '',
    errs.length ? `## Open problems\n${errs.map((x) => `- ${x}`).join('\n')}` : '',
    replies.length ? `## Next step\nLatest state: ${replies[replies.length - 1].slice(0, 350).replace(/\s+/g, ' ')}` : '',
  ].filter(Boolean).join('\n\n');
}

// The rolling handover note. After each reply, a cheap model folds the new messages into the note, so a
// switch never waits and never sends the whole chat. Falls back to Codex, then to an extractive summary.
const NOTE_SYSTEM = `You keep a running handover note for a conversation between a user and an AI agent. A different agent with no other context will use it to take over at any moment.
Output only the updated note, in Markdown, under 350 words, with these headings: Objective, Decisions, Done, Files, Open problems, Next step.
Keep exact names, paths, numbers, commands and the user's stated preferences. Remove what is out of date. Do not invent anything.`;
export function updateNote({ note = '', entries, cfg = loadConfig(), account, cwd = os.tmpdir(), ask = askCheap }) {
  const text = transcriptText(entries).slice(-30000);
  if (!text) return Promise.resolve(null);
  const prompt = `Current note:\n<note>\n${note || '(none yet)'}\n</note>\n\nNew messages:\n<messages>\n${text}\n</messages>`;
  return ask(NOTE_SYSTEM, prompt, { cfg, account, cwd }).then((r) => r || extractiveNote(entries, note));
}

// A small tool-less call for notes and names: Haiku on the Claude account with the most room. When every
// Claude account is near its limit, or Haiku fails, Codex's lightest model does it. Null if both fail.
export async function askCheap(system, prompt, { cfg = loadConfig(), account, cwd = os.tmpdir(), haiku = askHaiku, lite = askCodexLite, claudeLoad = (a) => effectiveLoad(readUsage('claude', a, { cfg })) } = {}) {
  const claude = account ?? pickAccount('claude', { cfg });
  if (claudeLoad(claude) < 90) {
    const r = await haiku(system, prompt, { cfg, account: claude, cwd });
    if (r) return r;
  }
  return lite(system, prompt, { cfg, cwd });
}

// One read-only `codex exec` on the lightest model, on the Codex account with the most room. Null on any failure.
function askCodexLite(system, prompt, { cfg, cwd }) {
  const out = path.join(os.tmpdir(), `hydra-lite-${process.pid}-${Date.now()}.txt`);
  const args = ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=low', '-o', out];
  const win = process.platform === 'win32'; // codex is a .cmd shim on Windows, so it needs a shell
  return new Promise((resolve) => {
    const child = spawn('codex', win ? args.map(quoteCmd) : args, { cwd, env: { ...process.env, ...accountEnv('codex', pickAccount('codex', { cfg }), cfg) }, stdio: ['pipe', 'ignore', 'ignore'], shell: win, windowsHide: true, timeout: 90_000 });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      let r = null;
      try {
        r = fs.readFileSync(out, 'utf8').trim() || null;
        fs.rmSync(out);
      } catch {}
      resolve(r);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${system}\n\n${prompt}`);
  });
}

// One tool-less Haiku call on a Claude account. Resolves to the reply text, or null on any failure.
function askHaiku(system, prompt, { cfg, account, cwd }) {
  const args = ['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence', '--setting-sources', 'local', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt', system, '--output-format', 'json', '--', prompt];
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('claude', args, { cwd, env: { ...process.env, ...accountEnv('claude', account, cfg) }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000 });
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(null));
    child.on('close', () => {
      try {
        const j = JSON.parse(out);
        if (!j.is_error && j.result?.trim()) return resolve(j.result.trim());
      } catch {}
      resolve(null);
    });
  });
}

const NAME_SYSTEM = 'You name chats so a user can find them in a list. Reply with only a title of 3 to 6 words. Name the project or topic and the active task. If recent messages start a different task, name that task. No quotes. No full stop.';

// A short distinctive name for a chat, from its user messages. Null if no cheap model is reachable.
export async function nameChat(userTexts, { cfg = loadConfig(), account, cwd = os.tmpdir() } = {}) {
  if (!userTexts.length) return null;
  const [first, ...rest] = userTexts;
  const text = [first.slice(0, 3000), ...rest.slice(-4).map((t) => t.slice(0, 400))].join('\n---\n');
  const name = await askCheap(NAME_SYSTEM, `User messages:\n<messages>\n${text}\n</messages>`, { cfg, account, cwd });
  return name ? name.split('\n')[0].replace(/^["'#*\s]+|["'.*\s]+$/g, '').slice(0, 60) || null : null;
}

export function gitState(cwd) {
  const git = (...a) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });
  const status = git('status', '--short', '--branch');
  if (status.status !== 0) return '';
  const diff = git('diff', '--stat').stdout?.trim() || '';
  return [status.stdout.split('\n').slice(0, 30).join('\n').trim(), diff && `Diff:\n${diff.split('\n').slice(-10).join('\n')}`, git('log', '--oneline', '-3').stdout.trim()]
    .filter(Boolean)
    .join('\n');
}

// Health check for `hydra doctor` and `/doctor`.
export function doctorReport({ cfg = loadConfig(), home = os.homedir() } = {}) {
  const lines = [];
  const checkBin = (bin) => {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : null;
  };
  for (const a of AGENTS) {
    const loc = checkBin(a);
    const accts = listAccounts(a, cfg).join(', ');
    lines.push(`${loc ? '✓' : '✗'} ${a.padEnd(7)} ${loc || 'not found on PATH'}  (accounts: ${accts} · ${cfg.agents[a].models.length} models)`);
  }
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    const hasHook = JSON.stringify(settings.hooks || {}).includes('hydra');
    const hasBar = JSON.stringify(settings.statusLine || {}).includes('hydra');
    lines.push(`${hasHook && hasBar ? '✓' : '!'} Claude hooks: ${hasHook ? 'installed' : 'missing (run `hydra hooks`)'} · statusLine: ${hasBar ? 'installed' : 'missing'}`);
  } catch {
    lines.push('! Claude settings: ~/.claude/settings.json not found');
  }
  const hasSkill = fs.existsSync(path.join(home, '.agents', 'skills', 'hydra-switch', 'SKILL.md')) || fs.existsSync(path.join(home, '.claude', 'skills', 'hydra-switch', 'SKILL.md'));
  lines.push(`${hasSkill ? '✓' : '!'} Hydra skills: ${hasSkill ? 'synced' : 'missing (run `hydra sync-skills`)'}`);
  const vsCodeSettings = process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'settings.json')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json')
      : path.join(home, '.config', 'Code', 'User', 'settings.json');
  if (fs.existsSync(vsCodeSettings)) {
    try {
      const vs = JSON.parse(fs.readFileSync(vsCodeSettings, 'utf8'));
      const ok = String(vs['terminal.integrated.tabs.title'] || '').includes('${sequence}');
      lines.push(`${ok ? '✓' : '!'} VS Code terminal titles: ${ok ? 'configured (${sequence})' : 'showing "node" — add "terminal.integrated.tabs.title": "${sequence}" to VS Code settings.json'}`);
    } catch {}
  }
  return lines.join('\n');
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
  : target.agent === 'codex' ? (/gpt-6\.3/.test(target.model || '') ? 1_050_000 : 272_000)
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
  const nowSec = now / 1000;
  const usageFor = (agent, a) => (now - (full[`${agent}/${a}`] || 0) < 30 * 60_000 ? { windows: [{ label: 'limit', usedPct: 100, resetsAt: 0 }] } : usageOf(agent, a));
  const best = (agent) => rankAccounts(listAccounts(agent, cfg), (a) => usageFor(agent, a), { ceiling, now: nowSec }).find((r) => !r.full)?.account;
  if (last?.agent === t.agent && effectiveLoad(usageFor(t.agent, last.account), ceiling, nowSec) < ceiling) return { ...t, account: last.account };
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
