/**
 * System notifications for what needs the user or is new while they look
 * elsewhere, and what a click or an answer in one does.
 *
 * On macOS they go through src-tauri/src/notifications.rs; elsewhere through
 * the notification plugin, which only shows them.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';
import { agentLabel, RUNNER_LABEL } from '@/assets/icons';
import type { Session } from '../data';
import { useAppStore } from '../store';
import { accountKey, onAccountChange, sameAccount } from './account';
import { openQuestion, placeOf, type CloudInboxItem } from './api';
import { isForm } from './cloud';
import { describe, feedRows, useEvents } from './events';
import { keepEvent, knownEvent } from './eventStream';
import { eventsView, goTo, navigate, stayAt, useHistory } from './history';
import { isQuestion, selectionKey, type InboxSelection } from './inbox';
import { giveBack, putBy, takeUp } from './kept';
import { BURST, holdsUp, newest, plain, present, summary, type Notice, type NoticeKind, type Shown, type Target } from './notices';
import { taskTitle, threadTitle } from './names';
import { threadIds, usePanes } from './panes';
import { causeOf, isFailed } from './failed';
import { isFresh, isStopped, stoppedKey, type StoppedGroup } from './stopped';

type State = ReturnType<typeof useAppStore.getState>;

/* ── Permission ──────────────────────────────────────────────────── */

const LATER_KEY = 'aa.notifyLater';
type Permission = 'unknown' | 'unasked' | 'denied' | 'granted';

export const useNotify = create<{
  permission: Permission;
  /** our own words before the system's question; `off`: where to turn them on */
  card: 'ask' | 'off' | null;
}>(() => ({ permission: 'unknown', card: null }));

/** Whether notifications.rs shows them; the plugin does otherwise. */
let native = false;
/** The system won’t even ask (a build it can’t tell the signer of): the plugin then. */
let hopeless = false;

export async function readPermission(): Promise<Permission> {
  let permission: Permission;
  const state = await invoke<string>('notify_state').catch(() => 'unavailable');
  native = state !== 'unavailable' && !hopeless;
  if (native) permission = state as Permission;
  else {
    try {
      permission = (await (await import('@tauri-apps/plugin-notification')).isPermissionGranted()) ? 'granted' : 'unasked';
    } catch {
      permission = 'unknown'; // not running inside Tauri
    }
  }
  // Turned on in System Settings meanwhile.
  useNotify.setState((s) => ({ permission, card: permission === 'granted' ? null : s.card }));
  return permission;
}

/** The system's question; it asks only once. */
export async function allowNotifications(): Promise<void> {
  try {
    if (native) hopeless = (await invoke<string>('notify_ask')) === 'unasked';
    if (hopeless || !native) await (await import('@tauri-apps/plugin-notification')).requestPermission();
  } catch (e) {
    console.warn('asking to notify failed:', e);
  }
  useNotify.setState({ card: (await readPermission()) === 'granted' ? null : 'off' });
}

export function notNow(): void {
  if (useNotify.getState().card === 'ask') localStorage.setItem(LATER_KEY, '1');
  useNotify.setState({ card: null });
}

export const openNotificationSettings = () => invoke('notify_settings').catch((e) => console.warn('opening the notification settings failed:', e));
export const hasNotificationSettings = () => native;

/** From the menu. */
export async function manageNotifications(): Promise<void> {
  const permission = await readPermission();
  if (permission === 'unasked') useNotify.setState({ card: 'ask' });
  else if (native) await openNotificationSettings();
  else useNotify.setState({ card: 'off' });
}

/* ── What to say ─────────────────────────────────────────────────── */

const find = (s: State, id: string) => s.sessions.find((x) => x.id === id) ?? s.away.find((a) => a.session.id === id)?.session;
const workspaceOf = (s: State, id: string) => s.away.find((a) => a.session.id === id)?.workspaceId ?? s.workspaceId ?? '';
/** With one workspace its name says nothing. */
const nameOf = (s: State, of: string) => (s.workspaces.length > 1 ? s.workspaces.find((w) => w.id === of)?.name : null);

/** A cloud thread and its task in the inbox are one thing. */
const threadNotice = (s: Session) => (s.runner === 'cloud' && s.resumeId ? `task:${s.resumeId}` : `thread:${s.id}`);

function aboutThread(state: State, s: Session, kind: NoticeKind, text?: string, answers?: string | number): Notice {
  const of = workspaceOf(state, s.id);
  return {
    id: threadNotice(s),
    kind,
    of,
    who: s.runner === 'cloud' ? agentLabel(s.agent?.name) : RUNNER_LABEL[s.runner],
    about: threadTitle(s),
    where: nameOf(state, of),
    text,
    opens: { kind: 'thread', sessionId: s.id, of },
    answers,
  };
}

const CLOUD_KIND: Record<string, NoticeKind> = { waiting_for_approval: 'approval', waiting_for_input: 'question', waiting_for_continuation: 'limit' };
/** Runs of the same work are one notification. */
const groupNoticeId = (key: string) => `stopped:${key}`;

async function aboutTask(state: State, item: CloudInboxItem): Promise<Notice> {
  const of = item.workspaceId ?? state.workspaceId ?? '';
  const kind = CLOUD_KIND[item.status] ?? 'stopped';
  const thread = [...state.sessions, ...state.away.map((a) => a.session)].find((s) => s.runner === 'cloud' && s.resumeId === item.taskId);
  const n: Notice = {
    // Its thread here tells of it too: then they are the same thing.
    id: isStopped(item) && !thread ? groupNoticeId(stoppedKey(item)) : `task:${item.taskId}`,
    kind,
    of,
    who: agentLabel(item.agentName),
    about: causeOf(item)?.title ?? taskTitle(item),
    where: nameOf(state, of),
    opens: thread ? { kind: 'thread', sessionId: thread.id, of } : { kind: 'cloud', item: { ...item, description: plain(item.description, 300), call: undefined, error: undefined }, of },
  };
  if (kind !== 'question' || item.kind !== 'task') return n;
  try {
    // The list says only that something is asked.
    const asked = await inTime(openQuestion(item.agentId, item.taskId, placeOf(item)), 5000);
    if (asked) return { ...n, text: asked.text, ...(asked.ownWords && !isForm(asked) && { answers: asked.id }) };
  } catch (e) {
    console.warn('loading a question failed:', e);
  }
  return n;
}

const inTime = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error('too slow')), ms))]);

/** What is new for the user between two states of the store. */
function changes(now: State, before: State): (Notice | Promise<Notice>)[] {
  const out: (Notice | Promise<Notice>)[] = [];

  if (now.approvals !== before.approvals)
    for (const [id, list] of Object.entries(now.approvals)) {
      const s = find(now, id);
      // Another account's: not for whoever uses the app now.
      if (!s) continue;
      const old = new Set((before.approvals[id] ?? []).map((a) => a.id));
      if (list.some((a) => !old.has(a.id))) out.push(aboutThread(now, s, 'approval'));
    }

  if (now.running !== before.running)
    for (const id of Object.keys(before.running)) {
      if (!before.running[id] || now.running[id]) continue;
      const s = find(now, id);
      const last = s?.messages[s.messages.length - 1];
      if (!s || !last) continue;
      if (last.role === 'error') out.push(aboutThread(now, s, 'failed', last.text));
      // With more queued the thread goes straight on; only its last reply counts.
      else if (last.role !== 'assistant' || now.queued[id]?.length) continue;
      // The inbox brings the task's own question, and whether it can be answered in a line.
      else if (s.runner === 'cloud') out.push(aboutThread(now, s, last.request ? 'question' : 'reply', last.text));
      else if (isQuestion(last.text)) out.push(aboutThread(now, s, 'question', last.text, s.messages.length));
      else out.push(aboutThread(now, s, 'reply', last.text));
    }

  // The first load for a workspace is what was already there, not news.
  if (now.cloudInbox !== before.cloudInbox && now.cloudInboxOf !== null && now.cloudInboxOf === before.cloudInboxOf) {
    const key = (i: CloudInboxItem) => `${i.taskId}:${i.status}:${i.escalationId}`;
    const old = new Set(before.cloudInbox.map(key));
    // Of what keeps failing only the first is told.
    const groups = new Set(before.cloudInbox.filter(isStopped).map(stoppedKey));
    for (const i of now.cloudInbox) if (!old.has(key(i)) && (!isStopped(i) || (isFresh(i) && !(isFailed(i) && groups.has(stoppedKey(i)))))) out.push(aboutTask(now, i));
  }
  return out;
}

/* ── Showing them ────────────────────────────────────────────────── */

/** A burst is one notification. */
const GATHER_MS = 800;
let gathered: Notice[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

/** Shown ones by id. `listed`: it has been in the inbox since. */
const shown = new Map<string, { kind: NoticeKind | 'summary'; opens: InboxSelection | null; listed: boolean; said: string }>();

const inInbox = () => useHistory.getState().view === 'inbox';
function onScreen(opens: InboxSelection | null): boolean {
  if (!document.hasFocus()) return false;
  const { view, inside } = useHistory.getState();
  if (!opens) return view === 'inbox';
  // Its list, or the event itself.
  if (opens.kind === 'event') return view === 'events' || (view === 'workspace-events' && opens.of === useAppStore.getState().workspaceId);
  if (view === 'threads') return opens.kind === 'thread' && threadIds(usePanes.getState().tree).includes(opens.sessionId);
  const open = inside.inbox as InboxSelection | null | undefined;
  return view === 'inbox' && !!open && selectionKey(open) === selectionKey(opens);
}

/** In front, the app itself shows what is new; only what holds an agent up is worth a word from elsewhere in it. */
const wanted = (n: Notice) => !document.hasFocus() || (holdsUp(n.kind) && !inInbox() && !onScreen(n.opens));

export function announce(n: Notice): void {
  if (!wanted(n)) return;
  gathered.push(n);
  timer ??= setTimeout(() => void flush(), GATHER_MS);
}

async function flush(): Promise<void> {
  timer = undefined;
  const account = accountKey();
  const still = sameAccount();
  const list = newest(gathered).filter(wanted);
  gathered = [];
  if (!list.length) return;
  const permission = await readPermission();
  if (permission === 'unasked' && !localStorage.getItem(LATER_KEY)) useNotify.setState({ card: 'ask' });
  if (permission !== 'granted' || !still()) return;
  if (list.length >= BURST) return show(summary(list), 'summary', { account, opens: null });
  for (const n of list) if (still()) await show(present(n), n.kind, { account, opens: n.opens, answers: n.answers });
}

async function show(s: Shown, kind: NoticeKind | 'summary', target: Target): Promise<void> {
  const still = sameAccount();
  const said = JSON.stringify([kind, s.body, s.reply]);
  // Heard twice of the same thing: from its thread and from the inbox.
  if (kind !== 'approval' && shown.get(s.id)?.said === said) return;
  shown.set(s.id, { kind, opens: target.opens, listed: false, said });
  try {
    if (native) await invoke('notify_show', { notice: { ...s, target: JSON.stringify(target) } });
    else {
      const { sendNotification } = await import('@tauri-apps/plugin-notification');
      if (still()) sendNotification({ title: s.title, body: [s.subtitle, s.body].filter(Boolean).join('\n') });
    }
  } catch (e) {
    if (still()) shown.delete(s.id);
    console.warn('notification failed:', e);
  }
}

function takeBack(ids: string[]): void {
  if (!ids.length) return;
  for (const id of ids) shown.delete(id);
  if (native) void invoke('notify_remove', { ids }).catch(() => undefined);
}

/** Takes back what was dealt with. `listed`: what the inbox holds now, by notice id. */
export function tidyNotices(listed: ReadonlySet<string>): void {
  const done: string[] = [];
  for (const [id, n] of shown) {
    if (listed.has(id)) n.listed = true;
    // News is read once the user comes back, not by a thread that happens to be open behind.
    const listedOnce = n.kind !== 'summary' && n.kind !== 'event';
    const read = document.hasFocus() && (onScreen(n.opens) || (listedOnce && !listed.has(id)));
    if (read || (n.kind !== 'summary' && holdsUp(n.kind) && n.listed && !listed.has(id))) done.push(id);
  }
  takeBack(done);
}

export const taskNoticeId = (item: CloudInboxItem) => `task:${item.taskId}`;
export const stoppedNoticeIds = (g: StoppedGroup) => [groupNoticeId(g.key), ...g.runs.map(taskNoticeId)];
export const threadNoticeId = threadNotice;
export const sharedNoticeId = (key: string) => `shared:${key}`;

/* ── Clicks and answers ──────────────────────────────────────────── */

function open(selection: InboxSelection | null): void {
  // Heard of before the app was started again: its list has it.
  const inner = selection?.kind === 'event' && !knownEvent(selection.id) ? null : selection;
  const { view, inside } = useHistory.getState();
  const { workspaces, workspaceId, enterWorkspace } = useAppStore.getState();
  // An event: in its workspace's own events, unless those of all are on screen.
  const of = selection?.kind === 'event' && view !== 'events' && workspaces.length > 1 && workspaces.some((w) => w.id === selection.of) ? selection.of : null;
  const to = selection?.kind === 'event' ? eventsView(of ?? '') : 'inbox';
  const now = inside[to] as InboxSelection | null | undefined;
  if (view === to && inner && now && (!of || of === workspaceId) && selectionKey(now) === selectionKey(inner)) return;
  if (!of || of === workspaceId) return goTo(to, inner);
  navigate(async () => {
    const entered = enterWorkspace(of);
    stayAt(to, inner);
    await entered;
  });
}

/** Sends an answer to exactly the question it was typed under; false: it wasn't sent. */
async function answer(beside: string, text: string, answers: string | number): Promise<boolean> {
  const store = useAppStore.getState();
  if (typeof answers === 'string') return store.send(beside, text, answers);
  const s = find(store, beside);
  // The thread went on meanwhile: here, or by itself.
  if (!s || s.messages.length !== answers || store.running[beside] || store.queued[beside]?.length || store.approvals[beside]?.length) return false;
  return store.send(beside, text);
}

/** Long enough for the view to open the same thread. */
const HANDOVER_MS = 5000;

async function respond({ target, text }: { target: string; text: string | null }): Promise<void> {
  const { account, opens, answers } = JSON.parse(target) as Target;
  const typed = text?.trim();
  // Another account's: nothing here is about it.
  if (account !== accountKey()) return void invoke('notify_front');
  if (!typed || !opens || answers === undefined || (opens.kind !== 'thread' && opens.kind !== 'cloud')) {
    if (text !== null) void invoke('notify_front');
    return open(opens);
  }
  const still = sameAccount();
  // Until it is known where it goes; it stays there if the thread can't be opened or the user changes.
  const by = `unsent:${selectionKey(opens)}`;
  putBy(by, typed);
  const { openBeside, closeBeside } = useAppStore.getState();
  const beside = await openBeside(opens).catch(() => null);
  if (!still()) return;
  if (beside) takeUp(by);
  let sent = false;
  try {
    if (beside) sent = await answer(beside, typed, answers);
  } catch (e) {
    console.warn('sending the answer failed:', e);
  }
  if (!still()) return;
  if (!sent) {
    if (beside) giveBack(`reply:${beside}`, typed);
    open(opens);
    void invoke('notify_front');
  }
  if (beside) setTimeout(() => closeBeside(beside), sent ? 0 : HANDOVER_MS);
}

async function takeResponses(): Promise<void> {
  const list = await invoke<{ target: string; text: string | null }[]>('notify_take').catch(() => []);
  for (const r of list) await respond(r).catch((e) => console.warn('opening a notification failed:', e));
}

/* ── Watching ────────────────────────────────────────────────────── */

/** Start watching the stores; returns the function that stops it. */
export function watchForNotifications(): () => void {
  void readPermission();
  void takeResponses();
  const heard = listen('notification-response', () => void takeResponses()).catch(() => undefined);
  const onFocus = () => void readPermission();
  window.addEventListener('focus', onFocus);

  const stopEvents = useEvents.subscribe((now, before) => {
    const state = useAppStore.getState();
    for (const [id, feed] of Object.entries(now.feeds)) {
      const old = before.feeds[id];
      // The first load is what was already there, not news.
      if (feed.incidents === old?.incidents || !old?.loaded) continue;
      const known = new Map(old.incidents.map((i) => [i.key, i.since]));
      // Not a repeat of one already listed, unless it was resolved in between.
      const news = feedRows(feed, id, state.workspaceId, state.sessions).filter(
        (r) => r.event.sequence > old.newest && !r.thread && (known.get(r.key) ?? -1) < r.since,
      );
      if (news.length === 0) continue;
      const about = news.map((r) => describe(r.event, feed.bodies[r.event.id]));
      const streams = [...new Set(news.map((r) => feed.streams.find((s) => s.id === r.event.streamId)?.name))].filter(Boolean).join(', ');
      const { event, key } = news[0];
      keepEvent(event, id);
      const common = { kind: 'event' as const, of: id, where: nameOf(state, id), opens: { kind: 'event' as const, id: event.id, of: id } };
      // A burst is one notification: it is often one problem.
      if (news.length === 1) announce({ ...common, id: `event:${id}:${key}`, who: streams, about: '', text: [about[0].title, about[0].detail].filter(Boolean).join(': ') });
      else announce({ ...common, id: `events:${id}`, who: streams, about: '', many: news.length, text: about.map((a) => a.title).join(', ') });
    }
  });
  const stopStore = useAppStore.subscribe((now, before) => {
    // A question is loaded first: by then someone else may have signed in.
    const still = sameAccount();
    for (const n of changes(now, before)) void Promise.resolve(n).then((x) => still() && announce(x));
  });
  const stopAccount = onAccountChange(() => {
    gathered = [];
    shown.clear();
    void invoke('notify_remove', { ids: null }).catch(() => undefined);
  });
  return () => {
    stopEvents();
    stopStore();
    stopAccount();
    window.removeEventListener('focus', onFocus);
    void heard.then((off) => off?.());
  };
}
