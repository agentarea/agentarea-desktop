/**
 * System notifications for what needs the user while the app is in the
 * background: an approval (local or cloud), a finished or a failed turn.
 */
import { useAppStore } from '../store';

type State = ReturnType<typeof useAppStore.getState>;

async function notify(title: string, body: string) {
  try {
    const n = await import('@tauri-apps/plugin-notification');
    if (!(await n.isPermissionGranted()) && (await n.requestPermission()) !== 'granted') return;
    n.sendNotification({ title, body: body.replace(/\s+/g, ' ').trim().slice(0, 160) });
  } catch (e) {
    console.warn('notification failed:', e); // also: not running inside Tauri
  }
}

function changes(now: State, before: State): [title: string, body: string][] {
  const out: [string, string][] = [];
  const title = (id: string) => now.sessions.find((s) => s.id === id)?.title ?? 'Thread';

  if (now.approvals !== before.approvals)
    for (const [id, list] of Object.entries(now.approvals)) {
      const old = new Set((before.approvals[id] ?? []).map((a) => a.id));
      for (const a of list) if (!old.has(a.id)) out.push([`Approval needed: ${title(id)}`, a.detail]);
    }

  if (now.running !== before.running)
    for (const id of Object.keys(before.running)) {
      if (!before.running[id] || now.running[id]) continue;
      const last = now.sessions.find((s) => s.id === id)?.messages.slice(-1)[0];
      if (last?.role === 'error') out.push([`Failed: ${title(id)}`, last.text]);
      // With more queued the thread goes straight on; only its last reply counts.
      else if (last?.role === 'assistant' && !now.queued[id]?.length) out.push([title(id), last.text]);
    }

  // The first load for a workspace is what was already there, not news.
  if (now.cloudInbox !== before.cloudInbox && now.cloudInboxOf !== null && now.cloudInboxOf === before.cloudInboxOf) {
    const old = new Set(before.cloudInbox.map((i) => i.escalationId));
    for (const i of now.cloudInbox)
      if (i.escalationId && !old.has(i.escalationId)) out.push([`Approval needed: ${i.agentName ?? 'Agent'}`, i.description]);
  }
  return out;
}

/** Start watching the store; returns the function that stops it. */
export function watchForNotifications(): () => void {
  return useAppStore.subscribe((now, before) => {
    if (document.hasFocus()) return;
    for (const [title, body] of changes(now, before)) void notify(title, body);
  });
}
