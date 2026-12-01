import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from './profiles.js';

const DEFAULT_WINDOWS = {
  claude: 200_000,
  codex: 200_000,
  agy: 1_000_000,
};

const HISTORY_DIR = {
  claude: (home) => path.join(home, '.claude', 'projects'),
  codex: (home) => path.join(home, '.codex', 'sessions'),
  agy: (home) => path.join(home, '.gemini', 'antigravity-cli', 'brain'),
};
// Inside a Hydra account folder (CLAUDE_CONFIG_DIR, CODEX_HOME, or agy's moved home).
const PROFILE_HISTORY_DIR = {
  claude: (dir) => path.join(dir, 'projects'),
  codex: (dir) => path.join(dir, 'sessions'),
  agy: (dir) => HISTORY_DIR.agy(dir),
};

// History folders for every account of one agent: [{ dir, account }].
export function accountRoots(agent, cfg = loadConfig(), home = os.homedir()) {
  return [
    { dir: HISTORY_DIR[agent](home), account: 'default' },
    ...Object.entries(cfg.profiles?.[agent] || {}).map(([account, dir]) => ({ dir: PROFILE_HISTORY_DIR[agent](dir), account })),
  ];
}

export function getDefaultRoots(home = os.homedir(), cfg = loadConfig()) {
  return Object.fromEntries(Object.keys(HISTORY_DIR).map((a) => [a, accountRoots(a, cfg, home)]));
}

// Roots may be a folder, a list of folders, or [{ dir, account }].
const normRoots = (r) => (r == null ? [] : Array.isArray(r) ? r : [r]).map((x) => (typeof x === 'string' ? { dir: x, account: 'default' } : x));

function walkJsonl(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Claude subagent transcripts share the parent's sessionId; they are not separate sessions.
      if (entry.name !== 'subagents') walkJsonl(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

function safeJsonLines(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Skip partial/corrupt trailing line during live writes.
    }
  }
  return rows;
}

function titleOf(messages, id) {
  const text = messages.find((m) => m.role === 'user')?.text.replace(/<pasted_content[^>]*>[\s\S]*?(<\/pasted_content[^>]*>|$)/g, '[paste] ');
  return text?.replace(/\s+/g, ' ').trim().slice(0, 80) || id;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
        return part.text || '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

// Harness-injected text, not something the user typed.
function cleanClaudeText(text) {
  const t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return t.startsWith('<') ? '' : t;
}

// Context used / window, as a percentage with one decimal.
function pctOf(tokens, contextWindow) {
  return contextWindow ? Math.min(100, Math.round((tokens / contextWindow) * 1000) / 10) : 0;
}

// Live numbers written by `hydra hook statusline`, if the status line is installed.
function readLiveState(sessionId, hydraHome = process.env.HYDRA_HOME || path.join(os.homedir(), '.hydra')) {
  try {
    return JSON.parse(fs.readFileSync(path.join(hydraHome, 'state', `${sessionId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export function parseClaudeSession(filePath) {
  const rows = safeJsonLines(filePath);
  let id = path.basename(filePath, '.jsonl');
  let cwd = '';
  let updatedAt = '';
  let tokens = 0;
  const messages = [];
  const filesTouched = new Set();

  for (const row of rows) {
    if (row.sessionId) id = row.sessionId;
    if (row.cwd && !cwd) cwd = row.cwd;
    if (row.timestamp) updatedAt = row.timestamp;

    if (row.type === 'user' && row.message && !row.isMeta) {
      const text = cleanClaudeText(extractText(row.message.content));
      if (text) messages.push({ role: 'user', text, timestamp: row.timestamp || '' });
    } else if (row.type === 'assistant' && row.message) {
      const text = extractText(row.message.content).trim();
      if (text) messages.push({ role: 'assistant', text, timestamp: row.timestamp || '' });
      for (const part of Array.isArray(row.message.content) ? row.message.content : []) {
        if (part?.type === 'tool_use' && part.input?.file_path && ['Edit', 'Write', 'NotebookEdit'].includes(part.name)) {
          filesTouched.add(part.input.file_path);
        }
      }
      const u = row.message.usage;
      if (u) {
        tokens =
          (u.input_tokens || 0) +
          (u.cache_creation_input_tokens || 0) +
          (u.cache_read_input_tokens || 0) +
          (u.output_tokens || 0);
      }
    }
  }

  // shortcut: the transcript does not record the window size, so assume 1M once past 200k.
  let contextWindow = tokens > DEFAULT_WINDOWS.claude ? 1_000_000 : DEFAULT_WINDOWS.claude;
  let pct = pctOf(tokens, contextWindow);
  const live = readLiveState(id);
  if (live?.contextWindow) {
    ({ tokens, contextWindow, pct } = live);
  }
  return {
    id,
    provider: 'claude',
    filePath,
    cwd,
    updatedAt,
    title: titleOf(messages, id),
    tokens,
    contextWindow,
    pct,
    messages,
    filesTouched: [...filesTouched],
  };
}

export function parseCodexSession(filePath) {
  const rows = safeJsonLines(filePath);
  let id = path.basename(filePath, '.jsonl');
  let cwd = '';
  let updatedAt = '';
  let tokens = 0;
  let contextWindow = DEFAULT_WINDOWS.codex;
  const messages = [];

  for (const row of rows) {
    if (row.timestamp) updatedAt = row.timestamp;
    if (row.type === 'session_meta' && row.payload) {
      id = row.payload.id || row.payload.session_id || id;
      cwd = row.payload.cwd || cwd;
    } else if (row.type === 'response_item' && row.payload?.type === 'message') {
      const role = row.payload.role;
      const text = extractText(row.payload.content).trim();
      // Skip developer/system prompts and the AGENTS.md / context blocks Codex injects as user turns.
      const injected = role === 'user' && (text.startsWith('<') || text.startsWith('# AGENTS.md instructions'));
      if (text && (role === 'user' || role === 'assistant') && !injected) {
        messages.push({ role, text, timestamp: row.timestamp || '' });
      }
    } else if (row.type === 'event_msg' && row.payload?.type === 'token_count') {
      const info = row.payload.info;
      if (info?.last_token_usage?.total_tokens) {
        tokens = info.last_token_usage.total_tokens;
      } else if (info?.total_token_usage?.total_tokens) {
        tokens = info.total_token_usage.total_tokens;
      }
      if (info?.model_context_window) {
        contextWindow = info.model_context_window;
      }
    }
  }

  return {
    id,
    provider: 'codex',
    filePath,
    cwd,
    updatedAt,
    title: titleOf(messages, id),
    tokens,
    contextWindow,
    pct: pctOf(tokens, contextWindow),
    messages,
  };
}

export function parseAgySession(filePath) {
  const rows = safeJsonLines(filePath);
  const parts = filePath.split(path.sep);
  const brainIdx = parts.lastIndexOf('brain');
  const id = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : path.basename(path.dirname(filePath));
  let updatedAt = '';
  let tokens = 0;
  const messages = [];

  for (const row of rows) {
    if (row.created_at) updatedAt = row.created_at;
    if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT' && row.content) {
      const raw = String(row.content);
      const text = (raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? raw).trim();
      messages.push({ role: 'user', text, timestamp: row.created_at || '' });
    } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
      if (row.content) {
        messages.push({ role: 'assistant', text: String(row.content).trim(), timestamp: row.created_at || '' });
      }
      const total = (row.input_tokens || 0) + (row.cache_read_tokens || 0) + (row.output_tokens || 0);
      if (total > 0) tokens = total;
    }
  }

  const contextWindow = DEFAULT_WINDOWS.agy;
  return {
    id,
    provider: 'agy',
    filePath,
    cwd: '',
    updatedAt,
    title: titleOf(messages, id),
    tokens,
    contextWindow,
    pct: pctOf(tokens, contextWindow),
    messages,
  };
}

const SESSION_CACHE = new Map();

export function parseSession(filePath, provider) {
  const cacheKey = `${provider}:${filePath}`;
  try {
    const st = fs.statSync(filePath);
    const hit = SESSION_CACHE.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.session;
    const session =
      provider === 'claude' ? parseClaudeSession(filePath)
      : provider === 'codex' ? parseCodexSession(filePath)
      : provider === 'agy' ? parseAgySession(filePath)
      : (() => { throw new Error(`Unknown provider: ${provider}`); })();
    if (SESSION_CACHE.size > 2000) SESSION_CACHE.clear();
    SESSION_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, session });
    return session;
  } catch (err) {
    if (/Unknown provider/.test(err.message)) throw err;
    if (provider === 'claude') return parseClaudeSession(filePath);
    if (provider === 'codex') return parseCodexSession(filePath);
    if (provider === 'agy') return parseAgySession(filePath);
    throw err;
  }
}

export function listSessionFiles({ provider, roots = getDefaultRoots(), limit = 20 } = {}) {
  const providers = provider ? [provider] : ['claude', 'codex', 'agy'];
  const files = [];
  const add = (p, account, filePath) => files.push({ provider: p, account, filePath, mtimeMs: fs.statSync(filePath).mtimeMs });

  for (const p of providers) {
    for (const { dir, account } of normRoots(roots[p])) {
      if (!fs.existsSync(dir)) continue;
      if (p !== 'agy') {
        for (const f of walkJsonl(dir)) add(p, account, f);
        continue;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const candidate = path.join(dir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (entry.isDirectory() && fs.existsSync(candidate)) add(p, account, candidate);
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return limit ? files.slice(0, limit) : files;
}

export function listSessions({ provider, roots, limit = 10 } = {}) {
  const files = listSessionFiles({ provider, roots, limit: limit * 2 });
  const sessions = [];
  for (const f of files) {
    const s = { ...parseSession(f.filePath, f.provider), account: f.account };
    if (s.messages.length === 0) continue;
    sessions.push({ ...s, mtimeMs: f.mtimeMs });
    if (sessions.length >= limit) break;
  }
  return sessions;
}

export function findSession(idOrPrefix, { provider, roots } = {}) {
  const files = listSessionFiles({ provider, roots, limit: 200 });
  for (const f of files) {
    const s = { ...parseSession(f.filePath, f.provider), account: f.account };
    if (s.id === idOrPrefix || s.id.startsWith(idOrPrefix)) return s;
  }
  return null;
}

export function searchSessions(query, { provider, roots, limit = 10, scanLimit = 0 } = {}) {
  const needle = query.toLowerCase();
  const files = listSessionFiles({ provider, roots, limit: scanLimit });
  const hits = [];

  for (const f of files) {
    const s = { ...parseSession(f.filePath, f.provider), account: f.account };
    for (const m of s.messages) {
      const idx = m.text.toLowerCase().indexOf(needle);
      if (idx >= 0) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(m.text.length, idx + needle.length + 100);
        hits.push({
          id: s.id,
          provider: s.provider,
          updatedAt: s.updatedAt,
          cwd: s.cwd,
          role: m.role,
          snippet: m.text.slice(start, end).replace(/\s+/g, ' '),
        });
        break;
      }
    }
    if (hits.length >= limit) break;
  }
  return hits;
}
