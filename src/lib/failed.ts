/**
 * Failed cloud runs in the inbox: what they failed for, which the user took
 * out, and which are over because a later run went through.
 */
import { accountKey } from './account';
import type { CloudInboxItem } from './api';
import { exactTime } from '@/components/format';
import { workOf } from './names';

export const isFailed = (i: CloudInboxItem) => i.kind === 'task' && i.status === 'failed';

/* ── Causes ──────────────────────────────────────────────────────── */

export interface Cause {
  id: string;
  title: string;
  /** another model for the agent gets around it */
  model: boolean;
  /** ms: when it is over by itself */
  until: number | null;
}

/**
 * The platform's own sentences (transport/failures.go, agent_errors.go), from
 * the start of the text: the same words inside what an agent wrote say nothing.
 * It tells a usage limit apart from other 429s by the answer of a ChatGPT plan only.
 */
const CAUSES: [RegExp, string, string, boolean][] = [
  [/^The model provider account's usage limit is reached until /, 'limit', 'ChatGPT limit reached', true],
  [/^The model provider's account is out of credits/, 'credits', 'The model provider is out of credits', true],
  [/^The model provider rejected the API key\./, 'key', 'The model provider rejected the API key', true],
  [/^The configured model was not found\./, 'no-model', 'Its model wasn’t found', true],
  [/^The configured model has been deprecated/, 'old-model', 'Its model is no longer offered', true],
  [/^No model is configured for this agent\./, 'unset-model', 'It has no model', true],
  [/^The model provider is unavailable right now\./, 'down', 'The model provider was unavailable', false],
];

/** Why a run failed, where the platform says so itself; null: not known, and never guessed. */
export function causeOf(i: CloudInboxItem): Cause | null {
  const error = isFailed(i) ? i.error : null;
  const known = error && CAUSES.find(([re]) => re.test(error));
  if (!known) return null;
  const at = known[1] === 'limit' ? /^[^.]* until (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/.exec(error) : null;
  return { id: known[1], title: known[2], model: known[3], until: (at && Date.parse(`${at[1]}T${at[2]}:00Z`)) || null };
}

/** What it can't go on for now; null as well once the agent's model has worked again. */
export const causeNow = (i: CloudInboxItem) => (i.causeOver ? null : causeOf(i));

/** "until 27 Dec, 02:12" on the user's clock; null once it is past or when it isn't known. */
export const untilText = (c: Cause | null) => (c?.until && c.until > Date.now() ? `until ${exactTime(c.until)}` : null);

/** The same work: the same agent with the same saved task, trigger or text. */
export const workKey = (of: string, i: CloudInboxItem) => JSON.stringify([of, i.agentId, workOf(i)]);
/**
 * Two keys a run that went through leaves, null where the server doesn't say:
 * its work, for certain (the same schedule or saved task with the same inputs;
 * the same text or another event proves nothing), and its agent as it was set up then: the same version has the same model.
 */
const workDone = (i: CloudInboxItem) => (i.work ? JSON.stringify([i.workspaceId, 'work', i.work]) : null);
const agentRan = (i: CloudInboxItem) => (i.agentId && i.agentVersion != null ? JSON.stringify([i.workspaceId, 'agent', i.agentId, i.agentVersion]) : null);

/* ── Kept on this computer, by account ───────────────────────────── */

function read<T>(name: string, none: T): T {
  try {
    return JSON.parse(localStorage.getItem(`${name}:${accountKey()}`) ?? '') as T;
  } catch {
    return none;
  }
}
function write(name: string, value: unknown) {
  try {
    localStorage.setItem(`${name}:${accountKey()}`, JSON.stringify(value));
  } catch {
    /* best-effort */
  }
}

const HIDDEN = 'aa.failedHidden';
/**
 * The platform dismisses blocked runs only (409 for a failed one), so these are
 * taken out here: on another computer and on the web they are still listed.
 */
export const hideFailed = (id: string) => write(HIDDEN, [...read<string[]>(HIDDEN, []).filter((x) => x !== id), id]);
export const showFailed = (id: string) => write(HIDDEN, read<string[]>(HIDDEN, []).filter((x) => x !== id));
/** The ones not taken out. `all`: every failed run there is; one no longer in it shows again if it fails again. */
export function notHidden(all: CloudInboxItem[]): CloudInboxItem[] {
  const hidden = read<string[]>(HIDDEN, []);
  const left = hidden.filter((id) => all.some((i) => i.taskId === id));
  if (left.length !== hidden.length) write(HIDDEN, left);
  return all.filter((i) => !left.includes(i.taskId));
}

const DONE = 'aa.wentThrough';
const DONE_MS = 365 * 864e5;
const time = (at: string) => Date.parse(at) || 0;
/** When a run that went through started, by its keys: the server's list of them is short, so it is kept. */
export function noteDone(runs: CloudInboxItem[], /** only what these ask about */ stopped: CloudInboxItem[]) {
  const keys = (i: CloudInboxItem) => [workDone(i), agentRan(i)].filter((k) => k !== null);
  const asked = new Set(stopped.flatMap(keys));
  const done = Object.fromEntries(Object.entries(read<Record<string, number>>(DONE, {})).filter(([, at]) => Date.now() - at < DONE_MS));
  for (const i of runs) for (const k of keys(i)) if (asked.has(k)) done[k] = Math.max(done[k] ?? 0, time(i.createdAt));
  write(DONE, done);
}
/** Whether a later run can say anything about this one. */
export const canBeOver = (i: CloudInboxItem) => !!workDone(i) || (!!causeOf(i) && !!agentRan(i));
/**
 * Without the ones whose very work went through later. Where only the agent's
 * model works again, the task wasn't done: it stays, but no longer for that cause.
 */
export function stillStopped(stopped: CloudInboxItem[]): CloudInboxItem[] {
  const done = read<Record<string, number>>(DONE, {});
  const later = (i: CloudInboxItem, key: string | null) => key !== null && (done[key] ?? 0) > time(i.createdAt);
  return stopped.filter((i) => !later(i, workDone(i))).map((i) => (causeOf(i) && later(i, agentRan(i)) ? { ...i, causeOver: true } : i));
}
