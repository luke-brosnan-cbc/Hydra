import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import React from 'react';
import { render } from 'ink-testing-library';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-cp-'));
process.env.HYDRA_HOME = mkTmp();
process.env.HYDRA_TITLES = 'off';
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const { captureCheckpoint, restoreCheckpoint, capturePatch, applyPatch, resumeNotes } = await import('../src/chats.js');
const { loadConfig } = await import('../src/profiles.js');
const { Home } = await import('../src/ui.js');
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

function initRepo() {
  const repo = mkTmp();
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

test('git-tree checkpoints capture and restore shell edits and untracked files with zero commits', () => {
  const repo = initRepo();
  const beforeCount = git(repo, 'rev-list', '--count', 'HEAD').stdout.trim();
  const cp = captureCheckpoint(repo);
  assert.match(cp.tree, /^[0-9a-f]{40}$/);
  assert.equal(git(repo, 'status', '--porcelain').stdout.trim(), '', 'capture leaves working tree clean');
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD').stdout.trim(), beforeCount, 'capture creates no commits');

  // Simulate an agent editing a file via shell + creating a new untracked file
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 999;\n');
  fs.writeFileSync(path.join(repo, 'extra.txt'), 'temp output\n');

  const res = restoreCheckpoint(repo, cp.tree);
  assert.equal(res.ok, true);
  assert.equal(res.removed, 1);
  assert.match(res.backupTree, /^[0-9a-f]{40}$/);
  assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8').trim(), 'export const v = 1;');
  assert.equal(fs.existsSync(path.join(repo, 'extra.txt')), false);
});

test('capturePatch and applyPatch teleport uncommitted edits and untracked files safely across clones', () => {
  const remote = mkTmp();
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const pc1 = initRepo();
  git(pc1, 'remote', 'add', 'origin', remote);
  git(pc1, 'push', '-q', '-u', 'origin', 'main');

  const laptop = mkTmp();
  git(laptop, 'clone', '-q', remote, laptop);

  // Dirty working tree on PC1: tracked edit + untracked file
  fs.writeFileSync(path.join(pc1, 'app.js'), 'export const v = 42;\n');
  fs.writeFileSync(path.join(pc1, 'notes.md'), 'hello from PC1\n');
  const patch = capturePatch(pc1);
  assert.ok(patch?.diff.includes('42'));
  assert.equal(patch.untracked.length, 1);
  assert.equal(patch.untracked[0].path, 'notes.md');

  // resumeNotes tells user to run /apply
  const notes = resumeNotes({ dirty: true, machine: 'PC1', patch, cwd: pc1 }, laptop);
  assert.match(notes[0], /Run \/apply/);

  // Apply on laptop
  const res = applyPatch(laptop, patch);
  assert.equal(res.ok, true);
  assert.equal(res.appliedDiff, true);
  assert.deepEqual(res.written, ['notes.md']);
  assert.equal(fs.readFileSync(path.join(laptop, 'app.js'), 'utf8').trim(), 'export const v = 42;');
  assert.equal(fs.readFileSync(path.join(laptop, 'notes.md'), 'utf8').trim(), 'hello from PC1');

  // Re-applying on already-modified laptop fails cleanly at git apply --check
  const dup = applyPatch(laptop, patch);
  assert.equal(dup.ok, false);
  assert.match(dup.error, /does not apply cleanly/);
});

test('/rewind and /fork work in the UI across agents', async () => {
  const repo = initRepo();
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const run = () => {
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n');
      turn.emit('event', { text: 'updated v to 2' });
      turn.emit('event', { done: true });
    }, 10);
    return turn;
  };
  const chatDir = mkTmp();
  const ui = render(React.createElement(Home, { cfg, cwd: repo, chatDir, sessions: [], run, noteWriter: async () => null, nameWriter: null }));
  const tick = () => new Promise((r) => setTimeout(r, 55));
  await tick();
  await tick();

  // Turn 1: agent mutates app.js to v = 2
  for (const ch of 'bump v') { ui.stdin.write(ch); await tick(); }
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const v = 2;\n');

  // /fork codex 1 restores repo to v = 1 and switches agent to codex
  for (const ch of '/fork codex 1') { ui.stdin.write(ch); await tick(); }
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8').trim(), 'export const v = 1;');
  assert.match(ui.lastFrame(), /agent: codex ▾/);
  assert.match(ui.lastFrame(), /Forked into a new chat on codex/);
  ui.unmount();
});
