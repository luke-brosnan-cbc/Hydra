import { execFile } from 'node:child_process';
import { listSessions } from './adapters.js';
import { writeHandoff } from './handoff.js';

export function notifyWindows(title, message) {
  if (process.platform !== 'win32') return;
  const safeTitle = title.replace(/'/g, "''");
  const safeMsg = message.replace(/'/g, "''");
  const script = `
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
    $tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $tpl.GetElementsByTagName('text')[0].AppendChild($tpl.CreateTextNode('${safeTitle}')) > $null
    $tpl.GetElementsByTagName('text')[1].AppendChild($tpl.CreateTextNode('${safeMsg}')) > $null
    $toast = [Windows.UI.Notifications.ToastNotification]::new($tpl)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Hydra').Show($toast)
  `;
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], () => {});
}

export async function watchSessions({ threshold = 70, intervalMs = 5000, once = false, cwd = process.cwd() } = {}) {
  const triggered = new Set();

  const check = () => {
    const latest = listSessions({ limit: 5 });
    const now = new Date().toLocaleTimeString();
    for (const s of latest) {
      const marker = s.pct >= threshold ? '!' : ' ';
      console.log(`[${now}] ${marker} ${s.provider.padEnd(6)} ${s.id.slice(0, 12)}  ${String(s.pct).padStart(5)}%  ${s.title}`);
      if (s.pct >= threshold && !triggered.has(s.id)) {
        triggered.add(s.id);
        const out = writeHandoff(s, {
          repoDir: s.cwd || cwd,
          note: `Auto-triggered at ${s.pct}% context.`,
          keepIfNewerThan: Date.parse(s.messages[0]?.timestamp) || undefined,
        });
        if (!out) {
          console.log('  -> HANDOFF.md already written during this session; left it alone.');
          continue;
        }
        console.log(`  -> Wrote ${out}`);
        notifyWindows('Hydra context handoff', `${s.provider} reached ${s.pct}%. Saved ${out}`);
      }
    }
  };

  check();
  if (once) return;

  console.log(`Watching sessions every ${intervalMs / 1000}s (threshold: ${threshold}%). Press Ctrl+C to stop.`);
  await new Promise(() => {
    setInterval(check, intervalMs);
  });
}
