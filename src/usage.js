import fs from 'node:fs';
import path from 'node:path';
import { getHydraHome, loadConfig, listAccounts } from './profiles.js';
import { accountRoots } from './adapters.js';

// Usage per account, normalised to { windows: [{ label, usedPct, resetsAt (epoch s) }], updatedAt }.
// Claude: saved by the status line hook (rate_limits). Codex: read from the newest transcript.
// Antigravity: not exposed, so it counts as unknown (always available).

const usageFile = (agent, account, hydraHome) => path.join(hydraHome, 'usage', `${agent}-${account}.json`);

export function recordClaudeUsage(account, rateLimits, { hydraHome = getHydraHome() } = {}) {
  const windows = [];
  for (const [key, label] of [['five_hour', '5h'], ['seven_day', '7d']]) {
    const w = rateLimits?.[key];
    if (w) windows.push({ label, usedPct: w.used_percentage ?? 0, resetsAt: w.resets_at ?? 0 });
  }
  if (!windows.length) return;
  fs.mkdirSync(path.dirname(usageFile('claude', account, hydraHome)), { recursive: true });
  fs.writeFileSync(usageFile('claude', account, hydraHome), JSON.stringify({ windows, updatedAt: Date.now() }));
}

const windowLabel = (min) => ({ 300: '5h', 10080: '7d', 43200: '30d' })[min] || `${Math.round(min / 60)}h`;

// Newest transcripts first. Some sessions never log rate limits, so callers look at a few.
function newestJsonl(dir, n = 5) {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.jsonl')) files.push({ f, m: fs.statSync(f).mtimeMs });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return files.sort((a, b) => b.m - a.m).slice(0, n);
}

export function codexUsageFrom(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const rl = JSON.parse(lines[i]).payload?.rate_limits;
      const windows = [rl?.primary, rl?.secondary]
        .filter(Boolean)
        .map((w) => ({ label: windowLabel(w.window_minutes), usedPct: w.used_percent ?? 0, resetsAt: w.resets_at ?? 0 }));
      if (windows.length) return { windows, plan: rl.plan_type };
    } catch {
      // partial line during a live write
    }
  }
  return null;
}

export function readUsage(agent, account, { cfg = loadConfig(), hydraHome = getHydraHome(), home } = {}) {
  if (agent === 'claude') {
    try {
      return JSON.parse(fs.readFileSync(usageFile('claude', account, hydraHome), 'utf8'));
    } catch {
      return null;
    }
  }
  if (agent === 'codex') {
    const root = accountRoots('codex', cfg, home).find((r) => r.account === account);
    for (const { f, m } of root ? newestJsonl(root.dir) : []) {
      const u = codexUsageFrom(f);
      if (u) return { ...u, updatedAt: m };
    }
    return null;
  }
  return null;
}

// Highest use across windows. A window whose reset time has passed counts as 0. Unknown counts as 0.
export function loadOf(usage, nowSec = Date.now() / 1000) {
  if (!usage?.windows?.length) return 0;
  return Math.max(...usage.windows.map((w) => (w.resetsAt && w.resetsAt < nowSec ? 0 : w.usedPct)));
}

// The account with the most room left. Skips accounts at or above `ceiling` unless all of them are.
export function pickAccount(agent, { cfg = loadConfig(), ceiling = 90, usageOf = (a) => readUsage(agent, a, { cfg }) } = {}) {
  const ranked = listAccounts(agent, cfg)
    .map((account) => ({ account, load: loadOf(usageOf(account)) }))
    .sort((a, b) => a.load - b.load);
  return (ranked.find((r) => r.load < ceiling) || ranked[0]).account;
}
