/**
 * Who is signed in on this server, and the one place that says it changed:
 * signed out, signed in as someone else, or another server; not a renewed
 * token, and not a session that ran out (its user is expected back). The store
 * announces it before the new account's first request; listeners drop what they
 * hold of the old one and ignore its late answers.
 */
import type { Session } from '../data';
import { config } from './config';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* best-effort */
  }
}

const savedKey = () => `aa.account:${config.apiBaseUrl}`;
let id = read(savedKey());

/** User id of the account in use; null without one. */
export const accountId = () => id;
/** Names the account in use, on its server. */
export const accountKey = () => `${config.apiBaseUrl}|${id ?? ''}`;

type Listener = (/** there was no account before: nothing of anyone else's to drop */ joined: boolean) => void;
const listeners = new Set<Listener>();

/** `fn` runs synchronously on every change; returns what stops it. */
export function onAccountChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Counts the changes: an answer asked for under another number is not for this account. */
let count = 0;

/** Whether the account is still the one it was when this was called. */
export function sameAccount(): () => boolean {
  const since = count;
  return () => since === count;
}

/** For the store only. Without `next` the server changed: the account last used there. */
export function accountChanged(next?: string | null): void {
  const joined = next !== undefined && id === null;
  if (next !== undefined) write(savedKey(), next);
  id = next === undefined ? read(savedKey()) : next;
  count++;
  for (const fn of listeners) fn(joined);
}

/** The subject (user id) of a JWT access token; null for an opaque one. */
export function tokenSubject(token: string | null | undefined): string | null {
  try {
    const part = token?.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    return (JSON.parse(json) as { sub?: string }).sub ?? null;
  } catch {
    return null;
  }
}

/* ── Whose threads are whose ─────────────────────────────────────── */

// Threads from before they said whose they are belong to the first account that
// opens their workspace; until then anyone on this computer sees them, as before.
const OWNERS_KEY = 'aa.threadOwners';
const saved = (key: string): Record<string, string> => {
  try {
    return JSON.parse(read(key) ?? '{}');
  } catch {
    return {};
  }
};
let owners = saved(OWNERS_KEY);

// A server that names the user only sometimes: threads may say the email or the
// user id. By server and email the user id; '' when two users had that email.
const EMAILS_KEY = 'aa.accountEmails';
let emails = saved(EMAILS_KEY);

/** A session showed that this email and this user id are one user. */
export function sameUser(email: string, subject: string) {
  const key = `${config.apiBaseUrl}|${email}`;
  if (email === subject || emails[key] === subject || emails[key] === '') return;
  emails = { ...emails, [key]: emails[key] === undefined ? subject : '' };
  write(EMAILS_KEY, JSON.stringify(emails));
}

/** Whether both name the same user of this server. */
export function isSameUser(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const subject = (name: string) => emails[`${config.apiBaseUrl}|${name}`] || name;
  return subject(a) === subject(b);
}

/** Every name the threads of the account in use may carry; none without one. */
export const accountNames = (): string[] => {
  const server = `${config.apiBaseUrl}|`;
  const others = Object.keys(emails).flatMap((key) => (key.startsWith(server) ? [key.slice(server.length), emails[key]] : []));
  return id ? [...new Set([id, ...others.filter((name) => name && isSameUser(name, id))])] : [];
};

/** The account in use has this workspace. `scope`: where its threads are saved. */
export function claim(scope: string) {
  if (!id || owners[scope]) return;
  owners = { ...owners, [scope]: id };
  write(OWNERS_KEY, JSON.stringify(owners));
}

/** Whether another account than the one in use was here first. */
export const claimedByOther = (scope: string) => !!owners[scope] && !isSameUser(owners[scope], id);

/** A thread from before they said whose they are, in a workspace nobody opened since. */
export const unclaimed = (session: Session, scope: string) => session.owner === undefined && !owners[scope];

/** Whether a thread may be shown to the account in use: its own, or one made without an account. */
export function isMine(session: Session, scope: string): boolean {
  const owner = session.owner ?? owners[scope];
  return !owner || isSameUser(owner, id);
}
