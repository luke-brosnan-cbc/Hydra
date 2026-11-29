import os from 'node:os';
import { spawnSync } from 'node:child_process';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { render, Box, Text, useInput, useApp, useStdout } from 'ink';
import { AGENTS, loadConfig, listAccounts, findBoundProfile } from './profiles.js';
import { runTurn, handoffPrompt, transcriptText, updateNote, contextWindow, takeSignal, signalPath, nextTarget, moveSession, isLimitError } from './chat.js';
import { resolveSwitch, HANDOFF_PROMPT } from './launch.js';
import { resolveTarget, matchRoute } from './route.js';
import { pickAccount, readUsage, loadOf } from './usage.js';
import { listSessions } from './adapters.js';
import { chatsDir, saveChat, listChats, newChatId, resumeNotes, pullChats, pushChats, codeWarning } from './chats.js';
import { EMBLEM, EMBLEM_SMALL } from './emblem.js';

const h = React.createElement;

const LOGO = [
  '█ █ █ █ ██▄ ██▄ ▄▀▄',
  '█▀█ ▀█▀ █ █ █▀▄ █▀█',
  '▀ ▀  ▀  ▀▀  ▀ ▀ ▀ ▀',
];
const GRADIENT = ['#2dd4bf', '#22d3ee', '#38bdf8', '#818cf8', '#a78bfa', '#818cf8', '#38bdf8', '#22d3ee'];
const AGENT_COLOR = { claude: '#d97757', codex: '#10a37f', agy: '#4285f4' };
const CHIPS = ['agent', 'account', 'model', 'effort'];
// The rolling note starts once the chat passes this many characters. Below it, a switch sends the chat whole.
const NOTE_FROM = 20000;

// SGR mouse report: ESC [ < button ; x ; y M (press) or m (release). Ink may strip the ESC.
const MOUSE_RE = /\x1b?\[<(\d+);(\d+);(\d+)([mM])/g;
export function parseMouse(input) {
  return [...input.matchAll(MOUSE_RE)].map((m) => ({ button: Number(m[1]), x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' }));
}

// What each picker sets, shown above its menu and in the footer while it has focus.
export const CHIP_HELP = {
  agent: 'agent: who answers (claude, codex or agy)',
  account: 'account: which login. auto = most usage left',
  model: "model: default = the agent's own default",
  effort: 'effort: higher = slower, more tokens',
};
// "default" is the agent's normal login, so call it "main" on screen.
const show = (field, value) => (field === 'account' && value === 'default' ? 'main' : value ?? 'default');
export const chipLabel = (field, value) => `${field}: ${show(field, value)} ▾`;

// 1-based columns of each chip on the header row. Chips sit right-aligned, one space apart, before 1 column of padding.
export function chipColumns(labels, columns) {
  const widths = labels.map((l) => l.length + 2); // " label "
  const total = widths.reduce((a, b) => a + b, 0) + labels.length - 1;
  let x = columns - 1 - total + 1;
  return widths.map((w) => {
    const span = [x, x + w - 1];
    x += w + 1;
    return span;
  });
}

// Small wordmark for short or narrow terminals.
function Logo() {
  const [t, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setT((v) => (v < 24 ? v + 1 : v)), 60);
    return () => clearInterval(id);
  }, []);
  return h(Box, { flexDirection: 'column' },
    LOGO.map((line, row) =>
      h(Text, { key: row }, [...line].map((ch, col) =>
        h(Text, { key: col, color: GRADIENT[(col + row + t) % GRADIENT.length] }, ch)))));
}

const THEME = { claude: '#d97757', codex: '#e5e7eb', agy: '#4285f4' };
const EMBLEM_W = EMBLEM.none[0].length;
const SMALL_W = EMBLEM_SMALL.none[0].length;
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

// The hydra emblem rises row by row on opening, then stays. With no agent chosen it shimmers in the Hydra
// gradient. With an agent chosen (route or manual pick) it takes that agent's colour and chest logo.
export function Hydra({ active, small = false }) {
  const set = small ? EMBLEM_SMALL : EMBLEM;
  const art = set[active] || set.none;
  const [t, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setT((v) => v + 1), 90);
    return () => clearInterval(id);
  }, []);
  const rise = Math.min(t, art.length);
  const lines = art.map((line, y) => {
    if (y < art.length - rise) return h(Text, { key: y }, ' ');
    if (active) return h(Text, { key: y, color: THEME[active] }, line);
    // Diagonal bands of the gradient, moving over time. One Text per band.
    const runs = [];
    [...line].forEach((ch, x) => {
      const color = GRADIENT[Math.floor((x + y * 2 + t) / 4) % GRADIENT.length];
      const last = runs[runs.length - 1];
      if (last && last.color === color) last.text += ch;
      else runs.push({ color, text: ch });
    });
    return h(Text, { key: y }, runs.map((r, i) => h(Text, { key: i, color: r.color }, r.text)));
  });
  const word = 'H  Y  D  R  A';
  lines.push(h(Text, { key: 'w', bold: true, color: active ? THEME[active] : GRADIENT[t % GRADIENT.length] }, `${' '.repeat(Math.max(0, (art[0].length - word.length) >> 1))}${word}`));
  return h(Box, { flexDirection: 'column', flexShrink: 0 }, lines);
}

function Bar({ pct, width = 10 }) {
  const filled = Math.round((Math.min(100, pct) / 100) * width);
  const color = pct >= 90 ? 'red' : pct >= 70 ? 'yellow' : 'green';
  return h(Text, null, h(Text, { color }, '█'.repeat(filled)), h(Text, { dimColor: true }, '░'.repeat(width - filled)));
}

function UsagePanel({ cfg }) {
  const rows = [];
  for (const agent of AGENTS) {
    for (const account of listAccounts(agent, cfg)) {
      const u = readUsage(agent, account, { cfg });
      const now = Date.now() / 1000;
      rows.push(h(Box, { key: `${agent}-${account}` },
        h(Text, { color: AGENT_COLOR[agent] }, agent.padEnd(7)),
        h(Text, null, account.padEnd(12)),
        u?.windows?.length
          ? u.windows.map((w) => {
              const pct = w.resetsAt && w.resetsAt < now ? 0 : Math.round(w.usedPct);
              return h(Box, { key: w.label, marginRight: 2 }, h(Text, { dimColor: true }, `${w.label} `), h(Bar, { pct }), h(Text, null, ` ${String(pct).padStart(3)}%`));
            })
          : h(Text, { dimColor: true }, 'no usage data yet')));
    }
  }
  return h(Box, { flexDirection: 'column' }, rows);
}

// Word wrap to width w: break at the last space that fits, hard-cut only a word longer than a line.
export function wrapText(text, w) {
  const out = [];
  for (const raw of text.split('\n')) {
    let s = raw;
    while (s.length > w) {
      const cut = s.lastIndexOf(' ', w);
      out.push(s.slice(0, cut > 0 ? cut : w));
      s = s.slice(cut > 0 ? cut + 1 : w);
    }
    out.push(s);
  }
  return out;
}

export const CURSOR = '▏';
// Most terminals send plain \r for Shift+Enter. These do arrive as a newline: Alt+Enter (ESC \r, which Ink
// passes on as input '\r'), Ctrl+J ('\n'), and Shift+Enter under modifyOtherKeys (CSI 27;2;13~) or kitty (CSI 13;2u).
export const isNewline = (input, key) => !key.return && /^[\r\n]$|\[27;2;13~|\[13;2u/.test(input);

// Prompt editing at the cursor. Returns the new { text, cur }, or null for a key it does not handle.
export function editPrompt({ text, cur }, input, key) {
  if (key.leftArrow) return { text, cur: Math.max(0, cur - 1) };
  if (key.rightArrow) return { text, cur: Math.min(text.length, cur + 1) };
  if (key.ctrl && input === 'a') return { text, cur: 0 };
  if (key.ctrl && input === 'e') return { text, cur: text.length };
  if (key.ctrl && input === 'u') return { text: '', cur: 0 };
  // Backspace arrives as 'delete' (\x7f) on most terminals, so both erase before the cursor.
  if (key.backspace || key.delete) return cur ? { text: text.slice(0, cur - 1) + text.slice(cur), cur: cur - 1 } : { text, cur };
  if (isNewline(input, key)) return { text: `${text.slice(0, cur)}\n${text.slice(cur)}`, cur: cur + 1 };
  if (input && !key.ctrl && !key.meta) {
    // Fast typing, a held key or a paste arrives as one chunk: apply each character, so a run of
    // Backspaces (\x7f\x7f) erases instead of going in as invisible text.
    let s = { text, cur };
    for (const ch of input.replace(/\r\n?/g, '\n')) {
      if (ch === '\x7f' || ch === '\b') s = s.cur ? { text: s.text.slice(0, s.cur - 1) + s.text.slice(s.cur), cur: s.cur - 1 } : s;
      else if (ch >= ' ' || ch === '\n' || ch === '\t') s = { text: s.text.slice(0, s.cur) + ch + s.text.slice(s.cur), cur: s.cur + ch.length };
    }
    return s;
  }
  return null;
}

// shortcut: inline **bold**/__bold__ markers are dropped, not drawn bold; lines carry one style each.
const inline = (s) => s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, '$1$2');
const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|[\s:|-]+\|\s*$/;

// A markdown table drawn with box lines. Columns shrink (widest first) and cells wrap to fit the width.
function tableLines(block, width) {
  const hasHeader = block.length > 1 && RULE.test(block[1]);
  const rows = block.filter((l) => !RULE.test(l)).map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim())));
  const n = Math.max(...rows.map((r) => r.length));
  const w = Array.from({ length: n }, (_, j) => Math.max(1, ...rows.map((r) => (r[j] || '').length)));
  while (w.reduce((a, b) => a + b, 0) + 3 * n + 1 > width && Math.max(...w) > 3) w[w.indexOf(Math.max(...w))]--;
  const rule = (l, m, r) => ({ text: l + w.map((x) => '─'.repeat(x + 2)).join(m) + r, dim: true });
  const out = [rule('┌', '┬', '┐')];
  rows.forEach((r, ri) => {
    const cells = w.map((x, j) => wrapText(r[j] || '', x));
    const head = hasHeader && ri === 0;
    for (let k = 0; k < Math.max(...cells.map((c) => c.length)); k++) {
      out.push({ text: `│${cells.map((c, j) => ` ${(c[k] || '').padEnd(w[j])} `).join('│')}│`, bold: head });
    }
    if (head) out.push(rule('├', '┼', '┤'));
  });
  out.push(rule('└', '┴', '┘'));
  return out;
}

// Markdown for the terminal: tables, headings, bullets and numbered lists with hanging indents, code blocks, rules.
export function markdownLines(text, width) {
  const out = [];
  const lines = text.split('\n');
  let code = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*```/.test(raw)) { code = !code; continue; }
    if (code) { for (const l of wrapText(raw, Math.max(10, width - 2))) out.push({ text: `  ${l}`, color: 'gray' }); continue; }
    if (ROW.test(raw)) {
      const block = [];
      while (i < lines.length && ROW.test(lines[i])) block.push(lines[i++]);
      i--;
      out.push(...tableLines(block, width));
      continue;
    }
    const head = /^#{1,6}\s+(.*)/.exec(raw);
    if (head) { for (const l of wrapText(inline(head[1]), width)) out.push({ text: l, bold: true }); continue; }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(raw)) { out.push({ text: '─'.repeat(Math.min(width, 40)), dim: true }); continue; }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)/.exec(raw);
    if (item) {
      const lead = item[1] + (/\d/.test(item[2]) ? `${item[2]} ` : '• ');
      wrapText(inline(item[3]), Math.max(10, width - lead.length)).forEach((l, j) => out.push({ text: (j ? ' '.repeat(lead.length) : lead) + l }));
      continue;
    }
    for (const l of wrapText(inline(raw), width)) out.push({ text: l });
  }
  return out;
}

// Sets the system clipboard. Falls back to OSC 52, which asks the terminal to set it.
export function copyText(text) {
  const [cmd, args, input] = process.platform === 'win32' ? ['clip.exe', [], Buffer.from(text, 'utf16le')]
    : process.platform === 'darwin' ? ['pbcopy', [], text] : ['xclip', ['-selection', 'clipboard'], text];
  const r = spawnSync(cmd, args, { input });
  if (!r.error && r.status === 0) return;
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`);
}

// Transcript entries -> screen lines cut to the panel width, so the line count is exact.
export function chatLines(entries, width) {
  const out = [];
  const wrap = (text, style, indent = '') => {
    for (const line of wrapText(text, Math.max(10, width - indent.length))) out.push({ text: indent + line, ...style });
  };
  // Text the agent wrote before a later tool call in the same turn is a step ("I'll check the tests"), shown dim
  // and indented with the tools. The text after its last tool is the answer, shown plain.
  const step = new Set();
  let toolAfter = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const k = entries[i].kind;
    if (k === 'user' || k === 'turn') toolAfter = false;
    else if (k === 'tool') toolAfter = true;
    else if (k === 'text' && toolAfter) step.add(i);
  }
  entries.forEach((e, i) => {
    const prev = entries[i - 1];
    if (e.kind === 'user') {
      out.push({ text: '' });
      wrap(`❯ ${e.text}`, { bold: true });
    } else if (e.kind === 'turn') wrap(e.text, { color: AGENT_COLOR[e.agent], dim: true });
    else if (e.kind === 'text') {
      const isStep = step.has(i);
      if (!isStep && prev?.kind === 'tool') out.push({ text: '' });
      const indent = isStep ? '  ' : '';
      for (const l of markdownLines(e.text.replace(/^\n+|\n+$/g, ''), Math.max(10, width - indent.length))) {
        out.push({ ...l, ...(isStep ? { dim: true } : {}), text: indent + l.text });
      }
    } else if (e.kind === 'tool') wrap(`⏺ ${e.tool}${e.detail ? `  ${e.detail}` : ''}`, { color: 'cyan', dim: true }, '  ');
    else if (e.kind === 'error') wrap(e.text, { color: 'red' });
    else wrap(e.text, { color: 'yellow' });
  });
  return out;
}

const fromSession = (s) => s.messages.slice(-20).map((m) => ({ kind: m.role === 'user' ? 'user' : 'text', text: m.text, agent: s.provider }));

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

export function Home({ cfg = loadConfig(), cwd = process.cwd(), sessions = null, onDone, run = runTurn, noteWriter = updateNote, chatDir = chatsDir() }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [, setSize] = useState(0);
  useEffect(() => {
    if (!stdout?.on) return undefined;
    // Ink keeps the old layout on resize, and the terminal rewraps the old frame. Wipe it and render at the new size.
    const onResize = () => { if (stdout.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H'); setSize((n) => n + 1); };
    stdout.on('resize', onResize);
    return () => stdout.off('resize', onResize);
  }, [stdout]);
  const columns = stdout?.columns || 100;
  const rows = stdout?.rows || 30;
  const menuTop = 6; // first menu item row: header (3 rows), the menu's top border and help line
  const [ed, setEd] = useState({ text: '', cur: 0 });
  const prompt = ed.text;
  const clearPrompt = () => setEd({ text: '', cur: 0 });
  const [override, setOverride] = useState({});
  const [focus, setFocus] = useState('prompt'); // prompt | chips | menu | sessions
  const [chip, setChip] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [sel, setSel] = useState(0);
  // /resume [words]: null shows the few newest sessions. A string lists every chat and session that matches it.
  const [find, setFind] = useState(null);
  // Chat: null on the home screen. Otherwise the conversation, kept in a ref because agent events arrive async.
  const [chatOn, setChatOn] = useState(false);
  const [, bump] = useState(0);
  const [scroll, setScroll] = useState(0);
  const maxScroll = useRef(0);
  const scrollBy = (n) => setScroll((v) => Math.max(0, Math.min(maxScroll.current, v + n)));
  const conv = useRef({ id: null, entries: [], session: null, last: null, fresh: false, turn: null, note: '', noteUpTo: 0 });
  const rerender = () => bump((n) => n + 1);
  const full = useRef({}); // accounts that just hit their limit: { 'claude/work': epoch ms }

  // Saved Hydra chats (from any machine, when synced) first, then the agents' own sessions of every account.
  const recent = useMemo(() => {
    const all = find !== null;
    const list = sessions || [
      ...listChats({ dir: chatDir, limit: all ? 500 : 4 }).map((chat) => ({ chat, id: chat.id, provider: chat.last?.agent || 'claude', account: chat.last?.account, pct: 0, mtimeMs: Date.parse(chat.updatedAt), cwd: chat.cwd, title: `${chat.machine === os.hostname() ? '' : `[${chat.machine}] `}${chat.title}` })),
      ...listSessions({ limit: all ? 1000 : 6 }), // shortcut: reads every session file (0.4 s for 85). Index them if this gets slow.
    ];
    const words = (find || '').toLowerCase().split(/\s+/).filter(Boolean);
    return list.filter((s) => words.every((w) => [s.title, s.cwd, s.provider, s.account].join(' ').toLowerCase().includes(w)));
  }, [sessions, chatOn, find]);
  // Picking an account reads usage files, so do it once per agent, not on every key press.
  const picks = useMemo(() => ({}), []);
  const pick = (agent) => (picks[agent] ??= pickAccount(agent, { cfg }));
  // Routes pick only the first message's target. After that the chat keeps its agent, model and effort
  // unless you change a picker: each change makes the agent read the whole chat again without the prompt cache.
  const last = conv.current.last;
  const keep = last && (!override.agent || override.agent === last.agent) ? { agent: last.agent, model: last.model, effort: last.effort } : {};
  const routed = last ? '' : prompt;
  const target = resolveTarget({ prompt: routed, cwd, override: { ...keep, ...override }, cfg, pick });
  const route = matchRoute(routed, cfg);

  const options = (field) =>
    field === 'agent' ? AGENTS
      : field === 'account' ? ['auto', ...listAccounts(target.agent, cfg)]
      : field === 'model' ? [null, ...cfg.agents[target.agent].models]
      : [null, ...cfg.agents[target.agent].efforts];
  const labels = CHIPS.map((f) => chipLabel(f, target[f]));
  const spans = chipColumns(labels, columns);

  const choose = (field, value) => {
    // A new agent resets the agent-specific choices.
    setOverride((o) => (field === 'agent' ? { agent: value } : { ...o, [field]: value === 'auto' ? undefined : value }));
    setFocus('prompt');
  };
  const finish = (result) => {
    conv.current.turn?.stop();
    onDone?.(result);
    exit();
  };

  // One message: route it, run the agent headless, stream its events into the transcript.
  // An automatic account (not picked by hand or bound to the project) follows usage. See nextTarget.
  const autoAccount = (t) => override.account === undefined && !findBoundProfile(cfg, t.agent, cwd) && cfg.defaults.account === 'auto';
  const send = (text, base = target, { retry = 0, auto = autoAccount(base), agentPinned = override.agent !== undefined } = {}) => {
    const c = conv.current;
    if (c.turn) {
      // Sent while the agent works: queue it and send it when this turn ends.
      (c.queue ||= []).push({ text, go: () => send(text, base, { auto, agentPinned }) });
      c.entries.push({ kind: 'notice', text: `queued, sends when this reply ends: ${text}` });
      clearPrompt();
      return rerender();
    }
    const t = nextTarget(base, { last: c.last, auto, agentPinned, full: full.current, cfg });
    if (retry && full.current[`${t.agent}/${t.account}`]) {
      c.entries.push({ kind: 'error', text: 'Every account is out of usage. Pick an agent or account by hand, or wait for a reset.' });
      return rerender();
    }
    if (auto) picks[t.agent] = t.account; // so the pickers show where the message really goes
    if (t.agent !== base.agent || t.account !== base.account) c.entries.push({ kind: 'notice', text: `${base.agent} · ${base.account} is near its limit: using ${t.agent} · ${t.account}` });
    // Same agent: continue its native session, copied into the new account if the account changed.
    const sameAgent = c.session && c.last && !c.fresh && c.last.agent === t.agent;
    const same = Boolean(sameAgent && (c.last.account === t.account || moveSession(t.agent, c.session, c.last.account, t.account, { cfg })));
    if (!retry) c.userAt = c.entries.length;
    const prior = c.entries.slice(0, c.userAt);
    // A retry after the agent already acted: tell the next one what ran, so it checks before redoing it.
    const ran = retry ? c.entries.slice(c.userAt + 1).filter((e) => e.kind === 'tool') : [];
    const ask = ran.length ? `${text}

(The previous agent was cut off on a usage limit while doing this. It had already run: ${ran.map((e) => `${e.tool} ${e.detail || ''}`.trim()).join('; ')}. Check git diff and the files before you redo any of it.)` : text;
    if (!retry) c.entries.push({ kind: 'user', text });
    c.entries.push({ kind: 'turn', agent: t.agent, text: [t.agent, t.account, t.model, t.effort].filter(Boolean).join(' · ') });
    if (!same) c.session = null;
    c.fresh = false;
    c.startedAt = Date.now();
    c.running = t; // c.last is still the previous turn's target until this one ends
    setScroll(0);
    clearPrompt();
    const signalFile = signalPath();
    const turn = run(t, { prompt: same ? ask : handoffPrompt({ ...c, entries: prior }, ask, { cwd }), resume: same ? c.session : null, cwd, cfg, signalFile });
    c.turn = turn;
    let limited = false;
    turn.on('event', (e) => {
      if ((e.error && isLimitError(e.error)) || e.usage?.status === 'rejected') limited = true;
      const last = c.entries[c.entries.length - 1];
      if (e.session) c.session = e.session;
      if (e.text) {
        if (last?.kind === 'text') last.text += e.text;
        else c.entries.push({ kind: 'text', text: e.text, agent: t.agent });
      }
      if (e.tool) c.entries.push({ kind: 'tool', tool: e.tool, detail: e.detail });
      if (e.error) c.entries.push({ kind: 'error', text: e.error });
      if (e.context) {
        const pct = (100 * e.context) / (e.window || contextWindow(t, e.context));
        // Never compact: past the threshold, the next message starts a fresh session with the conversation so far.
        if (pct >= Number(process.env.HYDRA_THRESHOLD || 70) && !c.fresh) {
          c.fresh = true;
          c.entries.push({ kind: 'notice', text: `context ${Math.round(pct)}%: the next message starts a fresh session with this conversation` });
        }
      }
      if (e.done) end();
      rerender();
    });
    // The turn ends at the agent's result. The process can run on for a while after it (SessionEnd hooks).
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      c.turn = null;
      c.last = t;
      // Out of usage: mark the account and send the same message again on the next one.
      if (limited && auto && retry < 4) {
        full.current[`${t.agent}/${t.account}`] = Date.now();
        c.entries.push({ kind: 'notice', text: `${t.agent} · ${t.account} is out of usage: sending again on another account` });
        setTimeout(() => send(text, base, { retry: retry + 1, auto, agentPinned }), 0);
        return rerender();
      }
      // The agent ran `hydra switch ...`: move to that target and let it continue.
      const req = takeSignal(signalFile);
      if (req) {
        try {
          const next = resolveSwitch(req, t, { cfg, cwd });
          c.fresh = true; // a switch always ends the current session, `hydra switch fresh` included
          setOverride({ agent: next.agent, account: next.account, model: next.model ?? undefined, effort: next.effort ?? undefined });
          c.entries.push({ kind: 'notice', text: `switched to ${next.agent} · ${next.account}` });
          setTimeout(() => send(HANDOFF_PROMPT, next, { auto: false }), 0);
        } catch (err) {
          c.entries.push({ kind: 'error', text: err.message });
        }
      }
      refreshNote();
      save();
      if (!req && c.queue?.length) setTimeout(c.queue.shift().go, 0);
      rerender();
    };
    turn.on('exit', end);
    rerender();
  };
  // Folds new messages into the rolling handover note in the background. One update at a time.
  const refreshNote = () => {
    const c = conv.current;
    const upTo = c.entries.length;
    if (c.noting || !c.entries.slice(c.noteUpTo).some((e) => e.kind === 'text')) return;
    // A short chat goes over whole (handoffPrompt sends up to 40k characters), so the note is not needed yet.
    if (!c.note && transcriptText(c.entries).length < NOTE_FROM) return;
    c.noting = true;
    noteWriter({ note: c.note, entries: c.entries.slice(c.noteUpTo, upTo), cfg }).then((note) => {
      c.noting = false;
      if (note) Object.assign(c, { note, noteUpTo: upTo });
      if (note && conv.current === c) save();
      if (conv.current === c && c.entries.length > upTo && note) refreshNote(); // messages arrived meanwhile
    });
  };
  // Saves the chat after each turn and note update. With sync set up, it goes to the other machines too.
  const save = () => {
    if (saveChat(conv.current, { cwd, dir: chatDir })) pushChats(chatDir);
  };
  const openChat = (entries = [], session = null, last = null, saved = null) => {
    conv.current = { id: saved?.id || newChatId(), entries, session, last, fresh: false, turn: null, note: saved?.note || '', noteUpTo: saved?.noteUpTo || 0 };
    setChatOn(true);
    setFocus('prompt');
    if (entries.length) refreshNote();
  };

  useInput((input, key) => {
    for (const m of parseMouse(input)) {
      // SGR wheel: 64 up, 65 down. Mouse reporting is on (for the pickers), so the terminal no longer scrolls itself.
      if (chatOn && (m.button === 64 || m.button === 65)) scrollBy(m.button === 64 ? 3 : -3);
      if (!m.press || m.button !== 0) continue;
      const hit = m.y === 1 ? spans.findIndex(([a, b]) => m.x >= a && m.x <= b) : -1;
      if (hit >= 0) {
        setChip(hit);
        setMenuIdx(0);
        setFocus('menu');
      } else if (focus === 'menu' && m.y >= menuTop && m.y < menuTop + options(CHIPS[chip]).length) {
        choose(CHIPS[chip], options(CHIPS[chip])[m.y - menuTop]);
      } else setFocus('prompt'); // a click anywhere else goes back to typing
    }
    if (parseMouse(input).length) return;

    if (key.ctrl && input === 'c') return finish(null);
    // Typing while the pickers or the session list have focus goes to the prompt, so keys are never lost.
    const typeIntoPrompt = () => {
      if (!editPrompt(ed, input, key)) return;
      setFocus('prompt');
      setEd((s) => editPrompt(s, input, key) || s);
    };
    if (focus === 'menu') {
      const opts = options(CHIPS[chip]);
      if (key.escape) setFocus('chips');
      else if (key.upArrow) setMenuIdx((i) => (i + opts.length - 1) % opts.length);
      else if (key.downArrow) setMenuIdx((i) => (i + 1) % opts.length);
      else if (key.return) choose(CHIPS[chip], opts[menuIdx]);
      else typeIntoPrompt();
      return;
    }
    if (focus === 'chips') {
      if (key.escape || key.tab) setFocus('prompt');
      else if (key.leftArrow) setChip((c) => (c + 3) % 4);
      else if (key.rightArrow) setChip((c) => (c + 1) % 4);
      else if (key.return || key.downArrow) {
        setMenuIdx(0);
        setFocus('menu');
      } else typeIntoPrompt();
      return;
    }
    if (focus === 'sessions') {
      const s = recent[sel];
      if (key.escape || (key.upArrow && sel === 0)) {
        if (key.escape) setFind(null);
        setFocus('prompt');
      }
      else if (key.upArrow) setSel((i) => i - 1);
      else if (key.downArrow) setSel((i) => Math.min(recent.length - 1, i + 1));
      else if (key.return && s?.chat) {
        // A saved chat. On the machine that ran it, resume the native session. Elsewhere, hand it over.
        const here = s.chat.machine === os.hostname() && s.chat.last;
        if (here) setOverride({ agent: s.chat.last.agent, account: s.chat.last.account });
        const notes = resumeNotes(s.chat, cwd).map((text) => ({ kind: 'notice', text }));
        openChat([...s.chat.entries, ...notes], here ? s.chat.session : null, here ? s.chat.last : null, s.chat);
      } else if (key.return && s) {
        // Resume: same agent and account, same native session.
        const account = s.account || 'default';
        setOverride({ agent: s.provider, account });
        openChat(fromSession(s), s.id, { agent: s.provider, account });
      } else if (input === 'h' && s) openChat(fromSession(s)); // hand off: the chosen agent gets the conversation
      else typeIntoPrompt();
      return;
    }
    // prompt
    const c = conv.current;
    if (chatOn) {
      if (key.escape) {
        if (c.turn) {
          // Stop also cancels queued messages: put them back in the prompt rather than lose them.
          const queued = (c.queue || []).map((q) => q.text);
          c.queue = [];
          if (queued.length) setEd((s) => { const text = [...queued, s.text].filter(Boolean).join('\n'); return { text, cur: text.length }; });
          c.turn.stop();
        } else setChatOn(false);
        return;
      }
      // Up/Down scroll the chat. Some terminals also send the mouse wheel as Up/Down.
      if (key.upArrow) return scrollBy(3);
      if (key.downArrow) return scrollBy(-3);
      if (key.pageUp) return scrollBy(10);
      if (key.pageDown) return scrollBy(-10);
    } else {
      if (key.escape) return finish(null);
      if (key.downArrow && recent.length) return setFocus('sessions');
    }
    if (key.tab) return setFocus('chips');
    if (key.ctrl && input === 'r') return setOverride({});
    if (chatOn && key.ctrl && input === 'o') {
      // Show the handover note the next agent would get.
      c.entries.push({ kind: 'notice', text: c.note ? `Handover note:\n${c.note}` : 'No handover note yet. It starts once the chat is too long to hand over whole.' });
      setScroll(0);
      return rerender();
    }
    if (key.return) {
      // \ then Enter: a newline, as in Claude Code.
      if (ed.text[ed.cur - 1] === '\\') return setEd({ text: `${ed.text.slice(0, ed.cur - 1)}\n${ed.text.slice(ed.cur)}`, cur: ed.cur });
      // /copy: the agent's last reply to the clipboard, as the markdown it wrote.
      if (prompt.trim() === '/copy') {
        const reply = [...c.entries].reverse().find((e) => e.kind === 'text');
        if (reply) copyText(reply.text.trim());
        c.entries.push({ kind: 'notice', text: reply ? `copied the last reply (${reply.text.trim().length} characters)` : 'nothing to copy yet' });
        clearPrompt();
        return rerender();
      }
      // /resume [words]: go home and list every matching chat and session, from all agents, accounts and machines.
      const m = /^\/resume(?:\s+(.*))?$/.exec(prompt.trim());
      if (m && !c.turn) {
        clearPrompt();
        setChatOn(false);
        setFind(m[1] || '');
        setSel(0);
        return setFocus('sessions');
      }
      if (!chatOn) openChat();
      if (prompt.trim()) send(prompt.trim());
      return;
    }
    // Keys arrive faster than renders (a paste, fast typing), so edit from the latest state.
    if (editPrompt(ed, input, key)) setEd((s) => editPrompt(s, input, key) || s);
  });

  const chipBar = h(Box, null, labels.map((l, i) => {
    const field = CHIPS[i];
    const manual = override[field] !== undefined;
    const active = (focus === 'chips' || focus === 'menu') && chip === i;
    return h(Box, { key: field, marginLeft: i ? 1 : 0 },
      h(Text, { inverse: active, bold: manual, color: field === 'agent' ? AGENT_COLOR[target.agent] : undefined }, ` ${l} `));
  }));

  const menu = focus === 'menu' && h(Box, { flexDirection: 'column', alignSelf: 'flex-end', borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    h(Text, { dimColor: true }, CHIP_HELP[CHIPS[chip]]),
    options(CHIPS[chip]).map((o, i) => h(Text, { key: String(o), inverse: i === menuIdx }, ` ${show(CHIPS[chip], o)} `)));

  const panelW = columns - 2;
  // What Enter will do: the same choice send() makes, without side effects.
  const nextLine = () => {
    const c = conv.current;
    const t = nextTarget(target, { last: c.last, auto: autoAccount(target), agentPinned: override.agent !== undefined, full: full.current, cfg });
    const how = c.session && c.last && !c.fresh && c.last.agent === t.agent
      ? (c.last.account === t.account ? 'resume session' : `move session from ${c.last.account}`)
      : !c.entries.some((e) => e.kind === 'user') ? 'new session'
      : c.note ? 'new session · handoff note + recent messages' : 'new session · the chat so far';
    return `Next: ${t.agent} · ${t.account} · ${how}`;
  };
  const busy = Boolean(conv.current.turn);
  // Redraw the spinner while the agent works, from the moment the message is sent.
  useEffect(() => {
    if (!busy) return undefined;
    const id = setInterval(rerender, 100);
    return () => clearInterval(id);
  }, [busy]);
  const color = AGENT_COLOR[target.agent];
  // The prompt as screen lines, wrapped by words, with a bar for the cursor so it sits where you type.
  const placeholder = chatOn ? (busy ? 'Type the next message. Esc stops the agent' : 'Message') : 'Describe a task, or press Enter to start empty';
  const shownText = focus === 'prompt' ? `${prompt.slice(0, ed.cur)}${CURSOR}${prompt.slice(ed.cur)}` : prompt;
  const promptRows = wrapText(shownText, Math.max(10, panelW - 6));
  const promptBox = h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: focus === 'prompt' ? color : 'gray', paddingX: 1, marginTop: 1 },
    promptRows.map((row, i) => h(Text, { key: i, wrap: 'truncate' },
      h(Text, { color }, i ? '  ' : '❯ '),
      ...row.split(CURSOR).flatMap((part, j) => (j ? [h(Text, { key: `c${j}`, color }, CURSOR), part] : [part])),
      !prompt && i === 0 && h(Text, { dimColor: true }, placeholder))));
  // The wordmark only where it fits beside the pickers; squeezed, it wraps and pushes everything down.
  const header = (logo = true) => h(Box, { justifyContent: 'space-between' },
    logo && spans[0][0] > LOGO[0].length + 3 ? h(Logo) : h(Box),
    h(Box, { flexDirection: 'column', alignItems: 'flex-end' },
      chipBar,
      h(Text, { dimColor: true }, route ? `set by route: ${route.name}` : Object.keys(override).length ? 'set by you' : last ? 'kept from this chat' : 'from ~/.hydra/config.json'),
      h(Text, { dimColor: true, wrap: 'truncate-start' }, cwd)));
  const menuH = focus === 'menu' ? options(CHIPS[chip]).length + 3 : 0;

  if (chatOn) {
    // Fixed rows: header 3, prompt box 3 + its lines, next line 1, footer 1, plus 1 spare so the frame
    // never fills the screen (a full frame makes the terminal scroll and the top goes off screen).
    const height = Math.max(3, rows - 9 - promptRows.length - menuH);
    // The chat opens with the emblem in the middle, like a title. It scrolls away as the chat grows.
    const art = panelW >= SMALL_W && height >= EMBLEM_SMALL.none.length + 2 ? EMBLEM_SMALL[target.agent] || EMBLEM_SMALL.none : null;
    const pad = (w) => ' '.repeat(Math.max(0, (panelW - w) >> 1));
    const intro = art ? [...art.map((text) => ({ text: pad(art[0].length) + text, color: THEME[target.agent] })), { text: pad(13) + 'H  Y  D  R  A', color: THEME[target.agent], bold: true }] : [];
    const c = conv.current;
    const lines = [...intro, ...chatLines(c.entries, panelW)];
    if (!c.entries.length) lines.push({ text: '' }, { text: 'New chat. Messages go to the agent in the top right. A route can pick it for the first message.', dim: true });
    if (busy) lines.push({ text: `${SPIN[Math.floor(Date.now() / 100) % SPIN.length]} ${c.running?.agent || target.agent} is working · ${Math.round((Date.now() - (c.startedAt || Date.now())) / 1000)}s · Esc stops it`, color });
    maxScroll.current = Math.max(0, lines.length - height);
    const off = Math.min(scroll, maxScroll.current);
    const end = lines.length - off;
    const shown = lines.slice(Math.max(0, end - height), end);
    return h(Box, { flexDirection: 'column', paddingX: 1, width: columns },
      header(),
      menu,
      h(Box, { flexDirection: 'column', height, justifyContent: 'flex-end' },
        shown.map((l, i) => h(Text, { key: i, bold: l.bold, color: l.color, dimColor: l.dim, wrap: 'truncate' }, l.text || ' '))),
      promptBox,
      h(Text, { dimColor: true, wrap: 'truncate' }, off ? `↑ ${off} lines up · PgDn or the wheel to go back down` : nextLine()),
      h(Text, { dimColor: true, wrap: 'truncate' },
        focus === 'chips' || focus === 'menu' ? `${CHIP_HELP[CHIPS[chip]]} · ←→ Enter Esc`
          : `Enter send · Alt+Enter new line · Shift+drag select · /copy last reply · wheel scroll · Tab pickers · /resume · Ctrl+O note · Esc ${busy ? 'stop' : 'home'} · Ctrl+C quit`));
  }

  const usageRows = AGENTS.reduce((n, a) => n + listAccounts(a, cfg).length, 0);
  const LIST_H = Math.max(3, Math.min(12, rows - 17 - promptRows.length - usageRows - menuH)); // session list rows; it scrolls with the selection
  const top = Math.max(0, Math.min(sel - LIST_H + 1, recent.length - LIST_H));
  // Rows left for the emblem above the prompt: header 3, prompt 4+, sessions 2+list, usage 2+rows, footer 2, spare 1.
  const room = rows - 14 - promptRows.length - Math.min(LIST_H, Math.max(1, recent.length)) - usageRows - menuH;
  const small = !(room >= EMBLEM.none.length + 1 && panelW >= EMBLEM_W);
  const emblem = (room >= EMBLEM_SMALL.none.length + 1 && panelW >= SMALL_W) && h(Box, { justifyContent: 'center' }, h(Hydra, { active: override.agent || route?.agent || null, small }));
  const panel = h(Box, { flexDirection: 'column', width: panelW },
    header(!emblem),
    menu,
    emblem,
    promptBox,
    h(Box, { flexDirection: 'column', marginTop: 1 },
      h(Text, { bold: true }, find === null ? 'Recent sessions  (/resume to see all)' : `All sessions${find ? ` matching "${find}"` : ''} (${recent.length})`),
      recent.length
        ? recent.slice(top, top + LIST_H).map((s, j) => [s, top + j]).map(([s, i]) => h(Box, { key: `${s.provider}-${s.id}` },
            h(Text, { inverse: focus === 'sessions' && i === sel },
              h(Text, { color: AGENT_COLOR[s.provider] }, s.provider.padEnd(7)),
              `${(s.account || 'default').padEnd(10)} ${String(Math.round(s.pct)).padStart(3)}%  ${ago(s.mtimeMs).padStart(4)}  ${s.title.slice(0, Math.max(10, panelW - 32))}`)))
        : h(Text, { dimColor: true }, find ? 'no match' : 'none yet')),
    h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { bold: true }, 'Usage'), h(UsagePanel, { cfg })),
    h(Box, { marginTop: 1 },
      h(Text, { dimColor: true },
        focus === 'sessions' ? 'Enter resume · h hand off to the selected agent · Esc back'
          : focus === 'chips' || focus === 'menu' ? `${CHIP_HELP[CHIPS[chip]]} · ←→ Enter Esc`
          : 'Enter start · Tab or click the pickers top right to choose who answers · ↓ sessions · /resume all · Ctrl+R reset · Esc quit')));
  return h(Box, { paddingX: 1, width: columns }, panel);
}

// Full-screen home. Resolves with { kind, target, prompt?, session? } or null when the user quits.
export async function runHome(props = {}) {
  let result = null;
  const pullError = pullChats(); // chats from other machines
  const tty = process.stdout.isTTY;
  // \x1b[>4;1m: modifyOtherKeys, so terminals that support it send Shift+Enter apart from Enter.
  if (tty) process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J\x1b[?1000h\x1b[?1006h\x1b[>4;1m');
  const app = render(h(Home, { ...props, onDone: (r) => (result = r) }), { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    if (tty) process.stdout.write('\x1b[>4m\x1b[?1000l\x1b[?1006l\x1b[?1049l');
  }
  if (pullError) console.error(pullError);
  pushChats(chatsDir(), { wait: true });
  const warn = codeWarning(props.cwd || process.cwd());
  if (warn) console.error(warn);
  return result;
}
