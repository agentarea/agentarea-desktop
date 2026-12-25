import { useEffect, useState } from 'react';
import { placeOf, taskError, type CloudInboxItem } from './api';

/** Asked once per task and status while the app runs. */
const reasons = new Map<string, Promise<string | null>>();

function taskReason(item: CloudInboxItem): Promise<string | null> {
  const key = `${placeOf(item)}/${item.taskId}:${item.status}`;
  let reason = reasons.get(key);
  if (!reason) {
    reason = taskError(item).catch((e) => {
      console.warn('loading why a task stopped failed:', e);
      reasons.delete(key);
      return null;
    });
    reasons.set(key, reason);
  }
  return reason;
}

/** Why a stopped task stands still, or null. A failed one brings it along. */
export function useTaskReason(item: CloudInboxItem): string | null {
  const [reason, setReason] = useState<string | null>(null);
  const stopped = item.kind === 'task' && (item.status === 'blocked' || item.status === 'waiting_for_continuation');
  useEffect(() => {
    setReason(null);
    if (!stopped) return;
    let live = true;
    void taskReason(item).then((r) => live && setReason(r));
    return () => {
      live = false;
    };
    // Every refresh of the list makes new items for the same tasks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopped, item.taskId, item.status, item.workspaceSlug]);
  return item.status === 'failed' ? (item.error ?? null) : reason;
}
