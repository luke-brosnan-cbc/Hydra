import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

export const AGENT_COLOR = { claude: '#d97757', codex: '#10a37f', agy: '#4285f4' };
// Tool lines: [name, detail] shades of each provider colour, light enough to read on a dark background.
export const TOOL_COLOR = { claude: ['#f0a585', '#c4876c'], codex: ['#4ade80', '#6fbf9c'], agy: ['#7fb0ff', '#7e9bcc'] };

// Provider-specific pulsing glyphs and palettes for active turns.
export const SPINNERS = {
  claude: {
    label: 'claude',
    frames: ['✢', '✳', '✶', '✻', '✽', '✶', '✳'],
    colors: ['#d97757', '#e88b6b', '#f59e7b', '#fbbf94', '#f59e7b', '#e88b6b'],
  },
  codex: {
    label: 'codex',
    frames: ['◇', '◈', '◆', '◈', '❖', '◈'],
    colors: ['#10a37f', '#22c59b', '#34d399', '#6ee7b7', '#34d399', '#22c59b'],
  },
  agy: {
    label: 'agy',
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

// Word wrap to width w: break at the last space that fits, hard-cut only a word longer than a line.
export function wrapText(text, w) {
  const out = [];
  const limit = Math.max(1, w);
  for (const raw of String(text ?? '').split('\n')) {
    let s = raw;
    while (s.length > limit) {
      const cut = s.lastIndexOf(' ', limit);
      out.push(s.slice(0, cut > 0 ? cut : limit));
      s = s.slice(cut > 0 ? cut + 1 : limit);
    }
    out.push(s);
  }
  return out;
}

// Shift+Enter, Alt+Enter, Ctrl+Enter, or Ctrl+J inserts a newline instead of submitting.
export function isNewlineKey(input, key = {}) {
  if (input === '\n') return true;
  if (key.return && (key.shift || key.meta || key.ctrl)) return true;
  if (input === '\r' && !key.return) return true; // Alt+Enter (\x1b\r) after Ink strips ESC
  return /^\x1b?\[(?:(?:13|10);[2-8](?:;13)?u|27;[2-8];13~)$/.test(input || '');
}

export const isNewline = isNewlineKey;

// Prompt editing helper compatible with fast-typed / pasted chunks.
export function editPrompt({ text, cur }, input, key = {}) {
  if (key.leftArrow) return { text, cur: Math.max(0, cur - 1) };
  if (key.rightArrow) return { text, cur: Math.min(text.length, cur + 1) };
  if (key.ctrl && input === 'a') return { text, cur: lineHome(text, cur) };
  if (key.ctrl && input === 'e') return { text, cur: lineEnd(text, cur) };
  if (key.ctrl && input === 'u') return { text: '', cur: 0 };
  if (key.raw === '\x1b[3~') return cur < text.length ? { text: text.slice(0, cur) + text.slice(cur + 1), cur } : { text, cur };
  // Backspace arrives as `key.delete` (\x7f) on most terminals in Ink 5.
  if (key.backspace || key.delete) return cur ? { text: text.slice(0, cur - 1) + text.slice(cur), cur: cur - 1 } : { text, cur };
  if (isNewlineKey(input, key)) return { text: `${text.slice(0, cur)}\n${text.slice(cur)}`, cur: cur + 1 };
  if (input && !key.ctrl && !key.meta) {
    let s = { text, cur };
    for (const ch of input.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')) {
      if (ch === '\x7f' || ch === '\b') s = s.cur ? { text: s.text.slice(0, s.cur - 1) + s.text.slice(s.cur), cur: s.cur - 1 } : s;
      else if (ch >= ' ' || ch === '\n') s = { text: s.text.slice(0, s.cur) + ch + s.text.slice(s.cur), cur: s.cur + ch.length };
    }
    return s;
  }
  return null;
}

// Normalizes Kitty CSI-u, xterm modifyOtherKeys, and ANSI navigation sequences that Ink's parser misses.
export function decodeKey(input = '', key = {}) {
  // Ink passes '' for keys like Ctrl+Home; key.raw holds the bytes it dropped.
  const src = input || (key.ctrl || key.meta ? key.raw || '' : '');
  const s = src.startsWith('\x1b') ? src.slice(1) : src;
  if (isNewlineKey(input, key)) return { kind: 'newline' };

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

  const nav = /^\[(?:1;(\d+))?([ABCDHF])$/.exec(s);
  if (nav) {
    const mod = Math.max(0, Number(nav[1] || 1) - 1);
    const shift = Boolean(mod & 1) || key.shift;
    const ctrl = Boolean(mod & 4) || key.ctrl;
    const alt = Boolean(mod & 2) || key.meta;
    const dir = nav[2];
    if (dir === 'H') return { kind: ctrl ? 'docHome' : 'home' };
    if (dir === 'F') return { kind: ctrl ? 'docEnd' : 'end' };
    if (dir === 'D') return { kind: ctrl || alt ? 'wordLeft' : 'left' };
    if (dir === 'C') return { kind: ctrl || alt ? 'wordRight' : 'right' };
    if (dir === 'A') return { kind: alt || ctrl || shift ? 'scrollUp' : 'up' };
    if (dir === 'B') return { kind: alt || ctrl || shift ? 'scrollDown' : 'down' };
  }
  if (s === '[3~' || key.raw === '\x1b[3~') return { kind: 'delete' };
  if (/^\[(?:1|7)~$/.test(s) || key.raw === '\x1b[H' || key.raw === '\x1bOH' || key.raw === '\x1b[1~') return { kind: 'home' };
  if (/^\[(?:4|8)~$/.test(s) || key.raw === '\x1b[F' || key.raw === '\x1bOF' || key.raw === '\x1b[4~') return { kind: 'end' };
  if (s === '[Z' || (key.tab && key.shift)) return { kind: 'tab', shift: true };
  if (key.tab) return { kind: 'tab', shift: false };
  if (key.escape) return { kind: 'escape' };
  if (key.return) return { kind: 'return' };
  if (key.pageUp) return { kind: 'pageUp' };
  if (key.pageDown) return { kind: 'pageDown' };
  if (key.upArrow) return { kind: key.meta || key.ctrl || key.shift ? 'scrollUp' : 'up' };
  if (key.downArrow) return { kind: key.meta || key.ctrl || key.shift ? 'scrollDown' : 'down' };
  if (key.leftArrow) return { kind: key.ctrl || key.meta ? 'wordLeft' : 'left' };
  if (key.rightArrow) return { kind: key.ctrl || key.meta ? 'wordRight' : 'right' };
  // In Ink 5, \x7f sets key.delete = true; forward delete (\x1b[3~) was handled above.
  if (key.backspace || key.delete) return { kind: key.ctrl || key.meta ? 'deleteWordBack' : 'backspace' };
  if (key.ctrl && input) return { kind: 'ctrl', ch: input.toLowerCase(), shift: Boolean(key.shift), alt: Boolean(key.meta) };
  if (key.meta && input === 'b') return { kind: 'wordLeft' };
  if (key.meta && input === 'f') return { kind: 'wordRight' };
  if (key.meta && (input === 'm' || input === 'M')) return { kind: 'alt', ch: 'm' };
  if (key.meta && (input === 'c' || input === 'C')) return { kind: 'alt', ch: 'c' };

  if (/^(?:\[<[\d;]*[mM]?|\[[\d;<>?]*[A-Za-z~^$u]|O[A-Za-z])$/.test(s)) return { kind: 'noop' };

  if (input && !key.ctrl && !key.meta) {
    if (input.includes('\x7f') || input.includes('\b')) return { kind: 'chunk', raw: input };
    const clean = input.replace(ESC_SEQ, '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
    if (clean) return { kind: 'text', text: clean };
  }
  return { kind: 'noop' };
}

const ESC_SEQ = /\x1b(?:\[[\d;<>?]*[A-Za-z~^$u]|O[A-Za-z])/g;

// Decodes raw stdin bytes directly without Ink's useInput parser (which crashes on Kitty CSI-u and some nav/Insert keys).
export function decodeRaw(chunk = '') {
  const raw = String(chunk ?? '');
  if (!raw) return { kind: 'noop' };
  if (raw === '\x1b') return { kind: 'escape' };
  // A held key can batch several escape sequences into one chunk (#43): act on the first, never type them.
  const seqs = raw.match(ESC_SEQ);
  if (seqs?.length > 1 && seqs.join('') === raw) return decodeRaw(seqs[0]);
  if (raw === '\r') return { kind: 'return' };
  if (raw === '\n' || raw === '\x1b\r' || raw === '\x1b\n') return { kind: 'newline' };
  if (raw === '\t') return { kind: 'tab', shift: false };
  if (raw === '\x7f' || raw === '\b') return { kind: 'backspace' };
  if (raw === '\x1b\x7f' || raw === '\x1b\b') return { kind: 'deleteWordBack' };
  if (raw.length === 1 && raw.charCodeAt(0) >= 1 && raw.charCodeAt(0) <= 26) {
    return { kind: 'ctrl', ch: String.fromCharCode(raw.charCodeAt(0) + 96), shift: false, alt: false };
  }
  if (raw === '\x1b[5~' || /^\x1b\[5;\d+~$/.test(raw)) return { kind: 'pageUp' };
  if (raw === '\x1b[6~' || /^\x1b\[6;\d+~$/.test(raw)) return { kind: 'pageDown' };
  if (raw === '\x1bOA') return { kind: 'up' };
  if (raw === '\x1bOB') return { kind: 'down' };
  if (raw === '\x1bOC') return { kind: 'right' };
  if (raw === '\x1bOD') return { kind: 'left' };
  if (raw === '\x1bOH') return { kind: 'home' };
  if (raw === '\x1bOF') return { kind: 'end' };
  if (raw.length === 2 && raw[0] === '\x1b') {
    const ch = raw[1].toLowerCase();
    if (ch === 'b') return { kind: 'wordLeft' };
    if (ch === 'f') return { kind: 'wordRight' };
    if (ch === 'm' || ch === 'c') return { kind: 'alt', ch };
    return { kind: 'noop' };
  }
  // Bracketed paste: unwrap markers and pass through as plain text.
  if (raw.startsWith('\x1b[200~')) {
    const body = raw.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
    const ev = decodeKey(body, { raw: body });
    return ev.kind === 'text' ? { ...ev, pasted: true } : ev;
  }
  return decodeKey(raw, { raw });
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

export function wrapPrompt(text, cursor, width) {
  const w = Math.max(8, width - 1);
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
          if (sp > off) cut = sp - off + 1;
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
  if (nextRow < 0 || nextRow >= lines.length) return null;
  const target = lines[nextRow];
  const maxCol = target.text.endsWith(' ') && nextRow + 1 < lines.length && lines[nextRow + 1].start === target.end
    ? Math.max(0, target.text.length - 1)
    : target.text.length;
  return target.start + Math.min(col, maxCol);
}

const TEX = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇', infty: '∞', cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', sim: '∼', equiv: '≡', propto: '∝',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftrightarrow: '⇔', iff: '⇔', mapsto: '↦',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', forall: '∀', exists: '∃', emptyset: '∅', neg: '¬',
  land: '∧', lor: '∨', ldots: '…', cdots: '⋯', dots: '…', prime: '′', mid: '|', quad: '  ', qquad: '    ', top: '⊤',
};
const BB = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', E: '𝔼', P: 'ℙ' };
const ACCENT = { hat: '̂', bar: '̄', overline: '̄', tilde: '̃', vec: '⃗', dot: '̇' };
const SUP = Object.fromEntries([...'0123456789+-=()nijkT'].map((c, i) => [c, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱʲᵏᵀ'][i]]));
const SUB = Object.fromEntries([...'0123456789+-=()aeijkmnoprstuvx'].map((c, i) => [c, [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢⱼₖₘₙₒₚᵣₛₜᵤᵥₓ'][i]]));
SUP['⊤'] = 'ᵀ';
const script =(body, map, mark) => ([...body].every((c) => map[c]) ? [...body].map((c) => map[c]).join('') : `${mark}${body.length > 1 ? `(${body})` : body}`);

// Best-effort LaTeX -> Unicode so equations read in a terminal: \frac{a}{b} -> a/b, x^2 -> x², \alpha -> α.
export function latexToText(tex = '') {
  let s = String(tex).replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|limits)\b/g, '').replace(/\\[,;:! ]/g, ' ');
  for (let prev; prev !== s;) {
    prev = s;
    s = s
      .replace(/\\([A-Za-z]+)/g, (m, name) => TEX[name] ?? m)
      .replace(/\\(?:text|textbf|textit|mathrm|mathbf|mathit|mathcal|boldsymbol|operatorname)\{([^{}]*)\}/g, '$1')
      .replace(/\\mathbb\{([^{}])\}/g, (_, c) => BB[c] || c)
      .replace(/\\(hat|bar|overline|tilde|vec|dot)\{([^{}])\}/g, (_, a, c) => c + ACCENT[a])
      .replace(/\\(hat|bar|tilde|vec)\s*([^\s{}\\])/g, (_, a, c) => c + ACCENT[a])
      .replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, a, b) => `${/^\w+$/.test(a) ? a : `(${a})`}/${/^\w+$/.test(b) ? b : `(${b})`}`)
      .replace(/\\sqrt\{([^{}]*)\}/g, (_, a) => (a.length > 1 ? `√(${a})` : `√${a}`))
      .replace(/\^\{([^{}]*)\}/g, (_, a) => script(a, SUP, '^'))
      .replace(/_\{([^{}]*)\}/g, (_, a) => script(a, SUB, '_'));
  }
  return s
    .replace(/\\([A-Za-z]+)/g, (m, name) => TEX[name] ?? name)
    .replace(/\^([^\s{}\\(])/g, (_, a) => script(a, SUP, '^'))
    .replace(/_([^\s{}\\(])/g, (_, a) => script(a, SUB, '_'))
    .replace(/[{}]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

const MATH_COLOR = '#c4b5fd';

// Parses inline Markdown (**bold**, *italic*, `code`, [label](url), $math$) into styled runs.
export function parseInline(raw = '', baseStyle = {}) {
  const runs = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*(?!\s)[^*]+(?<!\s)\*)|(\[([^\]]+)\]\(([^)]+)\))|\$\$([^$]+)\$\$|\$(?![\s\d])([^$\n]+?)(?<!\s)\$|\\\((.+?)\\\)/g;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) runs.push({ text: raw.slice(last, m.index), ...baseStyle });
    if (m[1]) runs.push({ text: m[1].slice(1, -1), ...baseStyle, color: baseStyle.color || 'cyan' });
    else if (m[2] || m[3]) runs.push({ text: (m[2] || m[3]).slice(2, -2), ...baseStyle, bold: true });
    else if (m[4]) runs.push({ text: m[4].slice(1, -1), ...baseStyle, italic: true });
    else if (m[5]) runs.push({ text: m[6], href: m[7], ...baseStyle, color: baseStyle.color || '#60a5fa', underline: true });
    else runs.push({ text: latexToText(m[8] ?? m[9] ?? m[10]), ...baseStyle, color: baseStyle.color || MATH_COLOR });
    last = m.index + m[0].length;
  }
  if (last < raw.length) runs.push({ text: raw.slice(last), ...baseStyle });
  return runs.length ? runs : [{ text: '', ...baseStyle }];
}

const stripInline = (s) => runsText(parseInline(s));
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
    const w = Math.max(1, width - pfx.length);
    const rem = plain.length - offset;
    let cut = Math.min(w, rem);
    if (rem > w) {
      const sp = plain.lastIndexOf(' ', offset + w);
      if (sp > offset) cut = sp - offset;
    }
    const segRuns = sliceRuns(runs, offset, offset + cut);
    const fullRuns = pfx ? [{ text: pfx, ...indentStyle }, ...segRuns] : segRuns;
    // pre: decoration columns that copy skips. soft: a wrapped continuation that copy joins back with a space.
    out.push({ text: pfx + plain.slice(offset, offset + cut), runs: fullRuns, ...(first ? {} : { pre: pfx.length, soft: true }) });
    offset += cut;
    if (offset < plain.length && plain[offset] === ' ') offset++;
    first = false;
  } while (offset < plain.length);
  return out;
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|[\s:|-]+\|\s*$/;

// Box-drawn Markdown table that shrinks widest columns to fit `width` and wraps long cells.
export function tableLines(block, width) {
  const hasHeader = block.length > 1 && TABLE_RULE.test(block[1]);
  const rows = block.filter((l) => !TABLE_RULE.test(l)).map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => stripInline(c.trim())));
  if (!rows.length) return [];
  const n = Math.max(...rows.map((r) => r.length));
  const w = Array.from({ length: n }, (_, j) => Math.max(1, ...rows.map((r) => (r[j] || '').length)));
  while (w.reduce((a, b) => a + b, 0) + 3 * n + 1 > width && Math.max(...w) > 3) w[w.indexOf(Math.max(...w))]--;
  const rule = (l, m, r) => {
    const text = l + w.map((x) => '─'.repeat(x + 2)).join(m) + r;
    return { text, dim: true, skip: true, runs: [{ text, dim: true }] };
  };
  const out = [rule('┌', '┬', '┐')];
  rows.forEach((r, ri) => {
    const cells = w.map((x, j) => wrapText(r[j] || '', x));
    const head = hasHeader && ri === 0;
    for (let k = 0; k < Math.max(...cells.map((c) => c.length)); k++) {
      const text = `│${cells.map((c, j) => ` ${(c[k] || '').padEnd(w[j])} `).join('│')}│`;
      out.push({ text, bold: head, runs: [{ text, bold: head }] });
    }
    if (head) out.push(rule('├', '┼', '┤'));
  });
  out.push(rule('└', '┴', '┘'));
  return out;
}

// Formats a Markdown message into wrapped terminal lines with styled `runs` and plain `text`.
export function formatMarkdown(md, width, { accent = 'cyan' } = {}) {
  const clean = String(md || '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/^\n+|\n+$/g, '');
  if (!clean) return [];
  const rawLines = clean.split('\n');
  const out = [];
  let inCode = false;
  let mathBuf = null;
  let tableBuf = [];

  const flushTable = () => {
    if (!tableBuf.length) return;
    out.push(...tableLines(tableBuf, width));
    tableBuf = [];
  };

  for (const line of rawLines) {
    const fence = /^```(\S*)\s*$/.exec(line.trim());
    if (fence) {
      flushTable();
      if (!inCode) {
        inCode = true;
        const lang = fence[1] ? ` ${fence[1]} ` : '';
        const rule = `╭─${lang}${'─'.repeat(Math.max(2, Math.min(24, width - 4 - lang.length)))}`;
        out.push({ text: rule, dim: true, skip: true, runs: [{ text: rule, dim: true }] });
      } else {
        inCode = false;
        const rule = `╰${'─'.repeat(Math.min(26, Math.max(4, width - 2)))}`;
        out.push({ text: rule, dim: true, skip: true, runs: [{ text: rule, dim: true }] });
      }
      continue;
    }

    if (inCode) {
      const w = Math.max(4, width - 2);
      let s = line;
      let join = false; // a hard-wrapped code line copies back as one line
      do {
        const chunk = s.slice(0, w);
        out.push({ text: `│ ${chunk}`, pre: 2, join, runs: [{ text: '│ ', dim: true }, { text: chunk, color: '#a5f3fc' }] });
        s = s.slice(w);
        join = true;
      } while (s.length);
      continue;
    }

    // Display math: $$ or \[ on its own line opens a block, $$ or \] closes it.
    if (mathBuf || /^\s*(\$\$|\\\[)\s*$/.test(line)) {
      if (!mathBuf) mathBuf = [];
      else if (/^\s*(\$\$|\\\])\s*$/.test(line)) {
        out.push(...wrapRuns([{ text: latexToText(mathBuf.join(' ')), color: MATH_COLOR }], width, '    ', '    '));
        mathBuf = null;
      } else mathBuf.push(line);
      continue;
    }

    if (TABLE_ROW.test(line)) {
      tableBuf.push(line);
      continue;
    }
    flushTable();

    if (!line.trim()) {
      out.push({ text: '', runs: [{ text: '' }] });
      continue;
    }

    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      const hr = '─'.repeat(Math.min(width, 40));
      out.push({ text: hr, dim: true, runs: [{ text: hr, dim: true }] });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      if (out.length && out[out.length - 1].text !== '') out.push({ text: '', runs: [{ text: '' }] });
      const runs = parseInline(heading[2].trim(), { bold: true, color: heading[1].length <= 2 ? accent : undefined });
      out.push(...wrapRuns(runs, width).map((l) => ({ ...l, bold: true })));
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      const runs = parseInline(quote[1], { dim: true, italic: true });
      out.push(...wrapRuns(runs, width, '▎ ', '▎ ', { dim: true }).map((l) => ({ ...l, dim: true, pre: 2 })));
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
      out.push({ kind: 'tool', tool: `+${rest.length} more`, detail: `${summary}  (Ctrl+T to expand)`, collapsed: true, agent: group[0].agent });
    }
  }
  return out;
}

// Copies text to the OS clipboard (UTF-16LE for Windows clip.exe) and falls back to OSC 52.
export function copyToClipboard(text, stdout = process.stdout) {
  if (!text) return false;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('clip.exe', [], { input: Buffer.from(text, 'utf16le'), windowsHide: true, timeout: 3000 });
      if (!r.error && r.status === 0) return true;
    } else if (process.platform === 'darwin') {
      const r = spawnSync('pbcopy', [], { input: text, encoding: 'utf8', timeout: 3000 });
      if (!r.error && r.status === 0) return true;
    } else {
      for (const [cmd, args] of [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]) {
        const r = spawnSync(cmd, args, { input: text, encoding: 'utf8', timeout: 3000 });
        if (!r.error && r.status === 0) return true;
      }
    }
  } catch {}
  if (stdout?.write) {
    try {
      stdout.write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
      return true;
    } catch {}
  }
  return false;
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
  { cmd: '/default', args: '[reset]', desc: 'Save the current agent, model and effort as defaults' },
  { cmd: '/models', args: '', desc: 'Refresh live model list from installed CLIs' },
  { cmd: '/agent', args: '[claude|codex|agy]', desc: 'Switch active agent or open picker' },
  { cmd: '/account', args: '[auto|main|<name>]', desc: 'Switch account or open picker' },
  { cmd: '/compact', args: '[agent]', desc: 'Fold chat into handover note and start fresh low-token session' },
  { cmd: '/copy', args: '[code|all|prompt]', desc: 'Copy last reply, last code block, full chat, or prompt' },
  { cmd: '/resume', args: '[filter words]', desc: 'Search and resume saved Hydra chats & native sessions' },
  { cmd: '/new', args: '', desc: 'Start a fresh empty chat (/clear)' },
  { cmd: '/stop', args: '', desc: 'Stop the running agent. Send a message to carry on' },
  { cmd: '/status', args: '', desc: 'Show target, context %, token/cache stats, and account usage' },
  { cmd: '/usage', args: '', desc: 'Show usage bars and reset times for every agent and account' },
  { cmd: '/diff', args: '', desc: 'Show git status and diff stat inline (0 tokens)' },
  { cmd: '/note', args: '[refresh]', desc: 'Show or refresh the rolling handover note' },
  { cmd: '/tools', args: '', desc: 'Toggle compact vs expanded tool call log (Ctrl+T)' },
  { cmd: '/undo', args: '', desc: 'Remove last exchange from current chat' },
  { cmd: '/rewind', args: '[turn] [chat|code]', desc: 'Restore code and/or chat to an earlier checkpoint (works across all agents)' },
  { cmd: '/fork', args: '[agent] [turn]', desc: 'Branch this chat into a new chat (optionally switching agent or checkpoint)' },
  { cmd: '/apply', args: '', desc: 'Apply uncommitted diff patch synced from another machine' },
  { cmd: '/mouse', args: '[on|off]', desc: 'Toggle mouse capture vs raw terminal selection (Alt+M)' },
  { cmd: '/doctor', args: '', desc: 'Check installed CLIs, hooks, skills, and profiles' },
  { cmd: '/help', args: '', desc: 'List all slash commands and keyboard shortcuts' },
  { cmd: '/exit', args: '', desc: 'Exit Hydra' },
];

const ALIASES = new Map([
  ['clear', '/new'],
  ['handoff', '/compact'],
  ['limits', '/usage'],
  ['tokens', '/status'],
  ['cost', '/status'],
  ['git', '/diff'],
  ['checkpoint', '/rewind'],
  ['checkpoints', '/rewind'],
  ['teleport', '/apply'],
  ['quit', '/exit'],
  ['?', '/help'],
]);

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

// Most likely first: exact name or alias, then name prefix, then alias prefix.
// Ties go to the most recently used command (`recent` is newest first).
// After "/model " and the like, `argsFor(cmd)` gives [{ value, desc }] and each match becomes a full command line.
export function matchSlashSuggestions(prompt, recent = [], argsFor = () => null) {
  const t = (prompt || '').trimStart();
  if (!t || t.includes('\n')) return [];
  const withArg = /^\/([a-z]+)\s+(\S*)$/i.exec(t);
  if (withArg) {
    const cmd = ALIASES.get(withArg[1].toLowerCase()) || `/${withArg[1].toLowerCase()}`;
    const q = withArg[2].toLowerCase();
    const rank = (o) => (o.value.toLowerCase().startsWith(q) ? 0 : `${o.value} ${o.desc || ''}`.toLowerCase().includes(q) ? 1 : -1);
    return (argsFor(cmd) || []).filter((o) => rank(o) >= 0).sort((a, b) => rank(a) - rank(b)).map((o) => ({ cmd: `${cmd} ${o.value}`, args: '', desc: o.desc || '' }));
  }
  const m = /^([/\\])([a-z?]*)$/i.exec(t);
  if (!m) return [];
  const q = m[2].toLowerCase();
  if (m[1] === '\\' && !q) return [];
  const tier = (c) =>
    c.cmd.slice(1) === q || ALIASES.get(q) === c.cmd ? 0
      : c.cmd.slice(1).startsWith(q) ? 1
        : [...ALIASES.entries()].some(([a, target]) => target === c.cmd && a.startsWith(q)) ? 2 : -1;
  const age = (c) => (recent.includes(c.cmd) ? recent.indexOf(c.cmd) : recent.length);
  return SLASH_COMMANDS.filter((c) => tier(c) >= 0).sort((a, b) => tier(a) - tier(b) || age(a) - age(b));
}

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

// Normalizes a Markdown link target (URL or local path) into a clickable URI and OS path.
export function resolveLink(href, cwd = process.cwd()) {
  const raw = String(href || '').trim();
  if (!raw) return { url: '', localPath: null };
  if (/^https?:\/\//i.test(raw)) return { url: raw, localPath: null };
  if (/^file:\/\//i.test(raw)) {
    const clean = raw.replace(/#.*$/, '');
    try {
      return { url: raw, localPath: fileURLToPath(clean) };
    } catch {
      return { url: raw, localPath: null };
    }
  }
  const stripped = raw.replace(/#.*$/, '').replace(/:\d+(?::\d+)?$/, '');
  const unslashed = process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(stripped) ? stripped.slice(1) : stripped;
  const resolved = path.resolve(cwd, unslashed);
  try {
    return { url: pathToFileURL(resolved).href, localPath: resolved };
  } catch {
    return { url: raw, localPath: resolved };
  }
}

// Opens a URL or local file (.docx, .pdf, etc.) with the OS default application.
export function openLink(href, cwd = process.cwd()) {
  const { url, localPath } = resolveLink(href, cwd);
  const target = localPath || url;
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${target.replace(/'/g, "''")}'`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

// Returns the link href (or bare URL / file path) under 0-based `col` of a rendered chat line.
export function linkAtColumn(line, col) {
  if (!line || col < 0) return null;
  let pos = 0;
  for (const r of line.runs || []) {
    const end = pos + (r.text || '').length;
    if (col >= pos && col < end && r.href) return r.href;
    pos = end;
  }
  const text = line.text || '';
  for (const m of text.matchAll(/(?:https?:\/\/|file:\/\/\/?)[^\s)>'"]+|[A-Za-z]:\\[^\s)>'"]+/g)) {
    if (col >= m.index && col < m.index + m[0].length) return m[0];
  }
  return null;
}

export const PASTE_LINE_THRESHOLD = 5;
export const PASTE_CHAR_THRESHOLD = 300;

export function isLargePaste(text) {
  const s = String(text || '');
  return s.split('\n').length >= PASTE_LINE_THRESHOLD || s.length >= PASTE_CHAR_THRESHOLD;
}

export function pasteToken(text, id) {
  const lines = String(text || '').split('\n').length;
  return lines > 1 ? `[Pasted #${id}: ${lines} lines]` : `[Pasted #${id}: ${text.length} chars]`;
}

export function expandPastes(text, pastes) {
  if (!pastes?.size) return text;
  let out = text;
  for (const [token, body] of pastes) {
    if (out.includes(token)) out = out.replaceAll(token, body);
  }
  return out;
}
