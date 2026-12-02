// Runs the whole matrix, 4 runs at a time, and skips runs that already have a result (so it can be restarted).
//   node bench/overnight.js
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const res = path.join(dir, 'results');
fs.mkdirSync(res, { recursive: true });
const ARMS = [['native'], ['hydra', '70'], ['hydra', '50'], ['hydra', '30']];
const SETS = [
  { agent: 'claude', model: 'haiku', accounts: ['second', 'default'], reps: 3 },
  { agent: 'codex', model: 'gpt-6-luna', accounts: ['work', 'default'], reps: 2 },
  { agent: 'claude', model: 'sonnet', accounts: ['second', 'default'], reps: 2 },
];
const jobs = [];
for (const s of SETS) for (let r = 1; r <= s.reps; r++) for (const [i, [mode, th]] of ARMS.entries()) {
  const name = `${s.agent}-${s.model}-${mode}${th || ''}-r${r}`;
  const out = path.join(res, `${name}.json`);
  if (fs.existsSync(out)) continue;
  jobs.push(['bench/run.js', '--agent', s.agent, '--model', s.model, '--account', s.accounts[(r + i) % s.accounts.length], '--mode', mode, ...(th ? ['--threshold', th] : []), '--out', out]);
}
const log = fs.createWriteStream(path.join(res, 'overnight.log'), { flags: 'a' });
const runOne = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { cwd: path.join(dir, '..') });
  p.stdout.pipe(log, { end: false });
  p.stderr.pipe(log, { end: false });
  p.on('close', resolve);
});
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < jobs.length) await runOne(jobs[next++]);
}));
log.write(`all done ${new Date().toISOString()}\n`);
