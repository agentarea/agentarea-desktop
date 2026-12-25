/**
 * Cloud tasks that ended without going through (`blocked` or `failed` on the platform).
 * They wait for nobody: the inbox lists them apart, runs of the same work, or
 * of one agent that failed for the same known cause, as one. Only blocked ones
 * are counted, those that stopped since the user last looked.
 */
import { create } from 'zustand';
import { exactTime, firstSentence } from '@/components/format';
import { useAppStore } from '../store';
import { accountKey, onAccountChange, sameAccount } from './account';
import type { CloudInboxItem } from './api';
import { NOTICE_MS, tell } from './inboxKeys';
import { useInboxScope } from './inboxScope';
import { causeNow, isFailed, workKey, type Cause } from './failed';
import { heading } from './whatHappened';

export interface StoppedGroup {
  key: string;
  /** the workspace */
  of: string;
  /** newest first, at least one */
  runs: CloudInboxItem[];
  /** what all of them failed for, where that is known */
  cause: Cause | null;
  /** one of them stopped since the user last looked */
  fresh: boolean;
  /** it is in the inbox's number */
  counts: boolean;
}

export const isStopped = (i: CloudInboxItem) => i.kind === 'task' && (i.status === 'blocked' || i.status === 'failed');

/* ── Seen ────────────────────────────────────────────────────────── */

/** Task ids by workspace, failed ones apart (`seenKey`). One that isn't in here yet: all it has was there before the user could look. */
type Seen = Record<string, string[]>;

const storageKey = () => `aa.stoppedSeen:${accountKey()}`;
function read(): Seen {
  try {
    return JSON.parse(localStorage.getItem(storageKey()) ?? '{}');
  } catch {
    return {};
  }
}
export const useSeen = create<{ seen: Seen }>(() => ({ seen: read() }));
function write(seen: Seen) {
  useSeen.setState({ seen });
  try {
    localStorage.setItem(storageKey(), JSON.stringify(seen));
  } catch {
    /* best-effort */
  }
}

const workspaceOf = (i: CloudInboxItem) => i.workspaceId ?? useAppStore.getState().workspaceId ?? '';
const seenKey = (of: string, failed: boolean) => (failed ? `${of}:failed` : of);
const seenIn = (i: CloudInboxItem) => seenKey(workspaceOf(i), isFailed(i));
const freshIn = (seen: Seen, i: CloudInboxItem) => {
  const known = seen[seenIn(i)];
  return !!known && !known.includes(i.taskId);
};
/** It stopped since the user last looked. */
export const isFresh = (i: CloudInboxItem) => freshIn(useSeen.getState().seen, i);

export function markSeen(items: CloudInboxItem[]) {
  const { seen } = useSeen.getState();
  const news = items.filter((i) => freshIn(seen, i));
  if (!news.length) return;
  const next = { ...seen };
  for (const i of news) next[seenIn(i)] = [...next[seenIn(i)], i.taskId];
  write(next);
}

// Before anything is told of the new list: what a workspace had when it was
// first listed is no news, and one that is gone is news if it stops again.
useAppStore.subscribe((now, before) => {
  if (now.cloudInboxOf === null || (now.cloudInbox === before.cloudInbox && now.workspaces === before.workspaces)) return;
  const { every, partly, failed } = useInboxScope.getState();
  const { seen } = useSeen.getState();
  const next = { ...seen };
  let changed = false;
  for (const of of every ? now.workspaces.map((w) => w.id) : [now.cloudInboxOf]) {
    for (const ofFailed of [false, true]) {
      if (ofFailed ? !failed : partly.includes(of)) continue;
      const key = seenKey(of, ofFailed);
      const ids = now.cloudInbox.filter((i) => isStopped(i) && seenIn(i) === key).map((i) => i.taskId);
      const known = seen[key];
      const left = known ? known.filter((id) => ids.includes(id)) : ids;
      if (known && left.length === known.length) continue;
      next[key] = left;
      changed = true;
    }
  }
  if (changed) write(next);
});

/* ── Groups ──────────────────────────────────────────────────────── */

/** The same work, or for a known cause the same agent and cause. */
export const stoppedKey = (i: CloudInboxItem) => {
  const cause = causeNow(i);
  return cause ? JSON.stringify([workspaceOf(i), i.agentId, 'cause', cause.id]) : workKey(workspaceOf(i), i);
};
/** How many different tasks these are runs of. */
export const tasksIn = (runs: CloudInboxItem[]) => new Set(runs.map((i) => workKey(workspaceOf(i), i))).size;
const age = (i: CloudInboxItem) => Date.parse(i.createdAt) || 0;

/** The newest first. */
export function groupStopped(items: CloudInboxItem[], seen: Seen): StoppedGroup[] {
  const by = new Map<string, StoppedGroup>();
  for (const i of [...items].sort((a, b) => age(b) - age(a))) {
    const key = stoppedKey(i);
    const group = by.get(key) ?? { key, of: workspaceOf(i), runs: [], cause: causeNow(i), fresh: false, counts: false };
    group.runs.push(i);
    group.fresh ||= freshIn(seen, i);
    group.counts ||= !isFailed(i) && freshIn(seen, i);
    by.set(key, group);
  }
  return [...by.values()];
}

/** How often, in words: "stopped 7 times", or "failed" when all of them did. */
export function howOften(runs: CloudInboxItem[]): { did: string; times: string; when: string } {
  const at = runs.map(age).filter(Boolean);
  return {
    did: runs.every(isFailed) ? 'failed' : 'stopped',
    times: runs.length === 1 ? 'once' : `${runs.length} times`,
    when: at.length ? `Since ${exactTime(Math.min(...at))}, the last time ${exactTime(Math.max(...at))}` : '',
  };
}

/** The runs in the same group as this one, itself included; newest first. */
export const runsLike = (item: CloudInboxItem, all: CloudInboxItem[]) =>
  all.filter((i) => isStopped(i) && stoppedKey(i) === stoppedKey(item)).sort((a, b) => age(b) - age(a));

/** Why it stopped in one line, for a tooltip. */
export const reasonLine = (reason: string) => {
  const line = heading(reason) ?? firstSentence(reason);
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

/* ── Taking them out of the inbox ────────────────────────────────── */

/** Calls to the server at a time. */
const AT_ONCE = 4;

export const useRemoving = create<{
  /** Taken out of the list: AgentArea hears of it once it can't be undone any more. */
  leaving: string[];
  /** those that couldn't be dismissed the last time */
  failed: { items: CloudInboxItem[]; error: string } | null;
}>(() => ({ leaving: [], failed: null }));

const back = (ids: string[]) => useRemoving.setState((s) => ({ leaving: s.leaving.filter((id) => !ids.includes(id)) }));
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Whoever signs in next has nothing to do with them.
onAccountChange(() => {
  useRemoving.setState({ leaving: [], failed: null });
  useSeen.setState({ seen: read() });
});

/** Exactly these, for a moment only so that it can be undone. */
export function removeStopped(items: CloudInboxItem[]) {
  const ids = items.map((i) => i.taskId);
  const still = sameAccount();
  useRemoving.setState((s) => ({ leaving: [...s.leaving, ...ids], failed: null }));
  const later = setTimeout(() => still() && void dismiss(items, still), NOTICE_MS);
  tell({
    text: ids.length > 1 ? `Dismissed ${ids.length} stopped tasks` : 'Dismissed',
    action: {
      label: 'Undo',
      run: () => {
        clearTimeout(later);
        if (still()) back(ids);
      },
    },
  });
}

async function dismiss(items: CloudInboxItem[], still: () => boolean) {
  const queue = [...items];
  const failed: CloudInboxItem[] = [];
  let error = '';
  const work = async () => {
    for (let i = queue.shift(); i && still(); i = queue.shift()) {
      const { taskId } = i;
      // It went on meanwhile, or is gone: nothing to remove.
      // Without a connection there is no list to say so.
      const { cloudInboxOf, cloudInbox } = useAppStore.getState();
      if (cloudInboxOf !== null && !cloudInbox.some((x) => x.taskId === taskId && isStopped(x))) {
        back([taskId]);
        continue;
      }
      try {
        await useAppStore.getState().dismissCloud(i);
        if (!still()) return;
        // Its thread here must not come up as a new reply in its place.
        const { sessions, away, settle } = useAppStore.getState();
        const thread = [...sessions, ...away.map((a) => a.session)].find((s) => s.runner === 'cloud' && s.resumeId === taskId);
        if (thread) settle(thread.id);
        back([taskId]);
      } catch (e) {
        failed.push(i);
        error = errorText(e);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  if (!still()) return;
  if (failed.length) {
    back(failed.map((i) => i.taskId));
    useRemoving.setState({ failed: { items: failed, error } });
    tell({ text: items.length > 1 ? `${failed.length} of ${items.length} couldn’t be dismissed: ${error}` : `It couldn’t be dismissed: ${error}` });
  }
  void useAppStore.getState().loadInbox();
}
