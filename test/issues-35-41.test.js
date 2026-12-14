import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { loadConfig, modelLabel } from '../src/profiles.js';
import { pickAccount, recordClaudeUsage, readUsage } from '../src/usage.js';
import { nextTarget, contextWindow } from '../src/chat.js';
import { decodeRaw, parseInline, resolveLink, linkAtColumn, isLargePaste, pasteToken, expandPastes } from '../src/format.js';
import { Home } from '../src/ui.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-test-'));
const tick = () => new Promise((r) => setTimeout(r, 45));

const fakeRun = (reply = 'ok') => {
  const sent = [];
  const run = (target, opts) => {
    sent.push({ target, prompt: opts.prompt });
    const em = new EventEmitter();
    em.stop = () => {};
    setTimeout(() => {
      em.emit('event', { text: reply });
      em.emit('event', { done: true });
      em.emit('exit', 0);
    }, 10);
    return em;
  };
  return { run, sent };
};

test('#35 picks account with expiring weekly quota first while still respecting 5h limits', () => {
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = 'x';
  cfg.profiles.claude.backup = 'y';
  const now = 1_800_000_000;
  const usage = {
    // 50% used, 7d resets in 6h -> 50% / 6h = 8.33%/h (high urgency)
    default: { windows: [{ label: '5h', usedPct: 20, resetsAt: now + 3 * 3600 }, { label: '7d', usedPct: 50, resetsAt: now + 6 * 3600 }] },
    // 10% used, 7d resets in 6d -> 90% / 144h = 0.625%/h
    work: { windows: [{ label: '5h', usedPct: 10, resetsAt: now + 4 * 3600 }, { label: '7d', usedPct: 10, resetsAt: now + 6 * 86400 }] },
    // 5h is full (95%), even though 7d resets in 2h -> must be skipped
    backup: { windows: [{ label: '5h', usedPct: 95, resetsAt: now + 1 * 3600 }, { label: '7d', usedPct: 40, resetsAt: now + 2 * 3600 }] },
  };
  assert.equal(pickAccount('claude', { cfg, usageOf: (a) => usage[a], now }), 'default');
  const t = { agent: 'claude', account: 'work', model: 'opus', effort: 'medium' };
  assert.equal(nextTarget(t, { cfg, usageOf: (_, a) => usage[a], now: now * 1000 }).account, 'default');

  // Once default hits 5h ceiling, switches to work (still skipping backup).
  usage.default.windows[0].usedPct = 92;
  assert.equal(pickAccount('claude', { cfg, usageOf: (a) => usage[a], now }), 'work');

  // Partial rate-limit updates merge instead of wiping the other window.
  const hydraHome = mkTmp();
  recordClaudeUsage('default', { five_hour: { used_percentage: 25, resets_at: now + 3600 }, seven_day: { used_percentage: 40, resets_at: now + 86400 } }, { hydraHome });
  recordClaudeUsage('default', { five_hour: { used_percentage: 35, resets_at: now + 3600 } }, { hydraHome });
  const saved = readUsage('claude', 'default', { cfg, hydraHome });
  assert.deepEqual(saved.windows.map((w) => [w.label, w.usedPct]), [['5h', 35], ['7d', 40]]);
});

test('#36 highlighting prompt box text and pressing Backspace deletes all highlighted text', async () => {
  const cfg = loadConfig(mkTmp());
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null, nameWriter: null }));
  await tick();
  for (const ch of 'hello world') ui.stdin.write(ch);
  await tick();
  // Find the screen row where "hello world" is rendered (1-based y).
  const frameLines = ui.lastFrame().split('\n');
  const rowIdx = frameLines.findIndex((l) => l.includes('hello world'));
  assert.ok(rowIdx >= 0, 'prompt text rendered');
  const y = rowIdx + 1;
  // Drag across "world" (starts at panelX + 4 + 6 = 12, ends at 16).
  ui.stdin.write(`\x1b[<0;12;${y}M\x1b[<32;16;${y}M\x1b[<0;16;${y}m`);
  await tick();
  ui.stdin.write('\x7f'); // Backspace
  await tick();
  const after = ui.lastFrame();
  assert.match(after, /hello/);
  assert.doesNotMatch(after, /world/);
  ui.unmount();
});

test('#37 big pasted text is summarized in the UI and expanded when sent', async () => {
  const big = Array.from({ length: 12 }, (_, i) => `line ${i + 1} content`).join('\n');
  assert.equal(isLargePaste(big), true);
  const tok = pasteToken(big, 1);
  assert.equal(tok, '[Pasted #1: 12 lines]');
  assert.equal(expandPastes(`Check:\n${tok}`, new Map([[tok, big]])), `Check:\n${big}`);

  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const { run, sent } = fakeRun('got it');
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null, nameWriter: null }));
  await tick();
  // Send as a multi-chunk bracketed paste.
  ui.stdin.write(`\x1b[200~${big.slice(0, 60)}`);
  await tick();
  ui.stdin.write(`${big.slice(60)}\x1b[201~`);
  await tick();
  assert.match(ui.lastFrame(), /\[Pasted #1: 12 lines\]/);
  assert.doesNotMatch(ui.lastFrame(), /line 12 content/, 'raw pasted lines do not flood the prompt box');

  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt, big, 'agent receives full pasted text');
  assert.match(ui.lastFrame(), /\[Pasted #1: 12 lines\]/, 'chat view keeps the compact paste summary');
  ui.unmount();
});

test('#38 local file links preserve href, resolve to file:// URIs, and render OSC 8 hyperlinks', async () => {
  const runs = parseInline('See [report.pdf](docs/report.pdf) and [site](https://example.com)');
  const pdfRun = runs.find((r) => r.text === 'report.pdf');
  assert.equal(pdfRun?.href, 'docs/report.pdf');
  const resolved = resolveLink('docs/report.pdf', process.cwd());
  assert.match(resolved.url, /^file:\/\/\//);
  assert.equal(resolved.localPath, path.resolve(process.cwd(), 'docs/report.pdf'));
  assert.equal(linkAtColumn({ text: 'See report.pdf', runs }, 5), 'docs/report.pdf');

  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const { run } = fakeRun('Open [report.docx](docs/report.docx)');
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null, nameWriter: null }));
  await tick();
  for (const ch of 'hi') ui.stdin.write(ch);
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.match(ui.lastFrame(), /\x1b\]8;;file:\/\/\/[^\x07]*report\.docx\x07report\.docx\x1b\]8;;\x07/);
  ui.unmount();
});

test('#39 scrollbar click/drag and Shift+Arrow scroll the chat without a mouse wheel', async () => {
  assert.equal(decodeRaw('\x1b[1;2A').kind, 'scrollUp');
  assert.equal(decodeRaw('\x1b[1;2B').kind, 'scrollDown');
  assert.equal(decodeRaw('\x1b[1;5A').kind, 'scrollUp');
  assert.equal(decodeRaw('\x1b[1;5B').kind, 'scrollDown');

  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const longReply = Array.from({ length: 40 }, (_, i) => `Reply line number ${i + 1}`).join('\n');
  const { run } = fakeRun(longReply);
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null, nameWriter: null }));
  await tick();
  for (const ch of 'show lines') ui.stdin.write(ch);
  ui.stdin.write('\r');
  await tick();
  await tick();

  // Keyboard scroll up with Shift+Up
  ui.stdin.write('\x1b[1;2A');
  await tick();
  assert.match(ui.lastFrame(), /↑ 3 lines up/);

  // Click near the top of the right-hand scrollbar (col = columns - 1 = 99, y = 4) -> jumps to top
  ui.stdin.write('\x1b[<0;99;4M\x1b[<0;99;4m');
  await tick();
  assert.match(ui.lastFrame(), /Reply line number 1\b/);
  ui.unmount();
});

test('#40 codex model catalog includes gpt-6.3-astra with label and 1.05M context window', () => {
  const cfg = loadConfig(mkTmp());
  assert.ok(cfg.agents.codex.models.includes('gpt-6.3-astra'));
  assert.match(modelLabel('codex', 'gpt-6.3-astra', cfg), /GPT-6\.3-Astra/);
  assert.equal(contextWindow({ agent: 'codex', model: 'gpt-6.3-astra' }, 0), 1_050_000);
});

test('#41 backspacing / and pressing Esc on / exit slash command mode cleanly', async () => {
  const cfg = loadConfig(mkTmp());
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null, nameWriter: null }));
  await tick();
  ui.stdin.write('/');
  await tick();
  assert.match(ui.lastFrame(), /↑↓ choose · Enter runs/);
  ui.stdin.write('\x7f'); // Backspace
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /↑↓ choose · Enter runs/);
  assert.match(ui.lastFrame(), /Describe a task/);

  // Esc on bare / clears / and closes the popup; typing / again reopens it.
  ui.stdin.write('/');
  await tick();
  assert.match(ui.lastFrame(), /↑↓ choose · Enter runs/);
  ui.stdin.write('\x1b');
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /↑↓ choose · Enter runs/);
  assert.match(ui.lastFrame(), /Describe a task/);
  ui.stdin.write('/');
  await tick();
  assert.match(ui.lastFrame(), /↑↓ choose · Enter runs/);
  ui.unmount();
});
