import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { spawnAgent } from './profiles.js';

function gitInfo(repoDir) {
  try {
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--short'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const diffStat = execFileSync('git', ['diff', '--stat'], { cwd: repoDir, encoding: 'utf8' }).trim();
    return { isGit: true, branch, status, diffStat };
  } catch {
    return { isGit: false, branch: '', status: '', diffStat: '' };
  }
}

export function formatHandoff(session, { repoDir, note = '' } = {}) {
  const targetDir = repoDir || session.cwd || process.cwd();
  const git = gitInfo(targetDir);
  const firstUser = session.messages.find((m) => m.role === 'user')?.text || '(no user prompt recorded)';
  const recent = session.messages.slice(-8).map((m) => {
    const body = m.text.length > 600 ? `${m.text.slice(0, 600)}...` : m.text;
    return `### ${m.role}\n${body}`;
  });

  const lines = [
    '# HANDOFF',
    '',
    `- Source agent: \`${session.provider}\``,
    `- Source session: \`${session.id}\``,
    `- Working directory: \`${targetDir}\``,
    `- Context usage: ${session.tokens.toLocaleString()} / ${session.contextWindow.toLocaleString()} (${session.pct}%)`,
    `- Generated: ${new Date().toISOString()}`,
    '',
    '## Original objective',
    '',
    firstUser.slice(0, 800),
    '',
  ];

  if (git.isGit) {
    lines.push('## Git state', '');
    lines.push(`- Branch: \`${git.branch || 'detached'}\``);
    lines.push('');
    lines.push('```text');
    lines.push(git.status || '(clean working tree)');
    if (git.diffStat) {
      lines.push('');
      lines.push(git.diffStat);
    }
    lines.push('```', '');
  }

  if (session.filesTouched?.length) {
    lines.push('## Files the agent edited', '', ...session.filesTouched.map((f) => `- \`${f}\``), '');
  }

  if (note) {
    lines.push('## Handoff note', '', note, '');
  }

  lines.push('## Recent conversation', '', ...recent, '');
  lines.push(
    '## Next step',
    '',
    'Continue from the state above. Inspect any modified files before editing, then finish the remaining work.',
    '',
  );

  return lines.join('\n');
}

// Keep HANDOFF.md out of commits without touching the repo's tracked .gitignore.
function excludeFromGit(repoDir) {
  try {
    const rel = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const file = path.resolve(repoDir, rel);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!/^\/?HANDOFF\.md$/m.test(current)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}HANDOFF.md\n`);
    }
  } catch {
    // Not a git repo.
  }
}

// Returns null when `keepIfNewerThan` (ms) is set and HANDOFF.md was written after it,
// so an automatic handoff never overwrites one the agent wrote during this session.
export function writeHandoff(session, { repoDir, note = '', keepIfNewerThan } = {}) {
  const targetDir = repoDir || session.cwd || process.cwd();
  const outPath = path.join(targetDir, 'HANDOFF.md');
  if (keepIfNewerThan && fs.existsSync(outPath) && fs.statSync(outPath).mtimeMs >= keepIfNewerThan) {
    return null;
  }
  const content = formatHandoff(session, { repoDir: targetDir, note });
  fs.writeFileSync(outPath, content, 'utf8');
  excludeFromGit(targetDir);
  return outPath;
}

export async function createAgyConversation(promptText, { title = 'Hydra Handoff' } = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return { ok: false, reason: 'ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in this shell.' };
  }

  const [host, port] = addr.split(':');
  const payload = JSON.stringify({
    title,
    prompt: [{ text: promptText }],
    ...(process.env.ANTIGRAVITY_PROJECT_ID ? { projectId: process.env.ANTIGRAVITY_PROJECT_ID } : {}),
  });

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: host,
        port: Number(port),
        path: '/product.v1.ConversationService/CreateConversation',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      },
    );
    req.on('error', (err) => resolve({ ok: false, reason: err.message }));
    req.write(payload);
    req.end();
  });
}

export async function launchTarget(target, handoffPath, { cwd = process.cwd(), env = process.env } = {}) {
  const prompt = `Read ${handoffPath} and continue the task from where the previous session left off.`;

  if (target === 'agy') {
    const res = await createAgyConversation(prompt, { title: `Handoff: ${path.basename(cwd)}` });
    if (!res.ok) {
      console.log(`Could not auto-create Antigravity conversation (${res.reason}).`);
      console.log(`Open Antigravity and paste:\n  ${prompt}`);
    } else {
      console.log('Started new Antigravity conversation with handoff.');
    }
    return;
  }

  const cmd = target === 'codex' ? 'codex' : 'claude';
  const child = spawnAgent(cmd, [prompt], { cwd, env, stdio: 'inherit' });
  await new Promise((resolve) => child.on('exit', resolve));
}
