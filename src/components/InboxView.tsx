import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import { Dialog } from 'radix-ui';
import { ArrowLeft, ListX, SquarePen } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { config } from '@/lib/config';
import { localInbox, selectionKey, waits, withoutCloud, type InboxSelection, type LocalInboxItem, type WorkingItem } from '@/lib/inbox';
import { EventsScope, useEventPage } from '@/components/eventsScope';
import { eventsView, goTo, goUp, isEvents, stayAt, useHistory, usePlaceIn } from '@/lib/history';
import type { CloudInboxItem } from '@/lib/api';
import { feedRows, useEvents, type EventRow } from '@/lib/events';
import { useShares, type SharedItem } from '@/lib/shares';
import { byAge, useRecent, type RecentThread } from '@/lib/recent';
import { useSteady } from '@/lib/steady';
import { tell } from '@/lib/inboxKeys';
import { InboxNotices, useInboxKeys } from '@/components/InboxKeys';
import { groupStopped, howOften, isStopped, reasonLine, removeStopped, tasksIn, useRemoving, useSeen, type StoppedGroup } from '@/lib/stopped';
import { onItsWay, requestKey, sentLabel, useDecisions } from '@/lib/decisions';
import { dropFix, FIX_COMMANDS, fixText, useFix, type Fix } from '@/lib/fix';
import { causeOf, isFailed, untilText } from '@/lib/failed';
import { taskTitle, threadTitle } from '@/lib/names';
import { visible } from '@/lib/toolCalls';
import { useInboxScope } from '@/lib/inboxScope';
import { useTaskReason } from '@/lib/taskReason';
import { useShowsTask, useWorking } from '@/lib/working';
import type { Runner, Session } from '@/data';
import { ago, exactTime, firstSentence } from '@/components/format';
import { AgentLine, ThisMac, WorkspaceLine } from '@/components/AgentMark';
import { InboxApp, PinnedEverywhere } from '@/components/InboxApps';
import { EventsTable, OpenEvent, PanelHandle, panelWidth, TABLE_AND_PANEL, TickedEvents, useTableLook } from '@/components/EventsView';
import { isBudgetStop, useStopCost } from '@/components/BudgetStop';
import { InboxDetail } from '@/components/InboxDetail';
import { price } from '@/lib/money';
import { senderText, SharedIcon, SharedThread } from '@/components/SharedThread';
import { focusNewTask, NewTask, type CommandContext } from '@/components/NewTask';
import { ThreadsNotice } from '@/components/ThreadSearch';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

/** Threads on this computer that need the user, in every workspace of this server. */
function useLocalInbox(): LocalInboxItem[] {
  const sessions = useAppStore((s) => s.sessions);
  const away = useAppStore((s) => s.away);
  const running = useAppStore((s) => s.running);
  const approvals = useAppStore((s) => s.approvals);
  const cloud = useAppStore((s) => s.cloudInbox);
  const loaded = useAppStore((s) => s.cloudInboxOf !== null);
  return useMemo(() => {
    const here = `aa.sessions:${config.apiBaseUrl}:`;
    const all = [...sessions, ...away.filter((a) => a.scope.startsWith(here)).map((a) => a.session)];
    // One's own thread that failed is news here first; once read it is among the stopped ones.
    return withoutCloud(localInbox(all, running, approvals), cloud.filter((i) => !isFailed(i)), loaded);
  }, [sessions, away, running, approvals, cloud, loaded]);
}

interface Placed<T> {
  item: T;
  /** the workspace it belongs to */
  of: string;
}

export interface InboxState {
  local: Placed<LocalInboxItem>[];
  /** what an agent in AgentArea waits for */
  cloud: Placed<CloudInboxItem>[];
  /** tasks that ended without going through: listed, and counted once until they are seen */
  stopped: StoppedGroup[];
  /** open events by workspace; those already being looked into are listed, not counted */
  events: { of: string; rows: EventRow[] }[];
  /** sessions teammates shared; those opened already are listed, not counted */
  shared: SharedItem[];
  count: number;
  /** events nobody looks into yet, of the streams that notify; not in `count` */
  alerts: number;
  /** by workspace id */
  counts: Record<string, number>;
}

/** What needs the user in every workspace. */
export function useInbox(): InboxState {
  const local = useLocalInbox();
  const cloudAll = useAppStore((s) => s.cloudInbox);
  const leaving = useRemoving((s) => s.leaving);
  const seen = useSeen((s) => s.seen);
  const cloud = useMemo(() => cloudAll.filter((i) => !(isStopped(i) && leaving.includes(i.taskId))), [cloudAll, leaving]);
  const away = useAppStore((s) => s.away);
  const sessions = useAppStore((s) => s.sessions);
  const workspaces = useAppStore((s) => s.workspaces);
  const open = useAppStore((s) => s.workspaceId);
  const connected = useAppStore((s) => s.connection === 'connected');
  const feeds = useEvents((s) => s.feeds);
  const shares = useShares((s) => s.items);
  const opened = useShares((s) => s.opened);
  return useMemo(() => {
    const counts: Record<string, number> = {};
    const add = (of: string, n = 1) => (counts[of] = (counts[of] ?? 0) + n);
    const here = open ?? '';
    // Not in the store's order: it changes with the open workspace.
    const placedLocal = local
      .map((item) => ({ item, of: away.find((a) => a.session.id === item.session.id)?.workspaceId ?? here }))
      .sort((a, b) => byAge(a.item.session, b.item.session));
    const news = new Set(local.map((i) => i.session.runner === 'cloud' && i.session.resumeId));
    const stopped = groupStopped(cloud.filter((i) => isStopped(i) && !(isFailed(i) && news.has(i.taskId))), seen);
    const placedCloud = cloud.filter((i) => !isStopped(i)).map((item) => ({ item, of: item.workspaceId ?? here }));
    const events = connected
      ? workspaces.flatMap((w) => (feeds[w.id] ? [{ of: w.id, rows: feedRows(feeds[w.id], w.id, open, sessions) }] : []))
      : [];
    for (const x of [...placedLocal, ...placedCloud, ...stopped.filter((g) => g.counts)]) add(x.of);
    const alerts = events.reduce((n, e) => n + e.rows.filter((r) => !r.thread).length, 0);
    const shared = connected ? shares : [];
    for (const x of shared) if (x.share && !opened.includes(x.key)) add(x.of);
    return { local: placedLocal, cloud: placedCloud, stopped, events, alerts, shared, counts, count: Object.values(counts).reduce((a, b) => a + b, 0) };
  }, [local, cloud, seen, away, sessions, workspaces, open, connected, feeds, shares, opened]);
}

const RECENT = 8;
/** Groups of stopped tasks before "Show all"; new ones are always there. */
const STOPPED = 5;

/** After a row moved under the pointer, the second click of two isn't meant for it. */
const SETTLE_MS = 400;
/** What acts on its row at once. */
const ROW_ACTION = '[data-remove]';
const rowKey = (el: Element | null | undefined) => el?.closest<HTMLElement>('[data-row]')?.dataset.row ?? null;

/** Set for a row that is no longer there and keeps its place under the pointer: what became of it. */
const OverContext = createContext<string | null>(null);

const LIST_KEY = 'aa.inboxList';
const LIST_DEFAULT = 380;
const LIST_MIN = 320;
const LIST_MAX = 560;

/** The column's own width, kept apart from the sidebar's. */
export const useListWidth = create<{ width: number }>(() => ({ width: Number(localStorage.getItem(LIST_KEY)) || LIST_DEFAULT }));
/** Room for the list and what is open at its side; under it there is only one of the two. */
export const LIST_AND_PANE = 768;

const opened = () => useHistory.getState().inside.inbox as InboxSelection | null | undefined;

/** Arrow keys belong to what is being typed in, or to the open menu. */
const elsewhere = (e: KeyboardEvent) =>
  e.defaultPrevented || !!(e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable=true], [role=menu], [role=dialog]');

interface ColumnProps {
  /** nothing beside it: it takes the whole width */
  alone: boolean;
  /** back to the threads, when there is no rail to do it */
  onLeave?: () => void;
  footer: ReactNode;
}

/** The left column of what is above the workspaces, in place of the sidebar. */
function Column({ title, action, alone, onLeave, footer, children }: ColumnProps & { title: string; action?: ReactNode; children: ReactNode }) {
  const width = useListWidth((s) => s.width);
  const setWidth = (w: number) => useListWidth.setState({ width: w });
  const resize = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    let w = width;
    document.body.classList.add('pane-resizing-row');
    const move = (ev: PointerEvent) => setWidth((w = Math.min(LIST_MAX, Math.max(LIST_MIN, width + ev.clientX - x0))));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('pane-resizing-row');
      localStorage.setItem(LIST_KEY, String(w));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  return (
    <aside style={{ width: alone ? '100%' : width }} className="relative flex shrink-0 flex-col border-r border-border bg-background">
      {/* The window's buttons, the sidebar toggle, Back and Forward lie over this strip. */}
      <div data-tauri-drag-region className="h-[52px] shrink-0" />
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-2 pb-1 pl-4">
        {onLeave && (
          <Button variant="ghost" size="icon-xs" className="-ml-1.5" aria-label="Back to threads" title="Back to threads" onClick={onLeave}>
            <ArrowLeft />
          </Button>
        )}
        <h1 className="min-w-0 flex-1 truncate text-section">{title}</h1>
        {action}
      </div>
      <ThreadsNotice />
      {children}
      <div className="shrink-0 border-t border-border pt-1.5">{footer}</div>
      {!alone && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the list"
          title="Drag to resize · double-click to reset"
          onPointerDown={resize}
          onDoubleClick={() => {
            setWidth(LIST_DEFAULT);
            localStorage.removeItem(LIST_KEY);
          }}
          className="absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize hover:bg-ring/50"
        />
      )}
    </aside>
  );
}

const NO_ROWS = { current: null };
/** The events of one workspace, or ('') of all, as a table, and beside it what is open or chosen for a command. */
export function EventsPage({ of, ...props }: { of: string; onOpenThread: (id: string) => void }) {
  return (
    <EventsScope.Provider value={of}>
      <EventsOf key={of} {...props} />
    </EventsScope.Provider>
  );
}
function EventsOf({ onOpenThread }: { onOpenThread: (id: string) => void }) {
  const { events } = useInbox();
  const page = useEventPage();
  const { scope } = page;
  const view = eventsView(scope);
  const alerts = useMemo(() => events.filter((l) => !scope || l.of === scope).flatMap((l) => l.rows.map((r) => ({ ...r, of: l.of }))), [events, scope]);
  const selected = usePlaceIn<InboxSelection>(view);
  const ticked = page.ticked.length > 0;
  const wanted = useTableLook((s) => s.panel);
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(1000);
  useLayoutEffect(() => {
    const measure = () => setRoom(box.current!.clientWidth);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, []);
  useInboxKeys({ list: NO_ROWS, open: () => {}, remove: () => false });
  const narrow = room < TABLE_AND_PANEL;
  // Without room beside it the marks are only counted, until the user goes on to the command.
  const open = selected && selected.kind !== 'new' ? true : ticked && (!narrow || selected?.kind === 'new');
  return (
    <div ref={box} className="relative flex min-h-0 min-w-0 flex-1 border-t border-border">
      <EventsTable selected={selected} covered={narrow && open} narrow={narrow} alerts={alerts} />
      {open && (
        <div data-events-panel style={narrow ? undefined : { width: panelWidth(wanted, room) }} className={cn('flex flex-col bg-background', narrow ? 'absolute inset-0 z-20' : 'relative shrink-0 border-l border-border')}>
          {!narrow && <PanelHandle room={room} />}
          <InboxPane view={view} onOpenThread={onOpenThread} back={narrow} />
        </div>
      )}
      <InboxNotices />
    </div>
  );
}

/**
 * The left column while the inbox is open, in place of the workspace's sidebar:
 * what needs you in every workspace, and what belongs to all of them. Choosing
 * changes neither the workspace nor the view.
 */
export function InboxList({ alone, onLeave, onNew, footer }: ColumnProps & { /** starts a new task */ onNew: () => void }) {
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connection = useAppStore((s) => s.connection);
  const connected = connection === 'connected';
  const connect = useAppStore((s) => s.connect);
  const loadInbox = useAppStore((s) => s.loadInbox);
  const inboxError = useAppStore((s) => s.inboxError);
  const partly = useInboxScope((s) => s.partly);
  /** connected, but what waits in AgentArea isn't known yet */
  const unknown = useAppStore((s) => s.connection === 'connected' && s.cloudInboxOf === null);
  const workspaces = useAppStore((s) => s.workspaces);
  const inbox = useInbox();
  const working = useWorking();
  const running = useAppStore((s) => s.running);
  const [chosen, setChosen] = useState<string | null>(null);
  // The item itself, not its place in the list: it stays open once handled.
  const selected = usePlaceIn<InboxSelection>('inbox');
  const select = (s: InboxSelection) => goTo('inbox', s);
  /** Going through the list with the arrows is one step, however far. */
  const byKeys = useRef<'no' | 'first' | 'more'>('no');
  const list = useRef<HTMLDivElement>(null);
  const recentAll = useRecent();

  const key = selected && selectionKey(selected);
  // Also when the task was started from here and is open as a thread.
  const showsTask = useShowsTask(selected);
  // Opening a new reply reads it; its row stays where it is until the user leaves it.
  const [opening, setOpening] = useState<Placed<LocalInboxItem> | null>(null);
  const isOpen = (x: Placed<LocalInboxItem>) => key === `thread:${x.item.session.id}`;
  const stays = opening && isOpen(opening) && !running[opening.item.session.id] ? opening : null;
  useEffect(() => {
    if (opening && !stays) setOpening(null);
  }, [opening, stays]);
  const isNew = (x: Placed<LocalInboxItem>) => !waits(x.item);
  const replies = inbox.local.filter((x) => isNew(x) && !isOpen(x));
  if (stays && !inbox.local.some((x) => isOpen(x) && !isNew(x)))
    replies.splice(0, replies.length, ...[...replies, inbox.local.find(isOpen) ?? stays].sort((a, b) => byAge(a.item.session, b.item.session)));

  // A workspace with nothing left has no filter: back to all of them.
  const filters = workspaces.length > 1 ? workspaces.filter((w) => inbox.counts[w.id] || stays?.of === w.id || inbox.stopped.some((g) => g.of === w.id)) : [];
  const only = filters.some((w) => w.id === chosen) ? chosen : null;
  const shown = <T extends { of: string }>(l: T[]) => (only ? l.filter((x) => x.of === only) : l);
  const waitingNow = shown(inbox.local.filter((x) => !isNew(x)));
  const newsNow = shown(replies);
  const cloudNow = shown(inbox.cloud);
  const stoppedAll = shown(inbox.stopped);
  const [everyGroup, setEveryGroup] = useState(false);
  const stoppedNow = everyGroup ? stoppedAll : stoppedAll.filter((g, i) => i < STOPPED || g.fresh || g.runs.some((t) => showsTask(t.taskId)));
  const busyNow = working.filter((x) => !only || x.selection.of === only);
  const sharedNow = shown(inbox.shared);
  const emptyNow = inbox.count === 0 && !stays;

  const listed = new Set([...inbox.local.filter((x) => !isNew(x)).map((x) => x.item.session.id), ...replies.map((x) => x.item.session.id), ...working.flatMap((x) => (x.selection.kind === 'thread' ? [x.selection.sessionId] : []))]);
  const tasks = new Set([...inbox.cloud.map((x) => x.item.taskId), ...inbox.stopped.flatMap((g) => g.runs.map((t) => t.taskId))]);
  // The same threads whatever is listed above: one that moves there leaves no room for another to come in.
  const recentNow = shown(recentAll)
    .slice(0, RECENT)
    .filter(({ session: x }) => !listed.has(x.id) && !(x.runner === 'cloud' && x.resumeId && tasks.has(x.resumeId)));

  const next = { filters, waiting: waitingNow, news: newsNow, cloud: cloudNow, stopped: stoppedNow, busy: busyNow, shared: sharedNow, empty: emptyNow, recent: recentNow };
  const order = JSON.stringify([
    filters.length > 0,
    emptyNow,
    waitingNow.map((x) => [x.item.session.id, x.item.approval?.id]),
    cloudNow.map((x) => [x.item.taskId, x.item.escalationId]),
    sharedNow.map((x) => x.key),
    busyNow.map((x) => selectionKey(x.selection)),
    newsNow.map((x) => x.item.session.id),
    stoppedNow.map((g) => g.key),
    recentNow.map((x) => x.session.id),
  ]);
  const { waiting, news, cloud, stopped, busy, shared, empty, recent, filters: filtersShown } = useSteady(next, order, list, ROW_ACTION);

  const decisions = useDecisions();
  // What stands where: the rows in their order.
  const places = JSON.stringify([shared.length, waiting.map((x) => x.item.session.id), cloud.map((x) => x.item.taskId), news.map((x) => x.item.session.id), stopped.map((g) => g.key), busy.map((x) => selectionKey(x.selection)), only]);
  const movedAt = useRef(0);
  useLayoutEffect(() => {
    movedAt.current = Date.now();
  }, [places]);
  /** The row the user moved the pointer to. */
  const aim = useRef<{ x: number; y: number; row: string | null }>({ x: -1, y: -1, row: null });
  const wheeled = useRef(0);
  const removed = useRef(new Set<string>());
  /** A click on the button of a row counts for the row the user aimed at, not for one that came there since. */
  const guard = (e: ReactMouseEvent) => {
    const button = (e.target as HTMLElement).closest<HTMLElement>(`${ROW_ACTION}, [data-over]`);
    if (!button) return;
    const row = rowKey(button);
    const strange = e.detail > 0 && aim.current.row !== null && aim.current.row !== row;
    if (strange || Date.now() - movedAt.current < SETTLE_MS || button.closest('[data-over]')) {
      e.preventDefault();
      e.stopPropagation();
      if (strange) {
        aim.current.row = row;
        movedAt.current = Date.now();
      }
      return;
    }
    if (row) removed.current.add(row);
  };
  const there = new Set([
    ...waitingNow.map((x) => `${selectionKey({ kind: 'thread', sessionId: x.item.session.id, of: x.of })}\n${x.item.approval?.id ?? ''}`),
    ...newsNow.map((x) => `${selectionKey({ kind: 'thread', sessionId: x.item.session.id, of: x.of })}\n`),
    ...stoppedNow.map((g) => `stopped:${g.key}\n`),
  ]);
  /** What became of a row that is only kept in its place, or is on its way there. */
  const over = (id: string, asks = '') => {
    const row = `${id}\n${asks}`;
    const answer = asks ? decisions[requestKey(id.replace(/^thread:/, ''), asks)] : undefined;
    if (there.has(row)) return answer && onItsWay(answer) ? sentLabel(answer) : null;
    return answer ? sentLabel(answer) : removed.current.has(id) ? 'Dismissed' : 'Done';
  };

  const rows = [
    ...recent.map((x) => ({ of: x.of, ...ofThread(x.session) })),
    ...news.map((x) => ({ of: x.of, ...ofThread(x.item.session) })),
    ...waiting.map((x) => ({ of: x.of, ...ofThread(x.item.session) })),
    ...cloud.map((x) => ({ of: x.of, runner: 'cloud' as const, agentId: x.item.agentId, title: taskTitle(x.item) })),
    ...stopped.map((g) => ({ of: g.of, runner: 'cloud' as const, agentId: g.runs[0].agentId, title: taskTitle(g.runs[0]) })),
    ...busy.map((x) => ({ of: x.selection.of, runner: x.runner, agentId: x.agentId, title: x.title })),
  ];
  const looks = rows.map((x) => lookOf(x.of, x.runner, x.agentId, x.title));
  const about = { twins: new Set(looks.filter((x, i) => looks.indexOf(x) !== i)) };

  const pick = (s: InboxSelection) => ({ on: selectionKey(s) === key, id: selectionKey(s), onSelect: () => (byKeys.current === 'more' ? stayAt('inbox', s) : select(s)) });

  const settle = useAppStore((s) => s.settle);
  const unsettle = useAppStore((s) => s.unsettle);
  /** Takes what is open out of the inbox, for a moment only so that it can be undone. */
  const remove = (): boolean => {
    // As it was before it was opened, which read it.
    const at = stays ?? inbox.local.find(isOpen);
    if (at && !at.item.approval) {
      const { id, readCount, asks } = at.item.session;
      settle(id);
      setOpening(null);
      tell({ text: 'Dismissed', action: { label: 'Undo', run: () => unsettle(id, { readCount, asks }) } });
      return true;
    }
    const group = inbox.stopped.find((g) => g.runs.some((t) => showsTask(t.taskId)));
    if (!group) return false;
    removeStopped(group.runs);
    return true;
  };
  // Where the keys last led: from there on they go on with the same step.
  const moving = useRef<unknown>(null);
  const openRow = (row: HTMLElement) => {
    byKeys.current = moving.current && moving.current === opened() ? 'more' : 'first';
    row.click();
    byKeys.current = 'no';
    moving.current = opened();
  };
  useInboxKeys({ list, open: openRow, remove });

  // Opened with nothing chosen: the first that waits, unless the user is doing something already.
  const looking = useRef(!alone && !selected);
  useEffect(() => {
    if (!looking.current) return;
    const stop = () => (looking.current = false);
    if (opened()) return void stop();
    const first = list.current?.querySelector<HTMLElement>('[data-queue=waits] [data-inbox-row]');
    if (first) {
      stop();
      const s = waiting[0] ? ({ kind: 'thread', sessionId: waiting[0].item.session.id, of: waiting[0].of } as const) : ({ kind: 'cloud', item: cloud[0].item, of: cloud[0].of } as const);
      stayAt('inbox', s satisfies InboxSelection);
      first.focus({ preventScroll: true });
      return;
    }
    if (!unknown) return void stop();
    window.addEventListener('pointerdown', stop, true);
    window.addEventListener('keydown', stop, true);
    return () => {
      window.removeEventListener('pointerdown', stop, true);
      window.removeEventListener('keydown', stop, true);
    };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (elsewhere(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && opened()) goUp('inbox');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <Column
      title="Inbox"
      alone={alone}
      onLeave={onLeave}
      footer={footer}
      action={
        <Button variant="ghost" size="xs" title="New task (⌘T)" onClick={onNew}>
          <SquarePen /> New task
        </Button>
      }
    >
        <ListContext.Provider value={about}>
          <PinnedEverywhere />
          {filtersShown.length > 0 && (
            <div className="flex h-10 shrink-0 items-center border-b border-border px-2">
              <SegmentedControl
                label="Workspace"
                value={only ?? ''}
                onChange={(v) => setChosen(v || null)}
                items={[
                  { value: '', label: 'All', count: inbox.count || undefined },
                  ...filtersShown.map((w) => ({ value: w.id, label: <span className="max-w-32 truncate">{w.name}</span>, count: inbox.counts[w.id] })),
                ]}
              />
            </div>
          )}
          <div
            ref={list}
            data-scroll="inbox"
            className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek"
            onPointerMove={(e) => {
              // Sent as well when the rows move under a pointer that rests.
              if (e.clientX !== aim.current.x || e.clientY !== aim.current.y) aim.current = { x: e.clientX, y: e.clientY, row: rowKey(e.target as Element) };
            }}
            onWheel={() => (wheeled.current = Date.now())}
            onScroll={() => {
              if (Date.now() - wheeled.current < 500) aim.current.row = rowKey(document.elementFromPoint(aim.current.x, aim.current.y));
            }}
            onClickCapture={guard}
          >
            {signedIn && !connected && (
              <p className="border-b border-border px-4 py-2.5 text-caption text-muted-foreground">
                {connection === 'connecting' ? (
                  'Connecting to AgentArea…'
                ) : (
                  <>
                    Offline: tasks from AgentArea aren’t shown.{' '}
                    <button className="text-link underline-offset-2 hover:underline" onClick={() => void connect()}>
                      Try again
                    </button>
                  </>
                )}
              </p>
            )}
            {connected && inboxError && (
              <p role="alert" title={inboxError} className="border-b border-border px-4 py-2.5 text-caption text-muted-foreground">
                {unknown ? 'What waits on you in AgentArea couldn’t be loaded.' : 'The list couldn’t be updated: it may be out of date.'}{' '}
                <button className="text-link underline-offset-2 hover:underline" onClick={() => void loadInbox()}>
                  Try again
                </button>
              </p>
            )}
            {connected && !inboxError && partly.length > 0 && (
              <p role="alert" className="border-b border-border px-4 py-2.5 text-caption text-muted-foreground">
                Not everything in {partly.map((id) => workspaces.find((w) => w.id === id)?.name ?? 'a workspace').join(', ')} could be loaded.{' '}
                <button className="text-link underline-offset-2 hover:underline" onClick={() => void loadInbox()}>
                  Try again
                </button>
              </p>
            )}
            {empty && unknown && !inboxError && <p className="border-b border-border px-4 py-2.5 text-caption text-muted-foreground">Loading what waits on you…</p>}
            {empty && !unknown && !inboxError && (
              <p className="border-b border-border px-4 py-2.5 text-caption text-muted-foreground">Nothing waits on you</p>
            )}
            {waiting.length + cloud.length > 0 && (
              <Section title="Waiting for you" queue="waits" count={waiting.length + cloud.length}>
                {waiting.map(({ item, of }) => {
                  const row = pick({ kind: 'thread', sessionId: item.session.id, of });
                  return (
                    <OverContext key={`${item.session.id}:${item.approval?.id ?? ''}`} value={over(row.id, item.approval?.id)}>
                      <LocalRow item={item} of={of} {...row} />
                    </OverContext>
                  );
                })}
                {cloud.map(({ item, of }) => (
                  <CloudRow key={item.taskId} item={item} of={of} {...pick({ kind: 'cloud', item, of })} on={showsTask(item.taskId)} />
                ))}
              </Section>
            )}
            {shared.length > 0 && (
              <Section title="Shared with you" count={shared.length}>
                {shared.map((x) => (
                  <SharedRow key={x.key} item={x} {...pick({ kind: 'shared', key: x.key, of: x.of })} />
                ))}
              </Section>
            )}
            {busy.length > 0 && (
              <Section title="Working" count={busy.length}>
                {busy.map((x) => (
                  <WorkingRow key={selectionKey(x.selection)} item={x} {...pick(x.selection)} />
                ))}
              </Section>
            )}
            {news.length > 0 && (
              <Section title="New replies" queue="news" count={news.length}>
                {news.map((x) => {
                  const row = pick({ kind: 'thread', sessionId: x.item.session.id, of: x.of });
                  const open = () => {
                    setOpening(x);
                    row.onSelect();
                  };
                  return (
                    <OverContext key={x.item.session.id} value={over(row.id)}>
                      <LocalRow item={x.item} of={x.of} {...row} onSelect={open} onRemoved={() => setOpening(null)} />
                    </OverContext>
                  );
                })}
              </Section>
            )}
            {stopped.length > 0 && (
              <Section title="Stopped" queue="stopped" action={<ClearStopped groups={stoppedAll} where={only ? workspaces.find((w) => w.id === only)?.name : undefined} />}>
                <NotRemoved />
                {stopped.map((g) => {
                  const row = pick({ kind: 'cloud', item: g.runs[0], of: g.of });
                  const on = g.runs.some((t) => showsTask(t.taskId));
                  // The run that is open stays open: another one is chosen beside.
                  return (
                    <OverContext key={g.key} value={over(`stopped:${g.key}`)}>
                      <StoppedRow group={g} {...row} id={`stopped:${g.key}`} on={on} onSelect={() => !on && row.onSelect()} />
                    </OverContext>
                  );
                })}
                {(everyGroup || stoppedAll.length > stopped.length) && (
                  <button
                    aria-expanded={everyGroup}
                    className="flex h-8 w-full items-center border-b border-border px-4 text-caption text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    onClick={() => setEveryGroup(!everyGroup)}
                  >
                    {everyGroup ? 'Show fewer' : `Show all ${tasksIn(stoppedAll.flatMap((g) => g.runs))} tasks`}
                  </button>
                )}
              </Section>
            )}
            {recent.length > 0 && (
              <Section title="Recent">
                {recent.map((x) => (
                  <RecentRow key={x.session.id} item={x} {...pick({ kind: 'thread', sessionId: x.session.id, of: x.of })} />
                ))}
              </Section>
            )}
          </div>
        </ListContext.Provider>
    </Column>
  );
}

/** What is chosen in the column: a conversation, a shared session, an event, an app pinned to all workspaces; else the start of a new task. */
export function InboxView(props: Parameters<typeof InboxPane>[0]) {
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <InboxPane {...props} />
      <InboxNotices />
    </div>
  );
}

function InboxPane({
  view,
  onOpenThread,
  back,
  onShowList,
}: {
  view: 'inbox' | 'events' | 'workspace-events';
  onOpenThread: (id: string) => void;
  /** the window has no room for the list beside it */
  back: boolean;
  /** given while the list is folded away */
  onShowList?: () => void;
}) {
  const inbox = useInbox();
  // The item itself, not its place in the list: it stays open once handled.
  const selected = usePlaceIn<InboxSelection>(view);
  const close = () => goUp(view);
  const started = (s: InboxSelection) => goTo(view, s);
  const unknown = useAppStore((s) => s.connection === 'connected' && s.cloudInboxOf === null);
  // Ready to write as soon as it opens.
  const opening = useRef(true);
  useEffect(() => {
    if (opening.current && view === 'inbox' && !back && !opened()) focusNewTask();
    opening.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on opening
  }, []);
  // The list may know it by now in a newer state.
  const fresh = selected?.kind === 'cloud' ? [...inbox.cloud, ...inbox.stopped.flatMap((g) => g.runs.map((item) => ({ item, of: g.of })))].find((x) => x.item.taskId === selected.item.taskId) : undefined;
  const linked = useShares((s) => s.linked);
  const show = useShares((s) => s.show);
  useEffect(() => {
    if (!show || view !== 'inbox') return;
    stayAt('inbox', { kind: 'shared', key: show, of: useShares.getState().linked?.of ?? '' } satisfies InboxSelection);
    useShares.setState({ show: null });
  }, [show, view]);
  const openShare = selected?.kind === 'shared' ? [...inbox.shared, ...(linked ? [linked] : [])].find((x) => x.key === selected.key) : undefined;
  const open: InboxSelection | null = fresh ? { kind: 'cloud', item: fresh.item, of: fresh.of } : selected;

  const showList = onShowList && (
    <Button variant="outline" size="sm" onClick={onShowList}>
      Show the list
    </Button>
  );
  const start = !open || open.kind === 'new';
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {back && (
        <div className="flex shrink-0 border-b border-border p-1.5">
          <Button variant="ghost" size="sm" onClick={close}>
            <ArrowLeft /> {isEvents(view) ? 'Events' : 'Inbox'}
          </Button>
        </div>
      )}
      {start && isEvents(view) ? (
        <TickedEvents onStarted={started} />
      ) : start ? (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
          <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-center px-6 pt-6 pb-20">
            <h2 className="mb-5 text-center text-xl font-bold">What should we work on?</h2>
            <Start onStarted={started} />
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-caption text-muted-foreground">
              {onShowList && !unknown && inbox.count === 0 && 'Nothing waits on you'}
              {showList}
            </div>
          </div>
        </div>
      ) : open.kind === 'app' || open.kind === 'plugin' ? (
        <InboxApp open={open} onClose={close} />
      ) : open.kind === 'event' ? (
        <OpenEvent key={open.id} id={open.id} onClose={close} onStarted={started} />
      ) : open.kind !== 'shared' ? (
        <InboxDetail key={selectionKey(open)} item={open} onClose={close} onOpenFull={onOpenThread} />
      ) : openShare ? (
        <SharedThread
          key={openShare.key}
          item={openShare}
          onClose={close}
          onStarted={(sessionId) => goTo(view, { kind: 'thread', sessionId, of: openShare.of } satisfies InboxSelection)}
        />
      ) : (
        <p className="m-auto text-control text-muted-foreground">This session is no longer shared</p>
      )}
    </div>
  );
}

/** What a row needs to be chosen. */
interface Pick {
  on: boolean;
  id: string;
  onSelect: () => void;
}

/** What the rows of the list need to know of each other. */
const ListContext = createContext<{
  /** runs that look the same: the same agent and title */
  twins: Set<string>;
}>({ twins: new Set() });

const lookOf = (of: string, runner: Runner, agent: string | null | undefined, title: string) => [of, runner, agent ?? '', title].join('\n');

/** What every row says of its work, each thing in its place. */
function useAgentRow({ of, runner, agentId, agent, cwd, title, full }: { /** the text the title is short for */ full?: string; of: string; runner: Runner; agentId?: string | null; agent?: string | null; cwd?: string | null; title: string }) {
  const { twins } = useContext(ListContext);
  return {
    of,
    title,
    full,
    who: <AgentLine runner={runner} agentId={agentId} name={agent} />,
    slot: <ThisMac runner={runner} cwd={cwd} />,
    exact: twins.has(lookOf(of, runner, agentId, title)),
  };
}
const ofThread = (s: Session) => ({ runner: s.runner, agentId: s.agent?.id, agent: s.agent?.name, cwd: s.cwd, title: threadTitle(s), full: s.messages.find((m) => m.role === 'user')?.text });

function SharedRow({ item, ...pick }: { item: SharedItem } & Pick) {
  const { share } = item;
  const seen = useShares((s) => s.opened.includes(item.key));
  return (
    <Row
      {...pick}
      of={item.of}
      title={share?.title ?? 'A shared session that can’t be opened'}
      status={!seen && share?.purpose === 'take' && <StatusIndicator kind="attention">To take over</StatusIndicator>}
      time={share?.sentAt}
      who={
        <>
          <SharedIcon className="mr-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{senderText(item)}</span>
        </>
      }
    />
  );
}

/** In the place of the time, while the pointer is on the row or the focus on this. The task itself goes nowhere. */
function RemoveButton({ title, onClick }: { title: string; onClick: () => void }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-remove
            aria-label={`Dismiss “${title}”`}
            onClick={onClick}
            className="pointer-events-auto absolute top-1/2 right-0 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground opacity-0 outline-none group-hover/row:opacity-100 hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ListX aria-hidden className="size-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Takes it out of the inbox. E</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** The start screen; about a stopped task when the user came from there. */
function Start({ onStarted }: { onStarted: (s: InboxSelection) => void }) {
  const fix = useFix((s) => s.fix);
  const context = useMemo(() => (fix ? aboutFix(fix) : undefined), [fix]);
  return <NewTask key={fix ? 'fix' : 'inbox'} slot={fix ? 'fix' : 'inbox'} context={context} onStarted={onStarted} />;
}
const aboutFix = (fix: Fix): CommandContext => ({
  key: fix.taskId,
  label: `Stopped: ${fix.name}`,
  title: fix.name,
  note: fix.reason ? reasonLine(fix.reason) : undefined,
  of: [fix.of],
  ready: FIX_COMMANDS,
  leave: 'Leave the task out',
  onClear: focusNewTask,
  build: async (command) => ({ text: fixText(command, fix), title: `Fix: ${fix.name}` }),
  onSent: () => void dropFix(),
});

/** All stopped tasks that were listed when it was pressed, after a question. */
function ClearStopped({ groups, where }: { groups: StoppedGroup[]; /** the workspace they are limited to */ where?: string }) {
  const [asked, setAsked] = useState<CloudInboxItem[] | null>(null);
  const now = groups.flatMap((g) => g.runs);
  const n = asked?.length ?? 0;
  const works = tasksIn(asked ?? []);
  return (
    <Dialog.Root open={!!asked} onOpenChange={(o) => setAsked(o ? now : null)}>
      <Dialog.Trigger asChild>
        <Button variant="ghost" size="xs" className="-mr-2 text-muted-foreground">
          Clear all
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50" />
        <Dialog.Content role="alertdialog" className="fixed top-1/2 left-1/2 z-50 w-[400px] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
          <Dialog.Title className="text-control">
            Dismiss {works} stopped {works === 1 ? 'task' : 'tasks'}
            {where && ` of ${where}`}?
          </Dialog.Title>
          <Dialog.Description className="mt-1.5 text-compact text-muted-foreground">{n > works ? `That is ${n} runs. They` : 'They'} go out of the inbox and stay in AgentArea.</Dialog.Description>
          <div className="mt-4 flex justify-end gap-2">
            <Dialog.Close asChild>
              <Button size="sm" variant="outline">
                Cancel
              </Button>
            </Dialog.Close>
            <Button
              size="sm"
              onClick={() => {
                if (asked) removeStopped(asked);
                setAsked(null);
              }}
            >
              Dismiss
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** What of it didn't go through the last time. */
function NotRemoved() {
  const failed = useRemoving((s) => s.failed);
  if (!failed) return null;
  const n = failed.items.length;
  return (
    <p role="alert" title={failed.error} className="border-b border-border px-4 py-2 text-caption text-muted-foreground">
      {n} stopped {n === 1 ? 'task' : 'tasks'} couldn’t be dismissed.{' '}
      <button className="text-link underline-offset-2 hover:underline" onClick={() => removeStopped(failed.items)}>
        Try again
      </button>
    </p>
  );
}

function StoppedRow({ group: { runs, of, fresh, cause }, ...pick }: { group: StoppedGroup } & Pick) {
  const [last] = runs;
  const reason = useTaskReason(last);
  const until = untilText(cause);
  const why = cause ? [cause.title, until].filter(Boolean).join(' ') : (causeOf(last)?.title ?? (reason && reasonLine(reason)));
  const row = useAgentRow({ of, runner: 'cloud', agentId: last.agentId, agent: last.agentName, title: cause?.title ?? taskTitle(last), full: why || last.description });
  const { did, times, when } = howOften(runs);
  const often = runs.length > 1;
  return (
    <Row
      {...pick}
      {...row}
      exact={false}
      unread={fresh}
      time={last.createdAt}
      slot={
        (often || until) && (
          <span title={often ? [`${did === 'failed' ? 'Failed' : 'Stopped'} ${times}`, when, until && `The limit holds ${until}`].filter(Boolean).join('. ') : undefined} className="pointer-events-auto tabular-nums">
            {often ? times : until}
          </span>
        )
      }
      onRemove={() => removeStopped(runs)}
    />
  );
}

const NEEDS_YOU = <StatusIndicator kind="attention">Needs you</StatusIndicator>;
const FAILED = <StatusIndicator kind="failed">Failed</StatusIndicator>;

function LocalRow({ item, of, onRemoved, ...pick }: { item: LocalInboxItem; of: string; onRemoved?: () => void } & Pick) {
  const settle = useAppStore((s) => s.settle);
  const { session, kind, approval } = item;
  const sent = useDecisions((s) => (approval ? s[requestKey(session.id, approval.id)] : undefined));
  const row = useAgentRow({ of, ...ofThread(session) });
  return (
    <Row
      {...pick}
      {...row}
      time={session.createdAt}
      status={kind === 'failed' ? FAILED : sent ? sentLabel(sent) : waits(item) && NEEDS_YOU}
      unread={kind === 'reply' || kind === 'failed'}
      waiting={waits(item)}
      onRemove={approval ? undefined : () => (settle(session.id), onRemoved?.())}
    />
  );
}

function CloudRow({ item, of, ...pick }: { item: CloudInboxItem; of: string } & Pick) {
  const row = useAgentRow({ of, runner: 'cloud', agentId: item.agentId, agent: item.kind === 'tool_call' && item.agentName ? visible(item.agentName) : item.agentName, title: taskTitle(item), full: item.description });
  const stop = isBudgetStop(item) ? item : null;
  const known = useStopCost(stop);
  const cost = stop && known?.cost && known.cost.total > 0 ? known.cost : null;
  return (
    <Row
      {...pick}
      {...row}
      full={cost && known?.limit ? `Stopped at its ${price(known.limit, cost.currency)} limit. ${item.description}` : row.full}
      slot={cost && <span className="tabular-nums">{price(cost.total, cost.currency)}</span>}
      status={NEEDS_YOU}
      waiting
      time={item.createdAt}
    />
  );
}

function WorkingRow({ item, ...pick }: { item: WorkingItem } & Pick) {
  const row = useAgentRow({ ...item, of: item.selection.of, title: item.title });
  return (
    <Row
      {...pick}
      {...row}
      time={item.since}
    />
  );
}

function RecentRow({ item: { session, of }, ...pick }: { item: RecentThread } & Pick) {
  const row = useAgentRow({ of, ...ofThread(session) });
  // It ended badly: that stays worth knowing after it was seen.
  const failed = session.messages[session.messages.length - 1]?.role === 'error';
  return <Row {...pick} {...row} time={session.createdAt} status={failed && FAILED} />;
}

export function Section({ title, queue, count, where, action, children }: { title: string; /** the keys go through these one after another */ queue?: 'waits' | 'news' | 'stopped'; count?: number; where?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section data-queue={queue}>
      <h2 className="sticky top-0 z-10 flex h-8 items-center gap-1.5 border-b border-border bg-sidebar px-4 text-caption text-muted-foreground">
        <span className="truncate font-medium text-foreground">{title}</span>
        {where && <span className="shrink-0 truncate">{where}</span>}
        {count !== undefined && <span className="tabular-nums">{count}</span>}
        {action && <span className="ml-auto shrink-0">{action}</span>}
      </h2>
      <div>{children}</div>
    </section>
  );
}

/**
 * One line of the inbox: three lines, each with one thing at the left, which is
 * cut, and one at the right, which never is. All rows are as high as each
 * other; what there isn't leaves its place empty. With `onSelect` it can be
 * chosen, by a click or the arrow keys.
 */
function Row({
  on,
  id,
  onSelect,
  of,
  title,
  full,
  status,
  time,
  exact,
  who,
  slot,
  unread,
  waiting,
  onRemove: remove,
}: Partial<Pick> & {
  /** the workspace */
  of: string;
  title: string;
  /** the row's tooltip: what the title is short for, or why it stopped */
  full?: string;
  /** in place of the time */
  status?: ReactNode;
  time?: string | number;
  /** the time to the minute: its age doesn't tell it from another */
  exact?: boolean;
  /** who works, or who sent it */
  who: ReactNode;
  /** how often, until when, or where */
  slot?: ReactNode;
  /** new since the user last looked */
  unread?: boolean;
  /** it stands still until the user answers */
  waiting?: boolean;
  onRemove?: () => void;
}) {
  const over = useContext(OverContext);
  const onRemove = over ? undefined : remove;
  const name = firstSentence(title) || title;
  const line = 'flex h-[1.125rem] min-w-0 items-center gap-1.5 text-caption text-muted-foreground';
  return (
    <div
      data-row={id}
      data-over={over ?? undefined}
      className={cn('group/row relative h-[4.5rem] border-b border-border px-4 py-1.5 transition-colors', over ? 'opacity-50' : on ? 'bg-accent' : onSelect && 'hover:bg-accent/50')}
      // What lies over the row's button (a mark with its tooltip) is a part of the row too.
      onClick={onSelect && !over ? ((e) => !(e.target as HTMLElement).closest('button, a') && e.currentTarget.querySelector<HTMLElement>('[data-inbox-row]')?.click()) : undefined}
    >
      {onSelect && !over && (
        <button
          type="button"
          data-inbox-row={id}
          aria-current={on}
          aria-label={name}
          title={full && full.trim() !== name ? (full.length > 600 ? `${full.slice(0, 600)}…` : full) : undefined}
          onClick={(e) => {
            onSelect();
            // WebKit gives a clicked button no focus: a page beside would keep the keys.
            e.currentTarget.focus({ preventScroll: true });
          }}
          className="absolute inset-0 scroll-mt-9 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      )}
      <div className="pointer-events-none relative">
        <div className={line}>
          <WorkspaceLine of={of} />
          <span className="relative ml-auto flex h-full min-w-6 shrink-0 items-center justify-end pl-1">
            <span
              title={time === undefined ? undefined : exactTime(time)}
              className={cn('tabular-nums', (over || status) && 'text-foreground', onRemove && 'group-hover/row:opacity-0 group-has-[[data-remove]:focus-visible]/row:opacity-0')}
            >
              {over ?? (status || (time !== undefined && (exact ? exactTime(time) : ago(time))))}
            </span>
            {onRemove && <RemoveButton title={name} onClick={onRemove} />}
          </span>
        </div>
        <p className={cn('mt-0.5 h-5 truncate text-control/5', unread || waiting ? 'font-semibold' : 'font-normal')}>
          {unread && <span className="sr-only">New: </span>}
          {name}
        </p>
        <div className={cn(line, 'mt-0.5')}>
          {who}
          <span className="ml-auto flex shrink-0 items-center pl-1">{slot}</span>
        </div>
      </div>
    </div>
  );
}
