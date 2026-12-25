import { useEffect, useMemo } from 'react';
import { turnStarted, useAppStore } from '@/store';
import type { Session } from '@/data';
import { taskTitle, threadTitle } from './names';
import { config } from './config';
import type { InboxSelection, WorkingItem } from './inbox';

/** While something works, how often AgentArea is asked whether it needs the user now. */
const LOOK_AGAIN_MS = 10_000;

/** What agents are doing now in every workspace, without what already waits for the user. Newest first. */
export function useWorking(): WorkingItem[] {
  const sessions = useAppStore((s) => s.sessions);
  const away = useAppStore((s) => s.away);
  const running = useAppStore((s) => s.running);
  const approvals = useAppStore((s) => s.approvals);
  const tasks = useAppStore((s) => s.cloudWorking);
  const inbox = useAppStore((s) => s.cloudInbox);
  const open = useAppStore((s) => s.workspaceId);
  const loadInbox = useAppStore((s) => s.loadInbox);

  const working = useMemo(() => {
    const here = `aa.sessions:${config.apiBaseUrl}:`;
    const threads: { session: Session; of: string }[] = [
      ...sessions.map((session) => ({ session, of: open ?? '' })),
      ...away.filter((a) => !a.peek && a.scope.startsWith(here)).map((a) => ({ session: a.session, of: a.workspaceId ?? open ?? '' })),
    ];
    const waiting = new Set(inbox.filter((i) => i.status !== 'failed').map((i) => i.taskId));
    const out: WorkingItem[] = [];
    for (const { session: s, of } of threads) {
      if (!running[s.id] || approvals[s.id]?.length || (s.runner === 'cloud' && s.resumeId && waiting.has(s.resumeId))) continue;
      out.push({
        selection: { kind: 'thread', sessionId: s.id, of },
        title: threadTitle(s),
        agent: s.agent?.name ?? null,
        agentId: s.agent?.id ?? null,
        cwd: s.cwd ?? null,
        runner: s.runner,
        since: turnStarted.get(s.id) ?? s.createdAt,
      });
    }
    for (const t of tasks) {
      if (waiting.has(t.taskId)) continue;
      const thread = threads.find(({ session: s }) => s.runner === 'cloud' && s.resumeId === t.taskId);
      if (thread && running[thread.session.id]) continue;
      out.push({
        selection: thread ? { kind: 'thread', sessionId: thread.session.id, of: thread.of } : { kind: 'cloud', item: t, of: t.workspaceId ?? open ?? '' },
        title: taskTitle(t),
        agent: t.agentName,
        agentId: t.agentId || null,
        cwd: null,
        runner: 'cloud',
        since: Date.parse(t.createdAt) || 0,
      });
    }
    return out.sort((a, b) => b.since - a.since);
  }, [sessions, away, running, approvals, tasks, inbox, open]);

  const cloud = working.some((w) => w.runner === 'cloud');
  useEffect(() => {
    if (!cloud) return;
    const t = setInterval(() => void loadInbox(), LOOK_AGAIN_MS);
    return () => clearInterval(t);
  }, [cloud, loadInbox]);
  return working;
}

/** Whether what is open at the side is this task, also as a thread of it. */
export function useShowsTask(open: InboxSelection | null): (taskId: string) => boolean {
  const task = useAppStore((s) => {
    if (open?.kind === 'cloud') return open.item.taskId;
    if (open?.kind !== 'thread') return null;
    const thread = s.sessions.find((x) => x.id === open.sessionId) ?? s.away.find((a) => a.session.id === open.sessionId)?.session;
    return thread?.runner === 'cloud' ? thread.resumeId : null;
  });
  return (taskId) => task === taskId;
}
