#!/usr/bin/env node
import { listSessions, findSession, searchSessions } from '../src/adapters.js';
import { writeHandoff, launchTarget } from '../src/handoff.js';
import { watchSessions } from '../src/watch.js';
import { addProfile, loadConfig, setProjectProfile, resolveProfileEnv, runWithProfile } from '../src/profiles.js';
import { syncSkills } from '../src/skills.js';
import { runHook, hooksSnippet } from '../src/hooks.js';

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
  console.log(`hydra - cross-agent handoff, history, profiles, and skill sync

Commands:
  hydra status [--provider claude|codex|agy] [--limit 10]
  hydra search <query> [--provider claude|codex|agy]
  hydra handoff [sessionId] [--to claude|codex|agy] [--profile <name>] [--launch]
  hydra watch [--threshold 70] [--once]
  hydra profile list
  hydra profile add <claude|codex> <name>
  hydra profile use <claude|codex> <name>
  hydra profile run <claude|codex> [--profile <name>] [-- ...]
  hydra sync-skills [--source <dir>] [--force]
  hydra hooks                      print Claude Code settings for the status line and handoff hooks
  hydra hook <statusline|prompt|session-start>   (called by Claude Code)`);
}

async function main() {
  const [cmd, ...rawArgs] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help') {
    help();
    return;
  }

  const { flags, rest, passthrough } = parseFlags(rawArgs);

  if (cmd === 'status') {
    const sessions = listSessions({
      provider: flags.provider,
      limit: Number(flags.limit || 10),
    });
    if (sessions.length === 0) {
      console.log('No sessions found.');
      return;
    }
    for (const s of sessions) {
      console.log(
        `${s.provider.padEnd(6)} ${s.id.slice(0, 14).padEnd(15)} ${String(s.pct).padStart(5)}%  ${s.title}`,
      );
    }
    return;
  }

  if (cmd === 'search') {
    const query = rest.join(' ').trim();
    if (!query) throw new Error('Usage: hydra search <query>');
    const hits = searchSessions(query, { provider: flags.provider, limit: Number(flags.limit || 10) });
    if (hits.length === 0) {
      console.log('No matches.');
      return;
    }
    for (const h of hits) {
      console.log(`[${h.provider}] ${h.id.slice(0, 12)} (${h.role}): ${h.snippet}`);
    }
    return;
  }

  if (cmd === 'handoff') {
    const targetId = rest[0];
    const session = targetId
      ? findSession(targetId, { provider: flags.provider })
      : listSessions({ provider: flags.provider, limit: 1 })[0];
    if (!session) throw new Error('No matching session found.');

    const cwd = flags.cwd || session.cwd || process.cwd();
    const outPath = writeHandoff(session, { repoDir: cwd, note: flags.note || '' });
    console.log(`Wrote ${outPath} (from ${session.provider}:${session.id})`);

    if (flags.launch) {
      const target = flags.to || session.provider;
      const env =
        target === 'claude' || target === 'codex'
          ? resolveProfileEnv(target, flags.profile, cwd).env
          : process.env;
      await launchTarget(target, outPath, { cwd, env });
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
    const [sub, provider, name] = rest;
    if (sub === 'list') {
      console.log(JSON.stringify(loadConfig(), null, 2));
      return;
    }
    if (sub === 'add') {
      if (!provider || !name) throw new Error('Usage: hydra profile add <claude|codex> <name>');
      const dir = addProfile(provider, name);
      console.log(`Created ${provider} profile "${name}" at ${dir}`);
      console.log(`Log in natively with: hydra profile run ${provider} --profile ${name}`);
      return;
    }
    if (sub === 'use') {
      if (!provider || !name) throw new Error('Usage: hydra profile use <claude|codex> <name>');
      setProjectProfile(provider, name, process.cwd());
      console.log(`Bound ${process.cwd()} to ${provider} profile "${name}".`);
      return;
    }
    if (sub === 'run') {
      if (!provider) throw new Error('Usage: hydra profile run <claude|codex> [--profile <name>]');
      const code = await runWithProfile(provider, flags.profile, passthrough,{ cwd: process.cwd() });
      process.exitCode = code;
      return;
    }
    throw new Error('Usage: hydra profile <list|add|use|run> ...');
  }

  if (cmd === 'hook') {
    runHook(rest[0]);
    return;
  }

  if (cmd === 'hooks') {
    console.log("Merge this into ~/.claude/settings.json (and each Claude profile's settings.json):\n");
    console.log(JSON.stringify(hooksSnippet(), null, 2));
    return;
  }

  if (cmd === 'sync-skills') {
    const results = syncSkills({
      ...(flags.source ? { source: flags.source } : {}),
      force: Boolean(flags.force),
    });
    const counts = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    console.log('Skill sync complete:', counts);
    return;
  }

  help();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`hydra: ${err.message}`);
  process.exitCode = 1;
});
