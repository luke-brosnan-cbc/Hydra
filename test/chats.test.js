import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import React from 'react';
import { render } from 'ink-testing-library';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-chats-'));
process.env.HYDRA_HOME = mkTmp();
process.env.HYDRA_TITLES = 'off'; // no Haiku calls from tests
// Temp repos have no remote host to take a git identity from.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const { saveChat, listChats, resumeNotes, initChats, pullChats, pushChats } = await import('../src/chats.js');
const { loadConfig } = await import('../src/profiles.js');
const { Home } = await import('../src/ui.js');
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

test('a chat saved on one machine reaches another through a git repo', () => {
  const remote = mkTmp();
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const a = path.join(mkTmp(), 'chats');
  const b = path.join(mkTmp(), 'chats');
  initChats(remote, a);
  initChats(remote, b);
  const conv = { id: 'c1', entries: [{ kind: 'user', text: 'plan the move' }, { kind: 'text', text: 'ok' }], last: { agent: 'codex', account: 'work' }, session: 's1', note: 'N', noteUpTo: 2 };
  assert.equal(saveChat({ ...conv, entries: [] }, { cwd: a, dir: a }), null, 'an empty chat is not saved');
  saveChat(conv, { cwd: a, dir: a });
  assert.equal(pushChats(a, { wait: true }), 0);
  assert.equal(pullChats(b), null);
  const [chat] = listChats({ dir: b });
  assert.equal(chat.title, 'plan the move');
  assert.equal(chat.note, 'N');
  assert.equal(chat.machine, os.hostname());
  // b answers; a gets it.
  saveChat({ ...conv, entries: [...conv.entries, { kind: 'user', text: 'next' }] }, { cwd: b, dir: b });
  assert.equal(pushChats(b, { wait: true }), 0);
  assert.equal(pullChats(a), null);
  assert.equal(listChats({ dir: a })[0].entries.length, 3);
  assert.throws(() => initChats(remote, a), /already syncs/);
});

test('resuming warns when this machine has different code', () => {
  const repo = mkTmp();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const head = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  assert.deepEqual(resumeNotes({ head, cwd: repo }, repo), []);
  assert.match(resumeNotes({ head: 'f'.repeat(40), branch: 'feat', cwd: repo }, repo)[0], /Pull or check out/);
  assert.match(resumeNotes({ remote: 'git@x:other.git', cwd: '/elsewhere' }, repo)[0], /Open Hydra in that project/);
  assert.match(resumeNotes({ dirty: true, machine: 'work-laptop', cwd: repo, head }, repo)[0], /work-laptop had uncommitted changes/);
});

test('a chat from another machine continues with a handover of its messages', async () => {
  const { EventEmitter } = await import('node:events');
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const calls = [];
  const run = (target, opts) => {
    calls.push(opts);
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      turn.emit('event', { text: 'continuing' });
      turn.emit('event', { done: true });
    }, 5);
    return turn;
  };
  const chat = { id: 'c9', title: 'budget', machine: 'work-laptop', updatedAt: new Date().toISOString(), last: { agent: 'codex', account: 'work' }, session: 'th1', note: 'Budget is 40k', noteUpTo: 2, entries: [{ kind: 'user', text: 'budget?' }, { kind: 'text', text: '40k' }] };
  const dir = mkTmp();
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [{ chat, id: chat.id, provider: 'codex', account: 'work', pct: 0, mtimeMs: Date.now(), title: '[work-laptop] budget' }], run, noteWriter: async () => null, chatDir: dir }));
  const tick = () => new Promise((r) => setTimeout(r, 80));
  await tick();
  ui.stdin.write('\x1b[B'); // down to the sessions list
  await tick();
  ui.stdin.write('\r');
  await tick();
  for (const ch of 'go on') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.equal(calls[0].resume, null, 'another machine: no native session to resume');
  assert.match(calls[0].prompt, /Budget is 40k[\s\S]*go on$/);
  ui.unmount();
  assert.equal(listChats({ dir })[0]?.id, 'c9', 'saved under the same chat id');
});
