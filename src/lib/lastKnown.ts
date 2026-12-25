/**
 * The last answer of lists that are read over and over (agents, connectors,
 * the Catalog), kept for this account on this server, also across restarts.
 * Screens show it at once and read it again behind it. Only for showing: what
 * the user may do is decided by the server when they do it.
 */
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { accountKey, sameAccount } from './account';
import { inTime } from './inTime';

/** Not asked for again before this, unless something was changed. */
const FRESH_MS = 60_000;
const KEY = 'aa.lastKnown';
const VERSION = 2;
/** Characters on disk, of all accounts together; the oldest go first. */
const ROOM = 600_000;
const LONGEST = 300;

interface Entry {
  value: unknown;
  /** when it was read from the server */
  at: number;
  /** read since the app started, and nothing changed it since */
  fresh: boolean;
  /** what goes to disk; undefined: nothing */
  saved: unknown;
}

const key = (name: string, of: string) => JSON.stringify([accountKey(), of, name]);

const entries = new Map<string, Entry>(load());
const running = new Map<string, Promise<unknown>>();
/** Asked for before something was changed. */
const overtaken = new WeakSet<Promise<unknown>>();
type Listener = (name: string, of: string, value: unknown) => void;
const listeners = new Set<Listener>();

function load(): [string, Entry][] {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (kept?.v !== VERSION || !Array.isArray(kept.entries)) return [];
    return kept.entries
      .filter((e: any) => typeof e?.key === 'string' && e.key.startsWith('[') && Array.isArray(JSON.parse(e.key)) && typeof e.at === 'number' && e.value && typeof e.value === 'object')
      .map((e: any) => [e.key, { value: e.value, at: e.at, fresh: false, saved: e.value }]);
  } catch {
    return [];
  }
}

const PICTURE = /icon|logo|avatar|image|picture|^src$/i;

/** A link without what may open it for anyone: a signature, a key, a password. */
const bareLink = (link: string) => link.replace(/[?#].*$/s, '').replace(/^(https?:\/\/)[^/]*@/i, '$1');

/**
 * Long texts are cut, long addresses (inlined pictures) left out, and links
 * lose their query and fragment; a picture that needs those is left out too.
 */
function slim(v: unknown, picture = false): unknown {
  if (typeof v === 'string') {
    if (/^data:/i.test(v)) return v.length <= LONGEST ? v : undefined;
    if (picture && /[?#]/.test(v)) return undefined;
    const bare = v.replace(/https?:\/\/[^\s"'<>]+/gi, bareLink);
    return bare.length <= LONGEST ? bare : /^https?:/i.test(bare) ? undefined : bare.slice(0, LONGEST);
  }
  if (Array.isArray(v)) return v.map((x) => slim(x, picture)).filter((x) => x !== undefined);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, slim(x, picture || PICTURE.test(k))]));
  return v;
}

let saving: ReturnType<typeof setTimeout> | undefined;
function save() {
  saving ??= setTimeout(write, 300);
}
function write() {
  clearTimeout(saving);
  saving = undefined;
  let room = ROOM;
  const kept: { key: string; at: number; value: unknown }[] = [];
  for (const [k, e] of [...entries].sort((a, b) => b[1].at - a[1].at)) {
    if (e.saved === undefined) continue;
    const size = k.length + JSON.stringify(e.saved).length;
    if (size > room) continue;
    room -= size;
    kept.push({ key: k, at: e.at, value: e.saved });
  }
  try {
    localStorage.setItem(KEY, JSON.stringify({ v: VERSION, entries: kept }));
  } catch {
    /* best-effort */
  }
}

/** What was last read, however old; undefined: never. `of`: the workspace, '' for none. */
export const lastKnown = <T,>(name: string, of: string): T | undefined => entries.get(key(name, of))?.value as T | undefined;

/** `saved`: what of it may stay on disk, null for nothing. */
export function remember<T>(name: string, of: string, value: T, saved: unknown = value) {
  entries.set(key(name, of), { value, at: Date.now(), fresh: true, saved: saved === null ? undefined : slim(saved) });
  save();
  for (const fn of listeners) fn(name, of, value);
}

/**
 * Read it again, unless that was just done. Those who ask meanwhile share the
 * request; `force`: something changed, so an answer on its way is outdated.
 * When it fails, what was known stays.
 */
export function readAgain<T>(name: string, of: string, read: () => Promise<T>, o: { force?: boolean; saved?: (value: T) => unknown } = {}): Promise<T> {
  const k = key(name, of);
  const known = entries.get(k);
  if (!o.force) {
    const now = running.get(k);
    if (now && !overtaken.has(now)) return now as Promise<T>;
    if (known?.fresh && Date.now() - known.at < FRESH_MS) return Promise.resolve(known.value as T);
  }
  // Until the new answer, also if that fails.
  if (o.force && known) entries.set(k, { ...known, fresh: false });
  const same = sameAccount();
  const mine: Promise<T> = inTime(read())
    .then((value) => {
      // The account's own answer only, and the newest one asked for.
      if (!same()) return value;
      const newer = running.get(k);
      if (newer !== mine) return (newer ?? entries.get(k)?.value ?? value) as Promise<T> | T;
      remember(name, of, value, o.saved ? o.saved(value) : value);
      // Good enough to show, not to rely on.
      if (overtaken.has(mine)) entries.set(k, { ...entries.get(k)!, fresh: false });
      return value;
    })
    .finally(() => running.get(k) === mine && running.delete(k));
  running.set(k, mine);
  return mine;
}

/** Something was changed: names starting with this are read again the next time they are shown. */
export function outdated(prefix: string, of: string) {
  const mine = JSON.stringify([accountKey(), of]).slice(0, -1);
  for (const [k, e] of entries) if (k.startsWith(`${mine},"${prefix}`)) entries.set(k, { ...e, fresh: false });
  for (const [k, p] of running) if (k.startsWith(`${mine},"${prefix}`)) overtaken.add(p);
}

/** Signed out: nothing of the account in use stays, on disk either. */
export function forgetAccount() {
  const me = accountKey();
  for (const k of [...entries.keys()]) if (JSON.parse(k)[0] === me) entries.delete(k);
  write();
}

/** The account has only these workspaces: what is known of others goes. */
export function onlyWorkspaces(ids: string[]) {
  const me = accountKey();
  for (const k of [...entries.keys()]) {
    const [account, of] = JSON.parse(k) as [string, string];
    if (account === me && of && !ids.includes(of)) entries.delete(k);
  }
  save();
}

/** `fn` hears of every answer of the account in use. */
export function onRead(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useLastKnown<T>(name: string | null, of: string): T | undefined {
  return useSyncExternalStore(
    useCallback((again) => onRead(again), []),
    () => (name === null ? undefined : lastKnown<T>(name, of)),
  );
}

/**
 * The rows the user is looking at, with the new answer worked in: they keep
 * their places, and new ones come last. `gone`: whether rows it no longer has stay too.
 */
export function inPlace<T>(shown: T[], next: T[], idOf: (row: T) => string, gone = false): T[] {
  if (shown === next || !shown.length) return next;
  const left = new Map(next.map((r) => [idOf(r), r]));
  const rows = shown.flatMap((r) => {
    const now = left.get(idOf(r));
    left.delete(idOf(r));
    return now ? [now] : gone ? [r] : [];
  });
  return [...rows, ...left.values()];
}

/** The rows of a menu that don't move while it is open. */
export function useHeld<T extends { id: string }>(rows: T[], open: boolean): T[] {
  const held = useRef(rows);
  held.current = open ? inPlace(held.current, rows, (r) => r.id, true) : rows;
  return held.current;
}
