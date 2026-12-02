// Averages the bench results per agent, model and arm.  node bench/report.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const res = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
const runs = fs.readdirSync(res).filter((f) => /^[a-z].*-r\d+\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(res, f), 'utf8')));
const groups = Object.groupBy(runs, (r) => `${r.agent} ${r.model} ${r.mode === 'native' ? 'native' : `hydra@${r.threshold}%`}`);
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const k = (n) => `${Math.round(n / 1000)}k`;
console.log('| Agent, model, arm | Runs | Steps passed (of 12) | End state passed | Quiz (of 6) | Fresh starts | Peak context | US$ total | US$ notes | Input + cached + output tokens | Minutes |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const [g, rs] of Object.entries(groups).sort()) {
  const t = (f) => avg(rs.map((r) => r.tokens[f]));
  console.log(`| ${g} | ${rs.length} | ${avg(rs.map((r) => r.stepsPassed)).toFixed(1)} | ${avg(rs.map((r) => r.finalPassed)).toFixed(1)} | ${avg(rs.map((r) => r.quizScore)).toFixed(1)} | ${avg(rs.map((r) => r.freshStarts)).toFixed(1)} | ${k(avg(rs.map((r) => r.maxContext)))} | ${rs[0].agent === 'claude' ? avg(rs.map((r) => r.usd)).toFixed(3) : 'n/a'} | ${avg(rs.map((r) => r.noteUsd)).toFixed(3)} | ${k(t('input'))} + ${k(t('cached'))} + ${k(t('output'))} | ${Math.round(avg(rs.map((r) => r.secs)) / 60)} |`);
}
