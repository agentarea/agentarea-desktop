/** The same Events are shown twice: of all workspaces, and of the open one. This is which of the two it is. */
import { createContext, useContext, useMemo } from 'react';
import { WorkspaceChip } from '@/components/AgentMark';
import { pageOf, partsOf, useEventStream, type Filter, type Scope } from '@/lib/eventStream';
import { eventsView } from '@/lib/history';

/** '' for all workspaces */
export const EventsScope = createContext<Scope>('');
export const useScope = () => useContext(EventsScope);
/** The view this page is, for going somewhere in it. */
export const useEventsView = () => eventsView(useScope());

/** What this page shows, and what can be done with it. */
export function useEventPage() {
  const scope = useScope();
  const page = useEventStream((s) => pageOf(s, scope));
  const all = useEventStream((s) => s.parts);
  const { filter } = page;
  const parts = useMemo(() => partsOf(all, scope, filter), [all, scope, filter]);
  const does = useMemo(() => {
    const s = useEventStream.getState();
    return {
      setFilter: (f: Partial<Filter>) => s.setFilter(scope, f),
      recall: (workspaces: string[]) => s.recall(scope, workspaces),
      tick: (workspaces: string[], now?: boolean | 'opened') => s.tick(scope, workspaces, now),
      loadOlder: () => s.loadOlder(scope),
      showNew: () => s.showNew(scope),
      setPaused: (on: boolean) => s.setPaused(scope, on),
      setTicked: (ids: string[]) => s.setTicked(scope, ids),
    };
  }, [scope]);
  return { scope, ...page, parts, ...does };
}

/** Whose an event is, where they are of several. */
export const EventWorkspace = ({ of }: { of: string }) => (useScope() ? null : <WorkspaceChip of={of} />);
