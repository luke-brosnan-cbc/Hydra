import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const AGENT_COLOR = { claude: '#d97757', codex: '#10a37f', agy: '#4285f4' };

// Provider-specific pulsing glyphs and palettes for active turns.
export const SPINNERS = {
  claude: {
    label: 'Claude',
    frames: ['✢', '✳', '✶', '✻', '✽', '✶', '✳'],
    colors: ['#d97757', '#e88b6b', '#f59e7b', '#fbbf94', '#f59e7b', '#e88b6b'],
  },
  codex: {
    label: 'Codex',
    frames: ['◇', '◈', '◆', '◈', '❖', '◈'],
    colors: ['#10a37f', '#22c59b', '#34d399', '#6ee7b7', '#34d399', '#22c59b'],
  },
  agy: {
    label: 'Gemini',
    frames: ['✦', '✧', '★', '✧', '✦', '⋆'],
    colors: ['#4285f4', '#669df6', '#8ab4f8', '#a78bfa', '#8ab4f8', '#669df6'],
  },
};

export function spinnerFrame(agent, tick = 0) {
  const s = SPINNERS[agent] || SPINNERS.claude;
  return {
    glyph: s.frames[tick % s.frames.length],
    color: s.colors[tick % s.colors.length],
    label: s.label,
  };
}

// Shift+Enter, Alt+Enter, Ctrl+Enter, or Ctrl+J inserts a newline instead of submitting.
export function isNewlineKey(input, key = {}) {
  if (input === '\n') return true;
  if (key.return && (key.shift || key.meta || key.ctrl)) return true;
  if (input === '\r' && !key.return) return true; // Alt+Enter (\x1b\r) after Ink strips ESC
  return /^\x1b?\[(?:(?:13|10);[2-8](?:;13)?u|27;[2-8];13~)$/.test(input || '');
}

// Normalizes Kitty CSI-u, xterm modifyOtherKeys, and ANSI navigation sequences that Ink's parser misses.
export function decodeKey(input = '', key = {}) {
  const s = input.startsWith('\x1b') ? input.slice(1) : input;
  if (isNewlineKey(input, key)) return { kind: 'newline' };

  // Kitty CSI u: [code ; mod u   or   [code u
  const csiU = /^\[(\d+)(?:;(\d+)(?::\d+)?)?u$/.exec(s);
  if (csiU) {
    const code = Number(csiU[1]);
    const mod = Math.max(0, Number(csiU[2] || 1) - 1);
    const shift = Boolean(mod & 1);
    const alt = Boolean(mod & 2);
    const ctrl = Boolean(mod & 4);
    if (code === 27) return { kind: 'escape' };
    if (code === 13 || code === 10) return mod ? { kind: 'newline' } : { kind: 'return' };
    if (code === 9) return { kind: 'tab', shift };
    if (code === 127 || code === 8) return { kind: ctrl || alt ? 'deleteWordBack' : 'backspace' };
    if (code >= 32 && code <= 126) {
      const ch = String.fromCharCode(code);
      if (ctrl) return { kind: 'ctrl', ch: ch.toLowerCase(), shift, alt };
      if (alt) return { kind: 'alt', ch: ch.toLowerCase(), shift };
      return { kind: 'text', text: shift ? ch.toUpperCase() : ch };
    }
    return { kind: 'noop' };
  }

  // xterm modifyOtherKeys: [27 ; mod ; code ~
  const mok = /^\[27;(\d+);(\d+)~$/.exec(s);
  if (mok) {
    const mod = Math.max(0, Number(mok[1]) - 1);
    const code = Number(mok[2]);
    if (code === 13 || code === 10) return mod ? { kind: 'newline' } : { kind: 'return' };
    if (code === 27) return { kind: 'escape' };
    if (code === 9) return { kind: 'tab', shift: Boolean(mod & 1) };
    if (code === 127 || code === 8) return { kind: mod & 6 ? 'deleteWordBack' : 'backspace' };
    return { kind: 'noop' };
  }

  // Modified arrows / Home / End / Delete that Ink leaves in `input` or drops
  const nav = /^\[(?:1;(\d+))?([ABCDHF])$/.exec(s);
  if (nav) {
    const mod = Math.max(0, Number(nav[1] || 1) - 1);
    const ctrl = Boolean(mod & 4) || key.ctrl;
    const alt = Boolean(mod & 2) || key.meta;
    const dir = nav[2];
    if (dir === 'H') return { kind: ctrl ? 'docHome' : 'home' };
    if (dir === 'F') return { kind: ctrl ? 'docEnd' : 'end' };
    if (dir === 'D') return { kind: ctrl || alt ? 'wordLeft' : 'left' };
    if (dir === 'C') return { kind: ctrl || alt ? 'wordRight' : 'right' };
    if (dir === 'A') return { kind: alt ? 'scrollUp' : 'up' };
    if (dir === 'B') return { kind: alt ? 'scrollDown' : 'down' };
  }
  if (/^\[(?:1|7)~$/.test(s) || key.raw === '\x1b[H' || key.raw === '\x1bOH' || key.raw === '\x1b[1~') return { kind: 'home' };
  if (/^\[(?:4|8)~$/.test(s) || key.raw === '\x1b[F' || key.raw === '\x1bOF' || key.raw === '\x1b[4~') return { kind: 'end' };
  if (s === '[Z' || (key.tab && key.shift)) return { kind: 'tab', shift: true };
  if (key.tab) return { kind: 'tab', shift: false };
  if (key.escape) return { kind: 'escape' };
  if (key.return) return { kind: 'return' };
  if (key.pageUp) return { kind: 'pageUp' };
  if (key.pageDown) return { kind: 'pageDown' };
  if (key.upArrow) return { kind: key.meta ? 'scrollUp' : 'up' };
  if (key.downArrow) return { kind: key.meta ? 'scrollDown' : 'down' };
  if (key.leftArrow) return { kind: key.ctrl || key.meta ? 'wordLeft' : 'left' };
  if (key.rightArrow) return { kind: key.ctrl || key.meta ? 'wordRight' : 'right' };
  if (key.backspace) return { kind: key.ctrl || key.meta ? 'deleteWordBack' : 'backspace' };
  if (key.delete) return { kind: 'delete' };
  if (key.ctrl && input) return { kind: 'ctrl', ch: input.toLowerCase(), shift: Boolean(key.shift), alt: Boolean(key.meta) };
  if (key.meta && input === 'b') return { kind: 'wordLeft' };
  if (key.meta && input === 'f') return { kind: 'wordRight' };
  if (key.meta && (input === 'm' || input === 'M')) return { kind: 'alt', ch: 'm' };
  if (key.meta && (input === 'c' || input === 'C')) return { kind: 'alt', ch: 'c' };

  // Drop partial mouse reports or unhandled CSI/SS3 sequences so they never corrupt prompt text.
  if (/^(?:\[<[\d;]*[mM]?|\[[\d;<>?]*[A-Za-z~^$u]|O[A-Za-z])$/.test(s)) return { kind: 'noop' };

  if (input && !key.ctrl && !key.meta) {
    const clean = input.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
    if (clean) return { kind: 'text', text: clean };
  }
  return { kind: 'noop' };
}

export function wordBoundaryLeft(text, pos) {
  let i = Math.max(0, pos);
  while (i > 0 && /\s/.test(text[i - 1])) i--;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
}

export function wordBoundaryRight(text, pos) {
  let i = Math.min(text.length, pos);
  while (i < text.length && !/\s/.test(text[i])) i++;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

export function lineHome(text, pos) {
  const nl = text.lastIndexOf('\n', pos - 1);
  return nl + 1;
}

export function lineEnd(text, pos) {
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl;
}

// Wraps prompt text deterministically to `width`, returning visual lines [{ text, start, end }] and cursor { row, col }.
export function wrapPrompt(text, cursor, width) {
  const w = Math.max(8, width - 1); // reserve 1 col for end-of-line cursor block
  const lines = [];
  let idx = 0;
  const parts = text.split('\n');
  for (let p = 0; p < parts.length; p++) {
    const seg = parts[p];
    if (seg.length === 0) {
      lines.push({ text: '', start: idx, end: idx });
    } else {
      let off = 0;
      while (off < seg.length) {
        const rem = seg.length - off;
        let cut = Math.min(w, rem);
        if (rem > w) {
          const sp = seg.lastIndexOf(' ', off + w);
          if (sp > off) cut = sp - off + 1; // keep space on current visual line so indices stay contiguous
        }
        lines.push({ text: seg.slice(off, off + cut), start: idx + off, end: idx + off + cut });
        off += cut;
      }
    }
    idx += seg.length + 1;
  }
  if (!lines.length) lines.push({ text: '', start: 0, end: 0 });

  const c = Math.max(0, Math.min(text.length, cursor));
  let row = lines.length - 1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const nextStartsSame = i + 1 < lines.length && lines[i + 1].start === l.end;
    if (c >= l.start && (c < l.end || (c === l.end && !nextStartsSame))) {
      row = i;
      break;
    }
  }
  const col = c - lines[row].start;
  return { lines, row, col };
}

export function moveCursorVertical(text, cursor, width, delta) {
  const { lines, row, col } = wrapPrompt(text, cursor, width);
  const nextRow = row + delta;
  if (nextRow < 0 || nextRow >= lines.length) return null; // caller can handle history or session list
  const target = lines[nextRow];
  const maxCol = target.text.endsWith(' ') && nextRow + 1 < lines.length && lines[nextRow + 1].start === target.end
    ? Math.max(0, target.text.length - 1)
    : target.text.length;
  return target.start + Math.min(col, maxCol);
}

// Parses inline Markdown (**bold**, *italic*, `code`, [label](url)) into styled runs.
export function parseInline(raw = '', baseStyle = {}) {
  const runs = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*(?!\s)[^*]+(?<!\s)\*)|(\[([^\]]+)\]\(([^)]+)\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) runs.push({ text: raw.slice(last, m.index), ...baseStyle });
    if (m[1]) runs.push({ text: m[1].slice(1, -1), ...baseStyle, color: baseStyle.color || 'cyan' });
    else if (m[2] || m[3]) runs.push({ text: (m[2] || m[3]).slice(2, -2), ...baseStyle, bold: true });
    else if (m[4]) runs.push({ text: m[4].slice(1, -1), ...baseStyle, italic: true });
    else if (m[5]) runs.push({ text: m[6], ...baseStyle, color: baseStyle.color || '#60a5fa', underline: true });
    last = m.index + m[0].length;
  }
  if (last < raw.length) runs.push({ text: raw.slice(last), ...baseStyle });
  return runs.length ? runs : [{ text: '', ...baseStyle }];
}

const runsText = (runs) => runs.map((r) => r.text).join('');

function sliceRuns(runs, start, end) {
  const out = [];
  let pos = 0;
  for (const r of runs) {
    const next = pos + r.text.length;
    if (next > start && pos < end) {
      const a = Math.max(0, start - pos);
      const b = Math.min(r.text.length, end - pos);
      if (b > a) out.push({ ...r, text: r.text.slice(a, b) });
    }
    pos = next;
  }
  return out.length ? out : [{ text: '' }];
}

export function wrapRuns(runs, width, indent = '', contIndent = indent, indentStyle = {}) {
  const plain = runsText(runs);
  const out = [];
  let first = true;
  let offset = 0;
  do {
    const pfx = first ? indent : contIndent;
    const w = Math.max(8, width - pfx.length);
    const rem = plain.length - offset;
    let cut = Math.min(w, rem);
    if (rem > w) {
      const sp = plain.lastIndexOf(' ', offset + w);
      if (sp > offset) cut = sp - offset;
    }
    const segRuns = sliceRuns(runs, offset, offset + cut);
    const fullRuns = pfx ? [{ text: pfx, ...indentStyle }, ...segRuns] : segRuns;
    out.push({ text: pfx + plain.slice(offset, offset + cut), runs: fullRuns });
    offset += cut;
    if (offset < plain.length && plain[offset] === ' ') offset++;
    first = false;
  } while (offset < plain.length);
  return out;
}

// Formats a Markdown message into wrapped terminal lines with styled `runs` and plain `text`.
export function formatMarkdown(md, width, { accent = 'cyan' } = {}) {
  const clean = String(md || '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/^\n+|\n+$/g, '');
  if (!clean) return [];
  const rawLines = clean.split('\n');
  const out = [];
  let inCode = false;
  let tableBuf = [];

  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf.map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    tableBuf = [];
    const dataRows = rows.filter((r) => !r.every((c) => /^[-:]+$/.test(c)));
    if (!dataRows.length) return;
    const cols = Math.max(...dataRows.map((r) => r.length));
    const widths = Array.from({ length: cols }, (_, c) => Math.min(28, Math.max(3, ...dataRows.map((r) => (r[c] || '').length))));
    dataRows.forEach((r, idx) => {
      const line = widths.map((cw, c) => (r[c] || '').slice(0, cw).padEnd(cw)).join(' │ ');
      const clipped = line.slice(0, width);
      out.push({ text: clipped, runs: [{ text: clipped, bold: idx === 0, dim: false }] });
    });
  };

  for (const line of rawLines) {
    const fence = /^```(\S*)\s*$/.exec(line.trim());
    if (fence) {
      flushTable();
      if (!inCode) {
        inCode = true;
        const lang = fence[1] ? ` ${fence[1]} ` : '';
        const rule = `╭─${lang}${'─'.repeat(Math.max(2, Math.min(24, width - 4 - lang.length)))}`;
        out.push({ text: rule, runs: [{ text: rule, dim: true }] });
      } else {
        inCode = false;
        const rule = `╰${'─'.repeat(Math.min(26, Math.max(4, width - 2)))}`;
        out.push({ text: rule, runs: [{ text: rule, dim: true }] });
      }
      continue;
    }

    if (inCode) {
      const w = Math.max(8, width - 2);
      let s = line;
      do {
        const chunk = s.slice(0, w);
        out.push({ text: `│ ${chunk}`, runs: [{ text: '│ ', dim: true }, { text: chunk, color: '#a5f3fc' }] });
        s = s.slice(w);
      } while (s.length);
      continue;
    }

    if (/^\|.*\|$/.test(line.trim())) {
      tableBuf.push(line);
      continue;
    }
    flushTable();

    if (!line.trim()) {
      out.push({ text: '', runs: [{ text: '' }] });
      continue;
    }

    if (/^(?:---+|___+|\*\*\*+)\s*$/.test(line.trim())) {
      const hr = '─'.repeat(Math.min(width, 40));
      out.push({ text: hr, runs: [{ text: hr, dim: true }] });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      if (out.length && out[out.length - 1].text !== '') out.push({ text: '', runs: [{ text: '' }] });
      const runs = parseInline(heading[2].trim(), { bold: true, color: heading[1].length <= 2 ? accent : undefined });
      out.push(...wrapRuns(runs, width));
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      const runs = parseInline(quote[1], { dim: true, italic: true });
      out.push(...wrapRuns(runs, width, '▎ ', '▎ ', { dim: true }));
      continue;
    }

    const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      const pad = ' '.repeat(Math.min(8, bullet[1].length));
      const runs = parseInline(bullet[2]);
      out.push(...wrapRuns(runs, width, `${pad}• `, `${pad}  `, { dim: true }));
      continue;
    }

    const num = /^(\s*)(\d+[.)])\s+(.+)$/.exec(line);
    if (num) {
      const pad = ' '.repeat(Math.min(8, num[1].length));
      const marker = `${pad}${num[2]} `;
      const runs = parseInline(num[3]);
      out.push(...wrapRuns(runs, width, marker, ' '.repeat(marker.length), { dim: true }));
      continue;
    }

    out.push(...wrapRuns(parseInline(line), width));
  }
  flushTable();
  return out;
}

const EXPLORE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Find', 'Web', 'Task', 'LS', 'Search']);

// Collapses bursts of read/search or identical blank tool calls so transcripts stay clean and readable.
export function collapseEntries(entries, { verbose = false } = {}) {
  if (verbose) return entries;
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind !== 'tool') {
      out.push(e);
      continue;
    }
    const isExplore = EXPLORE_TOOLS.has(e.tool) || (e.tool === 'tool' && !e.detail);
    if (!isExplore) {
      out.push(e);
      continue;
    }
    const group = [e];
    while (i + 1 < entries.length && entries[i + 1].kind === 'tool') {
      const nx = entries[i + 1];
      if (EXPLORE_TOOLS.has(nx.tool) || (nx.tool === e.tool && !nx.detail)) {
        group.push(nx);
        i++;
      } else break;
    }
    if (group.length <= 2) {
      out.push(...group);
    } else {
      out.push(group[0]);
      const rest = group.slice(1);
      const details = [...new Set(rest.map((g) => (g.detail ? path.basename(g.detail.split(/\s+/)[0]) || g.detail : g.tool)).filter(Boolean))].slice(0, 4);
      const summary = details.length ? `${details.join(', ')}${rest.length > details.length ? ', …' : ''}` : `${rest.length} steps`;
      out.push({ kind: 'tool', tool: `+${rest.length} more`, detail: `${summary}  (Ctrl+T to expand)`, collapsed: true });
    }
  }
  return out;
}

// Copies text to the OS clipboard and emits OSC 52 for modern terminals / SSH.
export function copyToClipboard(text, stdout = process.stdout) {
  if (!text) return false;
  let ok = false;
  if (stdout?.isTTY && stdout?.write) {
    try {
      stdout.write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
      ok = true;
    } catch {}
  }
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('clip', { input: text, encoding: 'utf8', windowsHide: true, timeout: 3000 });
      if (r.status === 0) return true;
    } else if (process.platform === 'darwin') {
      const r = spawnSync('pbcopy', { input: text, encoding: 'utf8', timeout: 3000 });
      if (r.status === 0) return true;
    } else {
      for (const [cmd, args] of [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]) {
        const r = spawnSync(cmd, args, { input: text, encoding: 'utf8', timeout: 3000 });
        if (r.status === 0) return true;
      }
    }
  } catch {}
  return ok;
}

export function extractCopyText(entries, prompt, mode = '') {
  const arg = (mode || '').trim().toLowerCase();
  if (arg === 'prompt') return prompt || '';
  if (arg === 'all') {
    return entries
      .map((e) => (e.kind === 'user' ? `> ${e.text}` : e.kind === 'text' ? e.text.trim() : e.kind === 'tool' ? `[${e.tool}${e.detail ? `: ${e.detail}` : ''}]` : e.text))
      .filter(Boolean)
      .join('\n\n');
  }
  const texts = entries.filter((e) => e.kind === 'text' && e.text?.trim()).map((e) => e.text.trim());
  const last = texts[texts.length - 1] || '';
  if (arg === 'code') {
    const blocks = [...last.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\n$/, ''));
    if (blocks.length) return blocks[blocks.length - 1];
    for (let i = texts.length - 2; i >= 0; i--) {
      const prev = [...texts[i].matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\n$/, ''));
      if (prev.length) return prev[prev.length - 1];
    }
  }
  return last || prompt || '';
}

export const SLASH_COMMANDS = [
  { cmd: '/effort', args: '[low|medium|high|xhigh|max|ultra|default]', desc: 'Set reasoning effort or open effort picker' },
  { cmd: '/model', args: '[name|default]', desc: 'Set model (or open model picker)' },
  { cmd: '/models', args: '', desc: 'Refresh live model list from installed CLIs' },
  { cmd: '/agent', args: '[claude|codex|agy]', desc: 'Switch active agent or open picker' },
  { cmd: '/account', args: '[auto|main|<name>]', desc: 'Switch account or open picker' },
  { cmd: '/compact', args: '[agent]', desc: 'Fold chat into handover note and start fresh low-token session' },
  { cmd: '/copy', args: '[code|all|prompt]', desc: 'Copy last reply, last code block, full chat, or prompt' },
  { cmd: '/resume', args: '[filter words]', desc: 'Search and resume saved Hydra chats & native sessions' },
  { cmd: '/new', args: '', desc: 'Start a fresh empty chat (/clear)' },
  { cmd: '/status', args: '', desc: 'Show target, context %, token/cache stats, and account usage' },
  { cmd: '/diff', args: '', desc: 'Show git status and diff stat inline (0 tokens)' },
  { cmd: '/note', args: '[refresh]', desc: 'Show or refresh the rolling handover note' },
  { cmd: '/tools', args: '', desc: 'Toggle compact vs expanded tool call log (Ctrl+T)' },
  { cmd: '/undo', args: '', desc: 'Remove last exchange from current chat' },
  { cmd: '/mouse', args: '[on|off]', desc: 'Toggle mouse capture vs raw terminal selection (Alt+M)' },
  { cmd: '/doctor', args: '', desc: 'Check installed CLIs, hooks, skills, and profiles' },
  { cmd: '/help', args: '', desc: 'List all slash commands and keyboard shortcuts' },
  { cmd: '/quit', args: '', desc: 'Exit Hydra' },
];

const ALIASES = new Map([
  ['clear', '/new'],
  ['handoff', '/compact'],
  ['usage', '/status'],
  ['tokens', '/status'],
  ['cost', '/status'],
  ['git', '/diff'],
  ['exit', '/quit'],
  ['?', '/help'],
]);

// Parses `/cmd args` or `\cmd args` (only for known commands when starting with `\`, so Windows paths never collide).
export function parseSlashCommand(prompt) {
  const trimmed = (prompt || '').trim();
  const m = /^([/\\])([a-z?]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!m) return null;
  const prefix = m[1];
  const rawName = m[2].toLowerCase();
  const canonical = ALIASES.get(rawName) || `/${rawName}`;
  const known = SLASH_COMMANDS.some((c) => c.cmd === canonical);
  if (prefix === '\\' && !known) return null;
  if (prefix === '/' && !known) return null;
  return { cmd: canonical, arg: (m[3] || '').trim() };
}

export function matchSlashSuggestions(prompt) {
  const t = (prompt || '').trimStart();
  if (!t || t.includes('\n')) return [];
  const m = /^([/\\])([a-z?]*)$/i.exec(t);
  if (!m) return [];
  const q = m[2].toLowerCase();
  if (m[1] === '\\' && !q) return [];
  return SLASH_COMMANDS.filter((c) => c.cmd.slice(1).startsWith(q) || [...ALIASES.entries()].some(([a, target]) => target === c.cmd && a.startsWith(q))).slice(0, 6);
}

// Completes `@path/to/file` tokens at cursor against workspace files.
export function completeAtFile(text, cursor, cwd) {
  const before = text.slice(0, cursor);
  const m = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (!m) return [];
  const partial = m[1].replace(/\\/g, '/');
  const slash = partial.lastIndexOf('/');
  const relDir = slash >= 0 ? partial.slice(0, slash + 1) : '';
  const prefix = (slash >= 0 ? partial.slice(slash + 1) : partial).toLowerCase();
  const absDir = path.resolve(cwd, relDir || '.');
  try {
    return fs
      .readdirSync(absDir, { withFileTypes: true })
      .filter((d) => !['.git', 'node_modules', '__pycache__', '.venv'].includes(d.name) && d.name.toLowerCase().startsWith(prefix))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 6)
      .map((d) => ({
        tokenStart: cursor - m[1].length,
        value: `${relDir}${d.name}${d.isDirectory() ? '/' : ''}`,
        isDir: d.isDirectory(),
      }));
  } catch {
    return [];
  }
}
