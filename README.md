# Hydra

Hydra is one front end for Claude Code, Codex and Antigravity (`agy`), across all your accounts. It starts the real agents, unchanged. When a task should move, Hydra writes a handoff, ends the agent and starts the next one with the handoff loaded. The next one can be another agent, another account, another model or a fresh session.

Hydra hands off before the context gets large and turns off auto-compaction. A long context makes every turn cost more, so this keeps token use down.

## Requirements

- Node.js 20 or newer
- `claude`, `codex` or `agy` on your PATH

## Install

```powershell
cd C:\dev\Hydra
npm install
npm link
```

If PowerShell blocks `hydra.ps1`, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or use `hydra.cmd`.

Then do these two steps once:

```powershell
hydra hooks         # print the Claude Code settings, then merge them into ~/.claude/settings.json
hydra sync-skills   # install the handoff and hydra-switch skills for every agent and account
```

## The home screen

Run `hydra` in a project folder.

- The top right shows four pickers. `agent` is the CLI that answers. `account` is the login it uses (`main` is your normal login, `auto` picks the one with the most usage left). `model` and `effort` go to that agent. `default` means the agent's own default. The line below the pickers tells you who set them: a route, you, this chat, or your config. Hydra fills them from your config and from the route that matches your prompt. To change one, click it, or press Tab, use the arrow keys and press Enter. Ctrl+R resets the pickers to automatic.
- Type a task and press Enter. The chat opens in the same screen.
- Press the down arrow to pick a recent session from any agent or account. Type `/resume` and press Enter to list every Hydra chat (from every machine, with sync) and every agent session on this machine. Add words to filter by title, folder, agent or account, for example `/resume budget codex`. `/resume` also works inside a chat. Enter resumes it natively. `h` hands it off to the agent in the pickers.
- The usage panel shows the 5-hour and weekly use of each account.

## The chat

The chat stays in Hydra. The agents never show their own screens. Hydra runs each message through the agent's headless mode (`claude -p`, `codex exec`, `agy --print`) and shows the reply, tool calls and errors in its own transcript.

- Each message goes to the agent, account, model and effort in the pickers. A route that matches the first message can choose them. After that, the chat keeps its agent, model and effort until you change a picker. A change makes the agent read the whole chat again without the prompt cache, so change at a break between tasks.
- With the same agent, Hydra continues its native session. If the account changes, Hydra copies the session file into the other account first, so the full history moves with it. This works for Claude and Codex. Antigravity keeps its history elsewhere.
- When the agent changes, the new agent gets a handover with the message. The handover has three parts: the handover note, the last 3 exchanges word for word, and the git state. Before the first note is ready, it gets the last 40k characters of the chat instead.
- Hydra keeps the handover note up to date once the chat passes 20k characters. Before that, a handover sends the whole chat. After each reply, Claude Haiku adds the new messages to the note in the background, on the Claude account with the most room. It runs with no tools, no hooks and no saved session, so one update costs about 1,000 tokens. Ctrl+O shows the note.
- A line under the message box shows where Enter will send the message: agent, account, and whether it resumes the session or starts a new one with a handover.
- If an agent hits a usage limit after it has run tools, the retry tells the next agent what already ran. The next agent checks `git diff` before it redoes anything.
- When the account picker is on `auto`, the account follows usage. A chat stays on its account until the account passes 90% of a usage window. Then it moves to the account of the same agent with the most room. If all of them are full and you did not pick the agent by hand, it moves to another agent.
- If a reply fails on a usage limit, Hydra sends the same message again on the next account.
- To add a second account, run `hydra profile add claude <name>` and log in once with `hydra claude --account <name>`.
- When the context passes 70% (set `HYDRA_THRESHOLD` to change it), the next message starts a fresh session with the same handover. No agent compacts.
- If an agent runs `hydra switch`, Hydra moves to that target and lets it continue.
- Esc stops a running reply. With no reply running, Esc goes back to the home screen. PgUp and PgDn scroll. Ctrl+C quits.

Headless mode cannot ask you to approve a tool. So Claude runs with `--permission-mode auto`, Codex with `--approve-for-me` and Antigravity with `--mode auto`.

`hydra claude`, `hydra codex` and `hydra agy` still start the agent's own interactive screen, with the Hydra bar on the bottom row. Ctrl+] opens a switch menu there.

The hydra on the left shows the selected agent. It is orange with a starburst on its chest for Claude, white with a knot for Codex, and blue with a star for Antigravity. Before you choose an agent, it shows a moving gradient. A terminal 107 columns or wider shows the large hydra. A narrower one, such as an editor panel, shows a small hydra. Below 81 columns, only a wordmark shows.

The drawings are in `assets/hydra-*.txt`. After you change one, run `node tools/emblem.js` to make `src/emblem.js` again. To set the height, add a row count, for example `node tools/emblem.js 18`.

To skip the home screen, name the agent:

```powershell
hydra claude "fix the login bug" --account work --model opus --effort high
hydra codex
hydra agy --account auto
```

## Continue a chat on another machine

Hydra saves each chat in `~/.hydra/chats` after every turn. To use a chat on more than one machine, sync that folder through a private git repo:

```
hydra chats init https://github.com/<you>/hydra-chats.git
```

Run the same command on each machine. After that, Hydra pulls the chats when it starts and pushes them after each turn and when you quit. Saved chats show at the top of "Recent sessions". A chat from another machine has that machine's name in brackets.

When you open a chat on the machine that ran it, the agent resumes its own session. On another machine, the agent starts a new session and gets the handover: the note, the latest messages and the git state.

Hydra does not move your code. Push your work before you leave a machine. When you quit, Hydra tells you if the project has uncommitted or unpushed changes. When you open a chat, Hydra tells you if the code here is at a different commit, or in a different project.

The chats hold everything you and the agents wrote, including file paths and code. Keep the repo private.

## Switching in the middle of a task

Ask the agent to switch, for example "switch to codex" or "use another account". The `hydra-switch` skill tells it to write `HANDOFF.md` and then run one command:

| Command | Result |
|---|---|
| `hydra switch codex` | Continue in another agent (`claude`, `codex`, `agy`). |
| `hydra switch next` | Continue on the account of the same agent with the most usage left. |
| `hydra switch fresh` | Continue in a new session on the same agent and account. |
| `hydra switch writing` | Continue with the agent, model and effort of a route. |

Hydra then ends that agent and starts the next one with the prompt "Continue the task in HANDOFF.md". If the agent did not write a handoff, Hydra writes a basic one from the transcript.

Switching only works for agents that Hydra started. An agent started directly with `claude` cannot switch.

## Automatic handoffs (Claude Code)

The hooks from `hydra hooks` do this in every Claude session:

1. The status line shows model, folder, context use, account, 5-hour and weekly use, and a route hint. Hydra saves these numbers for the account picker.
2. At 70% context, Claude gets one message to write `HANDOFF.md` and run `hydra switch fresh`. Set `HYDRA_THRESHOLD` to change the limit.
3. At 90% account usage, Claude gets one message to write `HANDOFF.md` and run `hydra switch next`.
4. A new session loads a `HANDOFF.md` that is less than 72 hours old.
5. A Windows notification appears when Claude needs permission or waits for input.

Hydra starts Claude with `autoCompactEnabled: false`. Extra accounts get the status line, hooks and plugins of your main account. A new Claude account links to the plugin folder of your main account, so the plugins install once. Codex and Antigravity have no hooks here. For them, `hydra watch` writes a handoff at 70% context.

Hydra adds `HANDOFF.md` to `.git/info/exclude`, so the file does not show up in commits.

## Accounts

```powershell
hydra profile add claude work     # make an account
hydra claude --account work       # start it once and log in
hydra profile use claude work     # use it in this folder and its subfolders
hydra accounts                    # usage per account
```

The account `default` is your normal login. The account `auto` picks the account with the most usage left and skips accounts at 90% or more. A usage window counts as empty after its reset time.

- Claude accounts use `CLAUDE_CONFIG_DIR`. A new account starts with a `CLAUDE.md` that imports `~/.claude/CLAUDE.md`.
- Codex accounts use `CODEX_HOME`. A new account starts with a copy of your `config.toml` and `AGENTS.md`.
- Antigravity has no setting for its config folder, so Hydra moves its home folder (`USERPROFILE`). This is experimental. Tools that `agy` runs see that home folder too.

Usage data comes from the Claude status line (Pro, Max and Ultra plans only) and from Codex transcripts. Antigravity does not report usage.

Check the terms of each provider before you use several personal subscriptions to get more usage.

## Routes

A route sends a type of task to a chosen agent, model and effort. Routes are in `~/.hydra/config.json`. The first route whose regular expression matches the prompt applies. The defaults are:

```json
"routes": [
  { "name": "writing", "match": "\\b(email|letter|draft|proofread|rewrite|reply to|blog|post|summari[sz]e)\\b", "agent": "claude", "model": "sonnet", "effort": "low" },
  { "name": "code", "match": "\\b(fix|bug|error|test|refactor|implement|debug|build)\\b", "agent": "claude", "model": "opus", "effort": "high" }
]
```

In the same file, `defaults` sets the agent and account, and `agents.<name>` sets the default model and effort and the lists in the pickers. A `null` model or effort means the agent's own default.

Inside a running Claude session, Hydra cannot change the model for you. When a prompt matches a route with a different model, the status line shows a hint such as `→ sonnet (writing): /model sonnet`.

## Other commands

```powershell
hydra status                          # recent sessions, all agents and accounts
hydra search "rust inference"         # search all histories
hydra handoff --to codex --launch     # hand the newest session to another agent
hydra watch --threshold 70            # handoffs for Codex and Antigravity
hydra sync-skills --source C:\dev\Skills-repository
```

`sync-skills` links each skill folder into Claude, Codex, Antigravity and every account. With `--force`, it renames a folder that is in the way to `<name>.bak-<time>` and does not delete it.

## Tests

```powershell
npm test
```
