import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { loadConfig, saveDefaults } from '../src/profiles.js';
import { askCheap, nextTarget, parseEvent } from '../src/chat.js';
import { matchSlashSuggestions } from '../src/format.js';
import { Home } from '../src/ui.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-test-'));
const tick = () => new Promise((r) => setTimeout(r, 45));

test('#27 each agent defaults to its best everyday model at medium effort, also when config.json saved nulls', () => {
  const home = mkTmp();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ agents: { claude: { model: null, effort: null } } }));
  const cfg = loadConfig(home);
  assert.deepEqual([cfg.agents.claude.model, cfg.agents.claude.effort], ['claude-opus-5-6', 'medium']);
  assert.deepEqual([cfg.agents.codex.model, cfg.agents.codex.effort], ['gpt-6.2-sol', 'medium']);
  assert.deepEqual([cfg.agents.agy.model, cfg.agents.agy.effort], ['gemini-4-neon-medium', 'medium']);
});

test('#25 saveDefaults changes defaults, null restores the built-in one, live model lists are not written', () => {
  const home = mkTmp();
  saveDefaults({ agent: 'codex', agents: { codex: { model: 'gpt-6-luna', effort: 'low' } } }, home);
  let cfg = loadConfig(home);
  assert.deepEqual([cfg.defaults.agent, cfg.agents.codex.model, cfg.agents.codex.effort], ['codex', 'gpt-6-luna', 'low']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).agents.codex.models, undefined);
  saveDefaults({ agents: { codex: { model: null, effort: null } } }, home);
  cfg = loadConfig(home);
  assert.deepEqual([cfg.defaults.agent, cfg.agents.codex.model], ['codex', 'gpt-6.2-sol']);
});

test('#26 "/model " lists choices to pick with arrows and Enter; typed text filters them', () => {
  const argsFor = (cmd) => (cmd === '/model' ? [{ value: 'default', desc: 'Hydra default: opus' }, { value: 'opus', desc: 'default · Claude Opus' }, { value: 'sonnet', desc: 'Claude Sonnet' }] : null);
  assert.deepEqual(matchSlashSuggestions('/model ', [], argsFor).map((s) => s.cmd), ['/model default', '/model opus', '/model sonnet']);
  assert.deepEqual(matchSlashSuggestions('/model so', [], argsFor).map((s) => s.cmd), ['/model sonnet']);
  assert.deepEqual(matchSlashSuggestions('/model custom-id', [], argsFor), [], 'no match: Enter sends the typed id');
  assert.deepEqual(matchSlashSuggestions('/copy ', [], argsFor), [], 'commands without choices show nothing');
});

test('#26 #25 in the UI: "/agent " then Enter switches agent, and the picker says what is default', async () => {
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null, nameWriter: null }));
  await tick();
  await tick();
  for (const ch of '/agent ') { ui.stdin.write(ch); await tick(); }
  assert.match(ui.lastFrame(), /\/agent codex\s+gpt-6\.2-sol · medium/);
  ui.stdin.write('\x1b[B'); // down to codex
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /agent: codex ▾/);
  assert.match(ui.lastFrame(), /model: gpt-6\.2-sol ▾/, 'the chip shows the model in use, not "default"');
  for (const ch of '/model') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /Hydra default: gpt-6\.2-sol/);
  ui.unmount();
});

test('#27 the model Claude reports at start is kept, to confirm what ran', () => {
  assert.deepEqual(parseEvent('claude', { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-5' }), [{ session: 's1', model: 'claude-opus-5-5' }]);
});

test('#23 the note writer moves to Codex when every Claude account is near its limit or Haiku fails', async () => {
  const cfg = loadConfig(mkTmp());
  const calls = [];
  const haiku = async () => (calls.push('haiku'), 'from haiku');
  const lite = async () => (calls.push('codex'), 'from codex');
  assert.equal(await askCheap('s', 'p', { cfg, account: 'default', haiku, lite, claudeLoad: () => 20 }), 'from haiku');
  assert.equal(await askCheap('s', 'p', { cfg, account: 'default', haiku, lite, claudeLoad: () => 95 }), 'from codex');
  assert.equal(await askCheap('s', 'p', { cfg, account: 'default', haiku: async () => null, lite, claudeLoad: () => 20 }), 'from codex');
  assert.deepEqual(calls, ['haiku', 'codex', 'codex']);
});

test('#24 the next message avoids an account that will fill within 30 minutes', () => {
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = 'x';
  const now = Date.now() / 1000;
  // main: 80% used 1h into a 5h window, so full in 15 min. work: 30% and steady.
  const use = { default: { windows: [{ label: '5h', usedPct: 80, resetsAt: now + 4 * 3600 }] }, work: { windows: [{ label: '5h', usedPct: 30, resetsAt: now + 1 * 3600 }] } };
  const t = { agent: 'claude', account: 'default', model: 'opus', effort: 'medium' };
  assert.equal(nextTarget(t, { cfg, usageOf: (_, a) => use[a], last: { agent: 'claude', account: 'default' } }).account, 'work');
});

test('a plain click leaves no highlight, Ctrl+Z undoes a paste, Ctrl+C asks before it quits', async () => {
  const cfg = loadConfig(mkTmp());
  let done = false;
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null, nameWriter: null, onDone: () => { done = true; } }));
  await tick();
  for (const ch of 'fix it') ui.stdin.write(ch);
  await tick();
  // A click in the prompt box (row 6): press, motion on the same cell and one cell over, release.
  ui.stdin.write('\x1b[<0;10;6M\x1b[<32;10;6M\x1b[<32;11;6M\x1b[<0;11;6m');
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /Copied/, 'a click with a one-cell wobble highlights and copies nothing');

  ui.stdin.write(' plus a big accidental paste');
  await tick();
  assert.match(ui.lastFrame(), /accidental paste/);
  ui.stdin.write('\x1a'); // Ctrl+Z
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /accidental paste/);
  assert.match(ui.lastFrame(), /fix it/);
  ui.stdin.write('\x1a');
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /fix it/, 'typing without a pause is one undo step');

  ui.stdin.write('\x03');
  await tick();
  assert.match(ui.lastFrame(), /Press Ctrl\+C again to quit/);
  assert.equal(done, false);
  ui.stdin.write('x'); // any other key cancels
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /Press Ctrl\+C again/);
  ui.stdin.write('\x03');
  await tick();
  ui.stdin.write('\x03');
  await tick();
  assert.equal(done, true);
  ui.unmount();
});
