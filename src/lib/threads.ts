/**
 * Threads on disk: SQLite behind Rust commands (src-tauri/src/threads_db.rs).
 * The store hands over its whole list on every change; only the threads and
 * messages that differ from what was last written go to the file, shortly
 * after, or at once with `flushThreads` (a turn ended, the window closes).
 *
 * Threads used to live in localStorage. That copy is imported once per scope
 * and stays there untouched as a backup.
 */
import type { Session } from '../data';
import { isMine } from './account';

/** Longest a change waits to be written; a burst makes one write. */
const WRITE_AFTER_MS = 400;
const RETRY_MS = 5000;

/** One scope's threads: a deployment + workspace, named by its old localStorage key. */
interface Book {
  scope: string;
  /** loaded (and imported): nothing is written before that */
  ready: boolean;
  /** what the file holds, by reference: an unchanged thread or message is the same object */
  saved: Map<string, Session>;
  pending: Session[] | null;
  removed: Set<string>;
  retry?: ReturnType<typeof setTimeout>;
}

let book: Book | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
/** Reads and writes run one at a time, in the order they were asked for. */
let last: Promise<unknown> = Promise.resolve();
let onSaved: (error: string | null) => void = () => {};

/** Hears about every write: null when it worked. */
export function onThreadsSaved(fn: (error: string | null) => void) {
  onSaved = fn;
}

async function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

function queue<T>(job: () => Promise<T>): Promise<T> {
  const next = last.then(job, job);
  last = next.catch(() => {});
  return next;
}

/** JSON that Rust accepts: a title cut in the middle of an emoji leaves half a character. */
const toJson = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === 'string' ? x.replace(/\p{Surrogate}/gu, '\uFFFD') : x));

/** Fill fields added after a thread was saved. */
const filled = (s: Partial<Session>) =>
  ({
    runner: 'claude',
    agent: null,
    resumeId: null,
    cwd: null,
    attachments: [],
    model: null,
    effort: null,
    access: 'auto',
    readCount: s.messages?.length ?? 0,
    ...s,
  }) as Session;

/** Read a scope, taking over its old localStorage copy the first time. */
async function loadScope(scope: string, legacyKey: string | null): Promise<Session[]> {
  const loaded = await invoke<{ imported: boolean; threads: Partial<Session>[] }>('threads_load', { scope });
  if (loaded.imported) return loaded.threads.map(filled);
  const source = localStorage.getItem(scope) === null && legacyKey && localStorage.getItem(legacyKey) !== null ? legacyKey : scope;
  const list = JSON.parse(localStorage.getItem(source) ?? '[]') ?? [];
  return (await invoke<Partial<Session>[]>('threads_import', { scope, source, threads: toJson(list) })).map(filled);
}

/**
 * One thread per cloud task. Older versions could bring the same task in more
 * than once; the copies stay in the file, out of sight. The one with the most
 * in it is shown, the user's own before an imported one.
 */
export function onePerTask(sessions: Session[]): Session[] {
  const best = new Map<string, Session>();
  const task = (s: Session) => (s.runner === 'cloud' ? s.resumeId : null);
  for (const s of sessions) {
    const id = task(s);
    const b = id && best.get(id);
    if (id && (!b || (b.imported && !s.imported) || (!b.imported === !s.imported && s.messages.length > b.messages.length))) best.set(id, s);
  }
  return sessions.filter((s) => !task(s) || best.get(task(s)!) === s);
}

/** Scopes known to take saves: one never opened on this computer refuses them until its import. */
const usable = new Set<string>();

/**
 * The scope's threads; later saves go to it. `legacyKey`: where threads from
 * before workspaces are, for the first workspace opened. Throws when they can't
 * be read or imported, and then nothing is saved until a retry works.
 */
export function openThreads(scope: string, legacyKey: string | null): Promise<Session[]> {
  void flushThreads();
  const b: Book = { scope, ready: false, saved: new Map(), pending: null, removed: new Set() };
  book = b;
  return queue(async () => {
    const sessions = await loadScope(scope, legacyKey);
    // Another account's stay in the file, out of sight.
    const mine = onePerTask(sessions.filter((s) => isMine(s, scope)));
    for (const s of mine) b.saved.set(s.id, s);
    b.ready = true;
    return mine;
  });
}

/** Write what changed in `sessions` soon. Deleted threads are named: one merely missing stays. */
export function saveThreads(sessions: Session[], removed: string[] = []) {
  if (!book) return;
  book.pending = sessions;
  for (const id of removed) book.removed.add(id);
  timer ??= setTimeout(() => void flushThreads(), WRITE_AFTER_MS);
}

export function flushThreads(): Promise<void> {
  clearTimeout(timer);
  timer = undefined;
  void flushAway();
  const b = book;
  return b ? queue(() => write(b)) : last.then(() => {});
}

/** Threads of workspaces that aren't open, changed since they were written. */
const away = new Map<string, { scope: string; session: Session }>();
let awayTimer: ReturnType<typeof setTimeout> | undefined;

/** Write a thread of a workspace the user has left: its agent may still be working. */
export function saveAway(scope: string, session: Session) {
  away.set(session.id, { scope, session });
  awayTimer ??= setTimeout(() => void flushAway(), WRITE_AFTER_MS);
}

function flushAway(): Promise<void> {
  clearTimeout(awayTimer);
  awayTimer = undefined;
  if (!away.size) return Promise.resolve();
  return queue(async () => {
    for (const [id, item] of [...away]) {
      const { messages, ...thread } = item.session;
      const batch = { threads: [{ thread, count: messages.length, messages: messages.map((m, i) => [i, m]) }], removed: [] };
      try {
        if (!usable.has(item.scope)) await loadScope(item.scope, null);
        usable.add(item.scope);
        await invoke('threads_save', { scope: item.scope, batch: toJson(batch) });
        if (away.get(id) === item) away.delete(id);
      } catch (e) {
        console.warn('saving a thread of another workspace failed:', e);
        awayTimer ??= setTimeout(() => void flushAway(), RETRY_MS);
      }
    }
  });
}

/** The account's saved threads of a workspace that isn't open; none from before SQLite. */
export function peekThreads(scope: string): Promise<Session[]> {
  return queue(async () => {
    const { imported, threads } = await invoke<{ imported: boolean; threads: Partial<Session>[] }>('threads_load', { scope });
    return imported ? onePerTask(threads.map(filled).filter((s) => isMine(s, scope))) : [];
  });
}

/** Whether a thread was written with its turn up to there. */
export function isSaved(id: string, turn: string, seq: number): boolean {
  const s = book?.saved.get(id);
  return s ? s.at?.turn === turn && s.at.seq >= seq : !away.has(id);
}

/** Whether a scope that can be read has no such thread, whoever's it would be. */
export function threadGone(scope: string, id: string): Promise<boolean> {
  return queue(async () => {
    const { imported, threads } = await invoke<{ imported: boolean; threads: Partial<Session>[] }>('threads_load', { scope });
    return imported && !threads.some((s) => s.id === id);
  });
}

async function write(b: Book) {
  if (!b.ready || !b.pending) return;
  const sessions = b.pending;
  const removed = [...b.removed];
  b.pending = null;
  const threads = sessions
    .filter((s) => b.saved.get(s.id) !== s)
    .map((s) => {
      const { messages, ...thread } = s;
      const before = b.saved.get(s.id)?.messages;
      const changed = messages.flatMap((m, i) => (before?.[i] === m ? [] : [[i, m] as const]));
      return { thread, count: messages.length, messages: changed };
    });
  if (!threads.length && !removed.length) return;
  try {
    await invoke('threads_save', { scope: b.scope, batch: toJson({ threads, removed }) });
  } catch (e) {
    b.pending ??= sessions;
    // Also for a workspace the user has left since.
    b.retry ??= setTimeout(() => {
      b.retry = undefined;
      void queue(() => write(b));
    }, RETRY_MS);
    return onSaved(String(e));
  }
  for (const s of sessions) b.saved.set(s.id, s);
  for (const id of removed) {
    b.saved.delete(id);
    b.removed.delete(id);
  }
  onSaved(null);
}

/** A thread that matches; matches are wrapped in U+0002 … U+0003. */
export interface ThreadHit {
  id: string;
  title: string;
  snippet: string | null;
}

export async function searchThreads(query: string): Promise<ThreadHit[]> {
  if (!book) return [];
  // What was just said is found too.
  await flushThreads();
  const { scope, saved } = book;
  const hits = await invoke<ThreadHit[]>('threads_search', { scope, query });
  return hits.filter((h) => {
    // One that isn't known here may be another account's.
    const thread = saved.get(h.id);
    return !!thread && isMine(thread, scope);
  });
}
