import fs from 'node:fs';
import path from 'node:path';
import { getHydraHome, loadConfig, listAccounts } from './profiles.js';
import { accountRoots } from './adapters.js';

// Usage per account, normalised to { windows: [{ label, usedPct, resetsAt (epoch s) }], updatedAt }.
// Claude: saved by the status line hook (rate_limits). Codex: read from the newest transcript.
// Antigravity: has no usage API. Its log records each limit hit with the reset time, so an account reads as full until then.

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
  if (agent === 'agy') {
    const root = accountRoots('agy', cfg, home).find((r) => r.account === account);
    return root ? agyUsageFrom(path.dirname(root.dir)) : null;
  }
  return null;
}

// Latest "quota reached ... Resets in 3h16m20s" in agy's logs (cli.log and log/*.log), as a full window until the reset.
// Log lines look like "E1201 16:38:24.445303 ..." in local time with no year.
export function agyUsageFrom(cliDir, now = new Date()) {
  const logs = [path.join(cliDir, 'cli.log'), ...(fs.existsSync(path.join(cliDir, 'log')) ? fs.readdirSync(path.join(cliDir, 'log')).map((f) => path.join(cliDir, 'log', f)) : [])]
    .filter((f) => fs.existsSync(f))
    .map((f) => ({ f, m: fs.statSync(f).mtimeMs }))
    .filter(({ m }) => m > now.getTime() - 7 * 864e5); // agy writes one log per run; no window is longer than a week
  let best = 0;
  for (const { f } of logs) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/^[EWI](\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.\d+ .*?quota reached.*?Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/gim)) {
      const at = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
      if (at > now) at.setFullYear(at.getFullYear() - 1); // a December log read in January
      const resetsAt = at.getTime() / 1000 + Number(m[6] || 0) * 3600 + Number(m[7] || 0) * 60 + Number(m[8] || 0);
      best = Math.max(best, resetsAt);
    }
  }
  return best > now.getTime() / 1000 ? { windows: [{ label: 'quota', usedPct: 100, resetsAt: best }], updatedAt: now.getTime() } : null;
}

// Highest use across windows. A window whose reset time has passed counts as 0. Unknown counts as 0.
export function loadOf(usage, nowSec = Date.now() / 1000) {
  if (!usage?.windows?.length) return 0;
  return Math.max(...usage.windows.map((w) => (w.resetsAt && w.resetsAt < nowSec ? 0 : w.usedPct)));
}

// The account with the most room left. Skips accounts at or above `ceiling` unless all of them are.
const WINDOW_SECS = { '5h': 5 * 3600, '7d': 7 * 86400, '30d': 30 * 86400 };

// When each window hits 100% at its average burn rate so far, if that comes before its reset.
// Returns the soonest { label, fullAt, resetsAt } or null.
// shortcut: average rate since the window opened; keep recent samples if bursts make this jumpy.
export function forecast(usage, nowSec = Date.now() / 1000) {
  let soonest = null;
  for (const w of usage?.windows || []) {
    const len = WINDOW_SECS[w.label];
    if (!len || !w.resetsAt || w.resetsAt < nowSec || w.usedPct >= 100 || w.usedPct < 5) continue;
    const elapsed = nowSec - (w.resetsAt - len);
    if (elapsed < len * 0.05) continue; // too early in the window to judge
    const fullAt = nowSec + ((100 - w.usedPct) * elapsed) / w.usedPct;
    if (fullAt < w.resetsAt && (!soonest || fullAt < soonest.fullAt)) soonest = { label: w.label, fullAt, resetsAt: w.resetsAt };
  }
  return soonest;
}

// Load for balancing: an account due to hit a limit within 30 minutes counts as full, so new work goes elsewhere first.
export function effectiveLoad(u, ceiling = 90, now = Date.now() / 1000) {
  const soon = forecast(u, now);
  return soon && soon.fullAt - now < 1800 ? Math.max(loadOf(u, now), ceiling) : loadOf(u, now);
}

export function pickAccount(agent, { cfg = loadConfig(), ceiling = 90, usageOf = (a) => readUsage(agent, a, { cfg }) } = {}) {
  const ranked = listAccounts(agent, cfg)
    .map((account) => ({ account, load: effectiveLoad(usageOf(account), ceiling) }))
    .sort((a, b) => a.load - b.load);
  return (ranked.find((r) => r.load < ceiling) || ranked[0]).account;
}
