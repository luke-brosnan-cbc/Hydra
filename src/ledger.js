// Cost ledger: one JSON line per turn in ~/.hydra/ledger.jsonl, so /cost can total tokens and money per chat.
import fs from 'node:fs';
import path from 'node:path';
import { getHydraHome } from './profiles.js';

const file = (hydraHome) => process.env.HYDRA_LEDGER || path.join(hydraHome, 'ledger.jsonl'); // HYDRA_LEDGER: the bench keeps each run apart

// Claude reports the dollar cost itself. Codex and agy do not, so their dollars come from ~/.hydra/prices.json:
// { "gpt-6-luna": { "input": 1.25, "cached": 0.125, "output": 10 } } in US$ per million tokens. Without a price, only tokens show.
export function priceUsd(model, t, hydraHome = getHydraHome()) {
  let prices = {};
  try {
    prices = JSON.parse(fs.readFileSync(path.join(hydraHome, 'prices.json'), 'utf8'));
  } catch {}
  const p = prices[model];
  if (!p) return null;
  return ((t.input || 0) * (p.input || 0) + (t.cached || 0) * (p.cached ?? p.input ?? 0) + (t.output || 0) * (p.output || 0)) / 1e6;
}

// Tokens Hydra kept out of this turn by starting fresh sessions earlier in the chat.
// Each model call in the turn would have re-read `carried` more tokens in a session that never restarted.
// shortcut: assumes one model call per tool call plus one, and that cost scales with context; the bench measures the real figure.
export function estimateSaved({ usd = null, input = 0, cached = 0, calls = 1, carried = 0 }) {
  const tokens = carried * calls;
  const perCall = (input + cached) / Math.max(1, calls);
  return { tokens, usd: usd != null && perCall > 0 ? (usd * carried) / perCall : null };
}

export function record(entry, hydraHome = getHydraHome()) {
  try {
    fs.mkdirSync(hydraHome, { recursive: true });
    fs.appendFileSync(file(hydraHome), `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  } catch {} // the ledger must never break a chat
}

export function readLedger(hydraHome = getHydraHome()) {
  try {
    return fs.readFileSync(file(hydraHome), 'utf8').split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

// Totals for the rows that match `keep`. `usd` sums only rows with a known cost; `unpriced` counts the others.
export function totals(rows, keep = () => true) {
  const t = { turns: 0, input: 0, cached: 0, output: 0, usd: 0, unpriced: 0, savedTokens: 0, savedUsd: 0 };
  for (const r of rows.filter(keep)) {
    t.turns++;
    t.input += r.input || 0;
    t.cached += r.cached || 0;
    t.output += r.output || 0;
    if (r.usd != null) t.usd += r.usd;
    else t.unpriced++;
    t.savedTokens += r.savedTokens || 0;
    t.savedUsd += r.savedUsd || 0;
  }
  return t;
}

const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const usd = (n) => `$${n < 10 ? n.toFixed(3) : n.toFixed(2)}`;

export function costLine(label, t) {
  if (!t.turns) return `- **${label}**: no turns yet`;
  const money = t.unpriced === t.turns ? 'no price' : `${usd(t.usd)}${t.unpriced ? ` (+${t.unpriced} turns without a price)` : ''}`;
  const saved = t.savedTokens ? ` · Hydra saved about ${k(t.savedTokens)} tokens${t.savedUsd ? ` (${usd(t.savedUsd)})` : ''}` : '';
  return `- **${label}**: ${money} · ${t.turns} turns · ${k(t.input)} in, ${k(t.cached)} cached, ${k(t.output)} out${saved}`;
}

// The /cost report: this chat, today, the last 7 days, and the 7 days split by agent.
export function costReport(chatId, { rows = readLedger(), now = Date.now() } = {}) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const week = now - 7 * 86_400_000;
  const agents = [...new Set(rows.filter((r) => r.ts >= week).map((r) => r.agent))];
  return [
    '### Cost',
    costLine('This chat', totals(rows, (r) => r.chat === chatId)),
    costLine('Today', totals(rows, (r) => r.ts >= day.getTime())),
    costLine('Last 7 days', totals(rows, (r) => r.ts >= week)),
    ...agents.map((a) => costLine(`  ${a}`, totals(rows, (r) => r.ts >= week && r.agent === a))),
    '',
    'Claude reports its own cost at API list prices (on a plan this is what the usage would cost, not what you pay). Add Codex and agy prices in `~/.hydra/prices.json`. "Saved" estimates the tokens a session that never restarted would have re-read.',
  ].join('\n');
}
