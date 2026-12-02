// One run of the handoff bench: the 12 steps of tasks.js on a scratch copy of Hydra, then the memory quiz.
//   node bench/run.js --agent claude --model haiku --account second --mode native|hydra [--threshold 70] --out bench/results/x.json
// native: one session the whole way (the agent's own compaction, if any, applies).
// hydra: Hydra's own logic. A rolling handover note after each turn, and a fresh session once context passes the threshold.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: o } = parseArgs({ options: { agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, account: { type: 'string', default: 'default' }, mode: { type: 'string' }, threshold: { type: 'string', default: '70' }, out: { type: 'string' }, base: { type: 'string', default: '6992371' } } });
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(o.out);
process.env.HYDRA_LEDGER = out.replace(/\.json$/, '.ledger.jsonl');
process.env.HYDRA_THRESHOLD = '101'; // no "[hydra] context high" nudges: the bench decides when to start fresh
fs.rmSync(process.env.HYDRA_LEDGER, { force: true });

const { runTurn, handoffPrompt, transcriptText, updateNote, contextWindow } = await import('../src/chat.js');
const { record, readLedger } = await import('../src/ledger.js');
const { STEPS, QUIZ } = await import('./tasks.js');

// Scratch copy of Hydra at a fixed commit, sharing node_modules through a junction.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-bench-'));
spawnSync('git', ['clone', '-q', '--no-hardlinks', repo, cwd]);
spawnSync('git', ['checkout', '-q', o.base], { cwd });
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');

const check = (code) => {
  const src = `const a = (x, y) => { if (x !== y) throw new Error(JSON.stringify(x) + ' !== ' + JSON.stringify(y)); };\n${code}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { cwd, encoding: 'utf8', timeout: 180_000 });
  return { pass: r.status === 0, err: r.status === 0 ? '' : (r.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 300) };
};

const target = { agent: o.agent, account: o.account, model: o.model || null, effort: o.effort || null };
const c = { entries: [], note: '', noteUpTo: 0, session: null, fresh: false, lastContext: 0 };
const steps = [];

function turn(text, label) {
  return new Promise((resolve) => {
    const fresh = o.mode === 'hydra' && c.fresh;
    const prior = c.entries.slice();
    c.entries.push({ kind: 'user', text });
    const prompt = fresh ? handoffPrompt({ ...c, entries: prior }, text, { cwd }) : text;
    const t = runTurn(target, { prompt, resume: fresh ? null : c.session, cwd });
    const s = { label, fresh, startContext: 0, context: 0, tools: 0, spend: null, error: '', started: Date.now() };
    if (fresh) c.session = null;
    c.fresh = false;
    const timer = setTimeout(() => ((s.error = 'timeout'), t.stop()), 20 * 60_000);
    t.on('event', (e) => {
      if (e.session) c.session = e.session;
      if (e.text) {
        const last = c.entries[c.entries.length - 1];
        if (last?.kind === 'text') last.text += e.text;
        else c.entries.push({ kind: 'text', text: e.text, agent: target.agent });
      }
      if (e.tool) {
        s.tools++;
        c.entries.push({ kind: 'tool', tool: e.tool, detail: e.detail, agent: target.agent });
      }
      if (e.error) s.error = e.error;
      if (e.context) {
        s.startContext ||= e.context;
        s.context = e.context;
        s.window = e.window || contextWindow(target, e.context);
      }
      if (e.spend) {
        s.spend = { ...e.spend, model: e.spend.model || target.model };
        record({ chat: label, agent: target.agent, account: target.account, ...s.spend });
      }
    });
    t.on('exit', async () => {
      clearTimeout(timer);
      s.secs = Math.round((Date.now() - s.started) / 1000);
      // What Hydra's UI does after every turn: update the rolling note, and mark the next turn fresh past the threshold.
      if (o.mode === 'hydra') {
        if (c.note || transcriptText(c.entries).length >= 12000) {
          const upTo = c.entries.length;
          const note = await updateNote({ note: c.note, entries: c.entries.slice(c.noteUpTo, upTo), account: target.agent === 'claude' ? target.account : 'default', cwd: os.tmpdir() });
          if (note) Object.assign(c, { note, noteUpTo: upTo });
        }
        if (s.context && (100 * s.context) / s.window >= Number(o.threshold)) c.fresh = true;
      }
      resolve(s);
    });
  });
}

for (const [i, step] of STEPS.slice(0, Number(process.env.BENCH_STEPS || STEPS.length)).entries()) {
  const s = await turn(step.prompt, `step${i + 1}`);
  Object.assign(s, check(step.check));
  steps.push(s);
  console.log(`${path.basename(out)} step ${i + 1}: ${s.pass ? 'pass' : 'FAIL'} ctx ${s.context} ${s.fresh ? 'fresh ' : ''}$${s.spend?.usd ?? '?'} ${s.secs}s ${s.err || s.error || ''}`);
}
const quiz = await turn(QUIZ.prompt, 'quiz');
const reply = c.entries.filter((e) => e.kind === 'text').at(-1)?.text || '';
quiz.score = QUIZ.answers.filter((re) => re.test(reply)).length;
quiz.reply = reply.slice(0, 2000);

const rows = readLedger();
const agentRow = (r) => r.chat !== 'hydra';
const sum = (f, keep = () => true) => rows.filter(keep).reduce((n, r) => n + (r[f] || 0), 0);
const result = {
  ...o,
  date: new Date().toISOString(),
  stepsPassed: steps.filter((s) => s.pass).length,
  finalPassed: STEPS.filter((st) => check(st.check).pass).length, // the end state: later steps can break earlier ones
  quizScore: quiz.score,
  freshStarts: [...steps, quiz].filter((s) => s.fresh).length,
  maxContext: Math.max(...steps.map((s) => s.context)),
  usd: sum('usd'),
  noteUsd: sum('usd', (r) => r.chat === 'hydra'),
  tokens: { input: sum('input', agentRow), cached: sum('cached', agentRow), output: sum('output', agentRow) }, // the agent's own, without Hydra's notes
  secs: [...steps, quiz].reduce((n, s) => n + (s.secs || 0), 0),
  steps,
  quiz,
  scratch: cwd,
};
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(`${path.basename(out)} done: ${result.stepsPassed}/${STEPS.length} steps, final ${result.finalPassed}, quiz ${quiz.score}/${QUIZ.answers.length}, $${result.usd.toFixed(3)}, ${result.freshStarts} fresh starts`);
