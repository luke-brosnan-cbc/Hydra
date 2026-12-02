import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getHydraHome } from './profiles.js';
import { chatTitle } from './adapters.js';

// Hydra chats as JSON files, one per chat. When the folder is a git clone, Hydra pulls it at start and pushes
// it after each turn, so a chat left on one machine can continue on another.
// shortcut: a chat changed on two machines at once keeps the first push; the other machine's pull reports it.

export const chatsDir = (hydraHome = getHydraHome()) => path.join(hydraHome, 'chats');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 });

// Where the code stands, so the other machine can tell if it has the same code.
export function codeState(cwd) {
  const out = (...a) => {
    const r = git(cwd, ...a);
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const head = out('rev-parse', 'HEAD');
  if (!head) return {};
  return { remote: out('remote', 'get-url', 'origin'), branch: out('branch', '--show-current'), head, dirty: Boolean(out('status', '--porcelain')) };
}

export function newChatId() {
  return `${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
}

// conv is the chat ref in ui.js. Only the parts another machine needs are saved.
export function saveChat(conv, { cwd, dir = chatsDir() }) {
  if (!conv.id || !conv.entries.some((e) => e.kind === 'user')) return null;
  fs.mkdirSync(dir, { recursive: true });
  const title = conv.entries.find((e) => e.kind === 'user').text.split('\n')[0].slice(0, 80);
  const chat = {
    id: conv.id, title, updatedAt: new Date().toISOString(), machine: os.hostname(), cwd, ...codeState(cwd),
    last: conv.last, session: conv.session, note: conv.note, noteUpTo: conv.noteUpTo,
    entries: conv.entries,
  };
  fs.writeFileSync(path.join(dir, `${conv.id}.json`), JSON.stringify(chat, null, 1));
  return chat;
}

export function listChats({ dir = chatsDir(), limit = 4 } = {}) {
  if (!fs.existsSync(dir)) return [];
  const chats = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (/^This conversation started/.test(chat.title)) chat.title = chatTitle(chat.entries?.find((e) => e.kind === 'user')?.text) || chat.title; // saved before titles skipped handover text
      chats.push(chat);
    } catch {} // a half-written or conflicted file: skip it
  }
  return chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

// What to tell the user when they open a saved chat here. Empty when this machine has the same code.
export function resumeNotes(chat, cwd) {
  const here = codeState(cwd);
  const notes = [];
  if (chat.remote && here.remote !== chat.remote) notes.push(`This chat worked in ${chat.cwd} (${chat.remote}). Hydra here is in ${cwd}. Open Hydra in that project to work on the same code.`);
  else if (chat.head && here.head && here.head !== chat.head) notes.push(`The code here is at ${here.head.slice(0, 7)}. The chat left it at ${chat.head.slice(0, 7)} on ${chat.branch || 'a detached HEAD'}. Pull or check out that commit first.`);
  if (chat.dirty && chat.machine !== os.hostname()) notes.push(`${chat.machine} had uncommitted changes when the chat stopped. They are not here unless you pushed them.`);
  return notes;
}

const isRepo = (dir) => fs.existsSync(path.join(dir, '.git'));

// Start of Hydra: get chats from other machines. Returns an error message or null.
export function pullChats(dir = chatsDir()) {
  if (!isRepo(dir)) return null;
  const r = git(dir, 'pull', '--rebase', '--autostash', '-q', 'origin', 'main');
  if (r.status === 0 || /couldn't find remote ref/i.test(r.stderr)) return null; // empty repo: nothing pushed yet
  git(dir, 'rebase', '--abort');
  return `chat sync: pull failed (${(r.stderr || '').trim().split('\n').pop()}). Run git in ${dir} to fix it.`;
}

// After a turn: commit and push in the background. On exit: wait=true, so the push finishes before Hydra quits.
export function pushChats(dir = chatsDir(), { wait = false } = {}) {
  if (!isRepo(dir)) return null;
  const script = `git add -A && (git diff --cached --quiet || git commit -qm "chats from ${os.hostname()}") && (git push -q -u origin main || (git pull --rebase -q origin main && git push -q -u origin main))`;
  if (wait) return spawnSync(script, { cwd: dir, shell: true, windowsHide: true, timeout: 30_000 }).status;
  spawn(script, { cwd: dir, shell: true, windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  return null;
}

// `hydra chats init <git url>`: turn the chats folder into a clone of that (private) repo.
export function initChats(url, dir = chatsDir()) {
  if (isRepo(dir)) throw new Error(`${dir} already syncs. Its remote: ${git(dir, 'remote', 'get-url', 'origin').stdout.trim()}`);
  fs.mkdirSync(dir, { recursive: true });
  const run = (...a) => {
    const r = git(dir, ...a);
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.trim()}`);
    return r;
  };
  run('init', '-q', '-b', 'main');
  run('remote', 'add', 'origin', url);
  if (git(dir, 'ls-remote', '--exit-code', '--heads', 'origin', 'main').status === 0) {
    run('fetch', '-q', 'origin', 'main');
    run('reset', '-q', 'origin/main'); // keep local chat files; they get committed below
  }
  // No chats yet and an empty remote: nothing to push until the first chat.
  if (fs.readdirSync(dir).some((n) => n.endsWith('.json')) && pushChats(dir, { wait: true })) throw new Error(`could not push to ${url}`);
}

// Exit: the code the chat touched, if it would not reach another machine.
export function codeWarning(cwd) {
  const s = codeState(cwd);
  if (!s.head) return null;
  const ahead = git(cwd, 'rev-list', '--count', '@{u}..HEAD');
  const unpushed = ahead.status !== 0 ? `branch ${s.branch} has no upstream` : Number(ahead.stdout) ? `${Number(ahead.stdout)} commit(s) not pushed` : '';
  const parts = [s.dirty && 'uncommitted changes', unpushed].filter(Boolean);
  return parts.length ? `Hydra: ${cwd} has ${parts.join(' and ')}. Push them to continue on another machine.` : null;
}

export const nameKey = (id) => String(id).replace(/[^\w.-]/g, '_');

// AI-made chat names, one file per chat so two machines never edit the same file.
// They live in the chats folder, so they sync with the chats.
export function readNames(dir = chatsDir()) {
  const names = {};
  const sub = path.join(dir, 'titles');
  if (!fs.existsSync(sub)) return names;
  for (const f of fs.readdirSync(sub).filter((n) => n.endsWith('.json'))) {
    try { names[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(sub, f), 'utf8')); } catch {}
  }
  return names;
}

export function writeName(id, title, messages, dir = chatsDir()) {
  fs.mkdirSync(path.join(dir, 'titles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'titles', `${nameKey(id)}.json`), JSON.stringify({ title, messages }));
}

// Name a chat when it has none, or when it has twice the messages it had when named.
export const needsName = (named, messages) => messages > 0 && (!named || messages >= 2 * named.messages);
