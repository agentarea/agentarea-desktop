/**
 * The panel at the right of a thread: the agent's browser, files, changes,
 * context and apps, each in a tab. Beside the conversation, or over it where
 * there is no room for both.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowLeft, FileDiff, Folder, Globe, Info, Maximize2, Minimize2, PanelRight, PanelRightClose, Plus, X, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { Session } from '@/data';
import { inWorkspace } from '@/lib/api';
import { taskListing, taskRead } from '@/lib/cloudFiles';
import { localListing, localOpen, localRead } from '@/lib/localFiles';
import { usePanes } from '@/lib/panes';
import { pinKey, usePinnedApps, type AppRef } from '@/lib/pinnedApps';
import { usePlugins } from '@/lib/plugins';
import { repoState } from '@/lib/share';
import { closeTab, hidePanel, moveTab, openSurface, panelOf, showList, showPanel, tabId, updateTab, usePanel, useSidePanels, type Surface } from '@/lib/sidePanel';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { AppView } from './AppView';
import { ChangesView } from './ChangesView';
import { ContextPanel } from './ContextPanel';
import { EntityIcon } from './EntityIcon';
import { FileBrowser, workspaceSource, type FileSource } from './FilesView';
import { usePanelHolder } from './panelHolder';
import { PluginFrame } from './PluginFrame';
import { PluginIcon } from './PluginIcon';
import { BrowserPane, useLiveBrowser, useTaskBrowsers } from './TaskBrowser';

const PANEL_MIN = 340;
const CHAT_MIN = 340;
/** two conversations side by side need more */
const SPLIT_MIN = 480;
const WIDEST = 960;
const WIDTH_KEY = 'aa.sidePanel.width';

/** Opens and hides the thread's panel; a dot while the agent has a page open that isn't on screen. */
export function PanelToggle({ session, small }: { session: Session; small?: boolean }) {
  const holder = usePanelHolder(session);
  const out = usePanel(holder).open;
  const here = useSidePanels((s) => s.onScreen?.thread === session.id);
  const on = out && here;
  const live = useLiveBrowser(session);
  // Pressing it in a pane of a split makes that pane the one in use first.
  const before = useRef<boolean | null>(null);
  const label = on ? 'Hide the side panel' : live ? 'Show the side panel: the agent has a page open in its browser' : 'Show the side panel: browser, files, context and apps';
  return (
    <button
      type="button"
      aria-label="Side panel"
      aria-pressed={on}
      title={label}
      onPointerDown={() => (before.current = on)}
      onClick={() => {
        const was = before.current ?? on;
        before.current = null;
        if (was) hidePanel(holder);
        else showPanel(holder, session.id);
      }}
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
        small ? 'size-6' : 'size-7',
        on && 'bg-accent text-foreground',
      )}
    >
      <PanelRight className="size-3.5" />
      {live && <i data-browser-live className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-status-info" />}
    </button>
  );
}

/** The conversation, or a split of them, with the panel of the thread in use. */
export function SidePanelDock({ session, working, children }: { session: Session | undefined; /** on it elsewhere, not in a turn of this app */ working?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = box.current!;
    const watch = new ResizeObserver(() => setRoom(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  // Hooks need a thread to ask about; none is ever called ''.
  const holder = usePanelHolder(session ?? NO_THREAD);
  const split = !!session && holder !== session.id;
  const { open, width: kept } = usePanel(holder);
  const { update, setExpanded } = useSidePanels.getState();
  const expanded = useSidePanels((s) => s.expanded === holder);
  const [dragged, setDragged] = useState<number | null>(null);

  const chatMin = split ? SPLIT_MIN : CHAT_MIN;
  const narrow = room < PANEL_MIN + chatMin;
  const over = narrow || expanded;
  const fit = (w: number) => Math.round(Math.min(room - chatMin, Math.max(PANEL_MIN, w)));
  const width = fit(dragged ?? kept ?? (Number(localStorage.getItem(WIDTH_KEY)) || Math.min(WIDEST, room * 0.5)));
  const shown = !!session && open && room > 0;
  const thread = session?.id;

  useEffect(() => {
    if (!shown || !thread) return;
    const at = { holder, thread };
    useSidePanels.setState({ onScreen: at });
    return () => {
      if (useSidePanels.getState().onScreen === at) useSidePanels.setState({ onScreen: null });
    };
  }, [shown, holder, thread]);

  // A conversation that gets narrower gets longer: at its end it stays at its end.
  const ends = useRef(new WeakMap<Element, boolean>());
  const beside = shown && !over ? width : 0;
  useEffect(() => {
    for (const el of chat.current!.querySelectorAll('[data-scroll-end]')) if (ends.current.get(el) ?? true) el.scrollTop = el.scrollHeight;
  }, [beside]);

  const setWidth = (w: number | null) => {
    update(holder, { width: w });
    if (w) localStorage.setItem(WIDTH_KEY, String(w));
    else localStorage.removeItem(WIDTH_KEY);
  };
  const resize = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    let w = width;
    // Under the capture layer an app's frame can't keep the pointer.
    usePanes.getState().setResizing('row');
    document.body.classList.add('pane-resizing-row');
    const move = (ev: PointerEvent) => setDragged((w = fit(width + x0 - ev.clientX)));
    const up = () => {
      usePanes.getState().setResizing(null);
      document.body.classList.remove('pane-resizing-row');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setDragged(null);
      setWidth(w);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  /** To the conversation, which the panel uncovers when it lies over it. */
  const leave = () => {
    if (expanded) setExpanded(null);
    if (narrow) hidePanel(holder);
    requestAnimationFrame(() => {
      const mine = chat.current?.querySelector(`[data-session-id="${CSS.escape(thread ?? '')}"]`) ?? chat.current;
      [...(mine?.querySelectorAll<HTMLElement>('textarea') ?? [])].pop()?.focus();
    });
  };

  return (
    <div ref={box} className="relative flex min-h-0 min-w-0 flex-1">
      <div
        ref={chat}
        inert={shown && over}
        onScrollCapture={(e) => {
          const el = e.target as HTMLElement;
          if (el.matches('[data-scroll-end]')) ends.current.set(el, el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {children}
      </div>
      {shown && (
        <aside
          // The inbox leaves the keys pressed in here alone.
          data-browser-pane
          data-side-panel
          aria-label="Side panel"
          style={over ? undefined : { width }}
          onKeyDown={(e) => {
            // Letters, arrows and Enter in here are no shortcuts of the app; those with ⌘ are.
            if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key !== 'Escape') e.stopPropagation();
          }}
          className={cn('flex min-h-0 flex-col bg-background', over ? 'absolute inset-0 z-20' : 'relative shrink-0 border-l border-border')}
        >
          {!over && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the side panel"
              aria-valuenow={width}
              aria-valuemin={PANEL_MIN}
              aria-valuemax={room - chatMin}
              title="Drag to resize · double-click to reset"
              tabIndex={0}
              onPointerDown={resize}
              onDoubleClick={() => setWidth(null)}
              onKeyDown={(e) => {
                const by = e.key === 'ArrowLeft' ? 16 : e.key === 'ArrowRight' ? -16 : 0;
                if (!by || e.metaKey || e.ctrlKey || e.altKey) return;
                e.preventDefault();
                setWidth(fit(width + by));
              }}
              className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize outline-none hover:bg-ring/50 focus-visible:bg-ring"
            />
          )}
          {/* A thread's own: its pages and apps don't go on under another's name. */}
          <Tabs key={thread} session={session} holder={holder} narrow={narrow} expanded={expanded} working={!!working} onLeave={leave} />
        </aside>
      )}
    </div>
  );
}

const NO_THREAD = { id: '' } as Session;

const LOOKS: Record<'files' | 'changes' | 'context' | 'browser', { title: string; icon: LucideIcon; code: string; key: string }> = {
  browser: { title: 'Browser', icon: Globe, code: 'KeyB', key: 'B' },
  files: { title: 'Files', icon: Folder, code: 'KeyF', key: 'F' },
  changes: { title: 'Changes', icon: FileDiff, code: 'KeyC', key: 'C' },
  context: { title: 'Context', icon: Info, code: 'KeyT', key: 'T' },
};

function useTitle() {
  const plugins = usePlugins((s) => s.plugins);
  return (s: Surface) => (s.kind === 'app' ? s.app.title : s.kind === 'plugin' ? (plugins.find((p) => p.id === s.id)?.title ?? s.id) : s.kind === 'browser' ? s.name : LOOKS[s.kind].title);
}

function SurfaceIcon({ surface, className }: { surface: Surface; className?: string }) {
  const plugin = usePlugins((s) => (surface.kind === 'plugin' ? s.plugins.find((p) => p.id === surface.id) : undefined));
  if (surface.kind === 'app') return <EntityIcon name={surface.app.title} icons={surface.app.icons} seed={surface.app.seed} className={cn('shrink-0 rounded-sm text-[6px]', className)} />;
  if (surface.kind === 'plugin') return plugin ? <PluginIcon plugin={plugin} className={cn('shrink-0 text-muted-foreground', className)} /> : null;
  const { icon: Icon } = LOOKS[surface.kind];
  return <Icon className={cn('shrink-0 text-muted-foreground', className)} strokeWidth={1.75} />;
}

/** The tab row, and what the one on top shows. */
function Tabs({ session, holder, narrow, expanded, working, onLeave }: { session: Session; holder: string; narrow: boolean; expanded: boolean; working: boolean; onLeave: () => void }) {
  const { tabs, active } = usePanel(session.id);
  const { update, setExpanded } = useSidePanels.getState();
  const title = useTitle();
  const row = useRef<HTMLDivElement>(null);
  const top = tabs.find((t) => tabId(t) === active);
  // An app keeps running under another tab, once it was looked at.
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (active) setSeen((s) => (s.has(active) ? s : new Set([...s, active])));
    row.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const pick = (id: string) => update(session.id, { active: id });
  const focusTab = (id: string) => requestAnimationFrame(() => row.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(id)}"]`)?.focus());

  const drag = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('[data-close]')) return;
    const x0 = e.clientX;
    let moving = false;
    const move = (ev: PointerEvent) => {
      if (!moving && Math.abs(ev.clientX - x0) < 5) return;
      moving = true;
      const all = [...(row.current?.querySelectorAll<HTMLElement>('[data-tab]') ?? [])];
      const from = all.findIndex((el) => el.dataset.tab === id);
      // Past the middle of a neighbour it takes its place.
      const past = (el: HTMLElement) => el.getBoundingClientRect().left + el.offsetWidth / 2;
      let to = from;
      while (to > 0 && ev.clientX < past(all[to - 1])) to--;
      while (to < all.length - 1 && ev.clientX > past(all[to + 1])) to++;
      if (from >= 0 && to !== from) moveTab(session.id, id, to);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const onTabKey = (e: KeyboardEvent, id: string) => {
    const at = tabs.findIndex((t) => tabId(t) === id);
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (by && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      const to = at + by;
      if (to < 0 || to >= tabs.length) return;
      // ⌥ moves the tab itself.
      if (e.altKey) moveTab(session.id, id, to);
      else pick(tabId(tabs[to]));
      focusTab(e.altKey ? id : tabId(tabs[to]));
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      closeTab(session.id, id);
      const next = panelOf(session.id).active;
      if (next) focusTab(next);
      else showList(session.id);
    }
  };

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-1.5">
        {narrow && (
          <Button size="xs" variant="ghost" onClick={onLeave} title="Back to the conversation (⌘. in the browser’s page)">
            <ArrowLeft /> Chat
          </Button>
        )}
        <div ref={row} role="tablist" aria-label="Side panel" className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map((t) => {
            const id = tabId(t);
            const on = id === active;
            return (
              <div
                key={id}
                data-tab={id}
                role="tab"
                aria-selected={on}
                aria-label={title(t)}
                tabIndex={on || (!top && t === tabs[0]) ? 0 : -1}
                title={title(t)}
                onPointerDown={(e) => drag(e, id)}
                onClick={() => pick(id)}
                onAuxClick={(e) => e.button === 1 && closeTab(session.id, id)}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ' ? (e.preventDefault(), pick(id)) : onTabKey(e, id))}
                className={cn(
                  'flex h-7 max-w-44 shrink-0 cursor-default items-center gap-1.5 rounded-md pr-1 pl-2 text-compact outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  on ? 'bg-muted text-foreground dark:bg-foreground/10' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <SurfaceIcon surface={t} className="size-3.5" />
                <span className="truncate">{title(t)}</span>
                <button
                  type="button"
                  data-close
                  tabIndex={-1}
                  aria-label={`Close ${title(t)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(session.id, id);
                  }}
                  className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
        {tabs.length > 0 && (
          <Button size="icon-xs" variant="ghost" aria-label="Open another tab" title="Open another tab" aria-pressed={!top} className={cn(!top && 'bg-muted dark:bg-foreground/10')} onClick={() => showList(session.id)}>
            <Plus />
          </Button>
        )}
        <span className="flex-1" />
        {!narrow && (
          <>
            <Button size="icon-xs" variant="ghost" aria-label={expanded ? 'Back beside the conversation' : 'Expand over the conversation'} title={expanded ? 'Back beside the conversation' : 'Expand over the conversation'} onClick={() => setExpanded(expanded ? null : holder)}>
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="Hide the side panel" title="Hide the side panel" onClick={() => hidePanel(holder)}>
              <PanelRightClose />
            </Button>
          </>
        )}
      </div>

      {!top && <SurfaceList session={session} holder={holder} />}
      {top?.kind === 'browser' && <BrowserTab key={active} tab={top} session={session} working={working} onLeave={onLeave} />}
      {top?.kind === 'files' && <FilesTab tab={top} session={session} />}
      {top?.kind === 'changes' && <ChangesView key={session.cwd} session={session} />}
      {top?.kind === 'context' && <ContextPanel session={session} />}
      {tabs
        .filter((t) => (t.kind === 'app' || t.kind === 'plugin') && (seen.has(tabId(t)) || t === top))
        .map((t) => (
          <div key={tabId(t)} className={cn('flex min-h-0 flex-1 flex-col', t !== top && 'hidden')}>
            {t.kind === 'app' ? (
              <AppView app={t.app} chrome={false} onOpenLinked={(app) => openSurface(holder, session.id, { kind: 'app', app })} />
            ) : (
              t.kind === 'plugin' && <PluginTab id={t.id} />
            )}
          </div>
        ))}
    </>
  );
}

const Centered = ({ children }: { children: ReactNode }) => <p className="m-auto max-w-xs px-4 text-center text-compact text-pretty text-muted-foreground">{children}</p>;

function PluginTab({ id }: { id: string }) {
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === id));
  if (!plugin?.enabled) return <Centered>{plugin ? 'This app is turned off.' : 'This app is no longer installed.'}</Centered>;
  return <PluginFrame plugin={plugin} />;
}

function BrowserTab({ tab, session, working, onLeave }: { tab: Extract<Surface, { kind: 'browser' }>; session: Session; working: boolean; onLeave: () => void }) {
  const browser = useTaskBrowsers(session).find((b) => b.connectionId === tab.connectionId);
  const connected = useAppStore((s) => s.connection === 'connected');
  if (!browser || !session.resumeId) return <Centered>{connected ? 'Looking for the browser of this task…' : 'AgentArea can’t be reached right now, so the browser can’t be shown.'}</Centered>;
  return <BrowserPane key={session.resumeId} session={session} taskId={session.resumeId} browser={browser} working={working} onLeave={onLeave} />;
}

/** The workspace a thread belongs to. */
function useWorkspaceOf(session: Session) {
  const id = useAppStore((s) => s.away.find((a) => a.session.id === session.id)?.workspaceId ?? s.workspaceId);
  return useAppStore((s) => s.workspaces.find((w) => w.id === id));
}

type FilesTabProps = { tab: Extract<Surface, { kind: 'files' }>; session: Session };
const FilesTab = (p: FilesTabProps) => (p.session.runner === 'cloud' ? <CloudFiles {...p} /> : <LocalFiles {...p} />);

/** The folder a local thread works in. */
function LocalFiles({ tab, session }: FilesTabProps) {
  const { id, cwd } = session;
  const source = useMemo(
    (): FileSource => ({
      key: `folder:${id}:${cwd ?? ''}`,
      of: 'this thread’s folder',
      byFolder: true,
      list: (open) => localListing(id, open),
      read: (path) => localRead(id, path),
      open: (path, reveal) => localOpen(id, path, reveal),
      about: cwd ? `The folder this thread works in: ${cwd}` : 'The folder this thread works in.',
      none: 'This thread’s folder is empty.',
    }),
    [id, cwd],
  );
  const running = useAppStore((s) => !!s.running[id]);
  // A finished step may have changed files; streamed text hasn't.
  const steps = session.messages.reduce((n, m) => n + 1 + Number(m.result !== undefined), 0);
  const set = (file: string | null) => updateTab(id, tabId(tab), { file });
  return <FileBrowser key={source.key} source={source} changed={`${steps} ${running}`} file={tab.file ?? null} onOpen={set} onBack={() => set(null)} />;
}

function CloudFiles({ tab, session }: FilesTabProps) {
  const workspace = useWorkspaceOf(session);
  const connected = useAppStore((s) => s.connection === 'connected');
  const from = session.resumeId ? (tab.from ?? 'task') : 'workspace';
  const agentId = session.agent?.id;
  const source = useMemo((): FileSource | null => {
    if (!workspace?.slug) return null;
    const place = inWorkspace(workspace.slug);
    if (from === 'workspace' || !agentId || !session.resumeId) return workspaceSource(workspace, place);
    const task = `${place}/agents/${encodeURIComponent(agentId)}/tasks/${encodeURIComponent(session.resumeId)}`;
    let delivered = false;
    return {
      key: `task:${session.resumeId}`,
      of: 'this task',
      list: async () => {
        const l = await taskListing(task);
        delivered = l.delivered;
        return l;
      },
      read: (path, max) => taskRead(task, path, delivered, max),
      about: 'What the agent works on in this task, and what it delivered.',
      none: 'This task has no files.',
    };
  }, [workspace, from, agentId, session.resumeId]);
  if (!connected || !source) return <Centered>AgentArea can’t be reached right now, so its files can’t be shown.</Centered>;
  const set = (change: Partial<Extract<Surface, { kind: 'files' }>>) => updateTab(session.id, tabId(tab), change);
  return (
    <>
      {session.resumeId && (
        <div className="shrink-0 border-b border-border px-1">
          <SegmentedControl
            label="Whose files"
            items={[
              { value: 'task', label: 'This task' },
              { value: 'workspace', label: workspace?.name ?? 'Workspace' },
            ]}
            value={from}
            onChange={(next) => set({ from: next, file: null })}
          />
        </div>
      )}
      <FileBrowser key={source.key} source={source} file={tab.file ?? null} onOpen={(file) => set({ file })} onBack={() => set({ file: null })} />
    </>
  );
}

/** What can be opened in the panel for this thread, each with a key that works while the list has the focus. */
function SurfaceList({ session, holder }: { session: Session; holder: string }) {
  const { tabs } = usePanel(session.id);
  const browsers = useTaskBrowsers(session);
  const workspace = useWorkspaceOf(session);
  const connected = useAppStore((s) => s.connection === 'connected');
  const { pinned, everywhere } = usePinnedApps();
  const plugins = usePlugins((s) => s.plugins);
  const cloud = session.runner === 'cloud';
  const [repo, setRepo] = useState(false);
  useEffect(() => {
    setRepo(false);
    if (cloud || !session.cwd) return;
    let live = true;
    repoState(session.cwd).then(
      (r) => live && setRepo(!!r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [cloud, session.cwd]);

  const list = useRef<HTMLDivElement>(null);
  const wants = useSidePanels((s) => s.focusList);
  useEffect(() => {
    if (!wants) return;
    useSidePanels.setState({ focusList: false });
    list.current?.focus({ preventScroll: true });
  }, [wants]);

  const apps = new Map<string, AppRef>();
  for (const a of [...pinned, ...everywhere.flatMap((p) => (p.kind === 'app' ? [p.app] : []))])
    if (a.kind === 'local' || (connected && (!a.workspaceId || a.workspaceId === workspace?.id))) apps.set(pinKey({ kind: 'app', app: a }), a);

  const items: { surface: Surface; label: string; hint?: string; code?: string; key?: string }[] = [
    ...browsers.map((b, i) => ({
      surface: { kind: 'browser', connectionId: b.connectionId, name: b.name } as const,
      label: b.name,
      ...(i === 0 && { code: LOOKS.browser.code, key: LOOKS.browser.key }),
    })),
    ...(['files', 'changes', 'context'] as const)
      .filter((kind) => (kind === 'files' ? !cloud || (connected && !!workspace?.slug) : kind === 'changes' ? repo : true))
      .map((kind) => ({ surface: { kind } as Surface, label: LOOKS[kind].title, code: LOOKS[kind].code, key: LOOKS[kind].key })),
    ...[
      ...[...apps.values()].map((app) => ({ surface: { kind: 'app', app } as Surface, label: app.title, hint: app.subtitle })),
      ...plugins.filter((p) => p.enabled).map((p) => ({ surface: { kind: 'plugin', id: p.id } as Surface, label: p.title })),
    ].map((x, i) => (i < 9 ? { ...x, code: `Digit${i + 1}`, key: String(i + 1) } : x)),
  ];
  const own = items.findIndex((x) => x.surface.kind === 'app' || x.surface.kind === 'plugin');
  const openIt = (s: Surface) => openSurface(holder, session.id, tabs.find((t) => tabId(t) === tabId(s)) ?? s);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-sleek">
      <div
        ref={list}
        role="group"
        aria-label="Open in the side panel"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
          if (by) {
            e.preventDefault();
            const rows = [...e.currentTarget.querySelectorAll('button')];
            const at = rows.indexOf(document.activeElement as HTMLButtonElement);
            rows[at < 0 ? (by > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + by))]?.focus();
            return;
          }
          // By its place on the keyboard: the layout may be Russian.
          const item = !e.repeat && items.find((x) => x.code === e.code);
          if (!item) return;
          e.preventDefault();
          openIt(item.surface);
        }}
        className="m-auto w-full max-w-80 px-4 py-6 outline-none"
      >
        <h3 className="mb-2 px-2 text-control">Open beside the thread</h3>
        {items.map((x, i) => (
          <button
            key={tabId(x.surface)}
            type="button"
            onClick={() => openIt(x.surface)}
            className={cn('flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-compact outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring', i === own && i > 0 && 'mt-2')}
          >
            <SurfaceIcon surface={x.surface} className="size-4" />
            <span className="min-w-0 truncate">{x.label}</span>
            <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{x.hint}</span>
            {x.key && (
              <kbd aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted font-sans text-meta text-muted-foreground">
                {x.key}
              </kbd>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}
