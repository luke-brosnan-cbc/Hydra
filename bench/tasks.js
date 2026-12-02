// A 12-step coding session on a scratch copy of Hydra itself. Later steps lean on earlier ones without naming them,
// so a session that forgot what it did fails them. Each `check` is ES module code run in the copy; it throws on failure.
export const STEPS = [
  {
    prompt: 'In src/format.js, add and export a function formatDuration(secs). Under 60 seconds it returns like "45s". Under an hour it returns like "3m 05s". Otherwise like "1h 02m". Add a test for it in test/unified.test.js.',
    check: `const { formatDuration: f } = await import('./src/format.js'); a(f(45), '45s'); a(f(185), '3m 05s'); a(f(3725), '1h 02m');`,
  },
  {
    prompt: 'In src/profiles.js, add and export parseBool(v). It returns true for "on", "true", "1" or "yes" and false for "off", "false", "0" or "no", in any letter case. Anything else returns undefined.',
    check: `const { parseBool: p } = await import('./src/profiles.js'); a(p('YES'), true); a(p('Off'), false); a(p('maybe'), undefined); a(p('1'), true);`,
  },
  {
    prompt: 'Codex sometimes fails with "Credit balance is too low". Make Hydra treat that as an out-of-usage error, so it fails over to another account. Add a test.',
    check: `const { isLimitError: l } = await import('./src/chat.js'); a(l('Error: Credit balance is too low'), true); a(l('syntax error'), false);`,
  },
  {
    prompt: 'Add a /version slash command to the command list, described as "Show the Hydra version". When run in the UI it should add a notice with the version from package.json.',
    check: `const { matchSlashSuggestions: m } = await import('./src/format.js'); a(m('/vers')[0].cmd, '/version');`,
  },
  {
    prompt: 'In src/usage.js, add and export worstWindow(usage). It returns the window with the highest usedPct from usage.windows, or null when there are none.',
    check: `const { worstWindow: w } = await import('./src/usage.js'); a(w({ windows: [{ label: '5h', usedPct: 10 }, { label: '7d', usedPct: 60 }] }).label, '7d'); a(w({ windows: [] }), null); a(w(null), null);`,
  },
  {
    prompt: 'Chat ids start with a local timestamp, yyyymmddHHMMSS. In src/chats.js, add and export chatAge(id, now = Date.now()) that returns the age of the chat in whole minutes.',
    check: `const { chatAge: g } = await import('./src/chats.js'); a(g('20261202090000-ab12', new Date(2026, 11, 2, 10, 30, 59).getTime()), 90);`,
  },
  {
    prompt: 'For Codex models whose name contains "sol", the context window is 400,000 tokens, not 272,000. Fix the fallback window.',
    check: `const { contextWindow: c } = await import('./src/chat.js'); a(c({ agent: 'codex', model: 'gpt-6.2-sol' }, 1), 400000); a(c({ agent: 'codex', model: 'gpt-6-luna' }, 1), 272000);`,
  },
  {
    prompt: 'In src/route.js, add and export routeNames(cfg) that returns the route names, highest priority first.',
    check: `const { routeNames: r } = await import('./src/route.js'); a(JSON.stringify(r({ routes: [{ name: 'x', priority: 1 }, { name: 'y', priority: 3 }, { name: 'z', priority: 2 }] })), '["y","z","x"]');`,
  },
  {
    prompt: 'Change the duration formatter you wrote at the start so that 0 seconds returns "now".',
    check: `const { formatDuration: f } = await import('./src/format.js'); a(f(0), 'now'); a(f(45), '45s'); a(f(3725), '1h 02m');`,
  },
  {
    prompt: 'I was wrong about the Codex window you changed earlier. Make it 300,000 for those models, not 400,000.',
    check: `const { contextWindow: c } = await import('./src/chat.js'); a(c({ agent: 'codex', model: 'gpt-6.2-sol' }, 1), 300000); a(c({ agent: 'codex', model: 'gpt-6-luna' }, 1), 272000);`,
  },
  {
    prompt: 'The yes/no parser you added should also accept "y" and "n".',
    check: `const { parseBool: p } = await import('./src/profiles.js'); a(p('Y'), true); a(p('n'), false); a(p('yes'), true); a(p('maybe'), undefined);`,
  },
  {
    prompt: 'Run the whole test suite and fix anything that fails.',
    check: `const r = (await import('node:child_process')).spawnSync('npm', ['test'], { shell: true, encoding: 'utf8' }); a(r.status, 0);`,
  },
];

// Asked last, with no tools, to see what the session still remembers. One point per answer.
export const QUIZ = {
  prompt: 'Answer from memory only. Do not use any tools or read any files. Number your answers.\n1. Which file did you put chatAge in?\n2. What exact error text did I ask you to treat as out of usage?\n3. What does the duration formatter return for 3725 seconds?\n4. Which words did the yes/no parser accept as true at the end?\n5. What Codex window did we end with for "sol" models?\n6. What does worstWindow return when there are no windows?',
  answers: [/chats\.js/i, /credit balance is too low/i, /1h 02m/, /\by\b|"y"/i, /300[,_ ]?000|300k/i, /null/i],
};
