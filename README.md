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

Watch active sessions and write `HANDOFF.md` with a Windows notification at 70% context:

```powershell
hydra watch --threshold 70
```

Create isolated account profiles that use native logins (`CLAUDE_CONFIG_DIR` and `CODEX_HOME`) and bind them to a repo:

```powershell
hydra profile add claude work
hydra profile run claude --profile work
hydra profile use claude work
```

Link skills from `~/.agents/skills` into `~/.claude/skills`, `~/.codex/skills`, and every Hydra profile, and install the shared `handoff` skill:

```powershell
hydra sync-skills
```

Pass `--force` if you want to replace existing non-symlink skill copies in `~/.claude/skills`.

## Tests

```powershell
npm test
```
