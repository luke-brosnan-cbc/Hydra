import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const gitDir = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);

export async function checkForUpdate(cwd = gitDir) {
  if (!fs.existsSync(path.join(cwd, '.git'))) return null;
  const git = async (...args) => (await exec('git', args, {
    cwd,
    windowsHide: true,
    timeout: 4000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  })).stdout.trim();

  try {
    const installed = await git('rev-parse', 'HEAD');
    const [latest] = (await git('ls-remote', 'origin', 'refs/heads/main')).split(/\s+/);
    if (!latest || installed === latest) return null;
    try {
      await git('merge-base', '--is-ancestor', latest, installed);
      return null;
    } catch {
      return `Hydra main is at ${latest.slice(0, 7)}. Installed: ${installed.slice(0, 7)}.`;
    }
  } catch {
    return null;
  }
}
