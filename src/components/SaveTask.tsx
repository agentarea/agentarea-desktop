/** In a finished cloud thread's header: keep what was asked as a saved task. */
import { BookmarkPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { Session } from '@/data';
import { threadTitle } from '@/lib/names';
import { useAppStore } from '@/store';
import { useTaskDialog } from '@/lib/taskDialog';
import { useRefused } from '@/lib/tasks';

export function SaveTaskButton({ session, of }: { session: Session; /** its workspace, when it isn't the open one */ of?: string }) {
  const here = useAppStore((s) => s.workspaceId);
  const connected = useAppStore((s) => s.connection === 'connected');
  const running = useAppStore((s) => !!s.running[session.id]);
  const refused = useRefused((s) => !!(session.agent && s.refused[`save:${session.agent.id}`]));
  const last = session.messages[session.messages.length - 1];
  const taskId = session.runner === 'cloud' ? session.resumeId : null;
  const where = of ?? here;
  if (!taskId || !where || !connected || refused || running || last?.role !== 'assistant') return null;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="Save as task"
      title="Save as task: run it again or on a schedule"
      onClick={() => useTaskDialog.setState({ open: { kind: 'save', of: where, taskId, title: threadTitle(session) } })}
    >
      <BookmarkPlus />
    </Button>
  );
}
