import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, modelLabel } from '../src/profiles.js';
import { decodeRaw } from '../src/format.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-43-46-'));

test('#43 a held arrow key never types [B[B[B', () => {
  assert.equal(decodeRaw('\x1b[B\x1b[B\x1b[B').kind, 'down');
  assert.equal(decodeRaw('\x1bOA\x1bOA').kind, 'up');
  assert.equal(decodeRaw('ab\x1b[Bc').text, 'abc');
});

test('#45 #46 model catalog has Opus 5.6, GPT-6.3-Astra persistent effort and Gemini Helium', () => {
  const cfg = loadConfig(mkTmp());
  assert.ok(cfg.agents.claude.models.includes('claude-opus-5-6'));
  assert.match(modelLabel('claude', 'claude-opus-5-6', cfg), /Opus 5\.6/);
  assert.ok(cfg.agents.codex.models.includes('gpt-6.3-astra'));
  assert.ok(cfg.agents.codex.efforts.includes('persistent'));
  for (const e of ['high', 'xhigh', 'medium', 'low']) assert.ok(cfg.agents.agy.models.includes(`gemini-helium-${e}`));
  assert.match(modelLabel('agy', 'gemini-helium-high', cfg), /Gemini Helium/);
});

test('#44 dragging a highlight above the chat keeps scrolling the chat up', async () => {
  const React = (await import('react')).default;
  const { render } = await import('ink-testing-library');
  const { EventEmitter } = await import('node:events');
  const { Home } = await import('../src/ui.js');
  const tick = (ms = 45) => new Promise((r) => setTimeout(r, ms));
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const reply = Array.from({ length: 60 }, (_, i) => `Reply line number ${i + 1}`).join('\n');
  const run = () => {
    const em = new EventEmitter();
    em.stop = () => {};
    setTimeout(() => { em.emit('event', { text: reply }); em.emit('event', { done: true }); em.emit('exit', 0); }, 10);
    return em;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null, nameWriter: null }));
  await tick();
  for (const ch of 'go') ui.stdin.write(ch);
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /Reply line number 1\b/);
  const y = ui.lastFrame().split('\n').findIndex((l) => l.includes('Reply line number 60')) + 1;
  ui.stdin.write(`\x1b[<0;10;${y}M\x1b[<32;10;${y - 2}M\x1b[<32;10;1M`); // press, drag up, hold above the chat
  await tick(4000);
  assert.match(ui.lastFrame(), /Reply line number 1\b/, 'auto-scrolled to the top');
  ui.stdin.write('\x1b[<0;10;1m');
  await tick();
  ui.unmount();
});
