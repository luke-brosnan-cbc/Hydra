import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getHydraHome, loadConfig } from './profiles.js';

const SKIP_DIRS = new Set(['.trash', '.system', '.git', 'node_modules']);

const HANDOFF_SKILL_MD = `---
name: handoff
description: Write HANDOFF.md so a fresh session (Claude, Codex or Antigravity) can continue the work. Use when the user asks for a handoff, or when a [hydra] message says context is high.
---

# Handoff

Write \`HANDOFF.md\` in the repository root. Be specific. The next agent has none of your context.

1. **Objective**: what the user wants, in their words.
2. **Done**: what works now, and how you checked it (tests run, results).
3. **Decisions**: each choice made and why, so the next agent does not undo it.
4. **Failed approaches**: what you tried that did not work, and why.
5. **Files**: each file changed, one line on what changed.
6. **Open problems**: known bugs and unknowns.
7. **Next step**: the exact next action, then the remaining tasks in order.

Then tell the user the path. A new Claude session in this folder loads it automatically. For another agent: \`hydra handoff --to codex --launch\`.
`;

function samePath(a, b) {
  // Junction targets can come back as \\?\C:\...\ on Windows.
  const norm = (p) => path.resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

export function ensureHandoffSkill(sourceDir) {
  const skillDir = path.join(sourceDir, 'handoff');
  const skillFile = path.join(skillDir, 'SKILL.md');
  if (fs.existsSync(skillFile)) return false;
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(skillFile, HANDOFF_SKILL_MD, 'utf8');
  return true;
}

export function getSkillTargets({ home = os.homedir(), hydraHome = getHydraHome() } = {}) {
  const targets = [
    path.join(home, '.claude', 'skills'),
    path.join(home, '.codex', 'skills'),
  ];
  const cfg = loadConfig(hydraHome);
  for (const provider of ['claude', 'codex']) {
    for (const dir of Object.values(cfg.profiles?.[provider] || {})) {
      targets.push(path.join(dir, 'skills'));
    }
  }
  return [...new Set(targets)];
}

export function syncSkills({
  source = path.join(os.homedir(), '.agents', 'skills'),
  targets = getSkillTargets(),
  force = false,
  installHandoff = true,
} = {}) {
  if (!fs.existsSync(source)) {
    throw new Error(`Source skills directory does not exist: ${source}`);
  }
  if (installHandoff) {
    ensureHandoffSkill(source);
  }

  const skillDirs = fs
    .readdirSync(source, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name))
    .map((d) => d.name);

  const results = [];
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  for (const targetRoot of targets) {
    fs.mkdirSync(targetRoot, { recursive: true });
    for (const name of skillDirs) {
      const src = path.join(source, name);
      const dest = path.join(targetRoot, name);

      let stat = null;
      try {
        stat = fs.lstatSync(dest);
      } catch {
        stat = null;
      }

      if (stat) {
        if (stat.isSymbolicLink()) {
          if (samePath(fs.readlinkSync(dest), src)) {
            results.push({ target: dest, status: 'linked' });
            continue;
          }
          if (!force) {
            results.push({ target: dest, status: 'skipped-other-link' });
            continue;
          }
          fs.unlinkSync(dest); // removes only the link, never the folder it points to
        } else if (!force) {
          results.push({ target: dest, status: 'skipped-existing' });
          continue;
        } else {
          // Keep the user's real copy instead of deleting it.
          fs.renameSync(dest, `${dest}.bak-${Date.now()}`);
        }
      }

      fs.symlinkSync(src, dest, linkType);
      results.push({ target: dest, status: 'created' });
    }
  }

  return results;
}
