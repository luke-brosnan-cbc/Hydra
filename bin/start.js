import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectRelease } from '../src/update.js';

export async function start(args = process.argv.slice(2)) {
  const [command] = args;
  const home = !command && process.stdin.isTTY && process.stdout.isTTY;
  const launch = ['claude', 'codex', 'agy'].includes(command) ||
    (command === 'handoff' && args.includes('--launch'));
  const check = home || launch || command === '--update';
  const release = await selectRelease({
    bundled: fileURLToPath(new URL('../', import.meta.url)),
    cache: path.join(process.env.HYDRA_HOME || path.join(os.homedir(), '.hydra'), 'releases'),
    enabled: process.env.HYDRA_UPDATE !== 'off',
    check,
    onDownload: (version) => console.error(`Hydra is installing v${version}…`),
  });

  if (command === '--update' || launch) console.error(release.message);
  if (command === '--update') {
    if (release.failed) process.exitCode = 1;
    return;
  }

  // An editor opened before Antigravity was installed can still have the old Windows PATH.
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const agyBin = path.join(process.env.LOCALAPPDATA, 'agy', 'bin');
    const inherited = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (existsSync(path.join(agyBin, 'agy.exe')) &&
        !inherited.some((dir) => path.normalize(dir).toLowerCase() === agyBin.toLowerCase())) {
      process.env.PATH = [...inherited, agyBin].join(path.delimiter);
    }
  }

  const { main } = await import(pathToFileURL(path.join(release.root, 'bin', 'cli.js')).href);
  await main(args, { updateNotice: home ? release.message : '' });
}
