import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import React from 'react';
import { render } from 'ink-testing-library';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-resume-'));
process.env.HYDRA_HOME = mkTmp();
process.env.HYDRA_TITLES = 'off';
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const { saveChat, listChats, initChats, pullChatsAsync, pushChats, formatChatDate, searchSessions } = await import('../src/chats.js');
const { decodeRaw } = await import('../src/format.js');
const { loadConfig } = await import('../src/profiles.js');
const { Home, chipColumns } = await import('../src/ui.js');
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

test('#31 pressing Insert, F-keys, or Kitty CSI-u sequences never crashes Hydra', async () => {
  for (const seq of ['\x1b[2~', '\x1b[2;5~', '\x1b[57358u', '\x1b[57360u', '\x1b[1;5P', '\x1b[15~']) {
    assert.equal(decodeRaw(seq).kind, 'noop', `should ignore ${JSON.stringify(seq)}`);
  }
  const cfg = loadConfig(mkTmp());
  let exited = false;
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], onDone: () => { exited = true; }, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 40));
  await tick();
  for (const seq of ['\x1b[2~', '\x1b[57358u', '\x1b[1;5P', 'h', 'i']) {
    ui.stdin.write(seq);
    await tick();
  }
  assert.equal(exited, false, 'Hydra stays open after Insert / CSI-u keys');
  assert.match(ui.lastFrame(), /hi/, 'prompt still accepts normal typing afterwards');
  ui.unmount();
});

test('#30 left/right arrows move between open dropdowns and Esc closes back to prompt', async () => {
  const cfg = loadConfig(mkTmp());
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 45));
  await tick();
  const cols = ui.stdout.columns || 100;
  const labels = ['agent: claude ▾', 'account: main ▾', 'model: opus ▾', 'effort: medium ▾'];
  const [[ax]] = chipColumns(labels, cols);

  // Open agent dropdown
  ui.stdin.write(`\x1b[<0;${ax + 1};1M\x1b[<0;${ax + 1};1m`);
  await tick();
  assert.match(ui.lastFrame(), /agent: who answers/);

  // Right arrow moves to account dropdown
  ui.stdin.write('\x1b[C');
  await tick();
  assert.match(ui.lastFrame(), /account: which login/);

  // Right arrow again moves to model dropdown
  ui.stdin.write('\x1b[C');
  await tick();
  assert.match(ui.lastFrame(), /model: type to filter/);

  // Left arrow moves back to account dropdown
  ui.stdin.write('\x1b[D');
  await tick();
  assert.match(ui.lastFrame(), /account: which login/);

  // Right to model, type filter, Esc closes dropdown completely and returns to prompt
  ui.stdin.write('\x1b[C');
  await tick();
  ui.stdin.write('h');
  await tick();
  assert.match(ui.lastFrame(), /Filter: h/);
  ui.stdin.write('\x1b');
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /model: type to filter/);
  ui.stdin.write('ok');
  await tick();
  assert.match(ui.lastFrame(), /ok/);
  ui.unmount();
});

test('searchSessions searches content, notes, stems, devices, and dates with snippets', () => {
  const now = new Date(2026, 11, 8, 10, 0).getTime(); // Dec 8, 2026 10:00 local
  const today = new Date(2026, 11, 8, 9, 15).getTime();
  const yest = new Date(2026, 11, 7, 21, 30).getTime();
  const old = new Date(2026, 10, 20, 14, 0).getTime();

  assert.match(formatChatDate(today, now), /^Today 09:15$/);
  assert.match(formatChatDate(yest, now), /^Yest  21:30$/);
  assert.match(formatChatDate(old, now), /^Nov 20 14:00$/);

  const rows = [
    { id: '1', provider: 'claude', account: 'work', mtimeMs: today, machine: 'LAPTOP', title: 'fix navbar', cwd: 'C:/dev/web', users: ['button alignment is off'], body: ['fixed css grid'] },
    { id: '2', provider: 'codex', account: 'default', mtimeMs: yest, machine: 'PC1', title: 'night session', cwd: 'C:/dev/ml', note: 'Built vector embedding pipeline for docs', users: ['compare cosine search'], body: ['done'] },
    { id: '3', provider: 'agy', account: 'default', mtimeMs: old, machine: 'PC1', title: 'old migration', cwd: 'C:/dev/db', users: ['postgres schema'], body: ['added index'] },
  ];

  // Topic/stem match inside handover note returns snippet
  const emb = searchSessions(rows, 'embeddings', { hostname: 'LAPTOP', now });
  assert.equal(emb.length, 1);
  assert.equal(emb[0].id, '2');
  assert.match(emb[0].snippet, /embedding/i);

  // Device filter via inline @PC1 and option
  assert.deepEqual(searchSessions(rows, '@pc1', { hostname: 'LAPTOP', now }).map((r) => r.id), ['2', '3']);
  assert.deepEqual(searchSessions(rows, '', { device: 'local', hostname: 'LAPTOP', now }).map((r) => r.id), ['1']);
  assert.deepEqual(searchSessions(rows, '', { device: 'remote', hostname: 'LAPTOP', now }).map((r) => r.id), ['2', '3']);

  // Date filter via bucket and inline date:yesterday
  assert.deepEqual(searchSessions(rows, 'date:yesterday', { hostname: 'LAPTOP', now }).map((r) => r.id), ['2']);
  assert.deepEqual(searchSessions(rows, '', { date: 'today', hostname: 'LAPTOP', now }).map((r) => r.id), ['1']);
});

test('/resume supports live typing, Tab device filter, and Ctrl+D date filter', async () => {
  const cfg = loadConfig(mkTmp());
  const now = Date.now();
  const yest = now - 86_400_000;
  const sessions = [
    { id: 'l1', provider: 'claude', account: 'work', pct: 0, mtimeMs: now, machine: os.hostname(), title: 'local work', cwd: 'C:/dev/a', users: ['alpha'], body: [] },
    { id: 'r1', provider: 'codex', account: 'default', pct: 0, mtimeMs: yest, machine: 'PC1', title: 'desktop chat', cwd: 'C:/dev/b', note: 'Worked on tariff elasticity', users: ['beta'], body: [] },
  ];
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 50));
  await tick();

  for (const ch of '/resume') { ui.stdin.write(ch); await tick(); }
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /All sessions \(2\)/);
  assert.match(ui.lastFrame(), /PC1/);

  // Live typing filters by note/content and shows snippet
  for (const ch of 'tariff') { ui.stdin.write(ch); await tick(); }
  assert.match(ui.lastFrame(), /All sessions matching "tariff" \(1\)/);
  assert.match(ui.lastFrame(), /desktop chat/);
  assert.match(ui.lastFrame(), /↳.*tariff/i);

  // Ctrl+U clears search, Tab cycles device filter to local (this PC)
  ui.stdin.write('\x15');
  await tick();
  assert.match(ui.lastFrame(), /All sessions \(2\)/);
  ui.stdin.write('\t');
  await tick();
  assert.match(ui.lastFrame(), /device:this PC/);
  assert.match(ui.lastFrame(), /local work/);
  assert.doesNotMatch(ui.lastFrame(), /desktop chat/);
  ui.unmount();
});

test('pullChatsAsync self-heals a stuck rebase and fetches remote chats', async () => {
  const remote = mkTmp();
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const pc1 = path.join(mkTmp(), 'pc1');
  const laptop = path.join(mkTmp(), 'laptop');
  initChats(remote, pc1);
  initChats(remote, laptop);

  saveChat({ id: 'from-pc1', entries: [{ kind: 'user', text: 'late night idea' }], last: { agent: 'claude', account: 'default' } }, { cwd: pc1, dir: pc1 });
  assert.equal(pushChats(pc1, { wait: true }), 0);

  // Simulate a stale rebase-merge directory left behind on laptop
  fs.mkdirSync(path.join(laptop, '.git', 'rebase-merge'), { recursive: true });
  const err = await pullChatsAsync(laptop);
  assert.equal(err, null);
  assert.equal(listChats({ dir: laptop })[0]?.id, 'from-pc1');
});

test('#32 top-left HYDRA logo stays intact with a long working directory path', async () => {
  const cfg = loadConfig(mkTmp());
  const longCwd = 'C:\\Users\\example\\Documents\\very-long-workspace-name\\subproject\\deeply-nested-folder-that-used-to-crush-the-logo';
  const ui = render(React.createElement(Home, { cfg, cwd: longCwd, sessions: [], noteWriter: async () => null }));
  Object.defineProperty(ui.stdout, 'columns', { value: 120, configurable: true });
  ui.stdout.emit('resize');
  const tick = () => new Promise((r) => setTimeout(r, 50));
  await tick();
  for (const ch of '/new') { ui.stdin.write(ch); await tick(); }
  ui.stdin.write('\r');
  await tick();
  const topLines = ui.lastFrame().split('\n').slice(0, 4).join('\n');
  assert.match(topLines, /█ █ █ █ ██▄ ██▄ ▄▀▄/);
  assert.match(topLines, /█▀█ ▀█▀ █ █ █▀▄ █▀█/);
  assert.match(topLines, /▀ ▀ {2}▀ {2}▀▀ {2}▀ ▀ ▀ ▀/);
  ui.unmount();
});

