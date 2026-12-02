import { readFileSync } from 'node:fs';
import { listSessions, findSession, searchSessions } from '../src/adapters.js';
import { writeHandoff } from '../src/handoff.js';
import { watchSessions } from '../src/watch.js';
import { AGENTS, addProfile, loadConfig, setProjectProfile, listAccounts, refreshLiveModels, modelLabel } from '../src/profiles.js';
import { syncSkills } from '../src/skills.js';
import { runHook, hooksSnippet } from '../src/hooks.js';
import { resolveTarget } from '../src/route.js';
import { supervise, requestSwitch, HANDOFF_PROMPT } from '../src/launch.js';
import { readUsage, loadOf } from '../src/usage.js';
import { doctorReport } from '../src/chat.js';

function parseFlags(args) {
  const flags = {};
  const rest = [];
  let passthrough = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      passthrough = args.slice(i + 1);
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest, passthrough };
}

function help() {
  console.log(`hydra - one front end for Claude Code, Codex and Antigravity, across accounts

  hydra                                  home screen: prompt, agent/account/model/effort pickers, sessions, usage
  hydra --version                        print the active release version
  hydra --update                         check GitHub and install the latest stable release
  hydra <claude|codex|agy> [prompt]      start an agent directly [--account a|auto] [--model m] [--effort e]
  hydra switch <agent|next|fresh|route>  (from inside an agent) hand the task to another agent, account or session
  hydra chats init <git url>             sync chats through that (private) repo, to continue them on another machine
  hydra chats                            saved chats, newest first
  hydra accounts                         usage per account
  hydra models [--refresh]               list available models and efforts per agent
  hydra doctor                           check installed CLIs, hooks, skills and accounts
  hydra status [--provider p] [--limit 10]
  hydra search <query> [--provider p]
  hydra handoff [sessionId] [--to agent] [--account a] [--launch]
  hydra watch [--threshold 70] [--once]  for agents without hooks (Codex, Antigravity)
  hydra profile list | add <agent> <name> | use <agent> <name>
  hydra sync-skills [--source <dir>] [--force]
  hydra hooks                            print the Claude Code settings Hydra needs
  hydra hook <statusline|prompt|session-start|notify>   (called by Claude Code)`);
}

const override = (flags) => ({
  ...(flags.account ? { account: flags.account } : {}),
  ...(flags.model ? { model: flags.model } : {}),
  ...(flags.effort ? { effort: flags.effort } : {}),
});

async function home(updateNotice) {
  const { runHome } = await import('../src/ui.js'); // loads Ink only when needed
  await runHome({ cwd: process.cwd(), updateNotice }); // chats run inside the home screen until the user quits
}

export async function main(args, { updateNotice } = {}) {
  const [cmd, ...rawArgs] = args;
  if (cmd === '--version' || cmd === '-v') return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') return help();
  if (!cmd) {
    if (!process.stdout.isTTY || !process.stdin.isTTY) return help();
    return home(updateNotice);
  }

  const { flags, rest } = parseFlags(rawArgs);
  const cwd = process.cwd();

  if (AGENTS.includes(cmd)) {
    const prompt = rest.join(' ');
    const target = resolveTarget({ prompt, cwd, override: { agent: cmd, ...override(flags) } });
    await supervise(target, { cwd, prompt });
    return;
  }

  if (cmd === 'switch') {
    const [what] = rest;
    const cfg = loadConfig();
    const req = { ...override(flags) };
    if (AGENTS.includes(what)) req.agent = what;
    else if (what === 'next') req.account = 'next';
    else if (what && what !== 'fresh') {
      if (!cfg.routes.some((r) => r.name === what)) throw new Error(`"${what}" is not an agent, "next", "fresh" or a route name.`);
      req.route = what;
    }
    requestSwitch(req);
    console.log('Hydra will end this session and continue from HANDOFF.md. Stop here.');
    return;
  }

  if (cmd === 'chats') {
    const { initChats, listChats, chatsDir } = await import('../src/chats.js');
    if (rest[0] === 'init') {
      if (!rest[1]) throw new Error('Usage: hydra chats init <git url of a private repo>');
      initChats(rest[1]);
      return console.log(`${chatsDir()} now syncs with ${rest[1]}. Run the same command on your other machine.`);
    }
    for (const c of listChats({ limit: 20 })) console.log(`${c.updatedAt.slice(0, 16).replace('T', ' ')}  ${c.machine.padEnd(16)} ${(c.last?.agent || '').padEnd(7)} ${c.title}`);
    return;
  }

  if (cmd === 'accounts') {
    const cfg = loadConfig();
    for (const agent of AGENTS) {
      for (const account of listAccounts(agent, cfg)) {
        const u = readUsage(agent, account, { cfg });
        const windows = u?.windows?.map((w) => `${w.label} ${Math.round(w.usedPct)}%`).join('  ') || 'no usage data yet';
        console.log(`${agent.padEnd(7)} ${account.padEnd(12)} load ${String(loadOf(u)).padStart(3)}%  ${windows}`);
      }
    }
    return;
  }

  if (cmd === 'models') {
    if (flags.refresh) await refreshLiveModels();
    const cfg = loadConfig();
    for (const agent of AGENTS) {
      console.log(`\n${agent}  (efforts: ${cfg.agents[agent].efforts.join(', ')})`);
      for (const m of cfg.agents[agent].models) {
        const hint = modelLabel(agent, m, cfg);
        console.log(`  ${m.padEnd(32)} ${hint}`);
      }
    }
    return;
  }

  if (cmd === 'doctor') {
    console.log(doctorReport());
    return;
  }

  if (cmd === 'status') {
    const sessions = listSessions({ provider: flags.provider, limit: Number(flags.limit || 10) });
    if (sessions.length === 0) return console.log('No sessions found.');
    for (const s of sessions) {
      console.log(`${s.provider.padEnd(6)} ${s.account.padEnd(10)} ${s.id.slice(0, 14).padEnd(15)} ${String(s.pct).padStart(5)}%  ${s.title}`);
    }
    return;
  }

  if (cmd === 'search') {
    const query = rest.join(' ').trim();
    if (!query) throw new Error('Usage: hydra search <query>');
    const hits = searchSessions(query, { provider: flags.provider, limit: Number(flags.limit || 10) });
    if (hits.length === 0) return console.log('No matches.');
    for (const h of hits) console.log(`[${h.provider}] ${h.id.slice(0, 12)} (${h.role}): ${h.snippet}`);
    return;
  }

  if (cmd === 'handoff') {
    const session = rest[0]
      ? findSession(rest[0], { provider: flags.provider })
      : listSessions({ provider: flags.provider, limit: 1 })[0];
    if (!session) throw new Error('No matching session found.');
    const dir = flags.cwd || session.cwd || cwd;
    const outPath = writeHandoff(session, { repoDir: dir, note: flags.note || '' });
    console.log(`Wrote ${outPath} (from ${session.provider}:${session.id})`);
    if (flags.launch) {
      const target = resolveTarget({ cwd: dir, override: { agent: flags.to || session.provider, ...override(flags) } });
      await supervise(target, { cwd: dir, prompt: HANDOFF_PROMPT });
    }
    return;
  }

  if (cmd === 'watch') {
    await watchSessions({
      threshold: Number(flags.threshold || 70),
      intervalMs: Number(flags.interval || 5000),
      once: Boolean(flags.once),
    });
    return;
  }

  if (cmd === 'profile') {
    const [sub, agent, name] = rest;
    if (sub === 'list') {
      const cfg = loadConfig();
      for (const a of AGENTS) console.log(`${a.padEnd(7)} ${listAccounts(a, cfg).join(', ')}`);
      return;
    }
    if (sub === 'add') {
      if (!agent || !name) throw new Error('Usage: hydra profile add <claude|codex|agy> <name>');
      const dir = addProfile(agent, name);
      console.log(`Created ${agent} account "${name}" at ${dir}`);
      console.log(`Log in once with: hydra ${agent} --account ${name}`);
      return;
    }
    if (sub === 'use') {
      if (!agent || !name) throw new Error('Usage: hydra profile use <claude|codex|agy> <name>');
      setProjectProfile(agent, name, cwd);
      console.log(`Bound ${cwd} (and its subfolders) to ${agent} account "${name}".`);
      return;
    }
    throw new Error('Usage: hydra profile <list|add|use> ...');
  }

  if (cmd === 'sync-skills') {
    const results = syncSkills({ ...(flags.source ? { source: flags.source } : {}), force: Boolean(flags.force) });
    const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
    console.log('Skill sync complete:', counts);
    return;
  }

  if (cmd === 'hook') return runHook(rest[0]);

  if (cmd === 'hooks') {
    console.log("Merge this into ~/.claude/settings.json. Accounts that Hydra launches get it automatically.\n");
    console.log(JSON.stringify(hooksSnippet(), null, 2));
    return;
  }

  help();
  process.exitCode = 1;
}
