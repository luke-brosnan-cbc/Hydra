import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';

import { resolveTarget, matchRoute } from '../src/route.js';
import { loadOf, pickAccount, codexUsageFrom, agyUsageFrom } from '../src/usage.js';
import { buildLaunch, resolveSwitch, supervise, requestSwitch } from '../src/launch.js';
import { loadConfig } from '../src/profiles.js';
import { routeHint, promptNudge, statusline } from '../src/hooks.js';
import { Home, parseMouse, chipColumns, isNewlineKey } from '../src/ui.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-test-'));
process.env.HYDRA_HOME = mkTmp();
process.env.HYDRA_TITLES = 'off'; // no Haiku calls from tests // keep saved chats and usage files out of the real ~/.hydra

function cfgWith(hydraHome, accounts = {}) {
  const cfg = loadConfig(hydraHome);
  for (const [agent, names] of Object.entries(accounts)) {
    for (const n of names) cfg.profiles[agent][n] = path.join(hydraHome, 'profiles', agent, n);
  }
  return cfg;
}

test('routes pick agent, model and effort; overrides and bindings win', () => {
  const hydraHome = mkTmp();
  const cfg = cfgWith(hydraHome, { claude: ['work'] });
  const pick = () => 'default';
  assert.equal(matchRoute('please write an email to Sam', cfg).name, 'writing');
  const t = resolveTarget({ prompt: 'write an email to Sam', cfg, pick, cwd: hydraHome });
  assert.deepEqual([t.agent, t.model, t.effort, t.route], ['claude', 'sonnet', 'low', 'writing']);
  assert.equal(resolveTarget({ prompt: 'fix the failing test', cfg, pick, override: { model: 'haiku' }, cwd: hydraHome }).model, 'haiku');
  // A route for claude does not leak its model into a codex launch.
  assert.equal(resolveTarget({ prompt: 'write an email', cfg, pick, override: { agent: 'codex' }, cwd: hydraHome }).model, null);
  cfg.projects[process.platform === 'win32' ? hydraHome.toLowerCase() : hydraHome] = { claude: 'work' };
  assert.equal(resolveTarget({ cfg, pick, cwd: path.join(hydraHome, 'sub') }).account, 'work');
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('balancer skips full accounts and treats expired windows as empty', () => {
  const now = Date.now() / 1000;
  assert.equal(loadOf({ windows: [{ usedPct: 95, resetsAt: now - 10 }, { usedPct: 40, resetsAt: now + 99 }] }), 40);
  const hydraHome = mkTmp();
  const cfg = cfgWith(hydraHome, { claude: ['a', 'b'] });
  const usage = { default: 97, a: 60, b: 20 };
  const usageOf = (acc) => ({ windows: [{ usedPct: usage[acc], resetsAt: now + 99 }] });
  assert.equal(pickAccount('claude', { cfg, usageOf }), 'b');
  const current = { agent: 'claude', account: 'b', model: 'opus', effort: 'high' };
  const next = resolveSwitch({ account: 'next' }, current, { cfg, usageOf });
  assert.deepEqual([next.account, next.model], ['a', 'opus']);
  // Switching agent drops the old agent's model.
  assert.equal(resolveSwitch({ agent: 'codex', account: 'default' }, current, { cfg }).model, null);
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('reads Codex rate limits from a transcript', () => {
  const dir = mkTmp();
  const f = path.join(dir, 'r.jsonl');
  const rl = { primary: { used_percent: 12, window_minutes: 300, resets_at: 5 }, secondary: { used_percent: 30, window_minutes: 10080, resets_at: 6 }, plan_type: 'plus' };
  fs.writeFileSync(f, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: rl } }));
  assert.deepEqual(codexUsageFrom(f).windows.map((w) => [w.label, w.usedPct]), [['5h', 12], ['7d', 30]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('builds native command lines per agent and account', () => {
  const hydraHome = mkTmp();
  const cfg = cfgWith(hydraHome, { claude: ['work'], agy: ['two'] });
  const c = buildLaunch({ agent: 'claude', account: 'work', model: 'opus', effort: 'high' }, { prompt: 'go', cfg, hydraHome });
  assert.deepEqual(c.args.filter((a) => !a.endsWith('.json')), ['--model', 'opus', '--effort', 'high', '--settings', 'go']);
  assert.equal(c.env.CLAUDE_CONFIG_DIR, cfg.profiles.claude.work);
  assert.equal(JSON.parse(fs.readFileSync(c.args[5], 'utf8')).autoCompactEnabled, false);
  const x = buildLaunch({ agent: 'codex', account: 'default', model: 'gpt-6-luna', effort: 'low' }, { prompt: 'go', cfg, hydraHome });
  assert.deepEqual(x.args, ['-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=low', 'go']);
  const a = buildLaunch({ agent: 'agy', account: 'two', model: null, effort: null }, { prompt: 'go', resume: 'abc', cfg, hydraHome });
  assert.deepEqual(a.args, ['--conversation', 'abc', '-i', 'go']);
  assert.equal(a.env.USERPROFILE, cfg.profiles.agy.two);
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('supervisor hands off from one agent to the next on hydra switch', async () => {
  const hydraHome = mkTmp();
  const repo = path.join(hydraHome, 'repo');
  fs.mkdirSync(repo);
  const agentJs = path.join(hydraHome, 'agent.js');
  // Fake agent: "claude" writes a handoff, asks for codex, then hangs until killed. "codex" records its prompt and exits.
  fs.writeFileSync(
    agentJs,
    [
      "const fs = require('fs');",
      "if (process.argv[2] === 'claude') {",
      "  fs.writeFileSync('HANDOFF.md', 'from claude');",
      "  fs.writeFileSync(process.env.HYDRA_SIGNAL, JSON.stringify({ agent: 'codex' }));",
      '  setInterval(() => {}, 1000);',
      '} else {',
      "  fs.writeFileSync('codex-ran.txt', process.argv.slice(3).join(' '));",
      '}',
    ].join('\n'),
  );
  const cfg = loadConfig(hydraHome);
  const build = (t, { prompt }) => ({ cmd: 'node', args: [agentJs, t.agent, prompt], env: process.env });
  const logs = [];
  const first = { agent: 'claude', account: 'default', model: null, effort: null };
  const last = await supervise(first, { cwd: repo, cfg, hydraHome, build, log: (m) => logs.push(m) });
  assert.equal(last.agent, 'codex');
  assert.match(fs.readFileSync(path.join(repo, 'codex-ran.txt'), 'utf8'), /HANDOFF\.md/);
  assert.equal(fs.readFileSync(path.join(repo, 'HANDOFF.md'), 'utf8'), 'from claude');
  assert.match(logs[0], /claude\/default → codex/);
  assert.throws(() => requestSwitch({}, ''), /Not running inside Hydra/); // '' not undefined: the suite may itself run inside Hydra
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('hooks: route hint, usage-based rotation nudge, account in status line', () => {
  assert.equal(routeHint({ name: 'writing', agent: 'claude', model: 'sonnet' }, 'claude-opus-5-5'), '→ sonnet (writing): /model sonnet');
  assert.equal(routeHint({ name: 'writing', agent: 'claude', model: 'sonnet' }, 'claude-sonnet-5-5'), '');
  const hydraHome = mkTmp();
  const cfg = loadConfig(hydraHome);
  const now = Math.floor(Date.now() / 1000);
  const input = {
    session_id: 's1',
    model: { id: 'claude-opus-5-5', display_name: 'Opus' },
    context_window: { total_input_tokens: 1, context_window_size: 200000, used_percentage: 10 },
    rate_limits: { five_hour: { used_percentage: 93, resets_at: now + 999 }, seven_day: { used_percentage: 20, resets_at: now + 9999 } },
  };
  assert.match(statusline(input, { hydraHome, account: 'default' }), /default 5h 93% 7d 20%/);
  const nudge = promptNudge({ session_id: 's1', prompt: 'hi' }, { hydraHome, cfg, env: { HYDRA_SIGNAL: 'x' } });
  assert.match(nudge, /hydra switch next/);
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('home screen shows pickers, routes as you type, and chats inside Hydra', async () => {
  const hydraHome = mkTmp();
  const cfg = loadConfig(hydraHome);
  const results = [];
  const { EventEmitter } = await import('node:events');
  const run = (target, opts) => {
    results.push({ target, prompt: opts.prompt });
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => (turn.emit('event', { text: 'Dear team,' }), turn.emit('event', { done: true })), 10);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: hydraHome, sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 60));
  await tick();
  assert.match(ui.lastFrame(), /claude ▾/);
  for (const ch of 'write an email') {
    ui.stdin.write(ch);
    await tick();
  }
  assert.match(ui.lastFrame(), /set by route: writing/);
  assert.match(ui.lastFrame(), /sonnet ▾/);
  ui.stdin.write('\r');
  await tick();
  assert.equal(results[0].target.model, 'sonnet');
  assert.equal(results[0].prompt, 'write an email');
  await tick();
  assert.match(ui.lastFrame(), /❯ write an email/);
  assert.match(ui.lastFrame(), /Dear team,/);
  // Routes pick only the first message: "fix" matches the code route, but the chat stays on sonnet.
  for (const ch of 'fix the typo') {
    ui.stdin.write(ch);
    await tick();
  }
  ui.stdin.write('\r');
  await tick();
  assert.equal(results[1].target.model, 'sonnet');
  ui.unmount();

  assert.deepEqual(parseMouse('\x1b[<0;12;1M'), [{ button: 0, x: 12, y: 1, press: true }]);
  assert.deepEqual(parseMouse('[<0;3;5m'), [{ button: 0, x: 3, y: 5, press: false }]);
  const spans = chipColumns(['claude ▾', 'default ▾'], 40);
  assert.deepEqual(spans, [[18, 27], [29, 39]]);
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('/resume lists every session that matches its words', async () => {
  const hydraHome = mkTmp();
  const cfg = loadConfig(hydraHome);
  const now = Date.now();
  const sessions = [
    { id: 'a1', provider: 'claude', account: 'work', pct: 10, mtimeMs: now, title: 'budget model fix', cwd: 'C:/dev/budget' },
    { id: 'b2', provider: 'codex', account: 'default', pct: 5, mtimeMs: now, title: 'scraper retry', cwd: 'C:/dev/scraper' },
  ];
  const ui = render(React.createElement(Home, { cfg, cwd: hydraHome, sessions, run: () => null, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 60));
  await tick();
  for (const ch of '/resume budget') {
    ui.stdin.write(ch);
    await tick();
  }
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /All sessions matching "budget" \(1\)/);
  assert.match(ui.lastFrame(), /budget model fix/);
  assert.doesNotMatch(ui.lastFrame(), /scraper retry/);
  ui.stdin.write('\x1b');
  await tick();
  assert.match(ui.lastFrame(), /scraper retry/);
  ui.unmount();
  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('hydra emblem has a version per agent, all the same size', async () => {
  const { EMBLEM } = await import('../src/emblem.js');
  const size = (a) => `${a[0].length}x${a.length}`;
  for (const k of ['claude', 'codex', 'agy']) {
    assert.equal(size(EMBLEM[k]), size(EMBLEM.none));
    assert.notDeepEqual(EMBLEM[k], EMBLEM.none, k);
  }
});

test('host runs the agent in a pseudo-terminal, draws the bar and sends switch requests', async () => {
  const { EventEmitter } = await import('node:events');
  const { hostAgent } = await import('../src/host.js');
  const dir = mkTmp();
  const agentJs = path.join(dir, 'agent.js');
  // Fake agent: prints a banner, echoes what it receives, exits on "quit".
  fs.writeFileSync(agentJs, [
    "process.stdout.write('AGENT READY\\n');",
    "process.stdin.setRawMode && process.stdin.setRawMode(true);",
    "let got = '';",
    "process.stdin.on('data', (d) => { got += d; process.stdout.write('GOT:' + d + '\\n'); if (got.includes('quit')) process.exit(0); });",
  ].join('\n'));
  let screen = '';
  const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 20, write: (s) => { screen += s; return true; } });
  const stdin = Object.assign(new EventEmitter(), { isTTY: false, resume() {}, pause() {} });
  const child = hostAgent({ cmd: 'node', args: [agentJs], cwd: dir, env: process.env, stdin, stdout, bar: (cols, menu) => (menu ? 'MENU-BAR' : 'HYDRA-BAR') });
  const exited = new Promise((r) => child.on('exit', r));
  const until = async (re) => { for (let i = 0; i < 100 && !re.test(screen); i++) await new Promise((r) => setTimeout(r, 50)); assert.match(screen, re); };
  await until(/AGENT READY/);
  await until(/HYDRA-BAR/);
  stdin.emit('data', Buffer.from('\x1d'));
  await until(/MENU-BAR/);
  stdin.emit('data', Buffer.from('x'));
  await until(/GOT:.*hydra switch codex/);
  stdin.emit('data', Buffer.from('quit'));
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('chat parses each agent\'s headless events into one shape', async () => {
  const { parseEvent } = await import('../src/chat.js');
  assert.deepEqual(parseEvent('claude', { type: 'system', subtype: 'init', session_id: 's1' }), [{ session: 's1' }]);
  assert.deepEqual(parseEvent('claude', { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'hi' } } }), [{ text: 'hi' }]);
  // toolDone marks the safe point to add a message sent mid-task; a subagent's tool result is not one.
  assert.deepEqual(parseEvent('claude', { type: 'user', message: { content: [{ type: 'tool_result' }] } }), [{ toolDone: true }]);
  assert.deepEqual(parseEvent('claude', { type: 'user', parent_tool_use_id: 'x', message: { content: [{ type: 'tool_result' }] } }), []);
  assert.deepEqual(parseEvent('codex', { type: 'item.completed', item: { type: 'command_execution' } }), [{ toolDone: true }]);
  const agyState = {};
  parseEvent('agy', { step_update: { step_type: 'run_command', step_index: 1 } }, agyState);
  assert.deepEqual(parseEvent('agy', { step_update: { step_type: 'agent_response', text_delta: 'ok' } }, agyState), [{ toolDone: true }, { text: 'ok' }]);
  assert.deepEqual(parseEvent('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }), [{ tool: 'Bash', detail: 'npm test' }]);
  assert.deepEqual(parseEvent('claude', { type: 'result', is_error: false, session_id: 's1' }), [{ session: 's1', done: true }]);
  assert.deepEqual(parseEvent('codex', { type: 'item.completed', item: { type: 'agent_message', text: '47' } }), [{ text: '47\n' }]);
  assert.deepEqual(parseEvent('codex', { type: 'turn.failed', error: { message: 'bad model' } }), [{ error: 'bad model' }, { done: true }]);
  const st = {};
  const step = { event: 'step_update', step_update: { step_index: 2, step_type: 'run_command', state: 'ACTIVE' } };
  assert.equal(parseEvent('agy', step, st).length, 1);
  assert.equal(parseEvent('agy', step, st).length, 0, 'a step shows once');
  assert.deepEqual(parseEvent('agy', { event: 'result', result: { status: 'SUCCESS', conversation_id: 'c1' } }), [{ session: 'c1', done: true }]);
});

test('a new agent gets the handover note and the latest messages; transcript lines fit the panel', async () => {
  const { handoffPrompt } = await import('../src/chat.js');
  const { chatLines } = await import('../src/ui.js');
  assert.equal(handoffPrompt({ entries: [] }, 'hi'), 'hi');
  const ex = (n) => [{ kind: 'user', text: `question ${n}` }, { kind: 'tool', tool: 'Bash', detail: 'ls' }, { kind: 'text', text: `answer ${n}` }];
  const entries = [1, 2, 3, 4, 5].flatMap(ex);
  // No note yet: the whole chat goes as the tail.
  const raw = handoffPrompt({ entries }, 'next?');
  assert.match(raw, /User: question 1\n\n\(tool: Bash ls\)\n\nAssistant: answer 1/);
  assert.match(raw, /next\?$/);
  // With a note covering all of it: the note, plus the last 3 exchanges word for word.
  const p = handoffPrompt({ entries, note: 'NOTE: user wants 5 answers', noteUpTo: entries.length }, 'next?');
  assert.match(p, /<handover_note>\nNOTE: user wants 5 answers/);
  assert.doesNotMatch(p, /question 2/);
  assert.match(p, /question 3[\s\S]*question 5/);
  // A note that lags: everything after it goes word for word.
  assert.match(handoffPrompt({ entries, note: 'old', noteUpTo: 3 }, 'x'), /question 2/);
  const lines = chatLines([{ kind: 'text', text: 'x'.repeat(25) }], 10);
  assert.deepEqual(lines.map((l) => l.text.length), [10, 10, 5]);
});

test('next message stays on its account until near the limit, then moves account, then agent', async () => {
  const { nextTarget } = await import('../src/chat.js');
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = 'x';
  const use = { 'claude/default': 50, 'claude/work': 20, 'codex/default': 10 };
  const usageOf = (agent, a) => ({ windows: [{ label: '5h', usedPct: use[`${agent}/${a}`] ?? 0, resetsAt: 0 }] });
  const t = { agent: 'claude', account: 'work', model: 'opus', effort: null };
  const next = (o) => nextTarget(t, { cfg, usageOf, ...o });
  assert.equal(next({ last: { agent: 'claude', account: 'default' } }).account, 'default', 'sticky below the ceiling');
  use['claude/default'] = 95;
  assert.equal(next({ last: { agent: 'claude', account: 'default' } }).account, 'work', 'moves when near the limit');
  assert.equal(next({ full: { 'claude/work': Date.now() } }).agent, 'codex', 'all claude accounts full: another agent');
  assert.equal(next({ full: { 'claude/work': Date.now() }, agentPinned: true }).agent, 'claude', 'a pinned agent stays');
  assert.equal(next({ auto: false, last: { agent: 'claude', account: 'default' } }).account, 'work', 'a hand-picked account stays');
});

test('a session file is copied into another account so it can resume there', async () => {
  const { moveSession } = await import('../src/chat.js');
  const home = mkTmp();
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = path.join(home, 'work');
  const file = path.join(home, '.claude', 'projects', 'C--proj', 'abc-123.jsonl');
  fs.mkdirSync(path.join(path.dirname(file), 'abc-123', 'subagents'), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  fs.writeFileSync(path.join(path.dirname(file), 'abc-123', 'subagents', 'a.jsonl'), '{}\n');
  assert.equal(moveSession('claude', 'abc-123', 'default', 'work', { cfg, home }), true);
  assert.ok(fs.existsSync(path.join(home, 'work', 'projects', 'C--proj', 'abc-123.jsonl')));
  assert.ok(fs.existsSync(path.join(home, 'work', 'projects', 'C--proj', 'abc-123', 'subagents', 'a.jsonl')));
  assert.equal(moveSession('claude', 'missing', 'default', 'work', { cfg, home }), false);
  assert.equal(moveSession('agy', 'abc-123', 'default', 'work', { cfg, home }), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a message that hits a usage limit is sent again on another account', async () => {
  const { EventEmitter } = await import('node:events');
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = 'x';
  cfg.routes = [];
  const calls = [];
  const run = (target, opts) => {
    calls.push({ account: target.account, prompt: opts.prompt });
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      turn.emit('event', calls.length === 1 ? { error: "You've hit your usage limit" } : { text: 'hello' });
      turn.emit('event', { done: true });
    }, 5);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 80));
  await tick();
  for (const ch of 'hi') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  for (let i = 0; i < 20 && calls.length < 2; i++) await tick();
  await tick();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].account, calls[1].account);
  assert.match(ui.lastFrame(), /out of usage: handing this message/);
  assert.match(ui.lastFrame(), /hello/);
  ui.unmount();
});

test('home screen redraws at the new size when the terminal is resized', async (t) => {
  const ui = render(React.createElement(Home, { cfg: loadConfig(mkTmp()), cwd: process.cwd(), sessions: [], noteWriter: async () => null }));
  t.after(() => ui.unmount()); // a failed assert must not leave the animation timers running
  const tick = () => new Promise((r) => setTimeout(r, 60));
  const widest = () => Math.max(...ui.lastFrame().split('\n').map((l) => [...l].length));
  await tick();
  assert.ok(widest() <= 100);
  let cols = 140;
  Object.defineProperty(ui.stdout, 'columns', { get: () => cols });
  ui.stdout.emit('resize');
  await tick();
  assert.ok(widest() > 100, `frame still ${widest()} wide`);
  cols = 60;
  ui.stdout.emit('resize');
  await tick();
  assert.ok(widest() <= 60, `frame ${widest()} wide in 60 columns`);
});

test('a Codex turn reports its context from the transcript, with the model window', async () => {
  const { codexContext } = await import('../src/chat.js');
  const home = mkTmp();
  const dir = path.join(home, '.codex', 'sessions', '2026', '11', '27');
  fs.mkdirSync(dir, { recursive: true });
  const info = { last_token_usage: { total_tokens: 150000 }, model_context_window: 258400 };
  fs.writeFileSync(path.join(dir, 'rollout-2026-11-27-th1.jsonl'), `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info } })}\n`);
  const cfg = loadConfig(mkTmp());
  assert.deepEqual(codexContext('th1', 'default', cfg, home), { context: 150000, window: 258400 });
  assert.equal(codexContext('missing', 'default', cfg, home), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('past the context threshold the next message starts fresh; the Next line says so', async () => {
  const { EventEmitter } = await import('node:events');
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const calls = [];
  const run = (target, opts) => {
    calls.push(opts);
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      turn.emit('event', { session: 's1', text: `reply ${calls.length}` });
      turn.emit('event', { context: calls.length === 1 ? 10000 : 200000, window: 258400 });
      turn.emit('event', { done: true });
    }, 5);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 80));
  const say = async (msg) => {
    for (const ch of msg) ui.stdin.write(ch);
    await tick();
    ui.stdin.write('\r');
    await tick();
    await tick();
  };
  await tick();
  await say('one');
  assert.match(ui.lastFrame(), /Next: claude · default · resume session/);
  await say('two');
  assert.equal(calls[1].resume, 's1');
  assert.match(ui.lastFrame(), /context 77%/);
  assert.match(ui.lastFrame(), /Next: claude · default · new session/);
  await say('three');
  assert.equal(calls[2].resume, null);
  assert.match(calls[2].prompt, /You are taking over[\s\S]*reply 2[\s\S]*three$/);
  ui.unmount();
});

test('a retry after partial work names what already ran; a short chat writes no note', async () => {
  const { EventEmitter } = await import('node:events');
  const cfg = loadConfig(mkTmp());
  cfg.profiles.claude.work = 'x';
  cfg.routes = [];
  const calls = [];
  let notes = 0;
  const run = (target, opts) => {
    calls.push(opts.prompt);
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      if (calls.length === 1) {
        turn.emit('event', { tool: 'Edit', detail: 'src/a.js' });
        turn.emit('event', { error: "You've hit your usage limit" });
      } else turn.emit('event', { text: 'finished' });
      turn.emit('event', { done: true });
    }, 5);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => (notes++, null) }));
  const tick = () => new Promise((r) => setTimeout(r, 80));
  await tick();
  for (const ch of 'fix a') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  for (let i = 0; i < 20 && calls.length < 2; i++) await tick();
  await tick();
  assert.match(calls[1], /already run: Edit src\/a\.js\. Check git diff/);
  assert.doesNotMatch(calls[0], /already run/);
  assert.equal(notes, 0);
  ui.unmount();
});

test('Shift+Enter and Alt+Enter insert newlines and Left/Right edits at cursor', async () => {
  assert.equal(isNewlineKey('\n', { return: false }), true);
  assert.equal(isNewlineKey('\r', { return: false }), true); // Alt+Enter (\x1b\r)
  assert.equal(isNewlineKey('[13;2u', { return: false }), true); // Shift+Enter CSI u
  assert.equal(isNewlineKey('[27;2;13~', { return: false }), true); // Shift+Enter modifyOtherKeys
  assert.equal(isNewlineKey('\r', { return: true }), false); // plain Enter submits

  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const sent = [];
  const { EventEmitter } = await import('node:events');
  const run = (_t, opts) => {
    sent.push(opts.prompt);
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => turn.emit('event', { done: true }), 5);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run }));
  const tick = () => new Promise((r) => setTimeout(r, 40));
  await tick();
  for (const ch of 'hllo') ui.stdin.write(ch);
  ui.stdin.write('\x1b[D'); // LeftArrow -> before 'l'
  ui.stdin.write('\x1b[D');
  ui.stdin.write('\x1b[D');
  ui.stdin.write('e');
  ui.stdin.write('\x1b[5~'); // no-op; move to end with Ctrl+E
  ui.stdin.write('\x05');
  ui.stdin.write('\x1b[27;2;13~'); // Shift+Enter
  for (const ch of 'world') ui.stdin.write(ch);
  ui.stdin.write('\x1b\r'); // Alt+Enter
  ui.stdin.write('!');
  await tick();
  assert.equal(sent.length, 0);
  ui.stdin.write('\r'); // plain Enter submits
  for (let i = 0; i < 15 && sent.length === 0; i++) await tick();
  assert.equal(sent[0], 'hello\nworld\n!');
  ui.unmount();
});

test('dropdowns toggle closed on re-click, close on outside click, filter models, and load full catalogs', async () => {
  const hydraHome = mkTmp();
  const home = mkTmp();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'gpt-6.3-nova', display_name: 'GPT-6.3-Nova', visibility: 'list', supported_reasoning_levels: [{ effort: 'ultra' }] }] }),
  );
  const cfg = loadConfig(hydraHome, { home, discover: true });
  assert.ok(cfg.agents.codex.models.includes('gpt-6.3-nova'), 'discovers live Codex models');
  assert.ok(cfg.agents.agy.models.length >= 20, 'includes full Antigravity model list');

  const ui = render(React.createElement(Home, { cfg, cwd: hydraHome, sessions: [], noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 45));
  await tick();
  // Find column of `agent: claude` chip on row 1 and click to open, then re-click to close.
  const cols = ui.stdout.columns || 100;
  const labels = ['agent: claude ▾', 'account: main ▾', 'model: default ▾', 'effort: default ▾'];
  const [[ax]] = chipColumns(labels, cols);
  ui.stdin.write(`\x1b[<0;${ax + 1};1M\x1b[<0;${ax + 1};1m`); // click agent chip -> open
  await tick();
  assert.match(ui.lastFrame(), /agent: who answers/);
  ui.stdin.write(`\x1b[<0;${ax + 1};1M\x1b[<0;${ax + 1};1m`); // re-click same chip -> close
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /agent: who answers/);

  // Open model dropdown and type to filter
  const [, , [mx]] = chipColumns(labels, cols);
  ui.stdin.write(`\x1b[<0;${mx + 1};1M\x1b[<0;${mx + 1};1m`);
  await tick();
  for (const ch of 'haiku') ui.stdin.write(ch);
  await tick();
  assert.match(ui.lastFrame(), /Filter: haiku/);
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /model: haiku ▾/);
  ui.unmount();
  fs.rmSync(hydraHome, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('slash and backslash commands configure effort, model, agent, and help with Tab completion', async () => {
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 45));
  await tick();
  // Type /ef + Tab -> /effort , then high + Enter
  for (const ch of '/ef') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\t');
  await tick();
  for (const ch of 'high') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /effort: high ▾/);

  // Backslash command \agent agy also works
  for (const ch of '\\agent agy') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /agent: agy ▾/);
  ui.unmount();
});

test('chat scrolls via mouse wheel and PgUp/PgDn, formats Markdown, collapses tool bursts, and pulses spinner', async () => {
  const { parseEvent } = await import('../src/chat.js');
  const { formatMarkdown, collapseEntries, spinnerFrame, decodeKey } = await import('../src/format.js');

  // Antigravity tool_name, detail, and cache_read_tokens context
  const st = {};
  const agyTool = parseEvent('agy', {
    event: 'step_update',
    step_update: { step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } },
  }, st);
  assert.deepEqual(agyTool, [{ tool: 'Run', detail: 'npm test' }]);
  const agyUsage = parseEvent('agy', {
    event: 'step_update',
    step_update: { step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: 'ok', usage: { input_tokens: 2000, cache_read_tokens: 10000, output_tokens: 100 } },
  }, st);
  assert.equal(agyUsage.find((e) => e.context)?.context, 12100);

  // Collapses 10 consecutive Read/tool entries so transcripts do not spam `tool`
  const spam = Array.from({ length: 10 }, (_, i) => ({ kind: 'tool', tool: 'Read', detail: `src/f${i}.js` }));
  const collapsed = collapseEntries(spam);
  assert.equal(collapsed.length, 2);
  assert.match(collapsed[1].tool, /\+9 more/);

  // Markdown formatting renders code fences, headings, and bullets cleanly
  const md = formatMarkdown('## Heading\n- **bold** item\n```js\nconst x = 1;\n```', 50);
  assert.ok(md.some((l) => l.text.includes('• bold item')));
  assert.ok(md.some((l) => l.text.includes('│ const x = 1;')));

  // Provider-specific spinner frames
  assert.notEqual(spinnerFrame('claude', 0).glyph, spinnerFrame('agy', 0).glyph);
  assert.equal(decodeKey('[27u', {}).kind, 'escape');
  // Ink passes '' for Ctrl+Home and Ctrl+End; the raw bytes still decode.
  assert.equal(decodeKey('', { ctrl: true, raw: '\x1b[1;5H' }).kind, 'docHome');
  assert.equal(decodeKey('', { ctrl: true, raw: '\x1b[1;5F' }).kind, 'docEnd');
  const { normSelection } = await import('../src/ui.js');
  assert.deepEqual(normSelection({ x1: 9, y1: 4, x2: 2, y2: 1, area: 'chat', text: '' }), { x1: 2, y1: 1, x2: 9, y2: 4, area: 'chat', text: '' }, 'keeps area, so the highlight shows');
  assert.equal(decodeKey('[13;2u', {}).kind, 'newline');

  // Mouse wheel scrolling inside chat
  const { EventEmitter } = await import('node:events');
  let activeTurn = null;
  const run = () => {
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    activeTurn = turn;
    return turn;
  };
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 50));
  await tick();
  for (const ch of 'go') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /claude is working · \ds · Starting/);
  const manyLines = Array.from({ length: 45 }, (_, i) => `Line number ${i + 1}`).join('\n');
  activeTurn.emit('event', { text: manyLines });
  activeTurn.emit('event', { done: true });
  await tick();
  assert.match(ui.lastFrame(), /Line number 45/);
  ui.stdin.write('\x1b[<64;20;10M'); // mouse wheel up
  ui.stdin.write('\x1b[<64;20;10M');
  await tick();
  assert.match(ui.lastFrame(), /6 lines up/);
  ui.stdin.write('\x1b[<65;20;10M'); // mouse wheel down
  ui.stdin.write('\x1b[<65;20;10M');
  await tick();
  assert.doesNotMatch(ui.lastFrame(), /lines up/);
  ui.unmount();
});

test('chat text wraps by words; the prompt edits at the cursor and takes new lines', async () => {
  const { wrapText, editPrompt, isNewline } = await import('../src/ui.js');
  assert.deepEqual(wrapText('the claude agent', 10), ['the claude', 'agent']);
  assert.deepEqual(wrapText('abcdefghijkl', 5), ['abcde', 'fghij', 'kl'], 'a word longer than a line is cut');
  const k = (o = {}) => ({ return: false, ctrl: false, meta: false, ...o });
  let s = { text: 'helo', cur: 4 };
  s = editPrompt(s, '', k({ leftArrow: true }));
  s = editPrompt(s, 'l', k());
  assert.deepEqual(s, { text: 'hello', cur: 4 });
  s = editPrompt(s, '', k({ delete: true }));
  assert.deepEqual(s, { text: 'helo', cur: 3 });
  for (const nl of ['\r', '\n', '[27;2;13~', '[13;2u']) assert.ok(isNewline(nl, k()), JSON.stringify(nl));
  assert.ok(!isNewline('\r', k({ return: true })), 'plain Enter sends');
  assert.deepEqual(editPrompt({ text: 'ab', cur: 1 }, '\n', k()), { text: 'a\nb', cur: 2 });
});

test('the chat fits the screen, shows a spinner while working, and the wheel scrolls it', async () => {
  const { EventEmitter } = await import('node:events');
  let turn;
  const run = () => (turn = Object.assign(new EventEmitter(), { stop() {} }));
  const ui = render(React.createElement(Home, { cfg: loadConfig(mkTmp()), cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  {
    const tick = () => new Promise((r) => setTimeout(r, 60));
    await tick();
    for (const ch of 'hi') ui.stdin.write(ch);
    await tick();
    ui.stdin.write('\r');
    await tick();
    assert.match(ui.lastFrame(), /is working · \ds/);
    turn.emit('event', { text: Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n') });
    turn.emit('event', { done: true });
    await tick();
    const frame = ui.lastFrame();
    assert.ok(frame.split('\n').length < 30, `frame is ${frame.split('\n').length} rows`);
    assert.match(frame, /line 79/);
    assert.doesNotMatch(frame, /is working/);
    ui.stdin.write('\x1b[<64;10;10M'); // wheel up
    await tick();
    assert.doesNotMatch(ui.lastFrame(), /line 79/);
    assert.match(ui.lastFrame(), /3 lines up/);
  }
  ui.unmount();
});

test('a message sent mid-task reaches the agent after its current tool call; the spinner names the agent that runs', async () => {
  const { EventEmitter } = await import('node:events');
  const runs = [];
  const run = (target, opts) => {
    const turn = Object.assign(new EventEmitter(), { stop() { turn.stopped = true; setTimeout(() => turn.emit('exit', 1), 0); } });
    runs.push({ target, prompt: opts.prompt, turn });
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg: loadConfig(mkTmp()), cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  try {
    const tick = () => new Promise((r) => setTimeout(r, 60));
    const type = async (s) => { for (const ch of s) ui.stdin.write(ch); await tick(); ui.stdin.write('\r'); await tick(); };
    await tick();
    await type('one');
    await type('two');
    assert.equal(runs.length, 1, 'second message waits');
    assert.match(ui.lastFrame(), /adding after the current step: two/);
    runs[0].turn.emit('event', { tool: 'Bash', detail: 'npm test' });
    await tick();
    assert.equal(runs.length, 1, 'never cut a tool call short');
    runs[0].turn.emit('event', { toolDone: true });
    await tick();
    assert.ok(runs[0].turn.stopped, 'stops once the tool call is done');
    await tick();
    assert.equal(runs.length, 2);
    assert.match(runs[1].prompt, /two[\s\S]*paused after your last tool call/);
    runs[1].turn.emit('event', { done: true });
    await tick();
    // Pick codex in the agent picker: Tab, Enter opens the menu, Down to codex, Enter.
    for (const k of ['\t', '\r', '\x1b[B', '\r']) { ui.stdin.write(k); await tick(); }
    await type('three');
    assert.equal(runs[2].target.agent, 'codex');
    assert.match(ui.lastFrame(), /codex is working/);
  } finally {
    ui.unmount();
  }
});

test('text before a tool call is a dim step; the text after the last tool is the answer', async () => {
  const { chatLines } = await import('../src/ui.js');
  const lines = chatLines([
    { kind: 'user', text: 'fix it' },
    { kind: 'text', text: 'Checking the tests' },
    { kind: 'tool', tool: 'Bash', detail: 'npm test' },
    { kind: 'text', text: 'Fixed.' },
  ], 80);
  const step = lines.find((l) => l.text.includes('Checking'));
  const answer = lines.find((l) => l.text.includes('Fixed.'));
  assert.ok(step.dim && step.text.startsWith('  '), 'step is dim and indented');
  assert.ok(!answer.dim && answer.text === 'Fixed.', 'answer is plain');
});

test('markdown tables are drawn with box lines and fit the width', async () => {
  const { markdownLines } = await import('../src/ui.js');
  const lines = markdownLines('| a | b |\n|---|---|\n| one | a long cell that has to wrap to fit |', 30);
  assert.ok(lines.every((l) => l.text.length <= 30), lines.map((l) => l.text).join('\n'));
  assert.match(lines[0].text, /^┌─+┬─+┐$/);
  assert.ok(lines[1].bold && /│ a +│ b +│/.test(lines[1].text), 'header row');
  assert.ok(!lines.some((l) => l.text.includes('---')), 'the separator row is not shown as text');
  assert.deepEqual(markdownLines('- **x**', 20).map((l) => l.text), ['• x']);
});

test('copy skips code borders and rejoins wrapped lines; LaTeX renders as Unicode', async () => {
  const { selectionText, chatLines } = await import('../src/ui.js');
  const { latexToText, matchSlashSuggestions, parseSlashCommand } = await import('../src/format.js');
  const path = 'C:/Users/me/scratch/paper/Unexpected_Call.docx';
  const lines = chatLines([{ kind: 'text', text: 'Run this:\n```powershell\nInvoke-Item "' + path + '"\n```\nlong prose line that wraps' }], 24);
  const rows = new Map(lines.map((l, i) => [i + 1, { ...l, x: 1 }]));
  const all = selectionText(rows, { x1: 1, y1: 1, x2: 99, y2: lines.length });
  assert.equal(all, `Run this:\nInvoke-Item "${path}"\nlong prose line that wraps`);
  assert.equal(latexToText(String.raw`\hat{\beta} = (X^\top X)^{-1}X^\top y`), 'β̂ = (Xᵀ X)⁻¹Xᵀ y');
  assert.equal(latexToText(String.raw`\frac{a+b}{2} \le \sum_{i=1}^{n} \alpha_i`), '(a+b)/2 ≤ ∑ᵢ₌₁ⁿ αᵢ');
  assert.equal(matchSlashSuggestions('/us')[0].cmd, '/usage');
  assert.equal(parseSlashCommand('/limits').cmd, '/usage');
});

test('an agent you picked by hand that runs out hands the message to another agent', async () => {
  const { EventEmitter } = await import('node:events');
  const cfg = loadConfig(mkTmp());
  cfg.routes = [];
  const calls = [];
  const run = (target, opts) => {
    calls.push({ agent: target.agent, prompt: opts.prompt });
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => {
      turn.emit('event', calls.length === 1 ? { error: 'quota exhausted' } : { text: 'took over' });
      turn.emit('event', { done: true });
    }, 5);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: process.cwd(), sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 80));
  await tick();
  for (const ch of '/agent agy') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  await tick();
  for (const ch of 'do it') ui.stdin.write(ch);
  await tick();
  ui.stdin.write('\r');
  for (let i = 0; i < 20 && calls.length < 2; i++) await tick();
  await tick();
  assert.equal(calls[0].agent, 'agy');
  assert.notEqual(calls[1].agent, 'agy');
  assert.match(calls[1].prompt, /do it$/);
  assert.match(ui.lastFrame(), /took over/);
  ui.unmount();
});

test('tool lines use the provider colours, falling back to the turn agent', async () => {
  const { chatLines } = await import('../src/ui.js');
  const { TOOL_COLOR } = await import('../src/format.js');
  const lines = chatLines([
    { kind: 'turn', agent: 'codex', text: 'codex' },
    { kind: 'tool', tool: 'shell', detail: 'npm test' },
    { kind: 'tool', tool: 'Bash', detail: 'ls', agent: 'claude' },
  ], 80);
  const tools = lines.filter((l) => l.text.includes('⏺'));
  assert.deepEqual(tools.map((l) => l.runs[0].color), [TOOL_COLOR.codex[0], TOOL_COLOR.claude[0]]);
  assert.equal(tools[0].runs[1].color, TOOL_COLOR.codex[1]);
  assert.equal(tools[0].runs.map((r) => r.text).join(''), tools[0].text);
});

test('agy usage comes from the latest quota hit in its logs', () => {
  const dir = mkTmp();
  fs.mkdirSync(path.join(dir, 'log'));
  fs.writeFileSync(path.join(dir, 'log', 'cli-1.log'), 'I1201 10:00:00.1 x ok\nE1201 16:41:23.070688 491 x.go:1] Individual quota reached. Please upgrade. Resets in 3h13m21s.\n');
  fs.writeFileSync(path.join(dir, 'cli.log'), 'E1201 09:00:00.1 1 x] Individual quota reached. Resets in 1h.\n');
  const u = agyUsageFrom(dir, new Date(2026, 11, 1, 17, 0, 0));
  assert.equal(u.windows[0].usedPct, 100);
  assert.equal(u.windows[0].resetsAt, new Date(2026, 11, 1, 19, 54, 44).getTime() / 1000);
  assert.equal(agyUsageFrom(dir, new Date(2026, 11, 1, 20, 0, 0)), null, 'reset has passed');
});

test('progress: plans from Claude and Codex, and a one-line turn summary', async () => {
  const { parseEvent } = await import('../src/chat.js');
  const { turnSummary } = await import('../src/ui.js');
  const cl = parseEvent('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [
    { content: 'Read code', status: 'completed' }, { content: 'Fix bug', activeForm: 'Fixing bug', status: 'in_progress' }, { content: 'Test', status: 'pending' },
  ] } }] } });
  assert.deepEqual(cl.find((e) => e.todos).todos.map((t) => `${t.status}:${t.text}`), ['done:Read code', 'active:Fixing bug', 'todo:Test']);
  const cx = parseEvent('codex', { type: 'item.updated', item: { type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }, { text: 'c', completed: false }] } });
  assert.deepEqual(cx[0].todos.map((t) => t.status), ['done', 'active', 'todo']);
  const s = turnSummary([
    { kind: 'user', text: 'go' },
    { kind: 'tool', tool: 'Bash', detail: 'npm test' },
    { kind: 'tool', tool: 'Edit', detail: 'src/a.js' },
    { kind: 'tool', tool: 'edit', detail: 'src/b.js, src/a.js' },
  ], { secs: 75, todos: [{ status: 'done' }, { status: 'todo' }] });
  assert.equal(s, 'done in 1m 15s · 3 tool calls · edited 2 files: a.js, b.js · plan 1/2');
});

test('usage forecast: when a window fills at its average rate, and auto skips an account about to fill', async () => {
  const { forecast } = await import('../src/usage.js');
  const now = 1_000_000;
  // 5h window opened 3h ago, at 60%: the other 40% takes 2h, which is when it resets anyway.
  assert.equal(forecast({ windows: [{ label: '5h', usedPct: 60, resetsAt: now + 7200 }] }, now), null);
  // 75% after 3h: 25% more takes 1h, before the reset in 2h.
  const f = forecast({ windows: [{ label: '5h', usedPct: 75, resetsAt: now + 7200 }] }, now);
  assert.equal(Math.round(f.fullAt - now), 3600);
  assert.equal(forecast({ windows: [{ label: '5h', usedPct: 50, resetsAt: now + 7200 }] }, now), null, 'slow burn');
  const soon = Date.now() / 1000;
  const usage = { default: { windows: [{ label: '5h', usedPct: 80, resetsAt: soon + 3600 }] }, work: { windows: [{ label: '5h', usedPct: 85, resetsAt: soon + 600 }] } };
  const cfg = { profiles: { claude: { work: '/x' } } };
  // default: 80% after 4h, fills in 1h, exactly at reset: fine. work: 85% but resets in 10 min, never fills.
  assert.equal(pickAccount('claude', { cfg, usageOf: (a) => usage[a] }), 'default');
  usage.default.windows[0] = { label: '5h', usedPct: 88, resetsAt: soon + 9000 }; // fills in ~20 min
  assert.equal(pickAccount('claude', { cfg, usageOf: (a) => usage[a] }), 'work');
});

test('a prompt starting with / is a command: arrows choose, Enter runs, bare / reruns the last one', async () => {
  const { matchSlashSuggestions } = await import('../src/format.js');
  assert.equal(matchSlashSuggestions('/', ['/usage', '/diff'])[0].cmd, '/usage');
  assert.equal(matchSlashSuggestions('/', ['/usage', '/diff'])[1].cmd, '/diff');
  assert.equal(matchSlashSuggestions('/lim')[0].cmd, '/usage');
  assert.equal(matchSlashSuggestions('/n', ['/note'])[0].cmd, '/note');
  assert.equal(matchSlashSuggestions('/', []).length, 21);

  const hydraHome = mkTmp();
  const cfg = loadConfig(hydraHome);
  fs.rmSync(path.join(process.env.HYDRA_HOME, 'recent-commands.json'), { force: true }); // other tests run commands too
  const sent = [];
  const run = (target, opts) => (sent.push(opts.prompt), null);
  const ui = render(React.createElement(Home, { cfg, cwd: hydraHome, sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 60));
  const type = async (s) => { for (const ch of s) { ui.stdin.write(ch); await tick(); } };
  await tick();
  await type('/');
  assert.match(ui.lastFrame(), /› \/effort/);
  ui.stdin.write('\x1b[B');
  await tick();
  assert.match(ui.lastFrame(), /› \/model/);
  ui.stdin.write('\x1b[A');
  await tick();
  ui.stdin.write('\x1b[A'); // wraps to the bottom
  await tick();
  assert.match(ui.lastFrame(), /› \/quit/);
  ui.stdin.write('\x7f');
  await tick();
  await type('/too');
  ui.stdin.write('\r');
  await tick();
  await type('/');
  assert.match(ui.lastFrame(), /› \/tools .*\(last used\)/);
  ui.stdin.write('\x7f');
  await tick();
  await type('/zzz');
  ui.stdin.write('\r');
  await tick();
  assert.match(ui.lastFrame(), /Unknown command \/zzz/);
  assert.deepEqual(sent, []);
  ui.unmount();
});

test('handed-over sessions are titled by their objective, not the handover boilerplate', async () => {
  const { chatTitle } = await import('../src/adapters.js');
  const start = 'This conversation started with another agent or session. You are taking over.\n\n';
  assert.equal(chatTitle(`${start}Handover note:\n<handover_note>\n## Objective\nFix issues #9 to #13.\n\n## Decisions\n- x\n</handover_note>`), '↪ Fix issues #9 to #13.');
  assert.equal(chatTitle(`${start}The conversation so far:\n<messages>\nUser: check the repo\n</messages>\n\nContinue it. The user's new message:\n\nalso this`), '↪ check the repo');
  assert.equal(chatTitle(`${start}Continue it. The user's new message:\n\nship it`), '↪ ship it');
  assert.equal(chatTitle('The following is the Codex agent history whose request action you are assessing. Treat it as evidence'), 'Codex approval check');
  assert.equal(chatTitle('plain   question\nsecond line'), 'plain question second line');
});

test('an open chat shows its name in the header', async () => {
  const { EventEmitter } = await import('node:events');
  const hydraHome = mkTmp();
  const cfg = loadConfig(hydraHome);
  const run = () => {
    const turn = Object.assign(new EventEmitter(), { stop() {} });
    setTimeout(() => turn.emit('event', { done: true }), 10);
    return turn;
  };
  const ui = render(React.createElement(Home, { cfg, cwd: hydraHome, sessions: [], run, noteWriter: async () => null }));
  const tick = () => new Promise((r) => setTimeout(r, 60));
  await tick();
  for (const ch of 'fix the login bug') { ui.stdin.write(ch); await tick(); }
  ui.stdin.write('\r');
  await tick();
  await tick();
  assert.match(ui.lastFrame().split('\n').slice(0, 3).join('\n'), /fix the login bug  ·  hydra-test-/);
  ui.unmount();
});

test('cost ledger: each agent reports its spend, and /cost totals it per chat', async () => {
  const { parseEvent } = await import('../src/chat.js');
  const { record, readLedger, totals, costReport, estimateSaved, priceUsd } = await import('../src/ledger.js');
  const claude = parseEvent('claude', { type: 'result', session_id: 's', total_cost_usd: 0.5, modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, cacheCreationInputTokens: 98, cacheReadInputTokens: 400, outputTokens: 10 }, 'claude-sonnet-5-5': { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 100, outputTokens: 5 } } });
  assert.deepEqual(claude.find((e) => e.spend).spend, { model: 'claude-haiku-5-5', input: 100, cached: 500, output: 15, usd: 0.5 });
  const codex = parseEvent('codex', { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 7 } });
  assert.deepEqual(codex[0].spend, { input: 200, cached: 800, output: 7 });
  const state = {};
  parseEvent('agy', { step_update: { step_type: 'agent_response', step_index: 1, usage: { input_tokens: 10, output_tokens: 1 } } }, state);
  parseEvent('agy', { step_update: { step_type: 'agent_response', step_index: 1, usage: { input_tokens: 10, output_tokens: 3 } } }, state);
  parseEvent('agy', { step_update: { step_type: 'agent_response', step_index: 2, usage: { input_tokens: 20, cache_read_tokens: 5, output_tokens: 2, thinking_tokens: 4 } } }, state);
  const agy = parseEvent('agy', { event: 'result', result: { status: 'SUCCESS', conversation_id: 'c' } }, state);
  assert.deepEqual(agy.find((e) => e.spend).spend, { input: 30, cached: 5, output: 9 });

  const home = mkTmp();
  assert.equal(priceUsd('gpt-x', { input: 1e6 }, home), null);
  fs.writeFileSync(path.join(home, 'prices.json'), JSON.stringify({ 'gpt-x': { input: 2, cached: 0.5, output: 8 } }));
  assert.equal(priceUsd('gpt-x', { input: 1e6, cached: 2e6, output: 1e6 }, home), 11);
  // 3 calls of 10k context each, with 20k carried away by an earlier fresh start: 60k tokens not re-read, twice the turn's cost.
  assert.deepEqual(estimateSaved({ usd: 0.3, input: 6000, cached: 24000, calls: 3, carried: 20000 }), { tokens: 60000, usd: 0.6 });
  record({ chat: 'a', agent: 'claude', input: 100, cached: 500, output: 15, usd: 0.5, savedTokens: 10, savedUsd: 0.1 }, home);
  record({ chat: 'b', agent: 'codex', input: 200, cached: 800, output: 7, usd: null }, home);
  const rows = readLedger(home);
  assert.equal(totals(rows, (r) => r.chat === 'a').usd, 0.5);
  assert.equal(totals(rows).unpriced, 1);
  const report = costReport('a', { rows });
  assert.match(report, /This chat\*\*: \$0\.500 · 1 turns/);
  assert.match(report, /Hydra saved about 10 tokens/);
  assert.match(report, /codex\*\*: no price/);
});
