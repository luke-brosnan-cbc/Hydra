import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseClaudeSession, parseCodexSession, parseAgySession, searchSessions } from '../src/adapters.js';
import { formatHandoff } from '../src/handoff.js';
import { addProfile, setProjectProfile, resolveProfileEnv } from '../src/profiles.js';
import { syncSkills } from '../src/skills.js';

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-test-'));
}

test('parses Claude, Codex, and Antigravity transcripts', () => {
  const dir = mkTmp();

  const claudeFile = path.join(dir, 'c1.jsonl');
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: 'user', sessionId: 'c1', cwd: dir, timestamp: '2026-11-26T10:00:00Z', message: { role: 'user', content: 'Fix auth bug' } }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'c1',
        timestamp: '2026-11-26T10:01:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Updated login handler.' }], usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 500 } },
      }),
    ].join('\n'),
  );
  const c = parseClaudeSession(claudeFile);
  assert.equal(c.provider, 'claude');
  assert.equal(c.tokens, 10500);
  assert.equal(c.messages.length, 2);

  const codexFile = path.join(dir, 'x1.jsonl');
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-26T10:00:00Z', payload: { id: 'x1', cwd: dir } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-26T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run pytest' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-11-26T10:00:02Z', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 40000 }, model_context_window: 200000 } } }),
    ].join('\n'),
  );
  const x = parseCodexSession(codexFile);
  assert.equal(x.provider, 'codex');
  assert.equal(x.pct, 20);
  assert.equal(x.messages[0].text, 'Run pytest');

  const agyDir = path.join(dir, 'brain', 'a1', '.system_generated', 'logs');
  fs.mkdirSync(agyDir, { recursive: true });
  const agyFile = path.join(agyDir, 'transcript.jsonl');
  fs.writeFileSync(
    agyFile,
    [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Build Hydra CLI', created_at: '2026-11-26T10:00:00Z' }),
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Scaffolding now.', input_tokens: 50000, output_tokens: 500, created_at: '2026-11-26T10:00:05Z' }),
    ].join('\n'),
  );
  const a = parseAgySession(agyFile);
  assert.equal(a.provider, 'agy');
  assert.equal(a.id, 'a1');
  assert.equal(a.tokens, 50500);

  const md = formatHandoff(c, { repoDir: dir, note: 'Switch to Codex' });
  assert.match(md, /# HANDOFF/);
  assert.match(md, /Fix auth bug/);
  assert.match(md, /Switch to Codex/);

  const hits = searchSessions('pytest', {
    roots: { claude: dir, codex: dir, agy: path.join(dir, 'brain') },
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].provider, 'codex');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('manages isolated profiles and per-project bindings', () => {
  const hydraHome = mkTmp();
  const repoDir = path.join(hydraHome, 'work-repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const workDir = addProfile('claude', 'work', { hydraHome });
  assert.ok(fs.existsSync(workDir));

  setProjectProfile('claude', 'work', repoDir, { hydraHome });
  const resolved = resolveProfileEnv('claude', null, repoDir, { hydraHome });
  assert.equal(resolved.profileName, 'work');
  assert.equal(resolved.env.CLAUDE_CONFIG_DIR, workDir);

  fs.rmSync(hydraHome, { recursive: true, force: true });
});

test('syncs skills into target directories as links', () => {
  const dir = mkTmp();
  const src = path.join(dir, 'src-skills');
  const tgt = path.join(dir, 'claude-skills');
  fs.mkdirSync(path.join(src, 'ponytail'), { recursive: true });
  fs.writeFileSync(path.join(src, 'ponytail', 'SKILL.md'), '# ponytail\n');

  const res = syncSkills({ source: src, targets: [tgt], installHandoff: true });
  assert.ok(res.some((r) => r.status === 'created'));
  assert.ok(fs.existsSync(path.join(tgt, 'ponytail', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(tgt, 'handoff', 'SKILL.md')));

  fs.rmSync(dir, { recursive: true, force: true });
});
