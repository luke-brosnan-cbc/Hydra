import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import pty from 'node-pty';

// Runs an agent inside a pseudo-terminal that Hydra owns. The agent gets every row but the last.
// Hydra keeps its bar on the last row and listens for Ctrl+] to open the switch menu.
// shortcut: the bar is drawn into the real terminal after a short quiet period, outside a scroll region.
// An agent that draws on the whole screen can cover it for a moment; it comes back on the next redraw.

const HOTKEY = '\x1d'; // Ctrl+]
const ESC = '\x1b';

export const quoteArgs = (args) => args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));

// Ctrl+] menu: key -> what to ask of the agent. The agent writes HANDOFF.md (hydra-switch skill) and runs the switch.
export const MENU = [
  ['c', 'claude', 'switch to Claude', 'hydra switch claude'],
  ['x', 'codex', 'switch to Codex', 'hydra switch codex'],
  ['a', 'agy', 'switch to Antigravity', 'hydra switch agy'],
  ['n', 'next', 'next account', 'hydra switch next'],
  ['f', 'fresh', 'fresh session', 'hydra switch fresh'],
];
export const askToSwitch = (command) => `Write HANDOFF.md for the current task, then run \`${command}\` (hydra-switch skill).`;

/**
 * @param {object} o
 * @param {string} o.cmd @param {string[]} o.args @param {object} o.env @param {string} o.cwd
 * @param {(cols: number, menu: boolean) => string} o.bar  the bar text (may contain colour codes), one line
 * @returns EventEmitter with pid, kill() and an 'exit' event, like a child process
 */
export function hostAgent({ cmd, args, env, cwd, bar, stdin = process.stdin, stdout = process.stdout }) {
  const size = () => ({ cols: stdout.columns || 100, rows: Math.max(5, (stdout.rows || 30) - 1) });
  const { cols, rows } = size();
  // Full path to cmd.exe: node-pty's own PATH search can fail ("File not found: "), for example in an admin PowerShell.
  const [file, argv] = process.platform === 'win32' ? [process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),['/d', '/s', '/c', [cmd, ...quoteArgs(args)].join(' ')]] : [cmd, args];
  const term = pty.spawn(file, argv, { name: 'xterm-256color', cols, rows, cwd, env });

  const child = new EventEmitter();
  child.pid = term.pid;
  let menu = false;
  let exited = false;
  let quiet;

  const drawBar = () => {
    if (exited) return;
    const { cols: c, rows: r } = size();
    // Save cursor, keep the agent inside rows 1..r, draw on row r+1, restore cursor.
    stdout.write(`${ESC}7${ESC}[1;${r}r${ESC}[${r + 1};1H${ESC}[2K${bar(c, menu)}${ESC}[0m${ESC}8`);
  };
  const soon = () => {
    clearTimeout(quiet);
    quiet = setTimeout(drawBar, 60); // only between bursts, so the bar never lands inside an escape sequence
  };
  const tick = setInterval(soon, 2000); // keeps usage numbers fresh

  term.onData((d) => {
    stdout.write(d);
    soon();
  });

  const onInput = (d) => {
    const s = d.toString('utf8');
    if (menu) {
      menu = false;
      const item = MENU.find(([key]) => key === s.toLowerCase());
      if (item) {
        // Type the request into the agent, then press Enter separately so it is not taken as part of a paste.
        term.write(askToSwitch(item[3]));
        setTimeout(() => term.write('\r'), 150);
      } else if (s.toLowerCase() === 'h') {
        child.emit('home');
        child.kill();
      }
      drawBar();
      return;
    }
    if (s === HOTKEY) {
      menu = true;
      drawBar();
      return;
    }
    term.write(s);
  };
  const onResize = () => {
    const { cols: c, rows: r } = size();
    term.resize(c, r);
    drawBar();
  };

  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', onInput);
  stdout.on('resize', onResize);
  stdout.write(`${ESC}[2J${ESC}[H`);
  drawBar();

  const cleanup = () => {
    if (exited) return;
    exited = true;
    clearTimeout(quiet);
    clearInterval(tick);
    stdin.off('data', onInput);
    stdout.off('resize', onResize);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
    // Release the scroll region and clear the bar.
    stdout.write(`${ESC}[r${ESC}[${(stdout.rows || 30)};1H${ESC}[2K`);
  };
  term.onExit(({ exitCode }) => {
    cleanup();
    // node-pty on Windows keeps its pipes open after the agent exits, which would stop Hydra from exiting.
    try {
      term.kill();
    } catch {
      // already closed
    }
    child.emit('exit', exitCode);
  });
  child.kill = () => {
    // On Windows, end the whole tree: the agent runs under cmd.exe inside the pseudo-terminal.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(term.pid), '/T', '/F'], { stdio: 'ignore' });
    try {
      term.kill();
    } catch {
      // already gone
    }
  };
  return child;
}
