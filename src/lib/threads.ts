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
    const loaded = await invoke<{ imported: boolean; threads: Partial<Session>[] }>('threads_load', { scope });
    let threads = loaded.threads;
    if (!loaded.imported) {
      const source = localStorage.getItem(scope) === null && legacyKey && localStorage.getItem(legacyKey) !== null ? legacyKey : scope;
      const list = JSON.parse(localStorage.getItem(source) ?? '[]') ?? [];
      threads = await invoke('threads_import', { scope, source, threads: toJson(list) });
    }
    const sessions = threads.map(filled);
    for (const s of sessions) b.saved.set(s.id, s);
    b.ready = true;
    return sessions;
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
  const b = book;
  return b ? queue(() => write(b)) : Promise.resolve();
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
  return invoke<ThreadHit[]>('threads_search', { scope: book.scope, query });
}
