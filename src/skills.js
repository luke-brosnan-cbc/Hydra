import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getHydraHome, loadConfig } from './profiles.js';

const SKIP_DIRS = new Set(['.trash', '.system', '.git', 'node_modules']);

const HANDOFF_SKILL_MD = `---
name: handoff
description: Write HANDOFF.md for the current session so another agent or fresh session can continue cleanly.
---

# Handoff

When the user asks for a handoff or context is near 70%:

1. Summarize the original objective, key decisions, files changed, current git status, and the exact next action.
2. Write or update \`HANDOFF.md\` in the repository root.
3. Tell the user the file path and that they can continue in Claude, Codex, or Antigravity via \`hydra handoff --to <agent> --launch\`.
`;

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
          results.push({ target: dest, status: 'linked' });
          continue;
        }
        if (!force) {
          results.push({ target: dest, status: 'skipped-existing' });
          continue;
        }
        fs.rmSync(dest, { recursive: true, force: true });
      }

      fs.symlinkSync(src, dest, linkType);
      results.push({ target: dest, status: 'created' });
    }
  }

  return results;
}
