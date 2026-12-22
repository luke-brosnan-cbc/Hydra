import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { render, Box, Text, useInput, useApp, useStdout, useStdin } from 'ink';
import { AGENTS, getHydraHome, loadConfig, listAccounts, findBoundProfile, modelLabel, refreshLiveModels, saveDefaults } from './profiles.js';
import { runTurn, handoffPrompt, transcriptText, updateNote, nameChat, contextWindow, takeSignal, signalPath, nextTarget, moveSession, isLimitError, gitState, doctorReport } from './chat.js';
import { resolveSwitch, HANDOFF_PROMPT } from './launch.js';
import { resolveTarget, matchRoute } from './route.js';
import { pickAccount, readUsage, forecast } from './usage.js';
import { listSessions, chatTitle } from './adapters.js';
import { chatsDir, saveChat, listChats, newChatId, resumeNotes, pullChats, pullChatsAsync, pushChats, codeWarning, readNames, writeName, needsName, nameKey, formatChatDate, searchSessions, captureCheckpoint, restoreCheckpoint, applyPatch } from './chats.js';
import { EMBLEM, EMBLEM_SMALL } from './emblem.js';
import {
  AGENT_COLOR,
  TOOL_COLOR,
  SPINNERS,
  spinnerFrame,
  wrapText,
  isNewline,
  isNewlineKey,
  editPrompt,
  decodeKey,
  decodeRaw,
  wordBoundaryLeft,
  wordBoundaryRight,
  lineHome,
  lineEnd,
  wrapPrompt,
  moveCursorVertical,
  formatMarkdown,
  collapseEntries,
  copyToClipboard,
  extractCopyText,
  SLASH_COMMANDS,
  parseSlashCommand,
  matchSlashSuggestions,
  completeAtFile,
  resolveLink,
  openLink,
  linkAtColumn,
  isLargePaste,
  pasteToken,
  expandPastes,
} from './format.js';

export { wrapText, isNewline, isNewlineKey, editPrompt, copyToClipboard as copyText };
export const markdownLines = (text, width) => formatMarkdown(text, width);

const h = React.createElement;

const LOGO = [
  '█ █ █ █ ██▄ ██▄ ▄▀▄',
  '█▀█ ▀█▀ █ █ █▀▄ █▀█',
  '▀ ▀  ▀  ▀▀  ▀ ▀ ▀ ▀',
];
const GRADIENT = ['#2dd4bf', '#22d3ee', '#38bdf8', '#818cf8', '#a78bfa', '#818cf8', '#38bdf8', '#22d3ee'];
const CHIPS = ['agent', 'account', 'model', 'effort'];
const NOTE_FROM = 12000;
const NOTE_EVERY = 6000; // new characters between note updates, so a chat of short replies does not call the note writer every turn
const MENU_MAX = 10;
const MAX_PROMPT_ROWS = 7;
const STEER_NOTE = '(The user sent this while you were working. You were paused after your last tool call so you could read it. Take it into account and carry on with the task.)';

// SGR mouse report: ESC [ < button ; x ; y M (press/motion) or m (release). Ink may strip the ESC.
const MOUSE_RE = /\x1b?\[<(\d+);(\d+);(\d+)([mM])/g;
export function parseMouse(input) {
  return [...input.matchAll(MOUSE_RE)].map((m) => ({ button: Number(m[1]), x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' }));
}

export const CHIP_HELP = {
  agent: 'agent: who answers (claude, codex or agy)',
  account: 'account: which login. auto = most usage left',
  model: 'model: type to filter · ● in use · /default saves',
  effort: 'effort: higher = deeper, more tokens · ● in use',
};
const show = (field, value) => (field === 'account' && value === 'default' ? 'main' : value ?? 'default');
export const chipLabel = (field, value, open = false) => `${field}: ${show(field, value)} ${open ? '▴' : '▾'}`;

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

// Terminal stand-ins for each provider's logo, shown next to the title.
const PROVIDER_MARK = { claude: '✻ Claude', codex: '◈ OpenAI', agy: '✦ Gemini' };
const MARK_W = 11;

// Title in the current provider's palette (orange, green or blue), still multi-coloured.
function Logo({ agent }) {
  const [t, setT] = useState(0);
  useEffect(() => {
    if (t >= 20) return undefined;
    const id = setInterval(() => setT((v) => v + 1), 65);
    return () => clearInterval(id);
  }, [t >= 20]);
  const palette = SPINNERS[agent]?.colors || GRADIENT;
  return h(Box, { flexShrink: 0 },
    h(Box, { flexDirection: 'column', width: LOGO[0].length, flexShrink: 0 },
      LOGO.map((line, row) =>
        h(Text, { key: row, wrap: 'truncate' }, [...line].map((ch, col) =>
          h(Text, { key: col, color: palette[(col + row + t) % palette.length] }, ch))))),
    agent && h(Box, { marginLeft: 2, alignItems: 'center', flexShrink: 0 }, h(Text, { bold: true, color: AGENT_COLOR[agent], wrap: 'truncate' }, PROVIDER_MARK[agent])));
}

const THEME = AGENT_COLOR;
const EMBLEM_W = EMBLEM.none[0].length;
const SMALL_W = EMBLEM_SMALL.none[0].length;

// Rises row by row on opening, then settles so background timers never jitter typing or selection.
export function Hydra({ active, small = false }) {
  const set = small ? EMBLEM_SMALL : EMBLEM;
  const art = set[active] || set.none;
  const settleAt = art.length + (active ? 0 : 12);
  const [t, setT] = useState(0);
  useEffect(() => {
    if (t >= settleAt) return undefined;
    const id = setInterval(() => setT((v) => v + 1), 85);
    return () => clearInterval(id);
  }, [settleAt, t >= settleAt]);
  const rise = Math.min(t, art.length);
  const lines = art.map((line, y) => {
    if (y < art.length - rise) return h(Text, { key: y }, ' ');
    if (active) return h(Text, { key: y, color: THEME[active] }, line);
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
        h(Text, null, (account === 'default' ? 'main' : account).padEnd(12)),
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

// Transcript entries -> formatted screen lines cut to `width` so line count and scrolling are exact.
// Text emitted before a later tool call in the same turn is dimmed and indented as a step; text after the last tool is the answer.
export function chatLines(entries, width, { verboseTools = false } = {}) {
  const out = [];
  const w = Math.max(4, width);
  const wrapPlain = (text, style = {}, indent = '', contIndent = indent) => {
    const clean = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
    for (const raw of clean.split('\n')) {
      let s = raw;
      let first = true;
      do {
        const pfx = first ? indent : contIndent;
        const avail = Math.max(1, w - pfx.length);
        let cut = Math.min(avail, s.length);
        if (s.length > avail) {
          const sp = s.lastIndexOf(' ', avail);
          if (sp > 0) cut = sp;
        }
        // A background (user turns) fills the whole row so questions stand out from answers.
        const chunk = style.bg ? (pfx + s.slice(0, cut)).padEnd(w) : pfx + s.slice(0, cut);
        out.push({ text: chunk, runs: [{ text: chunk, ...style }], ...style, pre: pfx.length, soft: !first });
        s = cut < s.length && s[cut] === ' ' ? s.slice(cut + 1) : s.slice(cut);
        first = false;
      } while (s.length);
    }
  };

  const compact = collapseEntries(entries, { verbose: verboseTools });
  const step = new Set();
  let toolAfter = false;
  for (let i = compact.length - 1; i >= 0; i--) {
    const k = compact[i].kind;
    if (k === 'user' || k === 'turn') toolAfter = false;
    else if (k === 'tool') toolAfter = true;
    else if (k === 'text' && toolAfter) step.add(i);
  }

  let agentNow = null; // older saved chats have no agent on tool entries; use the turn's agent
  compact.forEach((e, i) => {
    const prev = compact[i - 1];
    if (e.agent) agentNow = e.agent;
    if (e.kind === 'user') {
      if (out.length) out.push({ text: '', runs: [{ text: '' }] });
      wrapPlain(e.display || e.text, { bold: true, color: '#f8fafc', bg: '#334155' }, '❯ ', '  ');
    } else if (e.kind === 'turn') {
      wrapPlain(`── ${e.text}${e.model ? ` · ✓ ${e.model}` : ''}`, { color: AGENT_COLOR[e.agent], dim: true }); // e.model: the model the agent says it runs
    } else if (e.kind === 'text') {
      const isStep = step.has(i);
      if (!isStep && prev?.kind === 'tool') out.push({ text: '', runs: [{ text: '' }] });
      const indent = isStep ? '  ' : '';
      if (w < 10) {
        wrapPlain(String(e.text || '').replace(/^\n+|\n+$/g, ''), isStep ? { dim: true } : {}, indent, indent);
      } else {
        for (const l of formatMarkdown(e.text, Math.max(8, w - indent.length), { accent: AGENT_COLOR[e.agent] || 'cyan' })) {
          const runs = isStep
            ? [{ text: indent, dim: true }, ...(l.runs || [{ text: l.text }]).map((r) => ({ ...r, dim: true }))]
            : indent ? [{ text: indent }, ...(l.runs || [{ text: l.text }])] : l.runs;
          out.push({ ...l, ...(isStep ? { dim: true } : {}), text: indent + l.text, runs, pre: indent.length + (l.pre || 0) });
        }
      }
    } else if (e.kind === 'tool') {
      const icon = e.collapsed ? '⎿' : '⏺';
      const [nameC, detailC] = TOOL_COLOR[e.agent || agentNow] || ['cyan', 'cyan'];
      const at = out.length;
      wrapPlain(`${icon} ${e.tool}${e.detail ? `  ${e.detail}` : ''}`, { color: detailC }, '  ', '    ');
      const head = `  ${icon} ${e.tool}`;
      const first = out[at];
      if (first?.text.startsWith(head)) first.runs = [{ text: head, color: nameC, bold: true }, { text: first.text.slice(head.length), color: detailC }];
    } else if (e.kind === 'summary') {
      wrapPlain(`✓ ${e.text}`, { color: 'green', dim: true }, '', '  ');
    } else if (e.kind === 'error') {
      wrapPlain(`✗ ${e.text}`, { color: 'red' });
    } else {
      wrapPlain(`• ${e.text}`, { color: 'yellow' }, '', '  ');
    }
  });
  return out;
}

function renderStyledLine(line, selSpan = null, cwd = process.cwd()) {
  if (selSpan) {
    const [a, b] = selSpan;
    const text = line.text || '';
    const s = Math.max(0, Math.min(text.length, a));
    const e = Math.max(s, Math.min(text.length, b));
    if (e > s) {
      return h(Text, { wrap: 'truncate', backgroundColor: line.bg },
        text.slice(0, s),
        h(Text, { inverse: true }, text.slice(s, e)),
        text.slice(e));
    }
  }
  if (!line.runs?.length) return h(Text, { bold: line.bold, color: line.color, dimColor: line.dim, backgroundColor: line.bg, wrap: 'truncate' }, line.text || ' ');
  if (line.runs.length === 1 && !line.runs[0].text) return h(Text, null, ' ');
  return h(Text, { wrap: 'truncate' },
    line.runs.map((r, idx) => {
      const label = r.href ? `\x1b]8;;${resolveLink(r.href, cwd).url}\x07${r.text}\x1b]8;;\x07` : r.text;
      return h(Text, { key: idx, bold: r.bold, italic: r.italic, underline: r.underline, color: r.color, dimColor: r.dim, backgroundColor: r.bg }, label);
    }));
}

// Selected text from screen rows. Skips borders and box rules, and rejoins lines that only wrapped on screen.
export function selectionText(rows, { x1, y1, x2, y2 }) {
  const parts = [];
  for (let y = y1; y <= y2; y++) {
    const r = rows.get(y);
    if (!r || r.skip) continue;
    const a = Math.max(r.pre || 0, y === y1 ? x1 - r.x : 0);
    const b = y === y2 ? x2 - r.x + 1 : r.text.length;
    const chunk = r.text.slice(a, Math.max(a, b));
    if (parts.length && r.join) parts[parts.length - 1] += chunk;
    else if (parts.length && r.soft) parts[parts.length - 1] = `${parts[parts.length - 1].trimEnd()} ${chunk}`;
    else parts.push(chunk);
  }
  return parts.map((p) => p.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
}

// Imported native sessions keep tool calls (entries) so the chat and the handover see what was done.
const fromSession = (s) => (s.entries?.length
  ? s.entries.map((e) => (e.kind === 'text' ? { ...e, agent: s.provider } : e))
  : s.messages.map((m) => ({ kind: m.role === 'user' ? 'user' : 'text', text: m.text, agent: s.provider }))).slice(-400);

const fmtReset = (epochS) => {
  const m = Math.round((epochS * 1000 - Date.now()) / 60000);
  return m <= 0 ? 'reset' : m < 60 ? `resets in ${m}m` : m < 2880 ? `resets in ${Math.floor(m / 60)}h ${m % 60}m` : `resets in ${Math.round(m / 1440)}d`;
};

const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch)$/i;
// "done in 42s · 12 tool calls · edited 3 files: a.js, b.js, c.js · plan 4/5"
export function turnSummary(entries, { secs = 0, todos = null } = {}) {
  const tools = entries.filter((e) => e.kind === 'tool' && !e.collapsed);
  const files = [...new Set(tools.filter((e) => EDIT_TOOLS.test(e.tool)).flatMap((e) => String(e.detail || '').split(/,\s*/)).map((f) => path.basename(f.trim().split(/\s+/)[0] || '')).filter(Boolean))];
  const parts = [`done in ${secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`}`];
  if (tools.length) parts.push(`${tools.length} tool call${tools.length === 1 ? '' : 's'}`);
  if (files.length) parts.push(`edited ${files.length} file${files.length === 1 ? '' : 's'}: ${files.slice(0, 4).join(', ')}${files.length > 4 ? ', …' : ''}`);
  if (todos?.length) parts.push(`plan ${todos.filter((t) => t.status === 'done').length}/${todos.length}`);
  return parts.join(' · ');
}

// The agent's to-do list under the "working" line: ✓ done, ▸ current, ○ to do.
function todoLines(todos) {
  if (!todos?.length) return [];
  const mark = { done: ['✓', 'green'], active: ['▸', 'cyan'], todo: ['○', undefined] };
  return todos.slice(0, 8).map((t) => {
    const [m, color] = mark[t.status] || mark.todo;
    const text = `   ${m} ${t.text}`;
    return { text, runs: [{ text, color, dim: t.status === 'done', bold: t.status === 'active' }] };
  }).concat(todos.length > 8 ? [{ text: `   … ${todos.length - 8} more`, dim: true }] : []);
}

const inMins = (epochS) => {
  const m = Math.max(1, Math.round((epochS * 1000 - Date.now()) / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

// Markdown usage table for /usage: every agent and account, with bars, reset times and a forecast.
export function usageReport(cfg) {
  const bar = (pct) => `${'█'.repeat(Math.round(pct / 10))}${'░'.repeat(10 - Math.round(pct / 10))}`;
  const now = Date.now() / 1000;
  const lines = ['### Usage'];
  for (const agent of AGENTS) {
    for (const account of listAccounts(agent, cfg)) {
      const u = readUsage(agent, account, { cfg });
      const name = `**${agent}/${account === 'default' ? 'main' : account}**`;
      if (!u?.windows?.length) {
        lines.push(`- ${name}: ${agent === 'agy' ? 'no limit hit (Antigravity only reports usage when you hit a limit)' : 'no usage data yet'}`);
        continue;
      }
      const wins = u.windows.map((w) => {
        const pct = w.resetsAt && w.resetsAt < now ? 0 : Math.min(100, Math.round(w.usedPct));
        return `${w.label} \`${bar(pct)}\` ${pct}%${w.resetsAt ? ` (${fmtReset(w.resetsAt)})` : ''}`;
      });
      const f = forecast(u, now);
      lines.push(`- ${name}: ${wins.join(' · ')}${f ? ` · ⚠ ${f.label} full in about ${inMins(f.fullAt)} at this rate` : ''}`);
    }
  }
  return lines.join('\n');
}

function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

export function normSelection(sel) {
  if (!sel) return null;
  const { x1, y1, x2, y2 } = sel;
  if (y1 < y2 || (y1 === y2 && x1 <= x2)) return { ...sel, x1, y1, x2, y2 };
  return { ...sel, x1: x2, y1: y2, x2: x1, y2: y1 };
}

const SLASH_ROWS = 6;
const recentCmdsFile = () => path.join(getHydraHome(), 'recent-commands.json');

export function Home({ cfg: initialCfg = loadConfig(), cwd = process.cwd(), sessions = null, onDone, run = runTurn, noteWriter = updateNote, chatDir = chatsDir(), updateNotice = '', pullError = null, setTerminalTitle, nameWriter = process.env.HYDRA_TITLES === 'off' ? null : nameChat }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { internal_eventEmitter: inputEvents } = useStdin();
  const rawKey = useRef('');
  // Ink 5's useInput parser crashes on Kitty CSI-u / modified nav keys (e.g. Insert).
  // Capture the raw bytes before Ink parses them, pass a harmless token so useInput still batches updates.
  useEffect(() => {
    if (!inputEvents) return undefined;
    const orig = inputEvents.emit;
    inputEvents.emit = function (ev, ...args) {
      if (ev === 'input') {
        rawKey.current = String(args[0] ?? '');
        return orig.call(this, ev, ' ');
      }
      return orig.call(this, ev, ...args);
    };
    return () => { inputEvents.emit = orig; };
  }, [inputEvents]);
  const [cfg, setCfg] = useState(initialCfg);
  const [, setSize] = useState(0);
  useEffect(() => {
    if (!stdout?.on) return undefined;
    const onResize = () => { if (stdout.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H'); setSize((n) => n + 1); };
    stdout.on('resize', onResize);
    return () => stdout.off('resize', onResize);
  }, [stdout]);

  useEffect(() => {
    if (!stdout?.isTTY) return undefined;
    let alive = true;
    refreshLiveModels().then((agy) => {
      if (alive && agy.length) setCfg(loadConfig());
    });
    return () => { alive = false; };
  }, []);

  const columns = stdout?.columns || 100;
  const rows = stdout?.rows || 30;
  const panelX = 2; // 1-based column of the full-width panel inside paddingX: 1
  const panelW = Math.max(24, columns - 2);

  const [{ text: prompt, pos: cursor }, setInputState] = useState({ text: '', pos: 0 });
  // Ctrl+Z history. A paste or a deletion is one step; typing without a 1 s pause is one step.
  const undoRef = useRef({ stack: [], at: 0, typing: false });
  const setInput = (u) => setInputState((prev) => {
    const next = typeof u === 'function' ? u(prev) : u;
    if (next.text !== prev.text) {
      const h = undoRef.current;
      const typing = next.text.length === prev.text.length + 1;
      if (!(typing && h.typing && Date.now() - h.at < 1000) && h.stack.at(-1)?.text !== prev.text) h.stack.push(prev);
      if (h.stack.length > 200) h.stack.shift();
      Object.assign(h, { typing, at: Date.now() });
    }
    return next;
  });
  const undo = () => {
    const prev = undoRef.current.stack.pop();
    undoRef.current.typing = false;
    if (prev) setInputState(prev);
    return Boolean(prev);
  };
  const quitArmed = useRef(0); // when Ctrl+C was pressed once with nothing to copy
  const setPrompt = (v) => setInput({ text: v, pos: v.length });
  const [override, setOverride] = useState({});
  const [focus, setFocus] = useState('prompt'); // prompt | chips | menu | sessions
  const [chip, setChip] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [menuFilter, setMenuFilter] = useState('');
  const [sel, setSel] = useState(0);
  const [find, setFind] = useState(null);
  const [deviceFilter, setDeviceFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState('all');
  const [syncTick, setSyncTick] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [chatOn, setChatOn] = useState(false);
  const [verboseTools, setVerboseTools] = useState(false);
  const [mouseOn, setMouseOn] = useState(true);
  const [dismissed, setDismissed] = useState(null);
  const [slashPick, setSlashPick] = useState({ prompt: null, i: 0 }); // arrow-key choice in the / list
  const [recentCmds, setRecentCmds] = useState(() => {
    try { return [...new Set(JSON.parse(fs.readFileSync(recentCmdsFile(), 'utf8')).map((cmd) => cmd === '/quit' ? '/exit' : cmd))]; } catch { return []; }
  });
  const [toast, setToast] = useState(() => pullError || '');
  const [selection, setSelection] = useState(null);
  const [, bump] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [spinTick, setSpinTick] = useState(0);

  const conv = useRef({ id: null, entries: [], session: null, last: null, running: null, steer: [], fresh: false, turn: null, status: '', startedAt: 0, toolCount: 0, tokens: { input: 0, cached: 0, output: 0 }, note: '', noteUpTo: 0, checkpoints: [], remotePatch: null });
  const histRef = useRef({ idx: -1, draft: '' });
  const dragRef = useRef(null);
  const screenMapRef = useRef({ rows: new Map(), promptRows: new Map(), promptCopy: new Map(), scrollbar: null });
  const pastesRef = useRef(new Map());
  const pasteSeq = useRef(0);
  const pasteBufRef = useRef(null);
  const toastTimer = useRef(null);
  const rerender = () => bump((n) => n + 1);
  const full = useRef({});

  const flash = (msg) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3200);
  };
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const busy = Boolean(conv.current.turn);
  useEffect(() => {
    if (!busy) return undefined;
    const id = setInterval(() => setSpinTick((v) => v + 1), 150);
    return () => clearInterval(id);
  }, [busy]);

  const searching = find !== null;
  const localHost = os.hostname();
  const listRows = useMemo(() => sessions || [
    ...listChats({ dir: chatDir, limit: searching ? 500 : 10 }).map((chat) => ({
      chat,
      id: chat.id,
      provider: chat.last?.agent || 'claude',
      account: chat.last?.account,
      pct: 0,
      mtimeMs: Date.parse(chat.updatedAt),
      cwd: chat.cwd,
      machine: chat.machine || localHost,
      note: chat.note || '',
      title: chat.title,
      users: chat.entries.filter((e) => e.kind === 'user').map((e) => e.text),
      body: chat.entries.filter((e) => e.kind === 'text').map((e) => e.text),
    })),
    ...listSessions({ limit: searching ? 1000 : 10 }).map((s) => ({
      ...s,
      machine: localHost,
      note: '',
      users: s.messages.filter((m) => m.role === 'user').map((m) => m.text),
      body: s.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    })),
  ], [sessions, chatOn, searching, syncTick]);

  // AI names (Haiku) for the rows on screen, made in the background and shared through the chats folder.
  const [names, setNames] = useState(() => readNames(chatDir));
  const naming = useRef(new Set());
  const nameOne = async ({ id, users }) => {
    if (!nameWriter || naming.current.has(id) || !needsName(names[nameKey(id)], users?.length)) return true;
    naming.current.add(id);
    try {
      const title = await nameWriter(users, { cfg });
      if (!title) return false;
      try { writeName(id, title, users.length, chatDir); } catch {}
      setNames((n) => ({ ...n, [nameKey(id)]: { title, messages: users.length } }));
      pushChats(chatDir, { onError: (e) => flash(e) });
      return true;
    } finally {
      naming.current.delete(id);
    }
  };
  useEffect(() => {
    if (chatOn || !nameWriter) return undefined;
    let alive = true;
    (async () => {
      for (const row of listRows.slice(0, 10)) {
        if (!alive || !await nameOne(row)) break;
      }
    })();
    return () => { alive = false; };
  }, [chatOn, listRows, nameWriter]);

  const knownDevices = useMemo(() => {
    const others = [...new Set(listRows.map((s) => s.machine).filter((m) => m && m !== localHost))];
    return ['all', 'local', ...(others.length > 1 ? ['remote'] : []), ...others];
  }, [listRows, localHost]);

  const recent = useMemo(() => {
    const named = listRows.map((s) => ({ ...s, title: names[nameKey(s.id)]?.title || s.title }));
    return searchSessions(named, find || '', { device: deviceFilter, date: dateFilter, hostname: localHost });
  }, [listRows, names, find, deviceFilter, dateFilter, localHost]);

  const picks = useMemo(() => ({}), [cfg]);
  const warned = useMemo(() => new Set(), []);
  const pick = (agent) => (picks[agent] ??= pickAccount(agent, { cfg }));
  const last = conv.current.last;
  const keep = last && (!override.agent || override.agent === last.agent) ? { agent: last.agent, model: last.model, effort: last.effort } : {};
  const slashPreview = parseSlashCommand(prompt);
  const routed = last || slashPreview ? '' : prompt;
  const target = resolveTarget({ prompt: routed, cwd, override: { ...keep, ...override }, cfg, pick });
  const route = matchRoute(routed, cfg);

  const rawOptions = (field) =>
    field === 'agent' ? AGENTS
      : field === 'account' ? ['auto', ...listAccounts(target.agent, cfg)]
      : field === 'model' ? [null, ...cfg.agents[target.agent].models]
      : [null, ...cfg.agents[target.agent].efforts];

  // The grey text beside each picker option: what it is and which option is the default.
  const optionHint = (field, o) => {
    const def = cfg.agents[target.agent];
    if (field === 'agent') return `${o === cfg.defaults.agent ? 'default · ' : ''}${cfg.agents[o].model || 'own default'} · ${cfg.agents[o].effort || 'own default'}`;
    if (field === 'account') return `${o === cfg.defaults.account ? 'default · ' : ''}${o === 'auto' ? 'most usage left' : o === 'default' ? 'normal login' : ''}`;
    if (field === 'model') return o == null ? `Hydra default: ${def.model || 'agent picks'}` : `${o === def.model ? 'default · ' : ''}${modelLabel(target.agent, o, cfg)}`;
    return o == null ? `Hydra default: ${def.effort || 'agent picks'}` : o === def.effort ? 'default' : '';
  };

  // Choices shown in the / list after "/agent ", "/account ", "/model " or "/effort ".
  const argChoices = (cmd) => {
    const field = { '/agent': 'agent', '/account': 'account', '/model': 'model', '/effort': 'effort' }[cmd];
    return field ? rawOptions(field).map((o) => ({ value: String(show(field, o)), desc: optionHint(field, o) })) : null;
  };

  const filteredOptions = (field) => {
    const base = rawOptions(field);
    const q = menuFilter.trim().toLowerCase();
    if (!q) return base;
    const hits = base.filter((o) => {
      const name = String(show(field, o)).toLowerCase();
      const desc = optionHint(field, o).toLowerCase();
      return name.includes(q) || desc.includes(q);
    });
    if (field === 'model' && menuFilter.trim() && !hits.includes(menuFilter.trim())) hits.push(menuFilter.trim());
    return hits.length ? hits : base;
  };

  const openMenu = (idx) => {
    const field = CHIPS[idx];
    const opts = rawOptions(field);
    const curVal = field === 'account' && override.account === undefined && cfg.defaults.account === 'auto' ? 'auto' : target[field];
    const curIdx = Math.max(0, opts.findIndex((o) => o === curVal));
    setChip(idx);
    setMenuFilter('');
    setMenuIdx(curIdx);
    setFocus('menu');
  };

  const labels = CHIPS.map((f, i) => chipLabel(f, target[f], focus === 'menu' && chip === i));
  const spans = chipColumns(labels, columns);

  const choose = (field, value) => {
    setOverride((o) => (field === 'agent' ? { agent: value } : { ...o, [field]: value === 'auto' ? undefined : value }));
    setMenuFilter('');
    setFocus('prompt');
  };

  const toggleMouse = (force) => {
    const next = typeof force === 'boolean' ? force : !mouseOn;
    setMouseOn(next);
    if (stdout?.isTTY) stdout.write(next ? '\x1b[?1002h\x1b[?1006h' : '\x1b[?1002l\x1b[?1006l');
    flash(next ? 'Mouse mode ON (wheel scroll, click dropdowns, drag to copy)' : 'Mouse mode OFF (raw terminal highlight enabled)');
  };

  const finish = (result) => {
    conv.current.turn?.stop();
    onDone?.(result);
    exit();
  };

  const addNotice = (text) => {
    if (!chatOn) openChat();
    conv.current.entries.push({ kind: 'notice', text });
    setScroll(0);
    rerender();
  };

  const autoAccount = (t) => override.account === undefined && !findBoundProfile(cfg, t.agent, cwd) && cfg.defaults.account === 'auto';
  const send = (text, base = target, { retry = 0, auto = autoAccount(base), agentPinned = override.agent !== undefined, note = '', display = null } = {}) => {
    const c = conv.current;
    if (c.turn) {
      // Sent while an agent is working: it reaches the agent as soon as its current tool call finishes.
      (c.steer ||= []).push({ text, base, auto, agentPinned });
      c.entries.push({ kind: 'notice', text: `↳ adding after the current step: ${display || text}` });
      setPrompt('');
      return rerender();
    }
    const t = nextTarget(base, { last: c.fresh ? null : c.last, auto, agentPinned, full: full.current, cfg });
    if (retry && full.current[`${t.agent}/${t.account}`]) {
      c.entries.push({ kind: 'error', text: 'Every account is out of usage. Pick an agent or account by hand, or wait for a reset.' });
      return rerender();
    }
    if (auto) picks[t.agent] = t.account;
    if (t.agent !== base.agent || t.account !== base.account) c.entries.push({ kind: 'notice', text: `${base.agent} · ${base.account} is near its limit: using ${t.agent} · ${t.account}` });
    if (retry && t.agent !== base.agent) setOverride({ agent: t.agent }); // later messages stay with the agent that took over
    const sameAgent = c.session && c.last && !c.fresh && c.last.agent === t.agent && (c.last.model || null) === (t.model || null);
    const same = Boolean(sameAgent && (c.last.account === t.account || moveSession(t.agent, c.session, c.last.account, t.account, { cfg })));
    if (!retry) {
      c.userAt = c.entries.length;
      const cp = captureCheckpoint(cwd);
      (c.checkpoints ||= []).push({
        turn: c.checkpoints.length + 1,
        entryIndex: c.userAt,
        prompt: text.split('\n')[0].slice(0, 60),
        tree: cp?.tree || null,
        at: cp?.at || new Date().toISOString(),
      });
    }
    const prior = c.entries.slice(0, c.userAt);
    const ran = retry ? c.entries.slice(c.userAt + 1).filter((e) => e.kind === 'tool') : [];
    const ask = note ? `${text}

${note}` : ran.length ? `${text}

(The previous agent was cut off on a usage limit while doing this. It had already run: ${ran.map((e) => `${e.tool} ${e.detail || ''}`.trim()).join('; ')}. Check git diff and the files before you redo any of it.)` : text;
    if (!retry) c.entries.push(display && display !== text ? { kind: 'user', text, display } : { kind: 'user', text });
    const turnEntry = { kind: 'turn', agent: t.agent, text: [t.agent, t.account === 'default' ? 'main' : t.account, t.model || 'agent default', t.effort || 'default effort'].join(' · ') };
    c.entries.push(turnEntry);
    if (!same) c.session = null;
    c.fresh = false;
    c.running = t;
    c.status = 'Starting…';
    c.startedAt = Date.now();
    c.toolCount = 0;
    c.todos = null;
    histRef.current = { idx: -1, draft: '' };
    setSelection(null);
    setScroll(0);
    setPrompt('');
    const signalFile = signalPath();
    const turn = run(t, { prompt: same ? ask : handoffPrompt({ ...c, entries: prior }, ask, { cwd }), resume: same ? c.session : null, cwd, cfg, signalFile });
    c.turn = turn;
    let limited = false;
    turn.on('event', (e) => {
      if ((e.error && isLimitError(e.error)) || e.usage?.status === 'rejected') limited = true;
      const lastEntry = c.entries[c.entries.length - 1];
      if (e.session) c.session = e.session;
      if (e.model) turnEntry.model = e.model;
      if (e.status) c.status = e.status;
      if (e.text) {
        c.status = 'Writing reply…';
        if (lastEntry?.kind === 'text') lastEntry.text += e.text;
        else c.entries.push({ kind: 'text', text: e.text, agent: t.agent });
      }
      if (e.tool) {
        c.toolCount = (c.toolCount || 0) + 1;
        c.status = `${e.tool}${e.detail ? ` ${e.detail.slice(0, 44)}` : ''}…`;
        c.entries.push({ kind: 'tool', tool: e.tool, detail: e.detail, agent: t.agent });
      }
      if (e.error) c.entries.push({ kind: 'error', text: e.error });
      if (e.todos) c.todos = e.todos;
      if (e.tokens) {
        c.tokens = {
          input: (c.tokens?.input || 0) + (e.tokens.input || 0),
          cached: (c.tokens?.cached || 0) + (e.tokens.cached || 0),
          output: (c.tokens?.output || 0) + (e.tokens.output || 0),
        };
      }
      if (e.context) {
        const pct = (100 * e.context) / (e.window || contextWindow(t, e.context));
        c.ctxPct = Math.round(pct);
        if (pct >= Number(process.env.HYDRA_THRESHOLD || 70) && !c.fresh) {
          c.fresh = true;
          c.entries.push({ kind: 'notice', text: `context ${c.ctxPct}%: the next message starts a fresh session with this conversation` });
        }
      }
      // A tool call just finished and the user has added a message: stop here and resume with it.
      if (e.toolDone && c.steer?.length && !turn.stopped) {
        c.steered = true;
        turn.stop();
      }
      if (e.done) end();
      rerender();
    });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      c.turn = null;
      c.running = null;
      c.status = '';
      c.last = t;
      delete picks[t.agent];
      // One line on what the turn did. Skipped when the turn is cut short and carries on.
      if (!limited && !c.steered && !turn.stopped) c.entries.push({ kind: 'summary', text: turnSummary(c.entries.slice(c.userAt), { secs: Math.round((Date.now() - c.startedAt) / 1000), todos: c.todos }) });
      c.todos = null;
      // Out of usage: hand the same message to another account, or another agent, even one you did not pick.
      // The next agent gets the chat, the tool calls already run and the git state, so you never retype the prompt.
      if (limited && retry < 4 && process.env.HYDRA_FAILOVER !== 'off') {
        full.current[`${t.agent}/${t.account}`] = Date.now();
        c.entries.push({ kind: 'notice', text: `${t.agent} · ${t.account} is out of usage: handing this message to the next account or agent` });
        setTimeout(() => send(text, base, { retry: retry + 1, auto: true, agentPinned: false }), 0);
        return rerender();
      }
      const req = takeSignal(signalFile);
      if (req) {
        try {
          const next = resolveSwitch(req, t, { cfg, cwd });
          c.fresh = true;
          setOverride({ agent: next.agent, account: next.account, model: next.model ?? undefined, effort: next.effort ?? undefined });
          c.entries.push({ kind: 'notice', text: `switched to ${next.agent} · ${next.account}` });
          setTimeout(() => send(HANDOFF_PROMPT, next, { auto: false }), 0);
        } catch (err) {
          c.entries.push({ kind: 'error', text: err.message });
        }
      }
      // Warn once per window when this account is on track to hit its limit within the hour.
      const soon = forecast(readUsage(t.agent, t.account, { cfg }));
      const warnKey = soon && `${t.agent}/${t.account}/${soon.label}/${soon.resetsAt}`;
      if (soon && soon.fullAt - Date.now() / 1000 < 3600 && !warned.has(warnKey)) {
        warned.add(warnKey);
        c.entries.push({ kind: 'notice', text: `${t.agent} · ${t.account === 'default' ? 'main' : t.account} is on track to hit its ${soon.label} limit in about ${inMins(soon.fullAt)} (${fmtReset(soon.resetsAt)}). In auto mode Hydra moves new work to another account first.` });
      }
      refreshNote();
      save();
      if (!req && c.steer?.length) {
        const added = c.steer.splice(0);
        const cut = c.steered;
        c.steered = false;
        const { base: b, auto: a, agentPinned: p } = added[0];
        setTimeout(() => send(added.map((m) => m.text).join('\n\n'), b, { auto: a, agentPinned: p, note: cut ? STEER_NOTE : '' }), 0);
      }
      rerender();
    };
    turn.on('exit', end);
    rerender();
  };

  const refreshNote = ({ force = false } = {}) => {
    const c = conv.current;
    const upTo = c.entries.length;
    if (c.noting || (!force && !c.entries.slice(c.noteUpTo).some((e) => e.kind === 'text'))) return Promise.resolve(c.note);
    if (!force && !c.note && transcriptText(c.entries).length < NOTE_FROM) return Promise.resolve(null);
    if (!force && c.note && transcriptText(c.entries.slice(c.noteUpTo)).length < NOTE_EVERY) return Promise.resolve(c.note); // the handoff sends unsummarised messages as they are
    c.noting = true;
    return noteWriter({ note: c.note, entries: c.entries.slice(c.noteUpTo, upTo), cfg }).then((note) => {
      c.noting = false;
      if (note) Object.assign(c, { note, noteUpTo: upTo });
      if (note && conv.current === c) save();
      if (conv.current === c && c.entries.length > upTo && note && !force) refreshNote();
      rerender();
      return note;
    });
  };

  const save = () => {
    if (saveChat(conv.current, { cwd, dir: chatDir })) pushChats(chatDir, { onError: (e) => flash(e) });
  };
  const openChat = (entries = [], session = null, lastTarget = null, saved = null) => {
    conv.current = {
      id: saved?.id || newChatId(),
      entries,
      session,
      last: lastTarget,
      running: null,
      steer: [],
      fresh: false,
      turn: null,
      status: '',
      startedAt: 0,
      toolCount: 0,
      tokens: { input: 0, cached: 0, output: 0 },
      note: saved?.note || '',
      noteUpTo: saved?.noteUpTo || 0,
      checkpoints: Array.isArray(saved?.checkpoints) ? [...saved.checkpoints] : [],
      remotePatch: saved && saved.machine !== os.hostname() && saved.patch ? saved.patch : null,
    };
    setChatOn(true);
    setScroll(0);
    setSelection(null);
    setFocus('prompt');
    if (entries.length) refreshNote();
  };

  const runSlash = (parsed) => {
    const { cmd, arg } = parsed;
    const c = conv.current;
    const prevPrompt = prompt;
    setPrompt('');
    const recentNext = [cmd, ...recentCmds.filter((x) => x !== cmd)];
    setRecentCmds(recentNext);
    try { fs.writeFileSync(recentCmdsFile(), JSON.stringify(recentNext)); } catch {}
    if (cmd === '/exit') return finish(null);
    if (cmd === '/resume') {
      setChatOn(false);
      setFind(arg || '');
      setDeviceFilter('all');
      setDateFilter('all');
      setSel(0);
      setFocus('sessions');
      if (!sessions) {
        setSyncing(true);
        pullChatsAsync(chatDir).then((err) => {
          setSyncing(false);
          setNames(readNames(chatDir));
          setSyncTick((n) => n + 1);
          if (err) flash(err);
        });
      }
      return;
    }
    if (cmd === '/new') {
      openChat();
      return flash('Started a new chat');
    }
    if (cmd === '/effort') {
      if (!arg) return openMenu(3);
      const val = arg.toLowerCase() === 'default' || arg.toLowerCase() === 'reset' ? null : arg.toLowerCase();
      const allowed = cfg.agents[target.agent].efforts;
      if (val && !allowed.includes(val)) return flash(`Effort for ${target.agent}: ${allowed.join(', ')}, or default`);
      choose('effort', val);
      return flash(`Effort set to ${val ?? 'default'}`);
    }
    if (cmd === '/model') {
      if (!arg) return openMenu(2);
      if (arg.toLowerCase() === 'default' || arg.toLowerCase() === 'reset') {
        choose('model', null);
        return flash('Model reset to agent default');
      }
      const exact = cfg.agents[target.agent].models.find((m) => m.toLowerCase() === arg.toLowerCase());
      const fuzzy = exact || cfg.agents[target.agent].models.find((m) => m.toLowerCase().includes(arg.toLowerCase())) || arg;
      choose('model', fuzzy);
      return flash(`Model set to ${fuzzy}`);
    }
    if (cmd === '/default') {
      const a = target.agent;
      const reset = arg.toLowerCase() === 'reset';
      saveDefaults(reset ? { agents: { [a]: { model: null, effort: null } } } : { agent: a, agents: { [a]: { model: target.model, effort: target.effort } } });
      const next = loadConfig();
      setCfg(next);
      if (reset) setOverride((o) => ({ ...o, model: undefined, effort: undefined }));
      return flash(reset ? `${a} defaults reset to ${next.agents[a].model} · ${next.agents[a].effort}` : `Defaults saved: ${a} · ${target.model || 'agent default'} · ${target.effort || 'default effort'}`);
    }
    if (cmd === '/models') {
      flash('Refreshing live models…');
      refreshLiveModels().then((agy) => {
        const nextCfg = loadConfig();
        setCfg(nextCfg);
        flash(`Models loaded: claude (${nextCfg.agents.claude.models.length}), codex (${nextCfg.agents.codex.models.length}), agy (${agy.length || nextCfg.agents.agy.models.length})`);
      });
      return undefined;
    }
    if (cmd === '/agent') {
      if (!arg) return openMenu(0);
      const a = arg.toLowerCase();
      if (!AGENTS.includes(a)) return flash(`Choose agent: ${AGENTS.join(', ')}`);
      choose('agent', a);
      return flash(`Agent set to ${a}`);
    }
    if (cmd === '/account') {
      if (!arg) return openMenu(1);
      const a = arg.toLowerCase() === 'main' ? 'default' : arg;
      const valid = ['auto', ...listAccounts(target.agent, cfg)];
      if (!valid.includes(a)) return flash(`Accounts for ${target.agent}: ${valid.map((x) => (x === 'default' ? 'main' : x)).join(', ')}`);
      choose('account', a);
      return flash(`Account set to ${arg}`);
    }
    if (cmd === '/compact') {
      if (arg && AGENTS.includes(arg.toLowerCase())) setOverride((o) => ({ ...o, agent: arg.toLowerCase() }));
      c.fresh = true;
      c.session = null;
      refreshNote({ force: true }).then((note) => {
        addNotice(note ? 'Compacted conversation into rolling handover note. Next message starts a fresh low-token session.' : 'Marked session fresh. Next message starts a clean session with recent context.');
      });
      return undefined;
    }
    if (cmd === '/copy') {
      const text = extractCopyText(c.entries, arg === 'prompt' ? prevPrompt : '', arg);
      if (!text) {
        if (chatOn) {
          c.entries.push({ kind: 'notice', text: 'nothing to copy yet' });
          rerender();
        }
        return flash('Nothing to copy yet');
      }
      copyToClipboard(text, stdout);
      if (chatOn) {
        c.entries.push({ kind: 'notice', text: `copied ${arg || 'the last reply'} (${text.length} characters)` });
        rerender();
      }
      return flash(`✓ Copied ${arg || 'last reply'} (${text.length} chars) to clipboard`);
    }
    if (cmd === '/tools') {
      setVerboseTools((v) => {
        flash(!v ? 'Expanded all tool calls' : 'Collapsed repetitive tool calls');
        return !v;
      });
      return undefined;
    }
    if (cmd === '/mouse') {
      const force = arg === 'on' ? true : arg === 'off' ? false : undefined;
      return toggleMouse(force);
    }
    if (cmd === '/undo') {
      const lastUser = [...c.entries.keys()].reverse().find((i) => c.entries[i].kind === 'user');
      if (lastUser === undefined) return flash('Nothing to undo');
      c.entries.splice(lastUser);
      c.fresh = true;
      rerender();
      return flash('Removed last turn (next message starts from remaining history)');
    }
    if (cmd === '/note') {
      if (arg.toLowerCase() === 'refresh') {
        flash('Refreshing handover note…');
        return refreshNote({ force: true }).then((n) => addNotice(n ? `Handover note:\n${n}` : 'Not enough conversation yet to summarize.'));
      }
      return addNotice(c.note ? `Handover note:\n${c.note}` : 'No handover note yet. Run `/note refresh` or `/compact` to build one now.');
    }
    if (cmd === '/diff') {
      const g = gitState(cwd);
      return addNotice(g ? `Git state (${cwd}):\n\`\`\`\n${g}\n\`\`\`` : `No git repository or changes in ${cwd}.`);
    }
    if (cmd === '/status') {
      const tok = c.tokens || { input: 0, cached: 0, output: 0 };
      const totalIn = tok.input + tok.cached;
      const cacheHit = totalIn > 0 ? `${Math.round((100 * tok.cached) / totalIn)}%` : 'n/a';
      const usageLines = AGENTS.flatMap((ag) =>
        listAccounts(ag, cfg).map((ac) => {
          const u = readUsage(ag, ac, { cfg });
          const win = u?.windows?.map((w) => `${w.label} ${Math.round(w.usedPct)}%`).join(' ') || 'no usage data';
          return `- **${ag}/${ac === 'default' ? 'main' : ac}**: ${win}`;
        }),
      );
      return addNotice([
        `### Session status`,
        `- **Target**: \`${target.agent}\` · account \`${target.account === 'default' ? 'main' : target.account}\` · model \`${target.model || 'default'}\` · effort \`${target.effort || 'default'}\``,
        `- **Context**: ${c.ctxPct != null ? `${c.ctxPct}%` : '0%'} · **Tokens**: ${(totalIn + tok.output).toLocaleString()} (cache hit: ${cacheHit})`,
        ...usageLines,
      ].join('\n'));
    }
    if (cmd === '/stop') {
      const c = conv.current;
      if (!c.turn) return flash('Nothing is running.');
      // Messages not sent yet go back to the prompt box, so nothing is lost.
      const added = (c.steer || []).splice(0).map((m) => m.text);
      if (added.length) setInput((v) => { const t = [...added, v.text].filter(Boolean).join('\n'); return { text: t, pos: t.length }; });
      c.turn.stop();
      c.entries.push({ kind: 'notice', text: 'stopped. Send a message to carry on from here.' });
      return rerender();
    }
    if (cmd === '/rewind') {
      const cps = c.checkpoints || [];
      if (!cps.length) return flash('No checkpoints in this chat yet.');
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) {
        const rows = cps.map((cp) => `- **#${cp.turn}** ${cp.tree ? `\`${cp.tree.slice(0, 7)}\` (code + chat)` : '(chat only)'} · "${cp.prompt}"`);
        return addNotice(`### Checkpoints\n${rows.join('\n')}\n\nRun \`/rewind <n>\` (code + chat), \`/rewind <n> chat\`, or \`/rewind <n> code\`.`);
      }
      const mode = parts[1]?.toLowerCase() || 'both';
      const idx = parts[0].toLowerCase() === 'last' ? cps.length - 1 : Number(parts[0]) - 1;
      const cp = Number.isInteger(idx) ? cps[idx] : null;
      if (!cp) return flash(`Checkpoint #${parts[0]} not found (1..${cps.length}).`);
      let codeMsg = '';
      if (mode !== 'chat') {
        if (!cp.tree) {
          if (mode === 'code') return flash(`Checkpoint #${cp.turn} has no git snapshot.`);
        } else {
          const res = restoreCheckpoint(cwd, cp.tree);
          if (!res.ok) return flash(`Rewind failed: ${res.error}`);
          codeMsg = ` · files restored to ${cp.tree.slice(0, 7)}${res.removed ? ` (${res.removed} new file${res.removed === 1 ? '' : 's'} removed)` : ''}${res.backupTree ? ` · backup ${res.backupTree.slice(0, 7)}` : ''}`;
        }
      }
      if (mode !== 'code') {
        c.entries.splice(cp.entryIndex);
        c.checkpoints = cps.slice(0, idx);
        c.session = null;
        c.fresh = true;
        c.note = '';
        c.noteUpTo = 0;
        setPrompt(cp.prompt);
      }
      save();
      addNotice(`Rewound to checkpoint #${cp.turn} (${mode})${codeMsg}.`);
      return flash(`Rewound to #${cp.turn}`);
    }
    if (cmd === '/fork') {
      const parts = arg.trim().split(/\s+/).filter(Boolean);
      const ag = parts.find((p) => AGENTS.includes(p.toLowerCase()))?.toLowerCase();
      const numTok = parts.find((p) => /^\d+$/.test(p));
      let entries = [...c.entries];
      let cps = [...(c.checkpoints || [])];
      let note = c.note;
      let noteUpTo = c.noteUpTo;
      let codeNote = '';
      if (numTok) {
        const idx = Number(numTok) - 1;
        const cp = cps[idx];
        if (!cp) return flash(`Checkpoint #${numTok} not found (1..${cps.length}).`);
        entries = c.entries.slice(0, cp.entryIndex);
        cps = cps.slice(0, idx);
        note = '';
        noteUpTo = 0;
        if (cp.tree) {
          const res = restoreCheckpoint(cwd, cp.tree);
          if (!res.ok) return flash(`Fork rewind failed: ${res.error}`);
          codeNote = ` (repo restored to ${cp.tree.slice(0, 7)})`;
        }
      }
      if (ag) setOverride((o) => ({ ...o, agent: ag, model: undefined, effort: undefined }));
      openChat(entries, null, null, { id: newChatId(), note, noteUpTo, checkpoints: cps });
      conv.current.fresh = true;
      save();
      addNotice(`Forked into a new chat${ag ? ` on ${ag}` : ''}${numTok ? ` from checkpoint #${numTok}` : ''}${codeNote}. Original chat is untouched.`);
      return flash(`Forked chat${ag ? ` -> ${ag}` : ''}`);
    }
    if (cmd === '/apply') {
      if (!c.remotePatch) return flash('No remote uncommitted patch on this chat.');
      const res = applyPatch(cwd, c.remotePatch);
      if (!res.ok) return flash(res.error);
      c.remotePatch = null;
      const bits = [res.appliedDiff && 'tracked diff applied', res.written.length && `${res.written.length} untracked file(s) written`, res.skipped.length && `${res.skipped.length} existing file(s) skipped`].filter(Boolean);
      addNotice(`Applied remote patch: ${bits.join(' · ')}.`);
      return flash('Applied remote uncommitted changes');
    }
    if (cmd === '/usage') return addNotice(usageReport(cfg));
    if (cmd === '/doctor') return addNotice(`### Hydra doctor\n\`\`\`\n${doctorReport({ cfg })}\n\`\`\``);
    if (cmd === '/help') {
      return addNotice([
        `### Commands & shortcuts`,
        ...SLASH_COMMANDS.map((s) => `- \`${s.cmd}${s.args ? ` ${s.args}` : ''}\` — ${s.desc}`),
        `- **Keys**: \`Enter\` send · \`Shift+Enter\` / \`Alt+Enter\` newline · \`Tab\` autocomplete / pickers · \`Wheel\` / \`PgUp\`/\`PgDn\` scroll · \`Drag\` or \`Ctrl+Y\` copy · \`Ctrl+Z\` undo typing · \`Ctrl+T\` expand tools · \`Alt+M\` raw select · \`Ctrl+C\` twice quits`,
      ].join('\n'));
    }
    return undefined;
  };

  // Layout metrics
  const optsForChip = focus === 'menu' ? filteredOptions(CHIPS[chip]) : [];
  const menuScroll = Math.max(0, Math.min(menuIdx - MENU_MAX + 1, optsForChip.length - MENU_MAX));
  const shownOpts = optsForChip.slice(menuScroll, menuScroll + MENU_MAX);
  const menuHasMore = optsForChip.length > MENU_MAX;
  const menuHeaderRows = 2 + (menuFilter ? 1 : 0) + (menuScroll > 0 ? 1 : 0);
  const menuBoxRows = focus === 'menu' ? shownOpts.length + menuHeaderRows + (menuScroll + MENU_MAX < optsForChip.length ? 1 : 0) + 1 : 0;
  const menuFirstItemY = 3 + menuHeaderRows;

  const promptInnerW = Math.max(12, panelW - 7); // one column kept for the prompt scrollbar
  const wrappedPrompt = wrapPrompt(prompt, cursor, promptInnerW);
  const promptScroll = Math.max(0, Math.min(wrappedPrompt.row - MAX_PROMPT_ROWS + 1, wrappedPrompt.lines.length - MAX_PROMPT_ROWS));
  const visiblePromptLines = wrappedPrompt.lines.slice(promptScroll, promptScroll + MAX_PROMPT_ROWS);

  // Esc hides the suggestion list until the prompt text changes.
  const suggestOn = focus === 'prompt' && prompt !== dismissed;
  const slashSuggestions = suggestOn ? matchSlashSuggestions(prompt, recentCmds, argChoices) : [];
  const slashSel = slashPick.prompt === prompt ? Math.min(slashPick.i, slashSuggestions.length - 1) : 0;
  useEffect(() => setSlashPick({ prompt: null, i: 0 }), [prompt]); // a new prompt starts at the most likely command
  useEffect(() => { if (dismissed !== null && prompt !== dismissed) setDismissed(null); }, [prompt, dismissed]);
  const fileSuggestions = suggestOn && !slashSuggestions.length ? completeAtFile(prompt, cursor, cwd) : [];
  const suggestRows = slashSuggestions.length ? Math.min(SLASH_ROWS, slashSuggestions.length) + 1 : fileSuggestions.length ? Math.min(4, fileSuggestions.length) + 1 : 0;

  // Header 3 rows, prompt box (2 border + lines) + 1 marginTop = 3 + lines, next line 1, footer 1, plus 1 spare = rows - 9 - lines.
  const chatHeight = Math.max(3, rows - 9 - visiblePromptLines.length - menuBoxRows - suggestRows);
  const introArt = chatOn && panelW >= SMALL_W && chatHeight >= EMBLEM_SMALL.none.length + 2 ? EMBLEM_SMALL[target.agent] || EMBLEM_SMALL.none : null;
  const padCenter = (w) => ' '.repeat(Math.max(0, (panelW - 2 - w) >> 1));
  const introLines = useMemo(
    () => (introArt ? [...introArt.map((text) => ({ text: padCenter(introArt[0].length) + text, color: THEME[target.agent] })), { text: padCenter(13) + 'H  Y  D  R  A', color: THEME[target.agent], bold: true }] : []),
    [Boolean(introArt), target.agent, panelW],
  );

  const bodyChatLines = useMemo(
    () => (chatOn ? chatLines(conv.current.entries, panelW - 2, { verboseTools }) : []),
    [chatOn, conv.current.entries.length, conv.current.turn, conv.current.entries[conv.current.entries.length - 1]?.text, verboseTools, panelW],
  );

  const runAgent = conv.current.running?.agent || conv.current.last?.agent || target.agent;
  const spin = busy ? spinnerFrame(runAgent, spinTick) : null;
  const elapsedSec = busy ? Math.round((Date.now() - (conv.current.startedAt || Date.now())) / 1000) : 0;
  const liveRow = busy && spin
    ? {
        text: `${spin.glyph} ${runAgent} is working · ${elapsedSec}s${conv.current.status ? ` · ${conv.current.status}` : ''}${conv.current.toolCount ? ` · ${conv.current.toolCount} tools` : ''} · /stop stops it`,
        runs: [
          { text: `${spin.glyph} `, color: spin.color, bold: true },
          { text: `${runAgent} is working · ${elapsedSec}s`, color: spin.color, bold: true },
          ...(conv.current.status ? [{ text: ` · ${conv.current.status}`, color: '#e2e8f0' }] : []),
          ...(conv.current.toolCount ? [{ text: ` · ${conv.current.toolCount} tools`, dim: true }] : []),
          { text: ' · /stop stops it', dim: true },
        ],
      }
    : null;

  const fullChatLines = chatOn
    ? [
        ...introLines,
        ...bodyChatLines,
        ...(!conv.current.entries.length ? [{ text: '' }, { text: 'New chat. Messages go to the agent in the top right. A route can pick it for the first message.', dim: true }] : []),
        ...(liveRow ? [liveRow, ...todoLines(conv.current.todos)] : []),
      ]
    : [];

  const maxScroll = Math.max(0, fullChatLines.length - chatHeight);
  const effScroll = Math.min(scroll, maxScroll);
  const scrollNow = useRef(0);
  scrollNow.current = effScroll;
  // Dragging a highlight past the chat's top or bottom edge keeps scrolling while the button is held, like Word (#44).
  const edgeTimer = useRef(null);
  const stopEdgeScroll = () => { clearInterval(edgeTimer.current); edgeTimer.current = null; };
  useEffect(() => stopEdgeScroll, []);
  const edgeDir = () => {
    const d = dragRef.current;
    const sb = screenMapRef.current.scrollbar;
    if (d?.area !== 'chat' || !d.moved || !sb) return 0;
    return d.screenY < sb.topY ? 1 : d.screenY >= sb.topY + sb.height ? -1 : 0;
  };
  const startEdgeScroll = () => {
    if (edgeTimer.current || !edgeDir()) return;
    edgeTimer.current = setInterval(() => {
      const dir = edgeDir();
      const max = screenMapRef.current.scrollbar?.maxScroll ?? 0;
      const next = Math.max(0, Math.min(max, scrollNow.current + dir));
      if (!dir || next === scrollNow.current) return stopEdgeScroll();
      scrollNow.current = next;
      setScroll(next);
      const d = dragRef.current;
      d.endY = d.screenY - next;
      setSelection({ x1: d.startX, y1: d.startY, x2: d.endX, y2: d.endY, area: 'chat', text: '' });
    }, 50);
  };
  const scrollBy =(delta) => setScroll((v) => Math.max(0, Math.min(maxScroll, Math.min(v, maxScroll) + delta)));

  const toPromptChunk = (rawText) => {
    if (!isLargePaste(rawText)) return rawText;
    const token = pasteToken(rawText, ++pasteSeq.current);
    pastesRef.current.set(token, rawText);
    return token;
  };

  const promptSelectionRange = (promptRows, norm) => {
    const entries = [...promptRows.entries()].sort((a, b) => a[0] - b[0]);
    if (!entries.length) return null;
    const r1 = promptRows.get(norm.y1) || (norm.y1 < entries[0][0] ? entries[0][1] : entries[entries.length - 1][1]);
    const r2 = promptRows.get(norm.y2) || (norm.y2 > entries[entries.length - 1][0] ? entries[entries.length - 1][1] : entries[0][1]);
    const a = r1.line.start + (norm.y1 < entries[0][0] ? 0 : Math.max(0, Math.min(r1.line.text.length, norm.x1 - r1.x)));
    const b = r2.line.start + (norm.y2 > entries[entries.length - 1][0] ? r2.line.text.length : Math.max(0, Math.min(r2.line.text.length, norm.x2 - r2.x + 1)));
    return b > a ? [a, b] : null;
  };

  useInput(() => {
    let input = rawKey.current;
    // Buffer multi-chunk bracketed pastes until the closing ESC [ 201 ~ arrives.
    if (pasteBufRef.current !== null || (input.startsWith('\x1b[200~') && !input.includes('\x1b[201~'))) {
      const combined = (pasteBufRef.current ?? '') + input;
      const endIdx = combined.indexOf('\x1b[201~');
      if (endIdx < 0) {
        pasteBufRef.current = combined;
        return;
      }
      input = combined.slice(0, endIdx + 6);
      pasteBufRef.current = null;
    }
    // Any input other than a second Ctrl+C cancels "press Ctrl+C again to quit".
    const armedAt = quitArmed.current;
    quitArmed.current = 0;
    if (armedAt) setToast('');
    const mouseEvents = parseMouse(input);
    if (mouseEvents.length) {
      // Chat selections use content rows (screen row minus scroll) so a highlight moves with the text when it scrolls.
      const toRow = (area, y, s = scrollNow.current) => (area === 'chat' ? y - s : y);
      const dragTo = (d) => setSelection({ x1: d.startX, y1: d.startY, x2: d.endX, y2: toRow(d.area, d.screenY), area: d.area, text: '' });
      const jumpScrollbar = (sb, y) => {
        const frac = Math.max(0, Math.min(1, (y - sb.topY) / Math.max(1, sb.height - 1)));
        const next = Math.round((1 - frac) * sb.maxScroll);
        scrollNow.current = next;
        setScroll(next);
      };
      for (const m of mouseEvents) {
        if (m.button >= 64 && m.button < 128) { // wheel, also while a button is held
          const up = (m.button & 1) === 0;
          const pRows = screenMapRef.current.promptRows;
          if (focus === 'menu' && optsForChip.length) {
            setMenuIdx((i) => (up ? Math.max(0, i - 1) : Math.min(optsForChip.length - 1, i + 1)));
          } else if (pRows.has(m.y) && wrappedPrompt.lines.length > MAX_PROMPT_ROWS) {
            // Wheel over a long prompt scrolls the prompt box by moving the cursor a line.
            setInput(({ text, pos }) => ({ text, pos: moveCursorVertical(text, pos, promptInnerW, up ? -1 : 1) ?? pos }));
          } else if (chatOn) {
            // Ref, not state: several wheel events can arrive before the next render.
            const next = Math.max(0, Math.min(maxScroll, scrollNow.current + (up ? 3 : -3)));
            scrollNow.current = next;
            setScroll(next);
            const d = dragRef.current;
            if (d?.area === 'chat') {
              d.endY = toRow('chat', d.screenY, next);
              setSelection({ x1: d.startX, y1: d.startY, x2: d.endX, y2: d.endY, area: 'chat', text: '' });
            }
          } else if (recent.length) {
            setFocus('sessions');
            setSel((i) => (up ? Math.max(0, i - 1) : Math.min(recent.length - 1, i + 1)));
          }
          continue;
        }

        if (m.button === 32 && dragRef.current) {
          const d = dragRef.current;
          if (d.area === 'scrollbar') {
            jumpScrollbar(d, m.y);
            continue;
          }
          d.endX = m.x;
          d.screenY = m.y;
          d.endY = toRow(d.area, m.y);
          // Terminals send motion during a plain click, often on the same cell. Only a real move starts a highlight.
          d.moved ||= d.endY !== d.startY || Math.abs(d.endX - d.startX) >= 2;
          if (d.moved) dragTo(d);
          startEdgeScroll();
          continue;
        }

        if (m.button === 0 && !m.press && dragRef.current) {
          const d = dragRef.current;
          dragRef.current = null;
          if (d.area === 'scrollbar') continue;
          if (d.moved && (d.startX !== d.endX || d.startY !== d.endY)) {
            const norm = normSelection({ x1: d.startX, y1: d.startY, x2: d.endX, y2: d.endY });
            const copied = selectionText(d.area === 'chat' ? screenMapRef.current.rows : screenMapRef.current.promptCopy, norm);
            if (copied) {
              copyToClipboard(copied, stdout);
              const range = d.area === 'prompt' ? promptSelectionRange(screenMapRef.current.promptRows, norm) : null;
              setSelection({ ...norm, area: d.area, text: copied, range });
              flash(`✓ Copied ${copied.length} chars (Ctrl+C copies again · Esc clears)`);
            } else setSelection(null);
          } else setSelection(null);
          continue;
        }

        // Ctrl+Click or Alt+Click on a chat link opens local files with the OS default app (Word, PDF viewer, etc.).
        if (m.press && (m.button & 3) === 0 && (m.button & 24)) {
          const row = screenMapRef.current.rows.get(toRow('chat', m.y));
          const href = row && linkAtColumn(row, m.x - row.x);
          if (href && openLink(href, cwd)) {
            flash(`Opening ${path.basename(href.replace(/#.*$/, '')) || href}`);
            continue;
          }
        }

        if (!m.press || m.button !== 0) continue;

        const sb = screenMapRef.current.scrollbar;
        if (sb && m.x >= sb.x - 1 && m.x <= sb.x + 1 && m.y >= sb.topY && m.y < sb.topY + sb.height) {
          setSelection(null);
          jumpScrollbar(sb, m.y);
          dragRef.current = { area: 'scrollbar', ...sb };
          continue;
        }

        const hitChip = m.y === 1 ? spans.findIndex(([a, b]) => m.x >= a && m.x <= b) : -1;
        if (hitChip >= 0) {
          setSelection(null);
          if (focus === 'menu' && chip === hitChip) {
            setMenuFilter('');
            setFocus('prompt');
          } else openMenu(hitChip);
          continue;
        }

        if (focus === 'menu') {
          const itemIdx = m.y - menuFirstItemY;
          if (itemIdx >= 0 && itemIdx < shownOpts.length && m.x >= panelX) {
            choose(CHIPS[chip], shownOpts[itemIdx]);
          } else {
            setMenuFilter('');
            setFocus('prompt');
          }
          continue;
        }

        const pRow = screenMapRef.current.promptRows.get(m.y);
        if (pRow) {
          setFocus('prompt');
          const col = Math.max(0, Math.min(pRow.line.text.length, m.x - pRow.x));
          setInput(({ text }) => ({ text, pos: Math.min(text.length, pRow.line.start + col) }));
        } else {
          setFocus('prompt');
        }
        setSelection(null);
        const area = pRow ? 'prompt' : 'chat';
        dragRef.current = { area, startX: m.x, startY: toRow(area, m.y), endX: m.x, endY: toRow(area, m.y), screenY: m.y, moved: false };
      }
      return;
    }

    const ev = decodeRaw(input);
    if (ev.kind === 'noop') return;

    if (ev.kind === 'ctrl' && ev.ch === 'c') {
      if (selection?.text) {
        copyToClipboard(selection.text, stdout);
        setSelection(null);
        return flash('✓ Copied selection to clipboard');
      }
      if (Date.now() - armedAt < 3000) return finish(null);
      quitArmed.current = Date.now();
      return flash('Press Ctrl+C again to quit');
    }
    if (ev.kind === 'ctrl' && ev.ch === 'z') {
      if (!undo()) flash('Nothing to undo');
      return;
    }
    if (ev.kind === 'alt' && ev.ch === 'm') return toggleMouse();
    if (ev.kind === 'ctrl' && ev.ch === 'y') {
      const text = extractCopyText(conv.current.entries, prompt, '');
      if (text) {
        copyToClipboard(text, stdout);
        flash(`✓ Copied ${text.length} chars to clipboard`);
      } else flash('Nothing to copy yet');
      return;
    }
    if (ev.kind === 'ctrl' && ev.ch === 't') {
      setVerboseTools((v) => {
        flash(!v ? 'Expanded all tool calls' : 'Collapsed repetitive tool calls');
        return !v;
      });
      return;
    }

    if (selection && ev.kind === 'escape') return setSelection(null);
    if (selection?.area === 'prompt' && selection.range && focus === 'prompt') {
      const [a, b] = selection.range;
      if (ev.kind === 'backspace' || ev.kind === 'delete' || ev.kind === 'deleteWordBack') {
        setSelection(null);
        return setInput(({ text }) => ({ text: text.slice(0, a) + text.slice(b), pos: a }));
      }
      if (ev.kind === 'text') {
        const ins = toPromptChunk(ev.text);
        setSelection(null);
        return setInput(({ text }) => ({ text: text.slice(0, a) + ins + text.slice(b), pos: a + ins.length }));
      }
    }
    if (selection) setSelection(null);

    if (focus === 'menu') {
      const opts = filteredOptions(CHIPS[chip]);
      if (ev.kind === 'escape') {
        setMenuFilter('');
        setFocus('prompt');
      } else if (ev.kind === 'tab') {
        const next = (chip + (ev.shift ? 3 : 1)) % 4;
        openMenu(next);
      } else if (ev.kind === 'left') openMenu((chip + 3) % 4);
      else if (ev.kind === 'right') openMenu((chip + 1) % 4);
      else if (ev.kind === 'up') setMenuIdx((i) => (i + opts.length - 1) % opts.length);
      else if (ev.kind === 'down') setMenuIdx((i) => (i + 1) % opts.length);
      else if (ev.kind === 'pageUp') setMenuIdx((i) => Math.max(0, i - MENU_MAX));
      else if (ev.kind === 'pageDown') setMenuIdx((i) => Math.min(opts.length - 1, i + MENU_MAX));
      else if (ev.kind === 'backspace') {
        setMenuFilter((f) => f.slice(0, -1));
        setMenuIdx(0);
      } else if (ev.kind === 'return' && opts.length) choose(CHIPS[chip], opts[Math.min(menuIdx, opts.length - 1)]);
      else if (ev.kind === 'text' && /^[a-zA-Z0-9._[\]-]+$/.test(ev.text)) {
        setMenuFilter((f) => f + ev.text);
        setMenuIdx(0);
      }
      return;
    }

    // Typing printable text while chips or sessions have focus returns to the prompt so keys are never lost.
    const typeIntoPrompt = () => {
      if (ev.kind === 'text') {
        setFocus('prompt');
        setInput(({ text, pos }) => ({ text: text.slice(0, pos) + ev.text + text.slice(pos), pos: pos + ev.text.length }));
      }
    };

    if (focus === 'chips') {
      if (ev.kind === 'escape') setFocus('prompt');
      else if (ev.kind === 'tab') {
        const next = chip + (ev.shift ? -1 : 1);
        if (next < 0 || next >= 4) setFocus('prompt');
        else setChip(next);
      } else if (ev.kind === 'left') setChip((c) => (c + 3) % 4);
      else if (ev.kind === 'right') setChip((c) => (c + 1) % 4);
      else if (ev.kind === 'return' || ev.kind === 'down') openMenu(chip);
      else typeIntoPrompt();
      return;
    }

    if (focus === 'sessions') {
      const safeIdx = recent.length ? Math.min(sel, recent.length - 1) : 0;
      const s = recent[safeIdx];
      const DATE_BUCKETS = ['all', 'today', 'yesterday', 'week', 'month'];
      if (ev.kind === 'escape') {
        setFind(null);
        setDeviceFilter('all');
        setDateFilter('all');
        setFocus('prompt');
      } else if (ev.kind === 'up' && safeIdx === 0 && !searching) {
        setFocus('prompt');
      } else if (ev.kind === 'up') setSel((i) => Math.max(0, i - 1));
      else if (ev.kind === 'down') setSel((i) => Math.min(Math.max(0, recent.length - 1), i + 1));
      else if (ev.kind === 'pageUp') setSel((i) => Math.max(0, i - 8));
      else if (ev.kind === 'pageDown') setSel((i) => Math.min(Math.max(0, recent.length - 1), i + 8));
      else if (ev.kind === 'tab') {
        setDeviceFilter((d) => knownDevices[(knownDevices.indexOf(d) + 1) % knownDevices.length]);
        setSel(0);
      } else if (ev.kind === 'ctrl' && ev.ch === 'd') {
        setDateFilter((d) => DATE_BUCKETS[(DATE_BUCKETS.indexOf(d) + 1) % DATE_BUCKETS.length]);
        setSel(0);
      } else if (ev.kind === 'return' && s?.chat) {
        const here = s.chat.machine === os.hostname() && s.chat.last;
        if (here) setOverride({ agent: s.chat.last.agent, account: s.chat.last.account });
        const notes = resumeNotes(s.chat, cwd).map((text) => ({ kind: 'notice', text }));
        openChat([...s.chat.entries, ...notes], here ? s.chat.session : null, here ? s.chat.last : null, s.chat);
      } else if (ev.kind === 'return' && s) {
        const account = s.account || 'default';
        setOverride({ agent: s.provider, account });
        openChat(fromSession(s), s.id, { agent: s.provider, account });
      } else if ((ev.kind === 'ctrl' && ev.ch === 'h' || (!searching && ev.kind === 'text' && ev.text === 'h')) && s) {
        openChat(fromSession(s));
      } else if (searching && ev.kind === 'backspace') {
        setFind((f) => (f || '').slice(0, -1));
        setSel(0);
      } else if (searching && ev.kind === 'ctrl' && ev.ch === 'u') {
        setFind('');
        setSel(0);
      } else if (searching && ev.kind === 'text') {
        setFind((f) => (f || '') + ev.text);
        setSel(0);
      } else if (!searching) {
        typeIntoPrompt();
      }
      return;
    }

    // Prompt focus
    const c = conv.current;
    if (ev.kind === 'escape' && (slashSuggestions.length || fileSuggestions.length)) {
      if (slashSuggestions.length && (prompt.trim() === '/' || prompt.trim() === '\\')) return setPrompt('');
      return setDismissed(prompt);
    }
    if ((ev.kind === 'up' || ev.kind === 'down') && slashSuggestions.length) {
      const n = slashSuggestions.length;
      return setSlashPick({ prompt, i: (slashSel + (ev.kind === 'up' ? n - 1 : 1)) % n });
    }
    if (chatOn) {
      if (ev.kind === 'escape') {
        // Esc never stops a running agent (/stop does). When idle it returns to the home screen.
        if (c.turn) flash('The agent is still working. Type /stop to stop it.');
        else setChatOn(false);
        return;
      }
      if (ev.kind === 'pageUp') return scrollBy(Math.max(4, chatHeight - 2));
      if (ev.kind === 'pageDown') return scrollBy(-Math.max(4, chatHeight - 2));
      if (ev.kind === 'scrollUp') return scrollBy(3);
      if (ev.kind === 'scrollDown') return scrollBy(-3);
      if (ev.kind === 'docHome') return wrappedPrompt.lines.length > 1 ? setInput(({ text }) => ({ text, pos: 0 })) : setScroll(maxScroll);
      if (ev.kind === 'docEnd') return wrappedPrompt.lines.length > 1 ? setInput(({ text }) => ({ text, pos: text.length })) : setScroll(0);
    } else if (ev.kind === 'escape') {
      return finish(null);
    }

    if (ev.kind === 'tab') {
      if (!ev.shift && slashSuggestions.length && prompt.trim() !== slashSuggestions[slashSel].cmd) {
        const completed = `${slashSuggestions[slashSel].cmd}${slashSuggestions[slashSel].args ? ' ' : ''}`;
        return setPrompt(completed);
      }
      if (!ev.shift && fileSuggestions.length) {
        const topHit = fileSuggestions[0];
        const nextText = prompt.slice(0, topHit.tokenStart) + topHit.value + (topHit.isDir ? '' : ' ') + prompt.slice(cursor);
        const nextPos = topHit.tokenStart + topHit.value.length + (topHit.isDir ? 0 : 1);
        return setInput({ text: nextText, pos: nextPos });
      }
      setChip(ev.shift ? 3 : 0);
      return setFocus('chips');
    }

    if (ev.kind === 'ctrl' && ev.ch === 'r') {
      setOverride({});
      return flash('Pickers reset to automatic');
    }
    if (ev.kind === 'ctrl' && ev.ch === 'u') return setPrompt('');
    if (ev.kind === 'ctrl' && ev.ch === 'k') return setInput(({ text, pos }) => ({ text: text.slice(0, pos) + text.slice(lineEnd(text, pos)), pos }));
    if (ev.kind === 'ctrl' && ev.ch === 'w') return setInput(({ text, pos }) => { const b = wordBoundaryLeft(text, pos); return { text: text.slice(0, b) + text.slice(pos), pos: b }; });
    if (ev.kind === 'ctrl' && ev.ch === 'a') return setInput(({ text, pos }) => ({ text, pos: lineHome(text, pos) }));
    if (ev.kind === 'ctrl' && ev.ch === 'e') return setInput(({ text, pos }) => ({ text, pos: lineEnd(text, pos) }));
    if (ev.kind === 'home') return setInput(({ text, pos }) => ({ text, pos: lineHome(text, pos) }));
    if (ev.kind === 'end') {
      if (chatOn && effScroll > 0 && !prompt) return setScroll(0);
      return setInput(({ text, pos }) => ({ text, pos: lineEnd(text, pos) }));
    }
    if (ev.kind === 'left') return setInput(({ text, pos }) => ({ text, pos: Math.max(0, pos - 1) }));
    if (ev.kind === 'right') return setInput(({ text, pos }) => ({ text, pos: Math.min(text.length, pos + 1) }));
    if (ev.kind === 'wordLeft') return setInput(({ text, pos }) => ({ text, pos: wordBoundaryLeft(text, pos) }));
    if (ev.kind === 'wordRight') return setInput(({ text, pos }) => ({ text, pos: wordBoundaryRight(text, pos) }));

    if (ev.kind === 'up') {
      const moved = moveCursorVertical(prompt, cursor, promptInnerW, -1);
      if (moved !== null) return setInput(({ text }) => ({ text, pos: moved }));
      if (chatOn && !prompt) return scrollBy(3); // terminals sending wheel as Up/Down scroll when prompt is empty
      const sentUsers = c.entries.filter((e) => e.kind === 'user').map((e) => e.text);
      if (chatOn && sentUsers.length) {
        if (histRef.current.idx < 0) histRef.current.draft = prompt;
        const nextIdx = Math.min(sentUsers.length - 1, histRef.current.idx + 1);
        histRef.current.idx = nextIdx;
        return setPrompt(sentUsers[sentUsers.length - 1 - nextIdx]);
      }
      return;
    }

    if (ev.kind === 'down') {
      const moved = moveCursorVertical(prompt, cursor, promptInnerW, 1);
      if (moved !== null) return setInput(({ text }) => ({ text, pos: moved }));
      if (chatOn && histRef.current.idx >= 0) {
        const sentUsers = c.entries.filter((e) => e.kind === 'user').map((e) => e.text);
        const nextIdx = histRef.current.idx - 1;
        histRef.current.idx = nextIdx;
        return setPrompt(nextIdx < 0 ? histRef.current.draft : sentUsers[sentUsers.length - 1 - nextIdx]);
      }
      if (chatOn && !prompt) return scrollBy(-3);
      if (!chatOn && recent.length) return setFocus('sessions');
      return;
    }

    if (chatOn && ev.kind === 'ctrl' && ev.ch === 'o') {
      c.entries.push({ kind: 'notice', text: c.note ? `Handover note:\n${c.note}` : 'No handover note yet. Run `/note refresh` or `/compact` to generate one.' });
      setScroll(0);
      return rerender();
    }

    if (ev.kind === 'newline') {
      return setInput(({ text, pos }) => ({ text: text.slice(0, pos) + '\n' + text.slice(pos), pos: pos + 1 }));
    }

    if (ev.kind === 'return') {
      // With the / list open, Enter runs the highlighted command: the last one used for a bare "/",
      // otherwise the most likely match. A prompt that starts with "/" is never sent as chat.
      const parsed = slashSuggestions.length ? parseSlashCommand(slashSuggestions[slashSel].cmd) : parseSlashCommand(prompt);
      if (!parsed && prompt[cursor - 1] === '\\') {
        return setInput(({ text, pos }) => ({ text: `${text.slice(0, pos - 1)}\n${text.slice(pos)}`, pos }));
      }
      if (parsed && (!c.turn || ['/stop', '/copy', '/status', '/usage', '/tools', '/diff', '/note'].includes(parsed.cmd))) return runSlash(parsed);
      if (parsed) return flash(`${parsed.cmd} waits until the agent finishes. Type /stop to stop it.`);
      if (prompt.startsWith('/')) return flash(`Unknown command ${prompt.split(/\s/)[0]}. Start with a space to send it as chat.`);
      if (!chatOn) openChat();
      if (prompt.trim()) {
        const rawTrimmed = prompt.trim();
        const expanded = expandPastes(rawTrimmed, pastesRef.current);
        pastesRef.current.clear();
        send(expanded, target, { display: expanded !== rawTrimmed ? rawTrimmed : null });
      }
      return;
    }

    if (ev.kind === 'deleteWordBack') {
      return setInput(({ text, pos }) => { const b = wordBoundaryLeft(text, pos); return { text: text.slice(0, b) + text.slice(pos), pos: b }; });
    }
    if (ev.kind === 'backspace') {
      return setInput(({ text, pos }) => {
        if (pos <= 0) return { text, pos };
        for (const tok of pastesRef.current.keys()) {
          if (pos >= tok.length && text.slice(pos - tok.length, pos) === tok) {
            return { text: text.slice(0, pos - tok.length) + text.slice(pos), pos: pos - tok.length };
          }
        }
        return { text: text.slice(0, pos - 1) + text.slice(pos), pos: pos - 1 };
      });
    }
    if (ev.kind === 'delete') return setInput(({ text, pos }) => (pos < text.length ? { text: text.slice(0, pos) + text.slice(pos + 1), pos } : { text, pos }));
    if (ev.kind === 'chunk') {
      return setInput(({ text, pos }) => {
        const next = editPrompt({ text, cur: pos }, ev.raw, {});
        return next ? { text: next.text, pos: next.cur } : { text, pos };
      });
    }
    if (ev.kind === 'text') {
      const ins = toPromptChunk(ev.text);
      setInput(({ text, pos }) => ({ text: text.slice(0, pos) + ins + text.slice(pos), pos: pos + ins.length }));
    }
  });

  const chipBar = h(Box, null, labels.map((l, i) => {
    const field = CHIPS[i];
    const manual = override[field] !== undefined;
    const active = (focus === 'chips' || focus === 'menu') && chip === i;
    return h(Box, { key: field, marginLeft: i ? 1 : 0 },
      h(Text, { inverse: active, bold: manual, color: field === 'agent' ? AGENT_COLOR[target.agent] : undefined }, ` ${l} `));
  }));

  const menuField = CHIPS[chip];
  const curFieldVal = menuField === 'account' && override.account === undefined && cfg.defaults.account === 'auto' ? 'auto' : target[menuField];
  const menu = focus === 'menu' && h(Box, { flexDirection: 'column', alignSelf: 'flex-end', borderStyle: 'round', borderColor: AGENT_COLOR[target.agent] || 'gray', paddingX: 1, width: Math.min(panelW, 56) },
    h(Box, { justifyContent: 'space-between' },
      h(Text, { dimColor: true }, CHIP_HELP[menuField]),
      menuHasMore && h(Text, { dimColor: true }, ` ${menuIdx + 1}/${optsForChip.length}`)),
    menuFilter ? h(Text, { color: 'cyan' }, `Filter: ${menuFilter}▌`) : null,
    menuScroll > 0 ? h(Text, { dimColor: true }, `  ↑ ${menuScroll} above`) : null,
    shownOpts.map((o, j) => {
      const idx = menuScroll + j;
      const selected = idx === menuIdx;
      const active = o === curFieldVal;
      const name = show(menuField, o);
      const hint = optionHint(menuField, o);
      return h(Box, { key: String(o ?? 'default'), justifyContent: 'space-between' },
        h(Text, { inverse: selected, bold: active }, ` ${active ? '● ' : '  '}${name} `),
        hint ? h(Text, { dimColor: true, wrap: 'truncate' }, ` ${hint.slice(0, 32)}`) : null);
    }),
    menuScroll + MENU_MAX < optsForChip.length ? h(Text, { dimColor: true }, `  ↓ ${optsForChip.length - menuScroll - MENU_MAX} more (wheel / ↓)`) : null);

  const nextLine = () => {
    const c = conv.current;
    const t = nextTarget(target, { last: c.last, auto: autoAccount(target), agentPinned: override.agent !== undefined, full: full.current, cfg });
    const modelChanged = c.last && c.last.agent === t.agent && (c.last.model || null) !== (t.model || null);
    const how = c.session && c.last && !c.fresh && c.last.agent === t.agent && !modelChanged
      ? (c.last.account === t.account ? 'resume session' : `move session from ${c.last.account}`)
      : !c.entries.some((e) => e.kind === 'user') ? 'new session'
      : c.note ? 'new session · handoff note + recent messages' : 'new session · the chat so far';
    const ctx = c.ctxPct != null ? ` · ctx ${c.ctxPct}%` : '';
    const cacheWarn = modelChanged ? ' · (model changed: fresh session)' : '';
    return `Next: ${t.agent} · ${t.account} · ${how}${ctx}${cacheWarn}`;
  };

  const placeholder = chatOn
    ? (busy ? 'Type to add to the task: it reaches the agent after its current step · /stop stops it' : 'Message (/help for commands · @file to attach path)')
    : 'Describe a task, /help for commands, or Enter to open chat';

  const promptRowsRendered = !prompt
    ? [h(Box, { key: 'empty', width: panelW - 4, justifyContent: 'flex-start' },
        h(Text, { color: AGENT_COLOR[target.agent] }, '❯ '),
        focus === 'prompt' ? h(Text, { inverse: true }, ' ') : null,
        h(Text, { dimColor: true, wrap: 'truncate' }, placeholder))]
    : visiblePromptLines.map((ln, idx) => {
        const absRow = promptScroll + idx;
        const pfx = absRow === 0 ? '❯ ' : '  ';
        const hasCur = focus === 'prompt' && absRow === wrappedPrompt.row;
        const col = wrappedPrompt.col;
        const before = hasCur ? ln.text.slice(0, col) : ln.text;
        const curCh = hasCur ? (ln.text[col] ?? ' ') : '';
        const after = hasCur ? ln.text.slice(col + 1) : '';
        // A drag in the prompt box: highlight it. Screen rows come from the last render's map.
        const pSel = selection?.area === 'prompt' ? normSelection(selection) : null;
        const y = pSel && [...screenMapRef.current.promptRows].find(([, r]) => r.line.start === ln.start)?.[0];
        const span = y && y >= pSel.y1 && y <= pSel.y2
          ? [y === pSel.y1 ? Math.max(0, pSel.x1 - panelX - 4) : 0, y === pSel.y2 ? Math.max(0, pSel.x2 - panelX - 3) : ln.text.length]
          : null;
        const total = wrappedPrompt.lines.length;
        const thumb = Math.max(1, Math.round((MAX_PROMPT_ROWS * MAX_PROMPT_ROWS) / total));
        const thumbTop = Math.round((promptScroll / Math.max(1, total - MAX_PROMPT_ROWS)) * (MAX_PROMPT_ROWS - thumb));
        const onThumb = idx >= thumbTop && idx < thumbTop + thumb;
        return h(Box, { key: absRow, width: panelW - 4, justifyContent: 'flex-start' },
          h(Text, { color: absRow === 0 ? AGENT_COLOR[target.agent] : undefined, dimColor: absRow > 0 }, pfx),
          // Lines are pre-wrapped; truncate stops Ink re-wrapping a long pasted URL into a one-character column.
          h(Box, { flexGrow: 1 },
            span && span[1] > span[0]
              ? renderStyledLine({ text: ln.text }, span)
              : hasCur
              ? h(Text, { wrap: 'truncate' }, before, h(Text, { inverse: true }, curCh), after)
              : h(Text, { wrap: 'truncate' }, ln.text || ' ')),
          total > MAX_PROMPT_ROWS ? h(Text, { color: onThumb ? AGENT_COLOR[target.agent] : undefined, dimColor: !onThumb }, onThumb ? '┃' : '│') : null);
      });

  const suggestBar = slashSuggestions.length
    ? h(Box, { flexDirection: 'column', paddingX: 1, marginTop: 0 },
        (() => {
          const first = Math.max(0, Math.min(slashSel - 2, slashSuggestions.length - SLASH_ROWS)); // keep the choice near the top
          return slashSuggestions.slice(first, first + SLASH_ROWS).map((s, j) => {
            const on = first + j === slashSel;
            const last = prompt.trim() === '/' && s.cmd === recentCmds[0];
            return h(Text, { key: s.cmd, wrap: 'truncate', dimColor: !on },
              h(Text, { color: 'cyan', bold: on }, `${on ? '›' : ' '} ${s.cmd.padEnd(10)}`),
              s.args ? h(Text, { dimColor: true }, `${s.args}  `) : '  ',
              h(Text, { dimColor: true }, s.desc),
              last ? h(Text, { color: 'yellow' }, '  (last used)') : null);
          });
        })(),
        h(Text, { dimColor: true }, `↑↓ choose · Enter runs · Tab completes · Esc closes${slashSuggestions.length > SLASH_ROWS ? ` · ${slashSel + 1}/${slashSuggestions.length}` : ''}`))
    : fileSuggestions.length
      ? h(Box, { flexDirection: 'column', paddingX: 1 },
          h(Text, { dimColor: true }, `Files: ${fileSuggestions.map((f, i) => (i === 0 ? `[${f.value}]` : f.value)).join('  ')}  (Tab completes)`))
      : null;

  const promptBox = h(Box, { width: panelW, flexDirection: 'column', borderStyle: 'round', borderColor: focus === 'prompt' ? AGENT_COLOR[target.agent] : 'gray', paddingX: 1, marginTop: 1, alignItems: 'flex-start' },
    ...promptRowsRendered);

  const cc = conv.current;
  const chatUsers = cc.entries.filter((e) => e.kind === 'user').map((e) => e.text);
  const chatName = names[nameKey(cc.id)]?.title || (cc.session && names[nameKey(cc.session)]?.title) || chatTitle(chatUsers[0]);
  useEffect(() => {
    if (chatOn && !busy) void nameOne({ id: cc.id, users: chatUsers });
  }, [chatOn, busy, cc.id, chatUsers.length, names[nameKey(cc.id)], nameWriter]);
  const terminalTitle = chatOn && chatName ? chatName : 'Hydra';
  useEffect(() => { setTerminalTitle?.(terminalTitle); }, [terminalTitle, setTerminalTitle]);
  const showHeaderLogo = (wantLogo = true) => wantLogo && spans[0][0] > LOGO[0].length + MARK_W + 5;
  const header = (wantLogo = true) => {
    const withLogo = showHeaderLogo(wantLogo);
    const rightMaxW = withLogo ? Math.max(20, panelW - LOGO[0].length - MARK_W - 4) : panelW;
    return h(Box, { justifyContent: 'space-between', width: panelW },
      withLogo ? h(Logo, { agent: conv.current.running?.agent || target.agent }) : h(Box),
      h(Box, { flexDirection: 'column', alignItems: 'flex-end', flexShrink: 1, maxWidth: rightMaxW },
        chipBar,
        h(Text, { dimColor: true, wrap: 'truncate' }, route ? `set by route: ${route.name}` : Object.keys(override).length ? 'set by you' : last ? 'kept from this chat' : 'from ~/.hydra/config.json'),
        chatOn && chatName
          ? h(Text, { wrap: 'truncate' }, h(Text, { bold: true, color: AGENT_COLOR[target.agent] }, chatName), h(Text, { dimColor: true }, `  ·  ${path.basename(cwd) || cwd}`))
          : h(Text, { dimColor: true, wrap: 'truncate-start' }, cwd.slice(-Math.max(20, rightMaxW - 2)))));
  };

  const rowMap = new Map();
  const promptRowMap = new Map();
  const normSel = normSelection(selection);

  if (chatOn) {
    const end = fullChatLines.length - effScroll;
    const startIdx = Math.max(0, end - chatHeight);
    const shown = fullChatLines.slice(startIdx, end);

    const hasScrollbar = fullChatLines.length > chatHeight;
    const thumbSize = hasScrollbar ? Math.max(1, Math.round((chatHeight / fullChatLines.length) * chatHeight)) : 0;
    const maxStart = Math.max(1, fullChatLines.length - chatHeight);
    const thumbTop = hasScrollbar ? Math.round((startIdx / maxStart) * (chatHeight - thumbSize)) : 0;

    const blankPad = Math.max(0, chatHeight - shown.length);
    const chatTopY = 4 + menuBoxRows + blankPad;
    // Every chat line, keyed by content row (screen row at scroll 0), so a drag can copy lines scrolled off screen.
    fullChatLines.forEach((l, i) => rowMap.set(chatTopY + i - startIdx - effScroll, { ...l, text: l.text || '', x: panelX }));
    const promptStartRow = 4 + menuBoxRows + chatHeight + suggestRows + 2;
    const promptCopy = new Map();
    visiblePromptLines.forEach((ln, i) => {
      promptCopy.set(promptStartRow + i, { text: ln.text || '', x: panelX + 4, join: promptScroll + i > 0 && ln.start === wrappedPrompt.lines[promptScroll + i - 1].end });
      promptRowMap.set(promptStartRow + i, { line: ln, x: panelX + 4 });
    });
    screenMapRef.current = {
      rows: rowMap,
      promptRows: promptRowMap,
      promptCopy,
      scrollbar: hasScrollbar ? { x: panelX + panelW - 1, topY: 4 + menuBoxRows, height: chatHeight, maxScroll } : null,
    };

    const selSpanFor = (screenY, rowX, len) => {
      if (normSel?.area !== 'chat') return null;
      const y = screenY - effScroll;
      if (y < normSel.y1 || y > normSel.y2) return null;
      const a = y === normSel.y1 ? Math.max(0, normSel.x1 - rowX) : 0;
      const b = y === normSel.y2 ? Math.max(0, normSel.x2 - rowX + 1) : len;
      return b > a ? [a, b] : null;
    };

    return h(Box, { flexDirection: 'column', paddingX: 1, width: columns },
      header(true),
      menu,
      h(Box, { flexDirection: 'column', height: chatHeight, width: panelW, justifyContent: 'flex-end' },
        shown.map((l, i) => {
          const screenY = chatTopY + i;
          const isThumb = i >= thumbTop && i < thumbTop + thumbSize;
          return h(Box, { key: i, width: panelW, justifyContent: 'space-between' },
            h(Box, { width: panelW - (hasScrollbar ? 2 : 0) }, renderStyledLine(l, selSpanFor(screenY, panelX, (l.text || '').length), cwd)),
            hasScrollbar ? h(Text, { color: isThumb ? AGENT_COLOR[target.agent] : undefined, dimColor: !isThumb }, isThumb ? '┃' : '│') : null);
        })),
      suggestBar,
      promptBox,
      h(Text, { color: toast ? 'green' : effScroll > 0 ? 'cyan' : undefined, dimColor: !toast && effScroll === 0, wrap: 'truncate' },
        toast || (effScroll > 0 ? `↑ ${effScroll} lines up · wheel / PgDn / End for latest  ·  ${nextLine()}` : nextLine())),
      h(Text, { dimColor: true, wrap: 'truncate' },
        focus === 'chips' || focus === 'menu' ? `${CHIP_HELP[CHIPS[chip]]} · type to filter · ←→ Enter Esc`
          : `Enter send · Shift/Alt+Enter newline · Wheel/PgUp/Shift+↑↓ scroll · Drag/Ctrl+Y copy · /help · ${busy ? '/stop stops' : 'Esc home'}`));
  }

  const usageRows = AGENTS.reduce((n, a) => n + listAccounts(a, cfg).length, 0);
  const listH = Math.max(3, Math.min(12, rows - 17 - visiblePromptLines.length - usageRows - menuBoxRows));
  const top = Math.max(0, Math.min(sel - listH + 1, recent.length - listH));
  const room = rows - 14 - visiblePromptLines.length - Math.min(listH, Math.max(1, recent.length)) - usageRows - menuBoxRows - suggestRows;
  const smallEmblem = !(room >= EMBLEM.none.length + 1 && panelW >= EMBLEM_W);
  const emblem = (room >= EMBLEM_SMALL.none.length + 1 && panelW >= SMALL_W) && h(Box, { justifyContent: 'center' }, h(Hydra, { active: override.agent || route?.agent || null, small: smallEmblem }));
  const emblemRows = emblem ? (smallEmblem ? EMBLEM_SMALL.none.length : EMBLEM.none.length) + 1 : 0;

  const promptHomeStartY = 4 + menuBoxRows + emblemRows + suggestRows + 2;
  const promptCopy = new Map();
  visiblePromptLines.forEach((ln, i) => {
    promptCopy.set(promptHomeStartY + i, { text: ln.text || '', x: panelX + 4, join: promptScroll + i > 0 && ln.start === wrappedPrompt.lines[promptScroll + i - 1].end });
    promptRowMap.set(promptHomeStartY + i, { line: ln, x: panelX + 4 });
  });
  screenMapRef.current = { rows: rowMap, promptRows: promptRowMap, promptCopy, scrollbar: null };

  const safeSel = recent.length ? Math.min(sel, recent.length - 1) : 0;
  const activeRow = focus === 'sessions' ? recent[safeSel] : null;
  const filterTags = [
    deviceFilter !== 'all' && `device:${deviceFilter === 'local' ? 'this PC' : deviceFilter}`,
    dateFilter !== 'all' && `date:${dateFilter}`,
    syncing && 'syncing…',
  ].filter(Boolean).join(' · ');
  const previewText = activeRow && (activeRow.snippet
    || (searching && [activeRow.machine || localHost, activeRow.cwd, activeRow.chat?.patch && activeRow.machine !== localHost ? 'has uncommitted patch (/apply)' : '', activeRow.note?.split('\n')[0]].filter(Boolean).join(' · ')));

  const panel = h(Box, { flexDirection: 'column', width: panelW },
    header(!emblem),
    menu,
    emblem,
    suggestBar,
    promptBox,
    h(Box, { flexDirection: 'column', marginTop: 1 },
      h(Box, { justifyContent: 'space-between' },
        h(Text, { bold: true }, find === null ? 'Recent sessions  (/resume to see all)' : `All sessions${find ? ` matching "${find}"` : ''} (${recent.length})`),
        filterTags ? h(Text, { color: 'cyan' }, `[${filterTags}]`) : null),
      recent.length
        ? recent.slice(top, top + listH).map((s, j) => [s, top + j]).map(([s, i]) => {
            const dev = s.machine && s.machine !== localHost ? s.machine : 'local';
            const isRemote = dev !== 'local';
            const dateStr = formatChatDate(s.mtimeMs);
            const acct = (s.account === 'default' ? 'main' : s.account) || 'main';
            const titleW = Math.max(10, panelW - 41);
            return h(Box, { key: `${s.provider}-${s.id}` },
              h(Text, { inverse: focus === 'sessions' && i === safeSel },
                h(Text, { color: AGENT_COLOR[s.provider] }, s.provider.padEnd(7)),
                `${acct.slice(0, 7).padEnd(8)} `,
                h(Text, { dimColor: true }, `${dateStr.padEnd(11)} `),
                h(Text, { color: isRemote ? 'magenta' : undefined, dimColor: !isRemote }, `${dev.slice(0, 10).padEnd(10)} `),
                (s.title || '').slice(0, titleW)));
          })
        : h(Text, { dimColor: true }, find || filterTags ? 'no match' : 'none yet'),
      previewText ? h(Text, { color: activeRow.snippet ? 'cyan' : undefined, dimColor: !activeRow.snippet, wrap: 'truncate' }, `  ↳ ${previewText.slice(0, Math.max(20, panelW - 5))}`) : null),
    h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { bold: true }, 'Usage'), h(UsagePanel, { cfg })),
    h(Box, { marginTop: 1 },
      h(Text, { color: toast ? 'green' : undefined, dimColor: !toast, wrap: 'truncate' },
        toast || (focus === 'sessions'
          ? (searching ? 'Type to search (@pc date:yesterday) · Tab device · Ctrl+D date · Enter resume · Ctrl+H hand off · Esc back'
            : 'Enter resume · h hand off · Tab device · Ctrl+D date · /resume search · Esc back')
          : focus === 'chips' || focus === 'menu' ? `${CHIP_HELP[CHIPS[chip]]} · type to filter · ←→ Enter Esc`
          : 'Enter start · Shift/Alt+Enter newline · Tab/click pickers · ↓ sessions · /effort /model /help · Esc quit'))));
  return h(Box, { paddingX: 1, width: columns, flexDirection: 'column' }, panel,
    updateNotice && h(Text, { dimColor: true, wrap: 'truncate' }, updateNotice));
}

// Full-screen home. Resolves with { kind, target, prompt?, session? } or null when the user quits.
export async function runHome(props = {}) {
  let result = null;
  const pullError = pullChats();
  const tty = process.stdout.isTTY;
  // Alt-screen + button-motion SGR mouse (wheel scroll, click dropdowns, drag-to-copy) + bracketed paste + Kitty CSI-u & modifyOtherKeys for Shift/Alt+Enter.
  if (tty) process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[>4;1m\x1b[>1u');
  const setTerminalTitle = tty ? (title) => {
    try { process.title = title || 'Hydra'; } catch {}
    process.stdout.write(terminalTitleSequence(title));
  } : undefined;
  const app = render(h(Home, { setTerminalTitle, pullError, ...props, onDone: (r) => (result = r) }), { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    if (tty) process.stdout.write('\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1002l\x1b[?1006l\x1b[?1049l' + terminalTitleSequence(''));
  }
  if (pullError) console.error(pullError);
  let pushErr = null;
  pushChats(chatsDir(), { wait: true, onError: (e) => (pushErr = e) });
  if (pushErr) console.error(pushErr);
  const warn = codeWarning(props.cwd || process.cwd());
  if (warn) console.error(warn);
  return result;
}

export function terminalTitleSequence(title) {
  return `\x1b]0;${title.replace(/[\x00-\x1f\x7f-\x9f]/g, '')}\x07`;
}
