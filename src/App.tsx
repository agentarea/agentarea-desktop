import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Workspace } from '@/lib/api';
import {
  AppWindow,
  Columns2,
  FileText,
  Inbox,
  Bell,
  KeyRound,
  LayoutGrid,
  ListTodo,
  LogOut,
  Moon,
  PanelLeft,
  Pencil,
  Radio,
  Settings,
  SquarePen,
  Sun,
  X,
} from 'lucide-react';
import { CostChip } from '@/components/CostChip';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AgentMark } from '@/components/AgentMark';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { LoginScreen } from '@/components/LoginScreen';
import { UpdateBanner } from '@/components/UpdateBanner';
import { ConnectDialog } from '@/components/ConnectDialog';
import { ShareDialog, ShareLinkPrompt } from '@/components/ShareDialog';
import { ThreadResults, ThreadSearchField, ThreadsNotice } from '@/components/ThreadSearch';
import { manageNotifications, watchForNotifications } from '@/lib/notify';
import { NotifyPrompt, NotifyWatch } from '@/components/NotifyPrompt';
import { DragLayer, SplitView, startPaneDrag, startThreadDrag, useContentTitle } from '@/components/SplitView';
import { useAppsAttention, useAppsScreen } from '@/components/AppsPanel';
import { ViewBoundary } from '@/components/ErrorBoundary';
import { EventsPage, InboxList, InboxView, LIST_AND_PANE, useInbox, useListWidth } from '@/components/InboxView';
import { focusNewTask } from '@/components/NewTask';
import { closeOnScreen } from '@/lib/sidePanel';
import { AppView } from '@/components/AppView';
import { EntityIcon } from '@/components/EntityIcon';
import { usePinnedApps } from '@/lib/pinnedApps';
import { FilesView } from '@/components/FilesView';
import { TaskDialogs } from '@/components/TaskDialogs';
import { TasksView } from '@/components/TasksView';
import { CatalogView } from '@/components/CatalogView';
import type { CatalogItem } from '@/data';
import { SecretsView } from '@/components/SecretsView';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { Button } from '@/components/ui/button';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import { watchShareLinks, watchShares } from '@/lib/shares';
import { useKnownWorkspaces } from '@/lib/allAgents';
import { useEvents } from '@/lib/events';
import { pageOf, useEventStream } from '@/lib/eventStream';
import type { InboxSelection } from '@/lib/inbox';
import { PluginFrame } from '@/components/PluginFrame';
import { usePlugins } from '@/lib/plugins';
import { useLocalMcp } from '@/lib/localMcp';
import { useDragDropTarget } from '@/components/DropZone';
import { PluginEntry, SectionHeader, SectionOrder, SidebarDragLayer, SidebarSection } from '@/components/SidebarSections';
import { fillOrder, isCollapsed, isPluginSection, pluginSection, useSidebarLayout } from '@/lib/sidebarLayout';
import { agentLabel } from '@/assets/icons';
import { ROW_ACTION, ROW_RING, RowLink } from '@/components/RowLink';
import { HistoryButtons, bracket } from '@/components/HistoryButtons';
import { goTo, isEvents, justPlaced, navigate, stayAt, type ViewMode, useHistory, watchPlaces } from '@/lib/history';
import { watchLogos } from '@/lib/logos';
import { leaves, MAX_PANES, threadIds, usePanes } from '@/lib/panes';
import { defaultGroupName, useGroups } from '@/lib/groups';
import { useAppStore } from '@/store';
import { useLimitsRefresh } from '@/components/RunnerLimits';

export default function App() {
  const theme = useAppStore((s) => s.settings.theme);
  const authStatus = useAppStore((s) => s.auth.status);
  // On the root too: menus and tooltips are portalled outside the app's div.
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);
  useEffect(watchShareLinks, []);

  return (
    <div className={cn('h-full', theme === 'dark' && 'dark')}>
      {authStatus === 'authenticated' ? (
        <>
          <Workspace />
          <NotifyWatch />
          <NotifyPrompt />
        </>
      ) : (
        <LoginScreen />
      )}
      <UpdateBanner />
      <ConnectDialog />
      <ShareDialog />
      <TaskDialogs />
      <ShareLinkPrompt />
    </div>
  );
}

/* ── View: threads (one, or up to four split), a panel, or a plugin's own page ───── */

/** the left column (workspace rail + sidebar): 'open' or 'closed' (⌘B) */
const NAV_KEY = 'aa.sidebar';
const SIDEBAR_WIDTH = 260;
// Wide enough to hold the macOS traffic lights, which sit over its top.
const RAIL_WIDTH = 72;

function load<T>(key: string, valid: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    const v = (raw !== null && /^\d+$/.test(raw) ? Number(raw) : raw) as T;
    return valid.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function usePersisted<T>(key: string, valid: readonly T[], fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => load(key, valid, fallback));
  const set = (v: T) => {
    setValue(v);
    try {
      localStorage.setItem(key, String(v));
    } catch {
      /* best-effort */
    }
  };
  return [value, set];
}

/** The window is narrower than this. */
function useNarrow(width: number): boolean {
  const query = `(max-width: ${width - 0.02}px)`;
  return useSyncExternalStore(
    (changed) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', changed);
      return () => m.removeEventListener('change', changed);
    },
    () => window.matchMedia(query).matches,
  );
}

function Workspace() {
  const sessions = useAppStore((s) => s.sessions);
  const selected = useAppStore((s) => s.sessions.find((x) => x.id === s.selectedId) ?? null);
  const connected = useAppStore((s) => s.connection === 'connected');
  const newSession = useAppStore((s) => s.newSession);
  const view = useHistory((s) => s.view);
  const returning = useHistory((s) => s.returning);
  /** The user picks a view; the one already open stays as it is. */
  const openView = (v: ViewMode) => {
    if (useHistory.getState().view !== v) goTo(v);
  };
  useEffect(watchPlaces, []);
  useEffect(watchLogos, []);
  const secretsOpened = useRef(false);
  if (view === 'secrets') secretsOpened.current = true;
  const tree = usePanes((s) => s.tree);
  const maximized = usePanes((s) => s.maximized);
  const paneList = leaves(tree);
  const split = view === 'threads' && paneList.length > 1 && !maximized;
  const openIds = useMemo(() => new Set(threadIds(tree)), [tree]);
  const sole = tree.kind === 'leaf' ? tree : maximized ? paneList.find((l) => l.key === maximized) : undefined;
  const soleTitle = useContentTitle(sole?.content ?? null);
  const groupOpen = useGroups((s) => !!s.activeId);
  const overId = useDragDropTarget(view === 'threads' ? (selected?.id ?? null) : null);
  const [nav, setNav] = usePersisted<'open' | 'closed'>(NAV_KEY, ['open', 'closed'], 'open');
  const navOpen = nav === 'open';
  const toggleNav = () => setNav(navOpen ? 'closed' : 'open');
  const railShown = useKnownWorkspaces().length > 1;
  const railWidth = railShown ? RAIL_WIDTH : 0;
  // The inbox is above the workspaces: its list takes the sidebar's place. A narrow window has room for
  // the list or for what is open in it.
  const inInbox = view === 'inbox';
  // So are the events, whose table takes all there is beside the rail.
  const overAll = view === 'events' && railShown;
  const listWidth = useListWidth((s) => s.width);
  const inboxOpen = useHistory((s) => s.view === 'inbox' && !!s.inside.inbox);
  const narrow = useNarrow(LIST_AND_PANE + railWidth) && inInbox;
  const listAlone = narrow && !inboxOpen;
  const listAway = narrow && inboxOpen;
  /** A new task for any agent, beside the inbox; in the events, for the ones chosen there. */
  const command = () => {
    const { ticked } = pageOf(useEventStream.getState(), view === 'workspace-events' ? (workspaceId ?? '') : '');
    const at = useHistory.getState().inside[view] as InboxSelection | null | undefined;
    if (isEvents(view) && (ticked.length || at?.kind === 'event')) {
      if (!at) goTo(view, { kind: 'new', of: '' } satisfies InboxSelection);
    } else if (view !== 'inbox' || at || listAlone) {
      if (at?.kind !== 'new') goTo('inbox', { kind: 'new', of: '' } satisfies InboxSelection);
    }
    focusNewTask();
  };

  // Whatever gets selected (sidebar click, new thread, inbox, plugin) lands in
  // the focused pane, or focuses the pane already showing it.
  useEffect(() => {
    if (selected && !justPlaced(selected.id)) usePanes.getState().show(selected.id);
  }, [selected?.id]);

  // Threads just deleted (and another workspace's) leave their panes. Only
  // those: a restored group's long-gone thread keeps its placeholder pane.
  const knownIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const ids = new Set(sessions.map((s) => s.id));
    const gone = new Set([...knownIds.current].filter((id) => !ids.has(id)));
    knownIds.current = ids;
    if (gone.size) usePanes.getState().prune(gone);
  }, [sessions]);

  /** threads open in panes other than the focused one */
  const otherPaneIds = () => threadIds(usePanes.getState().tree, usePanes.getState().focusedKey);

  // The focused pane always shows a thread. Read live: closing a deleted
  // thread's pane (above) may already have selected its neighbour.
  useEffect(() => {
    if (view === 'threads' && !useHistory.getState().returning && !useAppStore.getState().selectedId) void newSession(otherPaneIds(), true);
  }, [view, selected, newSession, returning]);

  /** Every way into a thread, also one of another workspace: it opens there. */
  const goToThread = useAppStore((s) => s.openThread);
  const showThread = async (id: string) => {
    if (!(await goToThread(id))) return;
    usePanes.getState().show(id);
    stayAt('threads');
  };
  const openThread = (id: string) => navigate(() => showThread(id));

  /** Going to a workspace; from the inbox, which is above them all, it shows its threads. */
  const enterWorkspace = useAppStore((s) => s.enterWorkspace);
  const openWorkspace = (id: string) =>
    navigate(() => {
      if (inInbox || view === 'events') stayAt('threads');
      return enterWorkspace(id);
    });

  // Seeing a thread's latest messages takes it out of the inbox.
  const markRead = useAppStore((s) => s.markRead);
  useEffect(() => {
    if (view === 'threads' && selected) markRead(selected.id);
  }, [view, selected?.id, selected?.messages.length, markRead]);

  // Cloud tasks and events change without us: poll every workspace's while connected.
  // The ids as text: the list itself is a new array each time it is read.
  const workspaceIds = useAppStore((s) => s.workspaces.map((w) => w.id).join(' '));
  const loadInbox = useAppStore((s) => s.loadInbox);
  const workspaceId = useAppStore((s) => s.workspaceId);
  useEffect(() => {
    if (!connected) return;
    const load = () => {
      void loadInbox();
      if (workspaceIds) void useEvents.getState().refresh(workspaceIds.split(' '));
    };
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [connected, workspaceId, workspaceIds, loadInbox]);
  useEffect(() => (connected && workspaceIds ? watchShares() : undefined), [connected, workspaceIds]);

  // Workspaces and tasks also appear elsewhere (web, triggers): look again when
  // the window comes back to the front and once a minute, like Slack.
  const refresh = useAppStore((s) => s.refresh);
  useLimitsRefresh();
  useEffect(watchForNotifications, []);
  useEffect(() => {
    if (!connected) return;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    const t = setInterval(() => void refresh(), 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(t);
    };
  }, [connected, refresh]);


  // Opening an app or a plugin shows its page (`watchPlaces`).
  const openedApp = usePinnedApps((s) => s.opened);
  const pinnedApps = usePinnedApps((s) => s.pinned);
  const shownApp = openedApp ? (pinnedApps.find((a) => a.key === openedApp.key) ?? openedApp.app) : undefined;
  const pluginTarget = usePlugins((s) => s.target);
  const targetPlugin = usePlugins((s) => s.plugins.find((p) => p.id === s.target?.id) ?? null);
  // Loaded up front for the sidebar: plugin entries, and the Catalog entry's needs-review count.
  useEffect(() => {
    void usePlugins.getState().reload();
    void useLocalMcp.getState().reload();
  }, []);

  // Focus the composer of the thread just opened.
  const focusComposer = () =>
    setTimeout(() => {
      const id = useAppStore.getState().selectedId;
      // One selector list would match whichever textarea comes first on the page.
      const el =
        (id && document.querySelector<HTMLTextAreaElement>(`[data-session-id="${id}"] textarea`)) ||
        document.querySelector<HTMLTextAreaElement>('main textarea');
      el?.focus();
    }, 50);
  const newThread = () => {
    // Shown explicitly: the store may reuse the selected thread, which an
    // app pane can have pushed off screen.
    navigate(async () => {
      stayAt('threads');
      await newSession(otherPaneIds());
      const id = useAppStore.getState().selectedId;
      if (id) usePanes.getState().show(id);
    });
  };

  /** A thread that runs here, to put something into: the open one, or a new one. */
  const localThread = async (fresh: boolean) => {
    const store = useAppStore.getState;
    const open = store().sessions.find((s) => s.id === store().selectedId);
    if (!fresh && open && open.runner !== 'cloud') return open.id;
    await newSession(otherPaneIds());
    const id = store().selectedId!;
    if (store().sessions.find((s) => s.id === id)?.runner === 'cloud') store().setRunner(id, 'claude');
    return id;
  };
  const takeFile = async (ref: string) => {
    const id = await localThread(false);
    useAppStore.getState().referenceFiles(id, [ref]);
    await showThread(id);
    focusComposer();
  };
  const takeMember = async (kind: 'mcp' | 'skill', memberId: string) => {
    const id = await localThread(true);
    await showThread(id);
    focusComposer();
    const { sessions: all, toggleMember } = useAppStore.getState();
    const session = all.find((s) => s.id === id);
    if (!session?.[kind === 'mcp' ? 'mcpIds' : 'skillIds'].includes(memberId)) await toggleMember(id, kind, memberId);
  };

  const takeAgent = async (agent: CatalogItem) => {
    const id = await localThread(true);
    useAppStore.getState().setRunner(id, 'cloud', agent);
    await showThread(id);
    focusComposer();
  };

  // Dragging from the Catalog or a full-page app: show the panes to
  // drop on, and go back if the drag is cancelled.
  const dragging = usePanes((s) => !!s.drag);
  useEffect(() => {
    if (!dragging) return;
    const { view: was, inside } = useHistory.getState();
    const { tree: before } = usePanes.getState();
    let dropped = () => {};
    // One step, if the drop changes what is shown.
    navigate(() => new Promise<void>((done) => (dropped = done)));
    if (was !== 'threads') stayAt('threads');
    return () => {
      if (was !== 'threads' && usePanes.getState().tree === before) stayAt(was, inside[was]);
      dropped();
    };
  }, [dragging]);

  const openGroup = (id: string) =>
    navigate(() => {
      useGroups.getState().open(id);
      stayAt('threads');
    });

  useHotkeys({
    // ⌘T: a new thread in the focused pane.
    // Above the workspaces, a task: its start says who gets it and where.
    newThread: () => {
      if (inInbox || view === 'events') return command();
      newThread();
      focusComposer();
    },
    // ⌘\: a new thread beside the focused one, while there is room.
    splitRight: () => {
      const p = usePanes.getState();
      if (view !== 'threads' || leaves(p.tree).length >= MAX_PANES) return;
      navigate(async () => {
        p.split(p.focusedKey, 'right');
        await newSession(threadIds(p.tree));
        const id = useAppStore.getState().selectedId;
        if (id) usePanes.getState().show(id);
      });
      focusComposer();
    },
    // ⌘W: the tab on top of the side panel first, then the pane.
    closePane: () => !closeOnScreen() && view === 'threads' && usePanes.getState().close(usePanes.getState().focusedKey),
    focusPane: (n) => {
      const l = leaves(usePanes.getState().tree)[n - 1];
      if (!l) return;
      navigate(() => {
        usePanes.getState().focus(l.key);
        stayAt('threads');
      });
    },
    toggleMaximize: () => {
      if (view === 'threads') usePanes.getState().toggleMaximize();
    },
    escape: () => maximized && usePanes.getState().toggleMaximize(),
    toggleSidebar: toggleNav,
    // ⌘K: a command for any agent, from anywhere.
    quickCommand: command,
    openWorkspace,
    // ⌘S: name the split as a group (an open group already saves itself).
    saveGroup: () => {
      const g = useGroups.getState();
      if (view === 'threads' && !g.activeId && paneList.length > 1) g.setNaming(true);
    },
    step: (dir) => {
      // Split: move focus between panes. One pane: go through all threads.
      if (split) {
        const { focusedKey, focus } = usePanes.getState();
        const i = paneList.findIndex((l) => l.key === focusedKey);
        return focus(paneList[(i + dir + paneList.length) % paneList.length].key);
      }
      if (!sessions.length) return;
      const i = sessions.findIndex((s) => s.id === selected?.id);
      openThread(sessions[(i + dir + sessions.length) % sessions.length].id);
    },
  });

  return (
    <div className="flex h-full bg-background text-foreground">
      {/* Rail and sidebar fold away together (⌘B), like Codex: one navigation
          column, and the content gets the whole window. */}
      <div
        inert={!navOpen}
        data-nav
        style={{ width: !navOpen ? 0 : listAlone ? '100%' : railWidth + (overAll ? 0 : !inInbox ? SIDEBAR_WIDTH : listAway ? 0 : listWidth) }}
        className="flex shrink-0 overflow-hidden transition-[width] duration-200 ease-out motion-reduce:transition-none"
      >
        <WorkspaceRail
          view={view}
          onView={openView}
          onWorkspace={openWorkspace}
          footer={overAll && <AccountMenu onSecrets={() => openView('secrets')} />}
        />
        {overAll ? null : inInbox ? (
          <div inert={listAway} className={cn('flex min-w-0', listAlone && 'flex-1')}>
            <InboxList alone={listAlone} onLeave={railShown ? undefined : () => openView('threads')} onNew={command} footer={<SidebarFooter onSecrets={() => openView('secrets')} />} />
          </div>
        ) : (
          <Sidebar
            view={view}
            openIds={openIds}
            onChangeView={openView}
            onOpenThread={openThread}
            onNewThread={newThread}
            onOpenGroup={openGroup}
          />
        )}
      </div>
      <SidebarToggle open={navOpen} onToggle={toggleNav} />
      <HistoryButtons />
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        {/* Beside the open list, what is open has a header of its own. */}
        {(!inInbox || !navOpen || narrow) && (
          <MainHeader
            title={
              view === 'app-page'
                ? shownApp?.title
                : inInbox
                ? listAway ? undefined : 'Inbox'
                : isEvents(view)
                ? 'Events'
                : view === 'files'
                ? 'Files'
                : view === 'tasks'
                ? 'Tasks'
                : view === 'catalog'
                ? 'Catalog'
                : view === 'secrets'
                ? 'Secrets'
                : view === 'plugin-page'
                ? targetPlugin?.title
                    : view !== 'threads' || !sole?.content
                    ? undefined
                    : sole.content.kind !== 'thread'
                    ? soleTitle
                    : selected && selected.messages.length > 0
                    ? selected.title
                    : undefined
            }
            maximized={view === 'threads' && maximized !== null}
            navOpen={navOpen}
            cost={view === 'threads' && sole?.content?.kind === 'thread' && selected ? <CostChip session={selected} className="ml-2" /> : undefined}
            group={view === 'threads' && (groupOpen || split) ? <GroupBar canSave={paneList.length > 1} /> : undefined}
          />
        )}
        <ViewBoundary of={`${view} ${workspaceId}`}>
        {view === 'threads' && <SplitView overId={overId} />}
        {/* Without a workspace: those of all. */}
        {isEvents(view) && <EventsPage of={view === 'events' ? '' : (workspaceId ?? '')} onOpenThread={openThread} />}
        {inInbox && <InboxView view="inbox" onOpenThread={openThread} back={narrow} onShowList={navOpen ? undefined : () => setNav('open')} />}
        {view === 'files' && <FilesView key={workspaceId} onUse={takeFile} />}
        {view === 'tasks' && <TasksView key={workspaceId} onOpenThread={openThread} />}
        {view === 'catalog' && (
          <CatalogView key={workspaceId} onUseConnector={(id) => takeMember('mcp', id)} onUseSkill={(id) => takeMember('skill', id)} onAgent={takeAgent} />
        )}
        {view === 'app-page' &&
          (shownApp ? (
            <AppView key={shownApp.key} app={shownApp} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              This app is gone. Open it from the Catalog.
            </div>
          ))}
        {view === 'plugin-page' &&
          (targetPlugin?.enabled && pluginTarget ? (
            <PluginFrame key={targetPlugin.id} plugin={targetPlugin} hash={pluginTarget.hash} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">This app is off or gone.</div>
          ))}
        </ViewBoundary>
        <ViewBoundary of={null}>
          {/* Kept once opened: a secret being typed must not go anywhere but into its form. */}
          {(view === 'secrets' || secretsOpened.current) && <SecretsView shown={view === 'secrets'} />}
        </ViewBoundary>
      </main>
      <DragLayer />
    </div>
  );
}

/**
 * Shows or hides the left column (⌘B). Fixed beside the macOS traffic lights,
 * so it stays put: over the sidebar's drag strip when open, over the main
 * header when closed. Its own element, so a click never starts a window drag.
 */
function SidebarToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? 'Hide sidebar' : 'Show sidebar';
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            onClick={onToggle}
            aria-label={label}
            aria-expanded={open}
            className="fixed top-[15px] left-[82px] z-40 flex size-[22px] items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <PanelLeft className="size-[15px]" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {label}
          <span className="ml-1.5 opacity-60">⌘B</span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** a pane enlarged from a split (`maximized`): Esc / ⌘↵ goes back */
function MainHeader({
  title,
  maximized,
  navOpen,
  group,
  cost,
}: {
  title?: string;
  /** what the thread cost, after its title */
  cost?: ReactNode;
  maximized: boolean;
  /** closed: the traffic lights, the sidebar toggle, Back and Forward sit over this header's left end */
  navOpen: boolean;
  group?: ReactNode;
}) {
  return (
    <div
      data-tauri-drag-region
      className={cn(
        'relative flex h-[52px] shrink-0 items-center justify-center transition-[padding] duration-200',
        navOpen ? 'px-32' : 'px-40',
      )}
    >
      {group || (
        <>
          {title && <span className="truncate text-compact font-medium text-foreground/80">{title}</span>}
          {title && cost}
          {maximized && <span className="ml-2 shrink-0 text-meta text-muted-foreground-subtle">Esc to go back</span>}
        </>
      )}
    </div>
  );
}

/** One-line name field: Enter (or leaving it) saves, Esc cancels. */
function NameInput({
  initial,
  onSubmit,
  onCancel,
  className,
}: {
  initial: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
  className?: string;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && value.trim()) onSubmit(value.trim());
    else onCancel();
  };
  return (
    <input
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      }}
      className={cn(
        'min-w-0 rounded-md border border-border bg-background px-2 py-0.5 text-compact outline-none focus:border-muted-foreground/40',
        className,
      )}
    />
  );
}

/**
 * The split's group: "Save group" (⌘S) once two panes are open, or — while a
 * group is open — its name (click to rename) and "Close group".
 */
function GroupBar({ canSave }: { canSave: boolean }) {
  const active = useGroups((s) => s.groups.find((g) => g.id === s.activeId));
  const naming = useGroups((s) => s.naming);
  const tree = usePanes((s) => s.tree);
  const maximized = usePanes((s) => s.maximized);
  const [renaming, setRenaming] = useState(false);
  const g = useGroups.getState();

  if (active)
    return (
      <>
        <div className="flex min-w-0 items-center gap-1.5">
          <Columns2 className="size-3.5 shrink-0 text-muted-foreground" />
          {renaming ? (
            <NameInput
              initial={active.name}
              onSubmit={(name) => {
                g.rename(active.id, name);
                setRenaming(false);
              }}
              onCancel={() => setRenaming(false)}
              className="w-64"
            />
          ) : (
            <button
              onClick={() => setRenaming(true)}
              title="Rename group"
              className="truncate rounded-md px-1.5 py-0.5 text-compact font-medium text-foreground/80 hover:bg-accent"
            >
              {active.name}
            </button>
          )}
          {maximized && <span className="shrink-0 text-meta text-muted-foreground-subtle">Esc to go back</span>}
        </div>
        <button
          onClick={() => g.close()}
          className="absolute right-12 rounded-md px-2 py-1 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          Close group
        </button>
      </>
    );

  if (!canSave || maximized) return null;
  if (naming)
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <Columns2 className="size-3.5 shrink-0 text-muted-foreground" />
        <NameInput
          initial={defaultGroupName(tree)}
          onSubmit={(name) => g.save(name)}
          onCancel={() => g.setNaming(false)}
          className="w-72"
        />
        <span className="shrink-0 text-meta text-muted-foreground-subtle">↵ to save</span>
      </div>
    );
  return (
    <button
      onClick={() => g.setNaming(true)}
      className="absolute right-12 flex items-center gap-1.5 rounded-md px-2 py-1 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      <Columns2 className="size-3.5" />
      Save group
      <kbd className="text-meta text-muted-foreground-subtle">⌘S</kbd>
    </button>
  );
}

/**
 * Window-level shortcuts: ⌘T new thread in the focused pane, ⌘\ split it
 * with a new thread, ⌘W close the side panel's tab, then the focused pane, ⌘1–⌘4 focus pane N, ⌘⇧[ / ⌘⇧]
 * previous/next pane (⌘[ / ⌘] are Back and Forward: HistoryButtons), ⌘↵ maximize/restore the focused pane, ⌘S save the
 * split as a group, ⌘B show/hide the sidebar, ⌘K command an agent, Esc restore,
 * ⌃1–⌃9 workspaces. Handlers are read from a ref so the listener is
 * registered once.
 */
function useHotkeys(h: {
  newThread: () => void;
  splitRight: () => void;
  closePane: () => void;
  focusPane: (n: number) => void;
  toggleMaximize: () => void;
  escape: () => void;
  saveGroup: () => void;
  toggleSidebar: () => void;
  step: (dir: 1 | -1) => void;
  openWorkspace: (id: string) => void;
  quickCommand: () => void;
}) {
  const ref = useRef(h);
  ref.current = h;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
        // ⌃1–⌃9: workspaces, like Slack's ⌘1–⌘9 (⌘ digits are panes here).
        const ws = useAppStore.getState().workspaces[Number(e.key) - 1];
        if (ws) {
          e.preventDefault();
          ref.current.openWorkspace(ws.id);
        }
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        ref.current.newThread();
      } else if (mod && !e.shiftKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault();
        ref.current.splitRight();
      } else if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'w') {
        // Always handled, so ⌘W never closes the window from a single pane.
        e.preventDefault();
        ref.current.closePane();
      } else if (e.metaKey && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        ref.current.focusPane(Number(e.key));
      } else if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        ref.current.saveGroup();
      } else if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        ref.current.quickCommand();
      } else if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        // ⌘ only: ⌃B moves the caret back in macOS text fields.
        e.preventDefault();
        ref.current.toggleSidebar();
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        ref.current.toggleMaximize();
      } else if (mod && e.shiftKey && !e.altKey && bracket(e)) {
        e.preventDefault();
        ref.current.step(bracket(e) as 1 | -1);
      } else if (e.key === 'Escape' && !e.defaultPrevented) {
        // Menus and dialogs handle Escape first and mark it handled.
        ref.current.escape();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/* ── Workspace rail: switch orgs like Slack ─────────── */

function CountBadge({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span className="absolute top-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1 text-[10px] leading-none font-medium text-foreground tabular-nums ring-2 ring-sidebar">
      {count > 99 ? '99+' : count}
    </span>
  );
}

const railItem = (active: boolean) =>
  cn(
    'relative flex size-11 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sidebar-ring',
    active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-hover',
  );

/** What needs you in any of them on top, then the workspaces. */
function WorkspaceRail({ view, onView, onWorkspace, footer }: { view: ViewMode; onView: (v: ViewMode) => void; onWorkspace: (id: string) => void; /** where there is no sidebar for it */ footer?: ReactNode }) {
  const workspaces = useKnownWorkspaces();
  const workspaceId = useAppStore((s) => s.workspaceId);
  const { count, alerts, counts } = useInbox();
  const above = view === 'inbox' || view === 'events';
  // One workspace needs no switcher.
  if (workspaces.length < 2) return null;

  return (
    <nav style={{ width: RAIL_WIDTH }} className="relative flex shrink-0 flex-col items-center gap-1 bg-sidebar pb-3">
      <div data-tauri-drag-region className="h-[52px] w-full shrink-0" />
      <span aria-hidden className="pointer-events-none absolute top-[52px] right-0 bottom-0 w-px bg-sidebar-border" />
      <TooltipProvider>
        {([
          { of: 'inbox', icon: Inbox, name: 'Inbox', count, waits: 'waiting' },
          { of: 'events', icon: Radio, name: 'Events', count: alerts, waits: 'to look into' },
        ] as const).map(({ of, icon: Icon, name, count: n, waits }) => (
          <Tooltip key={of}>
            <TooltipTrigger asChild>
              <button onClick={() => onView(of)} aria-label={n ? `${name}, ${n} ${waits}` : name} aria-current={view === of} className={railItem(view === of)}>
                <Icon className={cn('size-[18px]', view === of ? 'text-sidebar-accent-foreground' : 'text-muted-foreground')} strokeWidth={1.75} />
                <CountBadge count={n} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">{name} of every workspace</TooltipContent>
          </Tooltip>
        ))}
        <span aria-hidden className="my-1 h-px w-6 shrink-0 bg-sidebar-border" />
        {workspaces.map((w, i) => {
          const active = w.id === workspaceId && !above;
          return (
            <Tooltip key={w.id}>
              <TooltipTrigger asChild>
                <button
                  onClick={() => onWorkspace(w.id)}
                  aria-label={counts[w.id] ? `${w.name}, ${counts[w.id]} waiting` : w.name}
                  aria-current={active}
                  className={railItem(active)}
                >
                  <WorkspaceAvatar workspace={w} className={cn('size-7 text-meta', active && 'text-foreground')} />
                  <CountBadge count={counts[w.id] ?? 0} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">
                {w.name}
                {i < 9 && <span className="ml-1.5 opacity-60">⌃{i + 1}</span>}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </TooltipProvider>
      {footer && <div className="mt-auto pt-2">{footer}</div>}
    </nav>
  );
}

/* ── Sidebar: threads ────────────────────────────────── */

function Sidebar({
  view,
  openIds,
  onChangeView,
  onOpenThread,
  onNewThread,
  onOpenGroup,
}: {
  view: ViewMode;
  /** threads open in a pane */
  openIds: Set<string>;
  onChangeView: (v: ViewMode) => void;
  onOpenThread: (id: string) => void;
  onNewThread: () => void;
  onOpenGroup: (id: string) => void;
}) {
  const selectedId = useAppStore((s) => s.selectedId);
  const inThreads = view === 'threads';
  const [query, setQuery] = useState('');
  const appsAttention = useAppsAttention();
  const { count: inboxCount, events } = useInbox();
  // With several workspaces the inbox is above them, in the rail.
  const railShown = useKnownWorkspaces().length > 1;
  const workspaceId = useAppStore((s) => s.workspaceId);
  const workspace = useKnownWorkspaces().find((w) => w.id === workspaceId);
  const alerts = events.find((e) => e.of === workspaceId)?.rows.filter((r) => !r.thread).length ?? 0;

  // The middle's sections, in the user's order: sections with nothing to show
  // keep their saved place for when they come back.
  const hasPinned = useSidebarPins().length > 0;
  const hasGroups = useGroups((s) => s.groups.length > 0);
  const plugins = usePlugins((s) => s.plugins);
  const pluginTarget = usePlugins((s) => s.target?.id);
  const hidden = useSidebarLayout((s) => s.hidden);
  const savedOrder = useSidebarLayout((s) => s.order);
  const pluginById = useMemo(
    () => new Map(plugins.filter((p) => p.enabled).map((p) => [pluginSection(p.id), p])),
    [plugins],
  );
  const order = useMemo(() => {
    const available = [
      ...(hasPinned ? ['pinned'] : []),
      ...[...pluginById.keys()].filter((id) => !hidden.includes(id)),
      ...(hasGroups ? ['groups'] : []),
      'threads',
    ];
    return fillOrder(savedOrder.filter((id) => available.includes(id)), available);
  }, [hasPinned, hasGroups, pluginById, hidden, savedOrder]);

  return (
    <aside data-sidebar style={{ width: SIDEBAR_WIDTH }} className="flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      {/* Drag handle — macOS traffic lights float over this strip (see hiddenTitle/titleBarStyle in tauri.conf.json). */}
      <div data-tauri-drag-region className="h-[52px] shrink-0 pl-20" />

      <div className="px-2.5">
        {/* Whose files and threads these are; with one workspace there is nothing to mix up. */}
        {railShown && workspace && (
          <h1 title={workspace.name} className="mb-1.5 flex h-8 items-center gap-2 px-2 text-control">
            <WorkspaceAvatar workspace={workspace} className="size-5 rounded-sm text-[9px]" />
            <span className="truncate">{workspace.name}</span>
          </h1>
        )}
        <button
          onClick={onNewThread}
          className="mb-1.5 flex h-8 w-full items-center gap-2 rounded-md border border-sidebar-border bg-background px-2 text-control text-foreground outline-none transition-colors hover:bg-sidebar-hover focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <SquarePen className="size-4 text-muted-foreground" strokeWidth={1.75} />
          New thread
          <kbd className="ml-auto font-sans text-meta font-normal text-muted-foreground">⌘T</kbd>
        </button>
        {!railShown && (
          <SidebarNavItem icon={Inbox} label="Inbox" count={inboxCount} active={view === 'inbox'} onClick={() => onChangeView('inbox')} />
        )}
        <SidebarNavItem icon={FileText} label="Files" active={view === 'files'} onClick={() => onChangeView('files')} />
        {/* Of this workspace; with only one, that is all there are. */}
        {(workspace || !railShown) && (
          <SidebarNavItem icon={Radio} label="Events" count={alerts} active={isEvents(view)} onClick={() => onChangeView(railShown ? 'workspace-events' : isEvents(view) ? view : 'events')} />
        )}
        {(workspace || !railShown) && <SidebarNavItem icon={ListTodo} label="Tasks" active={view === 'tasks'} onClick={() => onChangeView('tasks')} />}
        <SidebarNavItem
          icon={LayoutGrid}
          label="Catalog"
          count={appsAttention}
          attention
          active={view === 'catalog'}
          onClick={() => {
            useAppsScreen.getState().show(null);
            goTo('catalog');
          }}
        />
        <ThreadSearchField query={query} onChange={setQuery} />
      </div>
      <ThreadsNotice />

      {/* One scroll area for every section, so an open plugin panel never hides
          Threads. Radix wraps content in a display:table div that grows with
          the longest title; make it a block so titles truncate and row badges
          stay visible. */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
        {query.trim() ? (
          <ThreadResults query={query} selectedId={inThreads ? selectedId : null} onOpenThread={onOpenThread} />
        ) : (
          <SectionOrder.Provider value={order}>
            <div className="flex flex-col px-2.5 pb-2">
              {order.map((id, i) => (
                <SidebarSection key={id} id={id} gap={i === 0 || !(isPluginSection(id) && isPluginSection(order[i - 1]))}>
                  {id === 'pinned' ? (
                    <PinnedAppsSection active={view === 'app-page'} />
                  ) : id === 'groups' ? (
                    <GroupsSection active={inThreads} onOpen={onOpenGroup} />
                  ) : id === 'threads' ? (
                    <ThreadsSection
                      inThreads={inThreads}
                      openIds={openIds}
                      selectedId={selectedId}
                      onOpenThread={onOpenThread}
                    />
                  ) : (
                    <PluginEntry
                      plugin={pluginById.get(id)!}
                      active={view === 'plugin-page' && pluginTarget === pluginById.get(id)!.id}
                    />
                  )}
                </SidebarSection>
              ))}
            </div>
          </SectionOrder.Provider>
        )}
      </ScrollArea>
      <SidebarFooter onSecrets={() => onChangeView('secrets')} />
      <SidebarDragLayer />
    </aside>
  );
}

/** Under the sidebar, and under the inbox's list in its place: sign in, the account. */
function SidebarFooter({ onSecrets }: { onSecrets: () => void }) {
  const signedIn = useAppStore((s) => !!s.auth.user);
  const login = useAppStore((s) => s.login);
  return (
    <div className="flex shrink-0 items-center gap-2 px-2.5 pt-1 pb-2.5">
      {signedIn ? (
        <span className="flex-1" />
      ) : (
        <Button variant="brand" size="sm" className="flex-1 text-control" onClick={() => void login()}>
          Sign in
        </Button>
      )}
      <AccountMenu onSecrets={onSecrets} />
    </div>
  );
}

/** The threads, newest first; drag one onto the main area to open it in a split. */
function ThreadsSection({
  inThreads,
  openIds,
  selectedId,
  onOpenThread,
}: {
  inThreads: boolean;
  openIds: Set<string>;
  selectedId: string | null;
  onOpenThread: (id: string) => void;
}) {
  const sessions = useAppStore((s) => s.sessions);
  const running = useAppStore((s) => s.running);
  const approvals = useAppStore((s) => s.approvals);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const collapsed = useSidebarLayout((s) => isCollapsed(s.collapsed, 'threads'));
  return (
    <>
      <SectionHeader id="threads" label="Threads" />
      {!collapsed && (
        <div className="flex flex-col gap-px">
          {sessions.map((s) => (
            <div
              key={s.id}
              onClick={() => onOpenThread(s.id)}
              // Drag onto the main area to open it in a split.
              onPointerDown={(e) => startThreadDrag(e, s.id)}
              className={cn(
                'group flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-compact transition-colors select-none',
                ROW_RING,
                inThreads && selectedId === s.id
                  ? 'bg-sidebar-accent'
                  : inThreads && openIds.has(s.id)
                    ? 'bg-sidebar-accent/50 hover:bg-sidebar-hover'
                    : 'hover:bg-sidebar-hover',
              )}
            >
              <AgentMark runner={s.runner} agentId={s.agent?.id} name={s.agent?.name} size={14} className="text-muted-foreground" />
              <RowLink title={s.runner === 'cloud' ? `${s.title} · ${agentLabel(s.agent?.name)}` : undefined}>{s.title}</RowLink>
              {approvals[s.id]?.length ? (
                <StatusIndicator kind="attention" label="Needs action" />
              ) : running[s.id] ? (
                <StatusIndicator kind="running" label="Working" />
              ) : null}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void deleteSession(s.id);
                }}
                className={cn('shrink-0 text-muted-foreground hover:text-foreground', ROW_ACTION)}
                aria-label="Delete thread"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Saved splits: click to restore one exactly; rename or delete on hover. */
function GroupsSection({ active, onOpen }: { active: boolean; onOpen: (id: string) => void }) {
  const groups = useGroups((s) => s.groups);
  const activeId = useGroups((s) => s.activeId);
  const [editing, setEditing] = useState<string | null>(null);
  const collapsed = useSidebarLayout((s) => isCollapsed(s.collapsed, 'groups'));
  if (!groups.length) return null;
  return (
    <>
      <SectionHeader id="groups" label="Groups" />
      {!collapsed && (
        <div className="flex flex-col gap-px">
          {groups.map((g) => {
            const n = leaves(g.tree).length;
            return (
              <div
                key={g.id}
                onClick={() => editing !== g.id && onOpen(g.id)}
                title={`${g.name} — ${n} pane${n === 1 ? '' : 's'}`}
                className={cn(
                  'group flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-compact transition-colors select-none',
                  ROW_RING,
                  active && activeId === g.id ? 'bg-sidebar-accent' : 'hover:bg-sidebar-hover',
                )}
              >
                <Columns2 className="size-3.5 shrink-0 text-muted-foreground" />
                {editing === g.id ? (
                  <NameInput
                    initial={g.name}
                    onSubmit={(name) => {
                      useGroups.getState().rename(g.id, name);
                      setEditing(null);
                    }}
                    onCancel={() => setEditing(null)}
                    className="flex-1 py-0 text-compact"
                  />
                ) : (
                  <RowLink>{g.name}</RowLink>
                )}
                <span className="shrink-0 text-meta text-muted-foreground-subtle tabular-nums group-hover:hidden group-has-[:focus-visible]:hidden">{n}</span>
                {editing !== g.id && (
                  <>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditing(g.id);
                      }}
                      className={cn('shrink-0 text-muted-foreground hover:text-foreground', ROW_ACTION)}
                      aria-label={`Rename ${g.name}`}
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        useGroups.getState().remove(g.id);
                      }}
                      className={cn('shrink-0 text-muted-foreground hover:text-foreground', ROW_ACTION)}
                      aria-label={`Delete ${g.name}`}
                    >
                      <X className="size-3.5" />
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

/** What this workspace's sidebar shows. A cloud app of another workspace isn't its own; older pins don't say whose they are. */
function useSidebarPins() {
  const pinned = usePinnedApps((s) => s.pinned);
  const here = useAppStore((s) => s.workspaceId);
  return pinned.filter((a) => a.kind === 'local' || !a.workspaceId || a.workspaceId === here);
}

/** Apps pinned from the Catalog, one click away. */
function PinnedAppsSection({ active }: { active: boolean }) {
  const pinned = useSidebarPins();
  const opened = usePinnedApps((s) => s.opened);
  const open = usePinnedApps((s) => s.open);
  const unpin = usePinnedApps((s) => s.unpin);
  const collapsed = useSidebarLayout((s) => isCollapsed(s.collapsed, 'pinned'));
  if (!pinned.length) return null;
  return (
    <>
      <SectionHeader id="pinned" label="Pinned" />
      {!collapsed &&
        pinned.map((a) => (
          <div
            key={a.key}
            onClick={() => open(a.key, a)}
            // Drag onto the main area to open it in a split.
            onPointerDown={(e) => startPaneDrag(e, { kind: 'app', app: a })}
            title={`${a.title} — ${a.kind === 'local' ? 'on this device' : 'AgentArea'} · ${a.subtitle}`}
            className={cn(
              'group flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-compact transition-colors select-none',
              ROW_RING,
              active && opened?.key === a.key ? 'bg-sidebar-accent' : 'hover:bg-sidebar-hover',
            )}
          >
            <EntityIcon name={a.title} icons={a.icons} seed={a.seed} className="size-4 rounded-sm text-[7px]" />
            <RowLink>{a.title}</RowLink>
            {a.kind !== 'local' && (
              <span className="shrink-0 text-meta text-muted-foreground-subtle group-hover:hidden group-has-[:focus-visible]:hidden">Cloud</span>
            )}
            <button
              onClick={(e) => {
                e.stopPropagation();
                unpin(a.key);
              }}
              className={cn('shrink-0 text-muted-foreground hover:text-foreground', ROW_ACTION)}
              aria-label={`Unpin ${a.title}`}
            >
              <X className="size-3.5" />
            </button>
          </div>
        ))}
    </>
  );
}

function SidebarNavItem({
  icon: Icon,
  label,
  count,
  attention,
  active,
  onClick,
}: {
  icon: typeof AppWindow;
  label: string;
  /** badge, e.g. items waiting in the inbox */
  count?: number;
  /** the badge means something needs review, not unread items */
  attention?: boolean;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center gap-2 rounded-md px-2 text-compact outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sidebar-ring',
        active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-hover',
      )}
    >
      <Icon className={cn('size-4', active ? 'text-sidebar-accent-foreground' : 'text-muted-foreground')} strokeWidth={1.75} />
      {label}
      {!!count && (
        <span title={attention ? `${count} need${count === 1 ? 's' : ''} review` : undefined} className="ml-auto px-1 text-caption font-medium tabular-nums">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </button>
  );
}

const CONNECTION = {
  connected: { dot: 'bg-status-success', label: 'Connected' },
  connecting: { dot: 'bg-status-info', label: 'Connecting…' },
  offline: { dot: 'bg-destructive', label: 'Offline' },
} as const;

/** "ada.lovelace@x.io" → "AL", "you@x.io" → "Y" */
function userInitials(name: string | undefined, email: string | undefined): string {
  const parts = name?.trim()
    ? name.trim().split(/\s+/)
    : (email ?? '').split('@')[0].split(/[._+-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

/**
 * The account, bottom left: who is signed in, theme, sign out. A broken
 * connection shows only inside the menu, with a way to reconnect.
 */
function AccountMenu({ onSecrets }: { onSecrets: () => void }) {
  const theme = useAppStore((s) => s.settings.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const logout = useAppStore((s) => s.logout);
  const email = useAppStore((s) => s.auth.user?.email);
  const name = useAppStore((s) => s.auth.user?.name);
  const status = useAppStore((s) => s.connection);
  const connectionError = useAppStore((s) => s.connectionError);
  const connect = useAppStore((s) => s.connect);
  const envLabel = useAppStore((s) => s.env.label);
  const conn = CONNECTION[status];
  const signedIn = Boolean(email);
  const problem = signedIn && status !== 'connected';
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={problem ? `Account — ${conn.label}` : 'Account'}
          title={problem ? `${envLabel} · ${conn.label}` : (name ?? email ?? 'Settings')}
          className="relative flex size-7 shrink-0 items-center justify-center rounded-md bg-foreground/[0.07] text-meta font-semibold text-foreground/70 outline-none transition-colors hover:bg-foreground/[0.11] focus-visible:ring-2 focus-visible:ring-ring/50 hover:text-foreground data-[state=open]:bg-foreground/[0.13]"
        >
          {signedIn ? userInitials(name, email) : <Settings className="size-3.5" />}
          {problem && (
            <span className={cn('absolute -right-px -bottom-px size-2.5 rounded-full ring-2 ring-background', conn.dot)} />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-60">
        <div className="flex flex-col gap-1 px-2 py-1.5">
          {signedIn ? (
            <>
              <span className="truncate text-compact font-medium text-foreground">{name ?? email}</span>
              {name && <span className="truncate text-caption text-muted-foreground">{email}</span>}
              <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
                <span className={cn('size-1.5 shrink-0 rounded-full', conn.dot, status === 'connecting' && 'animate-pulse')} />
                <span className="truncate">
                  {envLabel} · {conn.label}
                </span>
              </span>
              {status === 'offline' && connectionError && (
                <span className="text-meta break-words text-status-danger">{connectionError}</span>
              )}
              {status === 'offline' && (
                <button
                  className="self-start text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  onClick={() => void connect()}
                >
                  Reconnect
                </button>
              )}
            </>
          ) : (
            <span className="text-compact font-medium text-foreground">Settings</span>
          )}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onSecrets}>
          <KeyRound /> Secrets
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void manageNotifications()}>
          <Bell /> Notifications
        </DropdownMenuItem>
        {/* Stays open: the flip is the feedback. */}
        <DropdownMenuItem
          onSelect={(e) => {
            e.preventDefault();
            toggleTheme();
          }}
        >
          {theme === 'dark' ? <Sun /> : <Moon />}
          {theme === 'dark' ? 'Light mode' : 'Dark mode'}
        </DropdownMenuItem>
        {signedIn && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={logout}>
              <LogOut /> Sign out
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
