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

const oneLine = (s) => s.replace(/<pasted_content[^>]*>[\s\S]*?(<\/pasted_content[^>]*>|$)/g, '[paste] ').replace(/\s+/g, ' ').trim();

// Title from the first user message. A handed-over session starts with boilerplate,
// so its title is "↪ " plus the handover's objective, or the first real user message in it.
export function chatTitle(text) {
  if (!text) return '';
  if (/^The following is the Codex agent history whose request action you are assessing/.test(text)) return 'Codex approval check';
  if (/^(This conversation started with another agent or session|Continue the task in HANDOFF\.md)/.test(text)) {
    const objective = /## Objective\s*\n+([^\n]+)/.exec(text)?.[1];
    const firstUser = /<messages>\s*\n?User: ([^\n]+)/.exec(text)?.[1];
    const newMessage = /The user's new message:\s*\n+([^\n]+)/.exec(text)?.[1];
    const pick = objective || firstUser || newMessage;
    return pick ? `↪ ${oneLine(pick)}`.slice(0, 80) : '↪ continued session';
  }
  return oneLine(text).slice(0, 80);
}

function titleOf(messages, id) {
  return chatTitle(messages.find((m) => m.role === 'user')?.text) || id;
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
const CLAUDE_HARNESS_RE = /<(?:system-reminder|local-command-[^>\s]+|command-name|command-message|command-args|user-prompt-submit-hook)[^>]*>[\s\S]*?<\/(?:system-reminder|local-command-[^>\s]+|command-name|command-message|command-args|user-prompt-submit-hook)>/g;
function cleanClaudeText(text) {
  const t = text.replace(CLAUDE_HARNESS_RE, '').trim();
  return /^<(?:local-command|command-|system-reminder)/.test(t) ? '' : t;
}

const shortDetail = (v) => {
  const s = String(v ?? '').replace(/^"|"$/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 90 ? `${s.slice(0, 89)}…` : s;
};

const AGY_TOOLS = {
  run_command: 'Run', read_file: 'Read', view_file: 'Read', edit_file: 'Edit', replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit', sed_file: 'Edit', write_file: 'Write', write_to_file: 'Write',
  grep_search: 'Grep', find_by_name: 'Find', list_dir: 'LS', search_web: 'Web', read_url_content: 'Web',
  invoke_subagent: 'Subagent', manage_subagents: 'Subagent', manage_task: 'Task', update_steps: 'Plan',
};

function extractToolDetail(input = {}) {
  return shortDetail(
    input.command ?? input.cmd ?? input.CommandLine ?? input.file_path ?? input.Path ?? input.TargetFile ??
    input.DirectoryPath ?? input.SearchPath ?? input.path ?? input.pattern ?? input.Pattern ??
    input.Query ?? input.query ?? input.url ?? input.Url ?? input.toolSummary ?? input.description ?? '',
  );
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
  const entries = [];
  const filesTouched = new Set();

  for (const row of rows) {
    if (row.sessionId) id = row.sessionId;
    if (row.cwd && !cwd) cwd = row.cwd;
    if (row.timestamp) updatedAt = row.timestamp;

    if (row.type === 'user' && row.message && !row.isMeta) {
      const text = cleanClaudeText(extractText(row.message.content));
      if (text) {
        messages.push({ role: 'user', text, timestamp: row.timestamp || '' });
        entries.push({ kind: 'user', text });
      }
    } else if (row.type === 'assistant' && row.message) {
      const text = extractText(row.message.content).trim();
      if (text) {
        messages.push({ role: 'assistant', text, timestamp: row.timestamp || '' });
        entries.push({ kind: 'text', text, agent: 'claude' });
      }
      for (const part of Array.isArray(row.message.content) ? row.message.content : []) {
        if (part?.type === 'tool_use') {
          entries.push({ kind: 'tool', tool: part.name || 'tool', detail: extractToolDetail(part.input || {}), agent: 'claude' });
          if (part.input?.file_path && ['Edit', 'Write', 'NotebookEdit'].includes(part.name)) {
            filesTouched.add(part.input.file_path);
          }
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
    entries,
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
  const entries = [];

  for (const row of rows) {
    if (row.timestamp) updatedAt = row.timestamp;
    if (row.type === 'session_meta' && row.payload) {
      id = row.payload.id || row.payload.session_id || id;
      cwd = row.payload.cwd || cwd;
    } else if (row.type === 'response_item' && row.payload?.type === 'message') {
      const role = row.payload.role;
      const text = extractText(row.payload.content).trim();
      // Skip developer/system prompts and the AGENTS.md / context blocks Codex injects as user turns.
      const injected = role === 'user' && (/^<(?:environment_context|permissions|turn_aborted|user_instructions|INSTRUCTIONS)/i.test(text) || text.startsWith('# AGENTS.md instructions'));
      if (text && (role === 'user' || role === 'assistant') && !injected) {
        messages.push({ role, text, timestamp: row.timestamp || '' });
        entries.push(role === 'user' ? { kind: 'user', text } : { kind: 'text', text, agent: 'codex' });
      }
    } else if (row.type === 'response_item' && (row.payload?.type === 'function_call' || row.payload?.type === 'custom_tool_call')) {
      const name = row.payload.name || 'shell';
      let args = row.payload.arguments ?? row.payload.input ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = { command: args }; }
      }
      entries.push({ kind: 'tool', tool: /patch/i.test(name) ? 'edit' : /cmd|command|shell/i.test(name) ? 'shell' : name, detail: extractToolDetail(args), agent: 'codex' });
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
    entries,
  };
}

function resolveAgyTranscript(filePath) {
  if (path.basename(filePath) === 'transcript.jsonl') {
    const full = path.join(path.dirname(filePath), 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
  }
  return filePath;
}

export function parseAgySession(filePath) {
  const actualPath = resolveAgyTranscript(filePath);
  const rows = safeJsonLines(actualPath);
  const parts = actualPath.split(path.sep);
  const brainIdx = parts.lastIndexOf('brain');
  const id = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : path.basename(path.dirname(actualPath));
  let updatedAt = '';
  let cwd = '';
  let tokens = 0;
  const messages = [];
  const entries = [];
  const filesTouched = new Set();

  for (const row of rows) {
    if (row.created_at) updatedAt = row.created_at;
    if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT' && row.content) {
      const raw = String(row.content);
      if (!cwd) cwd = raw.match(/Command Working Directory:\s*(.+)/)?.[1]?.trim() || '';
      const text = (raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? raw).trim();
      if (text) {
        messages.push({ role: 'user', text, timestamp: row.created_at || '' });
        entries.push({ kind: 'user', text });
      }
    } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
      if (row.content) {
        const text = String(row.content).trim();
        if (text) {
          messages.push({ role: 'assistant', text, timestamp: row.created_at || '' });
          entries.push({ kind: 'text', text, agent: 'agy' });
        }
      }
      for (const tc of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        const rawName = tc?.name || 'tool';
        const args = tc?.args || {};
        const name = AGY_TOOLS[rawName] || rawName;
        const detail = extractToolDetail(args);
        entries.push({ kind: 'tool', tool: name, detail, agent: 'agy' });
        const fp = String(args.Path ?? args.TargetFile ?? '').replace(/^"|"$/g, '');
        if (fp && (name === 'Edit' || name === 'Write')) filesTouched.add(fp);
      }
      const total = (row.input_tokens || 0) + (row.cache_read_tokens || 0) + (row.output_tokens || 0);
      if (total > 0) tokens = total;
    }
  }

  const contextWindow = DEFAULT_WINDOWS.agy;
  return {
    id,
    provider: 'agy',
    filePath: actualPath,
    cwd,
    updatedAt,
    title: titleOf(messages, id),
    tokens,
    contextWindow,
    pct: pctOf(tokens, contextWindow),
    messages,
    entries,
    filesTouched: [...filesTouched],
  };
}

const SESSION_CACHE = new Map();

export function parseSession(filePath, provider) {
  const actual = provider === 'agy' ? resolveAgyTranscript(filePath) : filePath;
  const cacheKey = `${provider}:${actual}`;
  try {
    const st = fs.statSync(actual);
    const hit = SESSION_CACHE.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.session;
    const session =
      provider === 'claude' ? parseClaudeSession(actual)
      : provider === 'codex' ? parseCodexSession(actual)
      : provider === 'agy' ? parseAgySession(actual)
      : (() => { throw new Error(`Unknown provider: ${provider}`); })();
    if (SESSION_CACHE.size > 2000) SESSION_CACHE.clear();
    SESSION_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, session });
    return session;
  } catch (err) {
    if (/Unknown provider/.test(err.message)) throw err;
    if (provider === 'claude') return parseClaudeSession(actual);
    if (provider === 'codex') return parseCodexSession(actual);
    if (provider === 'agy') return parseAgySession(actual);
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
        if (!entry.isDirectory()) continue;
        const logs = path.join(dir, entry.name, '.system_generated', 'logs');
        const full = path.join(logs, 'transcript_full.jsonl');
        const compact = path.join(logs, 'transcript.jsonl');
        const candidate = fs.existsSync(full) ? full : compact;
        if (fs.existsSync(candidate)) add(p, account, candidate);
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
