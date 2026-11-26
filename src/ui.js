import React, { useState, useEffect, useMemo } from 'react';
import { render, Box, Text, useInput, useApp, useStdout } from 'ink';
import { AGENTS, loadConfig, listAccounts } from './profiles.js';
import { resolveTarget, matchRoute } from './route.js';
import { pickAccount, readUsage, loadOf } from './usage.js';
import { listSessions } from './adapters.js';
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

const THEME = { claude: '#d97757', codex: '#e5e7eb', agy: '#4285f4' };
const EMBLEM_W = EMBLEM.none[0].length;
const SMALL_W = EMBLEM_SMALL.none[0].length;
const PANEL_MIN = 56; // narrowest useful panel beside the emblem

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
  return h(Box, { flexDirection: 'column', marginRight: 2, flexShrink: 0 }, lines);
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
  // The emblem sits left of the panel when there is room. Otherwise the small wordmark goes on top.
  // Large emblem in a wide terminal, small one in a narrower one (an editor panel), wordmark below that.
  const emblemW = columns >= EMBLEM_W + 2 + PANEL_MIN + 8 ? EMBLEM_W : columns >= SMALL_W + 2 + PANEL_MIN ? SMALL_W : 0;
  const big = emblemW > 0;
  const menuTop = (big ? 3 : LOGO.length) + 2; // first menu item row, below the menu's top border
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

  const panelW = columns - 2 - (big ? emblemW + 2 : 0);
  const panel = h(Box, { flexDirection: 'column', width: panelW },
    h(Box, { justifyContent: 'space-between' },
      big ? h(Box) : h(Logo),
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
              `${(s.account || 'default').padEnd(10)} ${String(Math.round(s.pct)).padStart(3)}%  ${ago(s.mtimeMs).padStart(4)}  ${s.title.slice(0, Math.max(10, panelW - 32))}`)))
        : h(Text, { dimColor: true }, 'none yet')),
    h(Box, { flexDirection: 'column', marginTop: 1 }, h(Text, { bold: true }, 'Usage'), h(UsagePanel, { cfg })),
    h(Box, { marginTop: 1 },
      h(Text, { dimColor: true },
        focus === 'sessions' ? 'Enter resume · h hand off to the selected agent · Esc back'
          : focus === 'chips' || focus === 'menu' ? '←→ pick · Enter open/choose · Esc back · or click'
          : 'Enter start · Tab or click to change agent/account/model/effort · ↓ sessions · Ctrl+R reset · Esc quit')));
  return h(Box, { paddingX: 1, width: columns },
    big && h(Hydra, { active: override.agent || route?.agent || null, small: emblemW === SMALL_W }),
    panel);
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
