# Hydra

Hydra is a small Node CLI that connects your local Claude Code, Codex, and Antigravity sessions. It reads their native transcript files, writes `HANDOFF.md` checkpoints before context fills up, searches across all three histories, isolates multiple accounts per project, and links shared skills from one folder.

## Requirements

- Node.js 20 or newer
- Local installs of `claude`, `codex`, or `agy`

## Install

```powershell
cd C:\dev\Hydra
npm link
```

## Commands

Show recent sessions and context usage across all three agents:

```powershell
hydra status
```

Search past conversations from Claude, Codex, and Antigravity:

```powershell
hydra search "rust inference"
```

Write `HANDOFF.md` from the latest session and launch another agent with it:

```powershell
hydra handoff --to codex --launch
hydra handoff <session-id> --to claude --profile work --launch
```

Make Claude Code hand off by itself. Print the settings, then merge them into `~/.claude/settings.json` and into the `settings.json` of each Claude profile:

```powershell
hydra hooks
```

They add three things:

1. A status line that shows the real context use and saves it to `~/.hydra/state`. `hydra status` and `hydra watch` then use the real number for Claude.
2. A `UserPromptSubmit` hook. When context passes 70%, it tells the agent once to write `HANDOFF.md` with the `handoff` skill. Set `HYDRA_THRESHOLD` to change the limit.
3. A `SessionStart` hook. A new or cleared session in the same folder loads a `HANDOFF.md` that is less than 72 hours old.

Hydra adds `HANDOFF.md` to `.git/info/exclude`, so the file does not show up in commits.

For Codex and Antigravity, which have no hooks here, use `watch`. Watch active sessions and write `HANDOFF.md` with a Windows notification at 70% context:

```powershell
hydra watch --threshold 70
```

Create isolated account profiles that use native logins (`CLAUDE_CONFIG_DIR` and `CODEX_HOME`) and bind them to a repo. The binding also covers its subfolders:

```powershell
hydra profile add claude work
hydra profile run claude --profile work
hydra profile run claude --profile work -- --resume
hydra profile use claude work
```

Link skills from `~/.agents/skills` into `~/.claude/skills`, `~/.codex/skills`, and every Hydra profile, and install the shared `handoff` skill:

```powershell
hydra sync-skills
```

`--force` replaces a folder that is in the way. Hydra renames the old folder to `<name>.bak-<time>` and does not delete it.

## Tests

```powershell
npm test
```
