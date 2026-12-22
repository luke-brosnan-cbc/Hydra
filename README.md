<p align="center">
  <img src="assets/hydra-banner.jpg" alt="Hydra: One terminal for Claude, Codex and Antigravity" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/luke-brosnan-cbc/Hydra/releases/latest">
    <img src="https://img.shields.io/badge/version-0.1.7-2dd4bf?style=flat-square" alt="Version 0.1.7" />
  </a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/Claude_Code-d97757?style=flat-square" alt="Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10a37f?style=flat-square" alt="Codex" />
  <img src="https://img.shields.io/badge/Antigravity-4285f4?style=flat-square" alt="Antigravity" />
  <img src="https://img.shields.io/badge/license-MIT-818cf8?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <strong>Stop juggling terminals, rate limits, and half-finished chats across AI coding agents.</strong><br/>
  Hydra puts Claude Code, Codex, and Antigravity (<code>agy</code>) behind one terminal UI. It adds automatic routing, account failover, early handoffs, and cross-machine chat sync.
</p>

---

## Why Hydra

Most developers switch between Claude, Codex, and Gemini throughout the day. Each CLI has its own session store, usage limits, and terminal quirks. Hydra runs the real CLIs untouched and connects them into one workflow.

| Capability | What Hydra does |
|---|---|
| **One chat, three engines** | Switch between Claude Code, Codex, and Antigravity mid-conversation without losing context. |
| **Automatic failover** | When an account hits its rate limit mid-reply, Hydra moves the prompt to the next account or agent automatically. |
| **Lower token spend** | Hydra turns off auto-compaction and hands off to a fresh window before context bloats past 70%. |
| **Cross-agent `/rewind` & `/fork`** | Snapshots the full git working tree (including shell edits) before every turn with zero commits. Rewind code + chat or fork to another agent from any turn. |
| **Session + diff teleport** | Syncs chats and portable uncommitted patches through your private git repo. Resume on another PC and run `/apply` to restore uncommitted work. |
| **Smart `/resume`** | Search across chat titles, handover notes, and full message content, then filter by device (`Tab`) or date (`Ctrl+D`). |
| **Clean terminal UX** | Styled Markdown, Unicode LaTeX math, collapsible tool bursts, click-to-switch pickers, drag-to-copy, and live VS Code tab titles. |

```mermaid
flowchart LR
    U[Your prompt] --> R{Route & Pickers}
    R --> A1[Claude Code]
    R --> A2[Codex]
    R --> A3[Antigravity]
    A1 & A2 & A3 --> B{Usage & Context Watch}
    B -->|Limit hit| F[Auto-failover to next account or agent]
    B -->|Past 70% context| H[Rolling handover note -> fresh session]
    B -->|Turn saved| S[Private git chat sync across PCs]
```

## Quick start

### Requirements

- Node.js 20 or newer
- At least one agent CLI on your `PATH`: `claude`, `codex`, or `agy`
- GitHub CLI (`gh`), `npm`, and `tar` for automatic stable release updates

### Install

```powershell
git clone https://github.com/luke-brosnan-cbc/Hydra.git
cd Hydra
npm install
npm link
```

If PowerShell blocks `hydra.ps1`, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or use `hydra.cmd`.

### First-time setup

```powershell
hydra hooks         # print Claude Code hooks, then merge into ~/.claude/settings.json
hydra sync-skills   # install the handoff and hydra-switch skills for every agent and account
hydra doctor        # verify CLIs, hooks, skills, accounts, and VS Code terminal titles
```

Run `hydra` in any project folder to open the home screen.

> **VS Code sidebar titles:** Add `"terminal.integrated.tabs.title": "${sequence}"` to your VS Code `settings.json` so terminal tabs display the active chat name instead of `node`. `hydra doctor` checks this for you.

---

## Core workflows

### Home screen and pickers

Four pickers sit in the top right: `agent`, `account`, `model`, and `effort`.

- Click any picker to open it, or press `Tab` to focus pickers.
- While a picker is open, press `←` or `→` to move to the adjacent picker. Type to filter long model lists, press `Enter` to select, or press `Esc` to return to the prompt.
- `main` uses your normal login. `auto` selects the account with the most usage left and avoids accounts forecast to fill within 30 minutes.
- Run `/default` to save the active agent, model, and effort as your defaults, or `/default reset` to restore built-in defaults (`claude-opus-5-6`, `gpt-6.2-sol`, `gemini-4-neon-medium` at `medium` effort).
- Run `/models` or `hydra models --refresh` to pull live model catalogs from installed CLIs.

### Smart `/resume` and cross-machine sync

Hydra saves every chat to `~/.hydra/chats` after each turn. Connect a private git repo once on each machine to sync chats everywhere:

```powershell
hydra chats init https://github.com/<you>/hydra-chats.git
```

- Hydra pulls chats at startup and when you run `/resume`, and pushes after each turn and on exit.
- On the original machine, Hydra resumes the native agent session. On another machine, Hydra starts a fresh session loaded with the rolling handover note, recent exchanges, and git state.
- Type `/resume` to browse all Hydra chats and local native sessions sorted by time, with **date** and **device** columns (`local` or remote machine name).
- Start typing in `/resume` to search across titles, AI names, handover notes, and message bodies. Use inline tokens like `@pc1`, `date:yesterday`, `date:2026-12-07`, or `agent:codex`, or press `Tab` to cycle devices and `Ctrl+D` to cycle date windows.
- A preview line (`↳`) shows the matching excerpt from inside the conversation so you can pinpoint the right chat before opening it.

> Keep your chat sync repo private because saved chats and uncommitted patches contain file paths and code. Hydra saves a portable patch (tracked diff plus small untracked text files) when your working tree is dirty. When you resume on another machine, run `/apply` to restore those edits without creating WIP commits.

### Universal checkpoints (`/rewind` and `/fork`)

Before every turn, Hydra snapshots your working tree into a git tree object using a temporary index file. It creates zero commits and leaves `git status` clean. Unlike agent-native undo, it captures shell edits and untracked files across Claude, Codex, and Antigravity.

- Run `/rewind` to list checkpoints in the current chat.
- Run `/rewind 2` to restore both files and chat to turn 2 (or `/rewind 2 chat` / `/rewind 2 code`). Hydra saves a backup tree hash before it rewrites any file.
- Run `/fork codex` (or `/fork codex 2`) to branch the chat into a new chat ID on another agent and leave the original chat intact.

### In-chat experience

- **Steer mid-task:** Type while an agent works. Hydra pauses after the current tool call finishes and resumes with your new message included.
- **Handover notes:** After 12k characters (and every 6k new characters), Hydra updates a concise handover note in the background. It uses Claude Haiku first, then Codex `gpt-6-luna`, then an extractive summary. Press `Ctrl+O` or run `/note` to inspect it.
- **Usage forecasting and failover:** Hydra warns when an account will fill within an hour. If an account hits its limit during a turn, Hydra retries the prompt on the next available account or agent automatically. Set `HYDRA_FAILOVER=off` to disable.
- **Clean copy and math:** Drag to highlight and copy without box borders or artificial line wraps. LaTeX renders inline as Unicode (`\hat{\beta}` -> `β̂`, `x^2` -> `x²`).

---

## Reference

<details>
<summary><strong>Slash commands</strong></summary>

Type `/` to open the command list, use `↑` / `↓` to pick, `Tab` to complete, and `Enter` to run. Press `Enter` on bare `/` to repeat your last command.

| Command | Action |
|---|---|
| `/agent [name]` | Switch to `claude`, `codex`, or `agy`, or open the picker. |
| `/account [name]` | Switch to `auto`, `main`, or a named profile, or open the picker. |
| `/model [name]` | Set model (supports partial matches and custom IDs) or open the picker. |
| `/effort [level]` | Set reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `default`). |
| `/default [reset]` | Save current agent, model, and effort as defaults, or reset to built-in defaults. |
| `/models` | Refresh live model lists from installed CLIs. |
| `/resume [query]` | Pull synced chats and search all Hydra chats and native sessions. |
| `/compact [agent]` | Fold the chat into the handover note and start a fresh low-token session. |
| `/new` or `/clear` | Start a new empty chat. |
| `/stop` | Stop the running agent and return unsent messages to the prompt box. |
| `/status` | Show active target, context usage, cache hit rate, and account loads. |
| `/usage` or `/limits` | Show usage bars, reset times, and fill-rate warnings across all accounts. |
| `/diff` or `/git` | Show `git status` and `git diff --stat` inline without spending tokens. |
| `/note [refresh]` | Inspect or rebuild the rolling handover note. |
| `/tools` | Toggle collapsed vs expanded tool call logs (also `Ctrl+T`). |
| `/copy [code\|all\|prompt]` | Copy the last reply, last code block, full chat, or current prompt. |
| `/undo` | Remove the last exchange from the chat. |
| `/rewind [turn] [chat\|code]` | List checkpoints or restore files and chat to an earlier turn (works across all agents). |
| `/fork [agent] [turn]` | Branch into a new chat ID, optionally switching agent or rewinding to a checkpoint. |
| `/apply` | Apply uncommitted diff and untracked text files synced from another machine. |
| `/mouse [on\|off]` | Toggle mouse capture vs raw terminal selection (also `Alt+M`). |
| `/doctor` | Check installed CLIs, hooks, skills, accounts, and VS Code titles. |
| `/help` | Show all commands and shortcuts. |
| `/exit` or `/quit` | Exit Hydra and flush chat sync. |

</details>

<details>
<summary><strong>Keyboard shortcuts</strong></summary>

| Key | Action |
|---|---|
| `Enter` | Send prompt or resume selected session |
| `Shift+Enter` / `Alt+Enter` / `Ctrl+Enter` | Insert newline in prompt |
| `Tab` | Autocomplete `/` command or `@file`, focus pickers, or cycle devices in `/resume` |
| `←` / `→` (dropdown open) | Switch to adjacent picker dropdown |
| `Ctrl+D` (in `/resume`) | Cycle date filter (`all` -> `today` -> `yesterday` -> `week` -> `month`) |
| `Ctrl+Z` | Undo prompt edits |
| `Ctrl+Y` | Copy last reply to clipboard |
| `Ctrl+T` | Toggle expanded tool calls |
| `Ctrl+O` | Inspect handover note |
| `Ctrl+R` | Reset pickers to automatic |
| `Alt+M` | Toggle mouse capture / raw terminal selection |
| `Esc` | Close dropdown or search, or return home when idle |
| `Ctrl+C` | Copy selection, or press twice within 3s to quit |

</details>

<details>
<summary><strong>Direct CLI mode, accounts, and routes</strong></summary>

Launch an agent's own interactive screen inside Hydra's terminal host (press `Ctrl+]` to open the switch menu):

```powershell
hydra claude "fix the login bug" --account work --model opus --effort high
hydra codex
hydra agy --account auto
```

Manage isolated accounts and project bindings:

```powershell
hydra profile add claude work     # create a named profile
hydra claude --account work       # start it once to log in
hydra profile use claude work     # bind current folder and subfolders
hydra accounts                    # show usage per account
hydra status                      # recent sessions across all agents
hydra search "rust inference"     # search all histories from the shell
hydra handoff --to codex --launch # hand the newest session to another agent
hydra watch --threshold 70        # watch context for Codex and Antigravity
```

Ask any agent mid-task to switch (`"switch to codex"` or `"use another account"`), or run `hydra switch codex|next|fresh|<route>`.

Routes live in `~/.hydra/config.json`. Each route defines a `name`, a case-insensitive `match` regex, an optional `priority`, and target `agent`, `model`, and `effort`.

Check each provider's terms before you use multiple personal subscriptions.

</details>

<details>
<summary><strong>Automatic updates and releasing</strong></summary>

At startup, Hydra checks GitHub for the latest stable release (`vX.Y.Z` with `hydra.tar.gz`), installs newer versions into `~/.hydra/releases`, and launches the newest version automatically.

- Run `hydra --version` to see the active version or `hydra --update` to check without opening a chat.
- Set `HYDRA_UPDATE=off` during local development to run your checkout directly.
- **Publish a new release:** Bump `version` in `package.json` and `package-lock.json`, then push to `main`. The [Release workflow](.github/workflows/release.yml) runs `npm test`, archives `hydra.tar.gz`, and publishes the GitHub Release automatically.

</details>

## Development

```powershell
npm test
```

## License

MIT
