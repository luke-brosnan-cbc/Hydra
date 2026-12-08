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
const gitEnv = (cwd, env, args, extra = {}) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000, env: { ...process.env, ...env }, ...extra });

// Snapshot the full working tree (including shell edits and untracked non-ignored files) as a git tree object.
// Uses a temporary GIT_INDEX_FILE so the repo's real index, status, and commit history stay untouched.
export function captureCheckpoint(cwd) {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return null;
  const root = top.stdout.trim();
  const tmpIdx = path.join(os.tmpdir(), `hydra-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  try {
    const head = git(root, 'rev-parse', '--verify', 'HEAD');
    if (head.status === 0) gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['read-tree', 'HEAD']);
    const add = gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['add', '-A']);
    if (add.status !== 0) return null;
    const tree = gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['write-tree']);
    if (tree.status !== 0) return null;
    return { tree: tree.stdout.trim(), head: head.status === 0 ? head.stdout.trim() : '', at: new Date().toISOString() };
  } finally {
    try { fs.rmSync(tmpIdx, { force: true }); } catch {}
  }
}

// Restore working tree files to a previously captured git tree object. Saves a backup tree of current state first.
export function restoreCheckpoint(cwd, tree) {
  if (!/^[0-9a-f]{40}$/i.test(tree || '')) return { ok: false, error: 'Invalid checkpoint tree hash.' };
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return { ok: false, error: 'Not inside a git repository.' };
  const root = top.stdout.trim();
  if (git(root, 'cat-file', '-t', tree).stdout.trim() !== 'tree') return { ok: false, error: `Checkpoint ${tree.slice(0, 7)} is no longer in git objects.` };
  const backup = captureCheckpoint(root);
  const tmpIdx = path.join(os.tmpdir(), `hydra-rst-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  try {
    const rt = gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['read-tree', tree]);
    if (rt.status !== 0) return { ok: false, error: rt.stderr.trim() || 'git read-tree failed' };
    const want = new Set(gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['ls-files']).stdout.split(/\r?\n/).filter(Boolean));
    const have = git(root, 'ls-files', '--cached', '--others', '--exclude-standard').stdout.split(/\r?\n/).filter(Boolean);
    const co = gitEnv(root, { GIT_INDEX_FILE: tmpIdx }, ['checkout-index', '-a', '-f']);
    if (co.status !== 0) return { ok: false, error: co.stderr.trim() || 'git checkout-index failed' };
    let removed = 0;
    for (const rel of have) {
      if (!want.has(rel)) {
        try { fs.rmSync(path.join(root, rel), { force: true }); removed++; } catch {}
      }
    }
    return { ok: true, backupTree: backup?.tree || null, removed };
  } finally {
    try { fs.rmSync(tmpIdx, { force: true }); } catch {}
  }
}

// Capture uncommitted changes (tracked diff + small untracked text files) so another machine can apply them with /apply.
// shortcut: capped at 256 KB total and skips binary files so the private chat-sync repo stays small.
export function capturePatch(cwd, { maxBytes = 256 * 1024 } = {}) {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return null;
  const root = top.stdout.trim();
  if (!git(root, 'status', '--porcelain').stdout.trim()) return null;
  const hasHead = git(root, 'rev-parse', '--verify', 'HEAD').status === 0;
  const diffRes = hasHead ? git(root, 'diff', 'HEAD', '--binary') : git(root, 'diff', '--cached', '--binary');
  let diff = diffRes.status === 0 ? diffRes.stdout : '';
  let bytes = Buffer.byteLength(diff, 'utf8');
  let truncated = false;
  if (bytes > maxBytes) { diff = ''; bytes = 0; truncated = true; }
  const untracked = [];
  const rawUntracked = git(root, 'ls-files', '--others', '--exclude-standard').stdout.split(/\r?\n/).filter(Boolean);
  for (const rel of rawUntracked) {
    try {
      const full = path.join(root, rel);
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 64 * 1024 || bytes + st.size > maxBytes) { truncated = true; continue; }
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue; // skip binary untracked files
      untracked.push({ path: rel, content: buf.toString('utf8') });
      bytes += buf.length;
    } catch {}
  }
  if (!diff && !untracked.length) return null;
  return { diff, untracked, truncated, bytes };
}

// Safely apply a portable patch captured on another machine. Checks before touching tracked files and never overwrites existing untracked files.
export function applyPatch(cwd, patch) {
  if (!patch || (!patch.diff && !patch.untracked?.length)) return { ok: false, error: 'No saved uncommitted patch to apply.' };
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return { ok: false, error: 'Not inside a git repository.' };
  const root = top.stdout.trim();
  if (patch.diff) {
    const chk = gitEnv(root, {}, ['apply', '--check', '--whitespace=nowarn'], { input: patch.diff });
    if (chk.status !== 0) return { ok: false, error: `Patch does not apply cleanly: ${(chk.stderr || '').trim().split('\n')[0] || 'conflict'}` };
    const ap = gitEnv(root, {}, ['apply', '--whitespace=nowarn'], { input: patch.diff });
    if (ap.status !== 0) return { ok: false, error: (ap.stderr || '').trim() || 'git apply failed' };
  }
  const written = [];
  const skipped = [];
  for (const f of patch.untracked || []) {
    const dest = path.resolve(root, f.path);
    if (!dest.startsWith(path.resolve(root) + path.sep)) { skipped.push(f.path); continue; }
    if (fs.existsSync(dest)) { skipped.push(f.path); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content, 'utf8');
    written.push(f.path);
  }
  return { ok: true, appliedDiff: Boolean(patch.diff), written, skipped };
}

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
  const state = codeState(cwd);
  const patch = state.dirty ? capturePatch(cwd) : null;
  const chat = {
    id: conv.id, title, updatedAt: new Date().toISOString(), machine: os.hostname(), cwd, ...state,
    ...(patch ? { patch } : {}),
    ...(conv.checkpoints?.length ? { checkpoints: conv.checkpoints.slice(-50) } : {}),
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
  if (chat.dirty && chat.machine !== os.hostname()) {
    notes.push(chat.patch
      ? `${chat.machine} had uncommitted changes (saved as a portable patch). Run /apply to restore them here.`
      : `${chat.machine} had uncommitted changes when the chat stopped. They are not here unless you pushed them.`);
  }
  return notes;
}

const isRepo = (dir) => fs.existsSync(path.join(dir, '.git'));
const lastLine = (s) => (s || '').trim().split('\n').pop() || 'unknown error';

// Self-heal a repo left mid-rebase by an interrupted or conflicting pull.
function clearStuckRebase(dir) {
  const gitDir = path.join(dir, '.git');
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
    git(dir, 'rebase', '--abort');
  }
}

function gitAsync(cwd, ...args) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 25_000);
    child.on('error', (err) => { clearTimeout(timer); resolve({ status: 1, stdout, stderr: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code ?? 1, stdout, stderr }); });
  });
}

// Start of Hydra: get chats from other machines. Returns an error message or null.
export function pullChats(dir = chatsDir()) {
  if (!isRepo(dir)) return null;
  clearStuckRebase(dir);
  const r = git(dir, 'pull', '--rebase', '--autostash', '-q', 'origin', 'main');
  if (r.status === 0 || /couldn't find remote ref/i.test(r.stderr)) return null; // empty repo: nothing pushed yet
  git(dir, 'rebase', '--abort');
  return `chat sync: pull failed (${lastLine(r.stderr)}). Run git in ${dir} to fix it.`;
}

// Non-blocking pull for /resume so chats from other machines appear without restarting Hydra.
export async function pullChatsAsync(dir = chatsDir()) {
  if (!isRepo(dir)) return null;
  clearStuckRebase(dir);
  const r = await gitAsync(dir, 'pull', '--rebase', '--autostash', '-q', 'origin', 'main');
  if (r.status === 0 || /couldn't find remote ref/i.test(r.stderr)) return null;
  await gitAsync(dir, 'rebase', '--abort');
  return `chat sync: pull failed (${lastLine(r.stderr)}). Run git in ${dir} to fix it.`;
}

const pushQueue = new Map();

// After a turn: commit and push in the background (serialized per repo so concurrent turns/titles never race).
// On exit: wait=true, so the push finishes before Hydra quits. Returns 0 on success when wait=true.
export function pushChats(dir = chatsDir(), { wait = false, onError } = {}) {
  if (!isRepo(dir)) return null;
  const msg = `chats from ${os.hostname()}`;
  if (wait) {
    clearStuckRebase(dir);
    git(dir, 'add', '-A');
    if (git(dir, 'diff', '--cached', '--quiet').status !== 0) git(dir, 'commit', '-qm', msg);
    let r = git(dir, 'push', '-q', '-u', 'origin', 'main');
    if (r.status !== 0) {
      const p = git(dir, 'pull', '--rebase', '--autostash', '-q', 'origin', 'main');
      if (p.status !== 0) {
        git(dir, 'rebase', '--abort');
        onError?.(`chat sync: push failed (${lastLine(p.stderr)})`);
        return p.status || 1;
      }
      r = git(dir, 'push', '-q', '-u', 'origin', 'main');
    }
    if (r.status !== 0) onError?.(`chat sync: push failed (${lastLine(r.stderr)})`);
    return r.status ?? 1;
  }

  const slot = pushQueue.get(dir);
  if (slot) {
    slot.again = true;
    if (onError) slot.onError = onError;
    return null;
  }
  const state = { again: false, onError };
  pushQueue.set(dir, state);
  (async () => {
    try {
      do {
        state.again = false;
        clearStuckRebase(dir);
        await gitAsync(dir, 'add', '-A');
        if ((await gitAsync(dir, 'diff', '--cached', '--quiet')).status !== 0) {
          await gitAsync(dir, 'commit', '-qm', msg);
        }
        let r = await gitAsync(dir, 'push', '-q', '-u', 'origin', 'main');
        if (r.status !== 0) {
          const p = await gitAsync(dir, 'pull', '--rebase', '--autostash', '-q', 'origin', 'main');
          if (p.status !== 0) {
            await gitAsync(dir, 'rebase', '--abort');
            state.onError?.(`chat sync: push failed (${lastLine(p.stderr)})`);
            break;
          }
          r = await gitAsync(dir, 'push', '-q', '-u', 'origin', 'main');
        }
        if (r.status !== 0) state.onError?.(`chat sync: push failed (${lastLine(r.stderr)})`);
      } while (state.again);
    } finally {
      pushQueue.delete(dir);
    }
  })();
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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

export function formatChatDate(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const n = new Date(now);
  const startToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (ms >= startToday) return `Today ${hhmm}`;
  if (ms >= startToday - 86_400_000) return `Yest  ${hhmm}`;
  if (d.getFullYear() === n.getFullYear()) return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${hhmm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `;
}

export function dateBucketMatch(ms, bucket = 'all', now = Date.now()) {
  if (!bucket || bucket === 'all') return true;
  if (!Number.isFinite(ms)) return false;
  const n = new Date(now);
  const startToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  if (bucket === 'today') return ms >= startToday;
  if (bucket === 'yesterday') return ms >= startToday - 86_400_000 && ms < startToday;
  if (bucket === 'week') return ms >= now - 7 * 86_400_000;
  if (bucket === 'month') return ms >= now - 30 * 86_400_000;
  // Explicit YYYY-MM-DD or YYYY-MM prefix match
  const iso = new Date(ms).toISOString().slice(0, 10);
  return iso.startsWith(bucket);
}

// Lightweight suffix strip so "embeddings" matches "embedding" and "migrations" matches "migration".
const stem = (w) => (w.length >= 5 ? w.replace(/(?:ing|ed|es|s)$/, '') : w);

function matchSnippet(texts, terms) {
  for (const raw of texts) {
    if (!raw) continue;
    const flat = String(raw).replace(/\s+/g, ' ').trim();
    const low = flat.toLowerCase();
    for (const t of terms) {
      let idx = low.indexOf(t);
      let len = t.length;
      if (idx < 0) {
        const st = stem(t);
        if (st !== t && st.length >= 4) {
          idx = low.indexOf(st);
          len = st.length;
        }
      }
      if (idx >= 0) {
        const start = Math.max(0, idx - 28);
        const end = Math.min(flat.length, idx + len + 62);
        return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
      }
    }
  }
  return '';
}

// Ranked full-content search across titles, handover notes, messages, folders, devices and dates.
// Supports inline tokens: @device / from:device, date:today|yesterday|week|month|YYYY-MM-DD, agent:claude|codex|agy.
export function searchSessions(rows, query = '', { device = 'all', date = 'all', hostname = os.hostname(), now = Date.now() } = {}) {
  let devFilter = device || 'all';
  let dateFilter = date || 'all';
  let agentFilter = '';
  const terms = [];

  for (const raw of String(query || '').trim().split(/\s+/).filter(Boolean)) {
    const low = raw.toLowerCase();
    if (low.startsWith('@') && low.length > 1) devFilter = low.slice(1);
    else if (/^(?:from|device|pc):(.+)$/.test(low)) devFilter = low.replace(/^(?:from|device|pc):/, '');
    else if (/^(?:date|when):(.+)$/.test(low)) dateFilter = low.replace(/^(?:date|when):/, '');
    else if (/^agent:(.+)$/.test(low)) agentFilter = low.replace(/^agent:/, '');
    else terms.push(low);
  }

  const hostLow = (hostname || '').toLowerCase();
  const scored = [];
  for (const s of rows) {
    const machine = s.machine || hostname;
    const machLow = (machine || '').toLowerCase();
    if (devFilter === 'local' || devFilter === 'this') {
      if (machLow !== hostLow) continue;
    } else if (devFilter === 'remote' || devFilter === 'other') {
      if (!machLow || machLow === hostLow) continue;
    } else if (devFilter !== 'all') {
      if (!machLow.includes(devFilter.toLowerCase())) continue;
    }

    if (!dateBucketMatch(s.mtimeMs, dateFilter, now)) continue;
    if (agentFilter && !(s.provider || '').toLowerCase().includes(agentFilter)) continue;

    if (!terms.length) {
      scored.push({ row: s, score: 0, snippet: '' });
      continue;
    }

    const titleLow = (s.title || '').toLowerCase();
    const noteLow = (s.note || '').toLowerCase();
    const isoDate = Number.isFinite(s.mtimeMs) ? new Date(s.mtimeMs).toISOString().slice(0, 10) : '';
    const metaLow = [s.cwd, machine, s.provider, s.account, isoDate, formatChatDate(s.mtimeMs, now)].filter(Boolean).join(' ').toLowerCase();
    const usersLow = (s.users || []).join('\n').toLowerCase();
    const bodyLow = (s.body || []).join('\n').toLowerCase();

    let total = 0;
    let ok = true;
    let bodyHit = false;
    for (const t of terms) {
      const st = stem(t);
      const hitIn = (hay, weight) => {
        if (!hay) return 0;
        if (hay.includes(t)) return weight;
        if (st !== t && st.length >= 4 && hay.includes(st)) return weight * 0.7;
        return 0;
      };
      const wTitle = hitIn(titleLow, 10);
      const wNote = hitIn(noteLow, 8);
      const wMeta = hitIn(metaLow, 6);
      const wUser = hitIn(usersLow, 4);
      const wBody = hitIn(bodyLow, 2);
      const best = Math.max(wTitle, wNote, wMeta, wUser, wBody);
      if (!best) { ok = false; break; }
      if (!wTitle && (wNote || wUser || wBody)) bodyHit = true;
      total += wTitle + wNote + wMeta + wUser + wBody;
    }
    if (!ok) continue;

    // Gentle recency tie-breaker (up to +2 points for very recent chats).
    const ageDays = Math.max(0, (now - (s.mtimeMs || 0)) / 86_400_000);
    total += 2 / (1 + ageDays / 7);
    const snippet = bodyHit ? matchSnippet([s.note, ...(s.users || []), ...(s.body || [])], terms) : '';
    scored.push({ row: s, score: total, snippet });
  }

  scored.sort((a, b) => (terms.length ? b.score - a.score || (b.row.mtimeMs || 0) - (a.row.mtimeMs || 0) : (b.row.mtimeMs || 0) - (a.row.mtimeMs || 0)));
  return scored.map(({ row, snippet }) => (snippet ? { ...row, snippet } : row));
}
