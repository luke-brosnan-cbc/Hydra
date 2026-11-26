import React, { useState, useEffect, useMemo } from 'react';
import { render, Box, Text, useInput, useApp, useStdout } from 'ink';
import { AGENTS, loadConfig, listAccounts } from './profiles.js';
import { resolveTarget, matchRoute } from './route.js';
import { pickAccount, readUsage, loadOf } from './usage.js';
import { listSessions } from './adapters.js';

const h = React.createElement;

const LOGO = [
  '█ █ █ █ ██▄ ██▄ ▄▀▄',
  '█▀█ ▀█▀ █ █ █▀▄ █▀█',
  '▀ ▀  ▀  ▀▀  ▀ ▀ ▀ ▀',
];
const GRADIENT = ['#2dd4bf', '#22d3ee', '#38bdf8', '#818cf8', '#a78bfa', '#818cf8', '#38bdf8', '#22d3ee'];
const AGENT_COLOR = { claude: '#d97757', codex: '#10a37f', agy: '#4285f4' };
const CHIPS = ['agent', 'account', 'model', 'effort'];

// SGR mouse report: ESC [ < button ; x ; y M (press) or m (release). Ink may strip the ESC.
const MOUSE_RE = /\x1b?\[<(\d+);(\d+);(\d+)([mM])/g;
export function parseMouse(input) {
  return [...input.matchAll(MOUSE_RE)].map((m) => ({ button: Number(m[1]), x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' }));
}

export const chipLabel = (field, value) => `${value ?? 'default'} ▾`;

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

// Three heads on one body: Claude (left), OpenAI/Codex (middle), Gemini/Antigravity (right).
// Drawn as [row, col, text] strokes on the left half. The right half is the mirror image.
const MIRROR = { '/': '\\', '\\': '/', '(': ')', ')': '(', '<': '>', '>': '<', '`': "'", "'": '`', ',': '.' };
const HALF = 30;
const STROKES = [
  // left head, facing left
  [1, 6, '/\\  /\\'],
  [2, 3, "_.'  \\/  `._"],
  [3, 1, ",'  (●)       `."],
  [4, 0, '<__,_            \\'],
  [5, 2, '\\vVv\\    ,      |'],
  [6, 3, '\\^^/   /       |'],
  // its neck, curving into the body
  [7, 9, '/       \\'],
  [8, 9, '|  )     \\'],
  [9, 9, '\\  )      `.'],
  [10, 10, '`.  )      `-.'],
  [11, 12, "`-._        `-'"],
  [12, 16, '`-.___________'],
  // middle head, left half
  [0, 22, '/\\'],
  [1, 21, '/  \\__.--'],
  [2, 20, '|   (●)'],
  [3, 21, '\\'],
  [4, 22, '\\  ._vVv'],
  [5, 23, '\\ \\^^^^'],
  [7, 26, '|  )'],
  [8, 26, '| ('],
  [9, 26, '|  )'],
  [10, 26, '| ('],
];
export const HYDRA = (() => {
  const grid = Array.from({ length: 13 }, () => Array(HALF).fill(' '));
  for (const [r, c, text] of STROKES) [...text].forEach((ch, i) => ch !== ' ' && (grid[r][c + i] = ch));
  const art = grid.map((g) => g.join('') + [...g].reverse().map((c) => MIRROR[c] || c).join(''));
  art[6] = art[6].slice(0, 24) + "'.________.'" + art[6].slice(36); // jaw corners do not mirror
  return [...art, `${' '.repeat(HALF - 5)}H Y D R A`];
})();

const BODY_ROW = 12;
// Heads own rows 0-6; their necks run down to row 11.
function headOf(row, col) {
  if (row >= BODY_ROW) return null;
  const [lo, hi] = row <= 6 ? [20, 39] : [25, 34];
  return col < lo ? 'claude' : col > hi ? 'agy' : 'codex';
}

function cellColor(row, col, active) {
  const head = headOf(row, col);
  if (!head) return GRADIENT[col % GRADIENT.length];
  if (head !== active) return '#4b5563';
  if (head === 'agy') return col < 50 ? '#4285f4' : '#9b72cb'; // Gemini blue to purple
  return AGENT_COLOR[head];
}

// The hydra rises row by row on opening, then the eyes open. After that the selected agent's head blinks now and then.
export function Hydra({ active }) {
  const rows = HYDRA.length;
  const [rise, setRise] = useState(0);
  const [blink, setBlink] = useState(true);
  useEffect(() => {
    let r = 0;
    const id = setInterval(() => {
      setRise(++r);
      if (r >= rows) {
        clearInterval(id);
        setTimeout(() => setBlink(false), 200);
      }
    }, 70);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const id = setInterval(() => {
      setBlink(true);
      setTimeout(() => setBlink(false), 160);
    }, 4000);
    return () => clearInterval(id);
  }, []);

  const rising = rise < rows;
  return h(Box, { flexDirection: 'column' }, HYDRA.map((line, row) => {
    if (row < rows - rise) return h(Text, { key: row }, ' ');
    // Merge neighbouring cells of the same colour into one Text.
    const runs = [];
    [...line].forEach((ch, col) => {
      const closed = ch === '●' && (rising || (blink && headOf(row, col) === active));
      const color = row === rows - 1 ? GRADIENT[(col + rise) % GRADIENT.length] : cellColor(row, col, active);
      const last = runs[runs.length - 1];
      if (last && last.color === color) last.text += closed ? '─' : ch;
      else runs.push({ color, text: closed ? '─' : ch });
    });
    return h(Text, { key: row, bold: row === rows - 1 }, runs.map((r, i) => h(Text, { key: i, color: r.color }, r.text)));
  }));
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

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

export function Home({ cfg = loadConfig(), cwd = process.cwd(), sessions = null, onDone }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const columns = stdout?.columns || 100;
  // The full hydra needs room. Short or narrow terminals get the small wordmark.
  const big = columns >= 110 && (stdout?.rows ?? 40) >= 30;
  const menuTop = (big ? HYDRA.length : LOGO.length) + 2; // first menu item row, below the menu's top border
  const [prompt, setPrompt] = useState('');
  const [override, setOverride] = useState({});
  const [focus, setFocus] = useState('prompt'); // prompt | chips | menu | sessions
  const [chip, setChip] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [sel, setSel] = useState(0);

  const recent = useMemo(() => sessions || listSessions({ limit: 6 }), [sessions]);
  // Picking an account reads usage files, so do it once per agent, not on every key press.
  const picks = useMemo(() => ({}), []);
  const pick = (agent) => (picks[agent] ??= pickAccount(agent, { cfg }));
  const target = resolveTarget({ prompt, cwd, override, cfg, pick });
  const route = matchRoute(prompt, cfg);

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
    onDone?.(result);
    exit();
  };

  useInput((input, key) => {
    for (const m of parseMouse(input)) {
      if (!m.press || m.button !== 0) continue;
      const hit = m.y === 1 ? spans.findIndex(([a, b]) => m.x >= a && m.x <= b) : -1;
      if (hit >= 0) {
        setChip(hit);
        setMenuIdx(0);
        setFocus('menu');
      } else if (focus === 'menu' && m.y >= menuTop && m.y < menuTop + options(CHIPS[chip]).length) {
        choose(CHIPS[chip], options(CHIPS[chip])[m.y - menuTop]);
      }
    }
    if (parseMouse(input).length) return;

    if (key.ctrl && input === 'c') return finish(null);
    if (focus === 'menu') {
      const opts = options(CHIPS[chip]);
      if (key.escape) setFocus('chips');
      else if (key.upArrow) setMenuIdx((i) => (i + opts.length - 1) % opts.length);
      else if (key.downArrow) setMenuIdx((i) => (i + 1) % opts.length);
      else if (key.return) choose(CHIPS[chip], opts[menuIdx]);
      return;
    }
    if (focus === 'chips') {
      if (key.escape || key.tab) setFocus('prompt');
      else if (key.leftArrow) setChip((c) => (c + 3) % 4);
      else if (key.rightArrow) setChip((c) => (c + 1) % 4);
      else if (key.return || key.downArrow) {
        setMenuIdx(0);
        setFocus('menu');
      }
      return;
    }
    if (focus === 'sessions') {
      const s = recent[sel];
      if (key.escape || (key.upArrow && sel === 0)) setFocus('prompt');
      else if (key.upArrow) setSel((i) => i - 1);
      else if (key.downArrow) setSel((i) => Math.min(recent.length - 1, i + 1));
      else if (key.return && s) finish({ kind: 'resume', session: s, target: { ...target, agent: s.provider, account: s.account } });
      else if (input === 'h' && s) finish({ kind: 'handoff', session: s, target });
      return;
    }
    // prompt
    if (key.escape) return finish(null);
    if (key.tab) return setFocus('chips');
    if (key.downArrow && recent.length) return setFocus('sessions');
    if (key.ctrl && input === 'r') return setOverride({});
    if (key.ctrl && input === 'u') return setPrompt('');
    if (key.return) return finish({ kind: 'new', prompt: prompt.trim(), target });
    if (key.backspace || key.delete) return setPrompt((p) => p.slice(0, -1));
    if (input && !key.ctrl && !key.meta) setPrompt((p) => p + input);
  });

  const chipBar = h(Box, null, labels.map((l, i) => {
    const field = CHIPS[i];
    const manual = override[field] !== undefined;
    const active = (focus === 'chips' || focus === 'menu') && chip === i;
    return h(Box, { key: field, marginLeft: i ? 1 : 0 },
      h(Text, { inverse: active, bold: manual, color: field === 'agent' ? AGENT_COLOR[target.agent] : undefined }, ` ${l} `));
  }));

  const menu = focus === 'menu' && h(Box, { flexDirection: 'column', alignSelf: 'flex-end', borderStyle: 'round', borderColor: 'gray', paddingX: 1 },
    options(CHIPS[chip]).map((o, i) => h(Text, { key: String(o), inverse: i === menuIdx }, ` ${o ?? 'default'} `)));

  return h(Box, { flexDirection: 'column', paddingX: 1, width: columns },
    h(Box, { justifyContent: 'space-between' },
      big ? h(Hydra, { active: target.agent }) : h(Logo),
      h(Box, { flexDirection: 'column', alignItems: 'flex-end' },
        chipBar,
        h(Text, { dimColor: true }, route ? `route: ${route.name}` : Object.keys(override).length ? 'manual' : 'from config'),
        h(Text, { dimColor: true }, cwd))),
    menu,
    h(Box, { borderStyle: 'round', borderColor: focus === 'prompt' ? AGENT_COLOR[target.agent] : 'gray', paddingX: 1, marginTop: 1 },
      h(Text, { color: AGENT_COLOR[target.agent] }, '❯ '),
      prompt ? h(Text, null, prompt) : h(Text, { dimColor: true }, 'Describe a task, or press Enter to start empty'),
      focus === 'prompt' && h(Text, { inverse: true }, ' ')),
    h(Box, { flexDirection: 'column', marginTop: 1 },
      h(Text, { bold: true }, 'Recent sessions'),
      recent.length
        ? recent.map((s, i) => h(Box, { key: `${s.provider}-${s.id}` },
            h(Text, { inverse: focus === 'sessions' && i === sel },
              h(Text, { color: AGENT_COLOR[s.provider] }, s.provider.padEnd(7)),
              `${(s.account || 'default').padEnd(10)} ${String(Math.round(s.pct)).padStart(3)}%  ${ago(s.mtimeMs).padStart(4)}  ${s.title.slice(0, Math.max(10, columns - 40))}`)))
        : h(Text, { dimColor: true }, 'none yet')),
    h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { bold: true }, 'Usage'), h(UsagePanel, { cfg })),
    h(Box, { marginTop: 1 },
      h(Text, { dimColor: true },
        focus === 'sessions' ? 'Enter resume · h hand off to the selected agent · Esc back'
          : focus === 'chips' || focus === 'menu' ? '←→ pick · Enter open/choose · Esc back · or click'
          : 'Enter start · Tab or click to change agent/account/model/effort · ↓ sessions · Ctrl+R reset · Esc quit')));
}

// Full-screen home. Resolves with { kind, target, prompt?, session? } or null when the user quits.
export async function runHome(props = {}) {
  let result = null;
  const tty = process.stdout.isTTY;
  if (tty) process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J\x1b[?1000h\x1b[?1006h');
  const app = render(h(Home, { ...props, onDone: (r) => (result = r) }), { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    if (tty) process.stdout.write('\x1b[?1000l\x1b[?1006l\x1b[?1049l');
  }
  return result;
}
