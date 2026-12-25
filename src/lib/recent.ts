import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@/data';
import { useAppStore } from '@/store';
import { isMine } from './account';
import { config } from './config';
import { onePerTask, peekThreads } from './threads';

export interface RecentThread {
  session: Session;
  of: string;
}

const scopeOf = (of: string) => `aa.sessions:${config.apiBaseUrl}:${of}`;

/** Newest first, always in the same order. */
export const byAge = (a: Session, b: Session) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);

/** The threads started last, in every workspace; without those that have nothing in them. */
export function useRecent(): RecentThread[] {
  const sessions = useAppStore((s) => s.sessions);
  const loaded = useAppStore((s) => s.threadsLoaded);
  const away = useAppStore((s) => s.away);
  const open = useAppStore((s) => s.workspaceId);
  const ids = useAppStore((s) => s.workspaces.map((w) => w.id).join(' '));
  /** by workspace, as last read from disk */
  const [saved, setSaved] = useState<Record<string, Session[]>>({});
  /** by workspace, as last open: newer than what was read */
  const left = useRef<Record<string, Session[]>>({});
  useEffect(() => {
    if (loaded && open) left.current = { ...left.current, [open]: sessions };
  }, [loaded, open, sessions]);
  useEffect(() => {
    let live = true;
    const others = ids.split(' ').filter((id) => id && id !== open);
    // One that can't be read now keeps the rows it had.
    void Promise.all(
      others.map((of) =>
        peekThreads(scopeOf(of)).then(
          (l) => [[of, l] as const],
          (e) => (console.warn('reading another workspace’s threads failed:', e), []),
        ),
      ),
    ).then((l) => live && setSaved((before) => ({ ...before, ...Object.fromEntries(l.flat()) })));
    return () => {
      live = false;
    };
  }, [ids, open]);

  return useMemo(() => {
    const here = scopeOf('');
    // What is in the store is newer than what was saved.
    const all: RecentThread[] = [
      ...sessions.map((session) => ({ session, of: open ?? '' })),
      ...away.filter((a) => !a.peek && a.scope.startsWith(here)).map((a) => ({ session: a.session, of: a.workspaceId ?? open ?? '' })),
      // The open one's too, until its threads are read.
      ...ids
        .split(' ')
        .filter((of) => of && (of !== open || !loaded))
        .flatMap((of) => (left.current[of] ?? saved[of] ?? []).filter((s) => isMine(s, scopeOf(of))).map((session) => ({ session, of }))),
    ];
    const seen = new Set<string>();
    const once = all.filter(({ session: s }) => s.messages.length > 0 && !seen.has(s.id) && !!seen.add(s.id));
    const shown = new Set(onePerTask(once.map((x) => x.session)));
    return once.filter((x) => shown.has(x.session)).sort((a, b) => byAge(a.session, b.session));
  }, [sessions, away, open, saved, ids, loaded]);
}
