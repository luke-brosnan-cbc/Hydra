# Hydra

Hydra is one front end for Claude Code, Codex and Antigravity (`agy`), across all your accounts. It runs the real agents without changing them. When a task needs to move, Hydra writes a handoff, ends the session and starts the next one with the handoff loaded. The next session can use another agent, another account, another model or a fresh context window.

Hydra hands off before the context gets large and turns off auto-compaction. A long context makes every turn cost more, so early handoffs cut token use.

## Requirements

- Node.js 20 or newer
- `claude`, `codex` or `agy` on your PATH
- GitHub CLI (`gh`) signed in with access to the private Hydra repo for release updates, plus npm and tar

## Install

```powershell
cd C:\dev\Hydra
npm install
npm link
```

If PowerShell blocks `hydra.ps1`, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or use `hydra.cmd`.

Then run these two commands once:

```powershell
hydra hooks         # print the Claude Code settings, then merge them into ~/.claude/settings.json
hydra sync-skills   # install the handoff and hydra-switch skills for every agent and account
hydra doctor        # check installed CLIs, hooks, skills and accounts
```

To publish a stable release, bump the version in `package.json` and `package-lock.json`, run `npm test`, and push the commit to `main`. From that commit, archive the tracked source and publish it with the matching version tag. For example, in PowerShell:

```powershell
$version = node -p 'require("./package.json").version'
$releaseCommit = git rev-parse HEAD
$releaseDir = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) "hydra-release-$([guid]::NewGuid())")
$releaseAsset = Join-Path $releaseDir.FullName "hydra.tar.gz"
git archive --format=tar.gz --output=$releaseAsset $releaseCommit
gh release create "v$version" $releaseAsset --target $releaseCommit --title "Hydra v$version" --generate-notes --latest
```

## The home screen

Run `hydra` in a project folder.

- On startup, Hydra checks GitHub for the latest stable release. It installs newer versions into `~/.hydra/releases` and uses the new version for that launch. If GitHub or the install is unavailable, it starts the newest installed version and reports the outcome. Run `hydra --version` to see the active version or `hydra --update` to check without opening a chat. Set `HYDRA_UPDATE=off` to run the checkout directly during development.
- Hydra sends the active chat name to the terminal. In VS Code, set `"terminal.integrated.tabs.title": "${sequence}"` to show it in the terminal sidebar. An empty chat uses `Hydra` as its terminal title. Use `/new` when starting a separate task.
- The top right shows four pickers: `agent`, `account`, `model` and `effort`. `main` is your normal login, and `auto` picks the account with the most usage left. The `model` and `effort` pickers always show the model and effort in use.
- Each agent starts on its best everyday model at medium effort: Claude `opus`, Codex `gpt-6.2-sol` and Antigravity `gemini-4-neon-medium`. In a picker, `default` marks the default option and the grey text beside each option tells you what it is. To make your current agent, model and effort the new defaults, run `/default`. To go back to Hydra's defaults for the current agent, run `/default reset`.
- Click a picker to open it. Click it again, or click outside, to close it. You can also press Tab, use the arrow keys or mouse wheel, type to filter long model lists, and press Enter. Ctrl+R resets the pickers to automatic.
- Hydra reads live model lists from Codex (`~/.codex/models_cache.json`), Claude settings, and `agy models`. Run `/models` or `hydra models --refresh` to refresh them at any time.
- Type a task and press Enter to open the chat. Press Shift+Enter, Alt+Enter, Ctrl+Enter, or `\` then Enter to add a new line.
- Type `@` and part of a path, then press Tab to complete project file names.
- Press the down arrow or scroll the mouse wheel to browse recent sessions from any agent or account. Type `/resume` and press Enter to search every Hydra chat and native session on your machines.
- Hydra names each session in the list with a short title, such as "Hydra Issues 9-13 and Failover". A Haiku call on your Claude account makes the name in the background. Until it is ready, the list shows the first message. For a session that continues a handover, the list shows `↪` and the handover's objective. Hydra makes a new name when a session has twice as many messages as it had when it was named. An open chat shows its name at the top right, above the prompt box. The names are saved in `~/.hydra/chats/titles`, so they sync with your chats. Set `HYDRA_TITLES=off` to stop this.

## The chat

The chat stays inside Hydra. Hydra runs each message through the agent's headless streaming mode (`claude -p`, `codex exec`, `agy --output-format stream-json --dangerously-skip-permissions`) and formats Markdown headings, code blocks, lists and tables in its own transcript. It shows LaTeX math (`$...$`, `$$...$$`, `\(...\)`) as Unicode, so `\hat{\beta}` reads as `β̂` and `x^2` as `x²`.

- Your messages have a shaded background, so you can tell them apart from the replies when you scroll back. The title takes the colours of the current provider (orange Claude, green OpenAI, blue Gemini), with the provider's mark next to it.
- While an agent works, Hydra shows a pulsing symbol in that provider's style (`✻` for Claude, `◈` for Codex, `✦` for Gemini), with the active step, tool count and elapsed time.
- If Claude or Codex makes a plan, the plan shows under that line: `✓` done, `▸` in progress, `○` to do. When a reply ends, one line sums it up, for example `✓ done in 1m 15s · 3 tool calls · edited 2 files: a.js, b.js · plan 4/5`.
- Repetitive read and search tool bursts collapse automatically so they do not flood the window. Press Ctrl+T or run `/tools` to expand every tool call.
- Scroll the chat with the mouse wheel, PgUp and PgDn, Alt+Up and Alt+Down, or Ctrl+Home and Ctrl+End. A scrollbar on the right shows your position. When the prompt has more than one line, Ctrl+Home and Ctrl+End jump to its start and end instead.
- A prompt longer than 7 lines scrolls inside the box, with its own scrollbar. Use the wheel over the box, or the arrow keys.
- Esc closes an open picker and the slash-command or file suggestion list.
- Drag the mouse across any text in the chat or prompt box to highlight it and copy it to the clipboard. Hydra copies the text without box borders, and it joins lines that only wrap on screen, so a long path or command in a code block copies as one line. If you turn the wheel during a drag, the highlight stays on the text. Turn the wheel over a long prompt to scroll the prompt box. You can also press Ctrl+Y to copy the last reply, run `/copy code` for the last code block, or press Alt+M to toggle raw terminal selection.
- In the prompt box, Left, Right, Up and Down move across wrapped and multiline text. Up and Down at the top or bottom recall earlier messages in the chat.
- Ctrl+Z undoes the last change to the prompt. A paste or a deletion is one step. Typing without a pause of 1 second is one step. Press Ctrl+Z again to go back further.
- Each reply starts with a line that names the agent, account, model and effort. When Claude reports the model it runs, the line adds it, for example `✓ claude-opus-5-5`.
- With the same agent and model, Hydra resumes the native session. On Claude or Codex, an account change copies the session file so history and prompt cache carry over.
- When the agent changes, the new agent gets the handover note, the last 3 exchanges, and the git state.
- If an agent or account runs out of usage during a reply, Hydra sends the same message to the next account. If that agent has no account left, Hydra sends the message to another agent, even if you picked the first agent by hand. The new agent gets the chat, the tool calls the first agent ran, and the git state. You do not type the prompt again. Set `HYDRA_FAILOVER=off` to stop this.
- Hydra forecasts each usage window from its average rate so far. When the current account is on track to fill within an hour, the chat warns you once. In `auto` account mode, an account that will fill within 30 minutes counts as full, so new work goes to another account first.
- Once a chat passes 12k characters, Hydra updates the handover note in the background each time about 6k new characters arrive. A handoff also sends the messages that the note does not cover yet. The note uses Claude Haiku on the Claude account with the most usage left. If every Claude account is near its limit, or Haiku fails, Codex's lightest model (`gpt-6-luna`, low effort) writes the note. If that also fails, Hydra writes an extractive summary. Chat names use the same order. Press Ctrl+O or run `/note` to inspect it.
- When context passes 70% (set `HYDRA_THRESHOLD` to change it), the next message starts a fresh session with the handover note. Run `/compact` to do this at any time.
- You can type while the agent works. Your message does not wait for the whole reply. When the agent's current tool call finishes, Hydra pauses the agent and resumes the same session with your message added, so the agent takes it into account and carries on. A tool call is never cut off part way. If the agent runs no more tools, your message goes when the reply ends.
- Run `/stop` to stop a running reply. Messages that were not sent yet go back to the prompt box. Send a message to carry on from where the agent stopped.
- Esc does not stop the agent. When nothing is running, Esc returns to the home screen. Ctrl+C copies a highlighted selection. With no selection, Ctrl+C asks "Press Ctrl+C again to quit". Press it again within 3 seconds to quit. Any other key or click cancels.
- Tool calls show in the provider's colours: orange shades for Claude, green for Codex and blue for Antigravity.

## Slash commands

A prompt that starts with `/` is a command, not chat. Type `/` to open the command list. Type more letters to filter it. The most likely command is at the top. Use the Up and Down arrows to choose a command, then press Enter to run it. Tab completes the name. Esc closes the list.

After `/agent`, `/account`, `/model` or `/effort` and a space, the list shows the choices with a short label. The label tells you which choice is the default. Type to filter the choices, choose one with the arrows, and press Enter to switch.

If you type only `/` and press Enter, Hydra runs the last command you used. If the command name is not known, Hydra does not send the text. To send chat that starts with `/`, such as a path, put a space before it. You can also type `\` before a command name.

| Command | Action |
|---|---|
| `/effort [level]` | Set reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `default`) or open the picker. |
| `/model [name]` | Set the model (matches partial names or custom IDs) or open the picker. |
| `/default [reset]` | Save the current agent, model and effort as defaults. `reset` restores Hydra's defaults for the current agent. |
| `/models` | Refresh the live model list from installed CLIs. |
| `/agent [name]` | Switch to `claude`, `codex` or `agy`, or open the picker. |
| `/account [name]` | Switch to `auto`, `main` or a named profile, or open the picker. |
| `/compact [agent]` | Fold the chat into the handover note and start a fresh low-token session. |
| `/copy [code\|all\|prompt]` | Copy the last reply, last code block, full chat or current prompt. |
| `/resume [words]` | Filter and open saved Hydra chats and native sessions. |
| `/new` or `/clear` | Start a new empty chat. |
| `/stop` | Stop the running agent. Unsent messages go back to the prompt box. |
| `/status` | Show active target, context use, token cache hit rate and account loads. |
| `/usage` or `/limits` | Show usage bars and reset times for every agent and account. Antigravity has no usage API, so Hydra reads its logs: an account shows as full from a limit hit until the reset. A ⚠ marks a window that will fill before it resets at the current rate. |
| `/diff` or `/git` | Show `git status` and `git diff --stat` inline without spending tokens. |
| `/note [refresh]` | Show or rebuild the rolling handover note. |
| `/tools` | Toggle collapsed vs full tool logs (also Ctrl+T). |
| `/undo` | Remove the last exchange from the chat. |
| `/mouse [on\|off]` | Toggle mouse capture vs raw terminal selection (also Alt+M). |
| `/doctor` | Check installed CLIs, hooks, skills and accounts. |
| `/help` | List all commands and keyboard shortcuts. |
| `/exit` | Exit Hydra. `/quit` also works. |

## Direct agent mode

`hydra claude`, `hydra codex` and `hydra agy` start the agent's own interactive screen inside Hydra's terminal host, with the Hydra bar on the bottom row. Press Ctrl+] there to open the switch menu.

```powershell
hydra claude "fix the login bug" --account work --model opus --effort high
hydra codex
hydra agy --account auto
```

## Continue a chat on another machine

Hydra saves each chat in `~/.hydra/chats` after every turn. To sync chats across machines through a private git repo, run this command on each machine:

```powershell
hydra chats init https://github.com/<you>/hydra-chats.git
```

Hydra pulls chats when it starts and pushes them after each turn and on exit. On the machine that ran a chat, the agent resumes its native session. On another machine, the agent starts a fresh session from the handover note, recent messages and git state.

Hydra does not sync your code. Push your code before you switch machines. Keep the chat repo private because chats hold file paths and code.

## Switch mid-task

Ask the agent to switch, for example "switch to codex" or "use another account". The `hydra-switch` skill tells the agent to write `HANDOFF.md` and run one command:

| Command | Result |
|---|---|
| `hydra switch codex` | Continue in another agent (`claude`, `codex`, `agy`). |
| `hydra switch next` | Continue on the account of the same agent with the most usage left. |
| `hydra switch fresh` | Continue in a new session on the same agent and account. |
| `hydra switch writing` | Continue with the agent, model and effort of a route. |

## Automatic handoffs (Claude Code)

The hooks from `hydra hooks` add five things to Claude sessions:

1. The status line shows model, folder, context use, account, 5-hour and weekly use, and route hints.
2. At 70% context, Claude gets one prompt to write `HANDOFF.md` and run `hydra switch fresh`.
3. At 90% account usage, Claude gets one prompt to write `HANDOFF.md` and run `hydra switch next`.
4. A new session loads a `HANDOFF.md` that is under 72 hours old.
5. A Windows notification appears when Claude waits for permission or input.

For Codex and Antigravity interactive sessions, `hydra watch --threshold 70` writes `HANDOFF.md` when context passes the limit.

## Accounts and routes

```powershell
hydra profile add claude work     # create an account
hydra claude --account work       # start it once and log in
hydra profile use claude work     # bind this folder and its subfolders
hydra accounts                    # show usage per account
hydra models --refresh            # list all models and efforts
hydra doctor                      # check setup
```

Check each provider's terms before you use multiple personal subscriptions.

Routes live in `~/.hydra/config.json`. Each route has a `name`, a case-insensitive `match` regular expression, an optional `priority`, and target `agent`, `model` and `effort`. When two routes match one prompt, the higher `priority` wins.

## Other commands

```powershell
hydra status                          # recent sessions across all agents and accounts
hydra search "rust inference"         # search all histories
hydra handoff --to codex --launch     # hand the newest session to another agent
hydra watch --threshold 70            # watch context for Codex and Antigravity
hydra sync-skills --source C:\dev\Skills-repository
```

## Tests

```powershell
npm test
```
