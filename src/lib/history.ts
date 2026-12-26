/**
 * What is open in the window, and Back / Forward over it: the view, what is
 * open inside it, the workspace and the panes. In memory only.
 *
 * Whatever the user does to get somewhere goes through `navigate` (or `goTo`,
 * for a view), which records the place left. What changes by itself — a layout
 * restored at launch, a new thread in place of a deleted one — records nothing:
 * the current place is read from the stores when it is left.
 */
import { create } from 'zustand';
import { useAppsScreen } from '@/components/AppsPanel';
import { wasDeleted, useAppStore } from '@/store';
import { onAccountChange } from './account';
import { useGroups } from './groups';
import { empty, leave, step, without, type Stack } from './historyStack';
import { selectionKey, type InboxSelection } from './inbox';
import { contentId, leaves, threadOf, usePanes, type Node } from './panes';
import { usePinnedApps } from './pinnedApps';
import { usePlugins } from './plugins';
import { scrollBack, scrollsNow, type Scrolls } from './scrollMemory';

/** 'plugin-page' / 'app-page': one app full-width (a plugin's page, an MCP app); not kept for the next launch. */
export type ViewMode = 'threads' | 'inbox' | 'events' | 'workspace-events' | 'files' | 'tasks' | 'catalog' | 'secrets' | 'plugin-page' | 'app-page';
const KEPT_VIEWS: readonly ViewMode[] = ['threads', 'inbox', 'events', 'workspace-events', 'files', 'tasks', 'catalog', 'secrets'];
/** 'events' is of all workspaces, 'workspace-events' of the open one. */
export const isEvents = (v: ViewMode): v is 'events' | 'workspace-events' => v === 'events' || v === 'workspace-events';
export const eventsView = (scope: string) => (scope ? 'workspace-events' : 'events');
const VIEW_KEY = 'aa.view';

function savedView(): ViewMode {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    // The events were a tab of the inbox before.
    if (v === 'inbox' && localStorage.getItem('aa.inboxMode') === 'events') {
      localStorage.removeItem('aa.inboxMode');
      return 'events';
    }
    // These were views of their own before the Catalog.
    if (v === 'plugins' || v === 'apps' || v === 'connectors') return 'catalog';
    return KEPT_VIEWS.find((k) => k === v) ?? 'threads';
  } catch {
    return 'threads';
  }
}

type Inside = Partial<Record<ViewMode, unknown>>;

interface Place {
  workspace: string | null;
  view: ViewMode;
  /** what is open inside the view: `usePlaceIn` */
  inside: unknown;
  /** the plugin or server whose details the Catalog shows */
  detail: string | null;
  app: ReturnType<typeof usePinnedApps.getState>['opened'];
  plugin: ReturnType<typeof usePlugins.getState>['target'];
  panes: { tree: Node; focusedKey: string; maximized: string | null; group: string | null; selected: string | null };
  scrolls: Scrolls;
}

interface HistoryState {
  view: ViewMode;
  /** what is open inside each view; null or missing: its start */
  inside: Inside;
  stack: Stack<Place>;
  /** a place is being brought back: nothing else picks a thread meanwhile */
  returning: boolean;
}

export const useHistory = create<HistoryState>(() => ({ view: savedView(), inside: {}, stack: empty(), returning: false }));

/* ── The current place ───────────────────────────────────────────── */

function placeNow(): Place {
  const { view, inside } = useHistory.getState();
  const { workspaceId, selectedId } = useAppStore.getState();
  const { tree, focusedKey, maximized } = usePanes.getState();
  return {
    workspace: workspaceId,
    view,
    inside: inside[view] ?? null,
    detail: view === 'catalog' ? useAppsScreen.getState().detail : null,
    app: usePinnedApps.getState().opened,
    plugin: usePlugins.getState().target,
    panes: { tree, focusedKey, maximized, group: useGroups.getState().activeId, selected: selectedId },
    scrolls: scrollsNow(),
  };
}

/** Two places with one key look the same to the user: going between them is no step. */
function keyOf(p: Place): string {
  const all = leaves(p.panes.tree);
  switch (p.view) {
    case 'inbox':
    case 'events':
      // Above the workspaces: which one is open doesn't show.
      return `${p.view}|${p.inside ? selectionKey(p.inside as InboxSelection) : ''}`;
    case 'workspace-events':
      return `${p.view}|${p.workspace}|${p.inside ? selectionKey(p.inside as InboxSelection) : ''}`;
    case 'threads': {
      const shown = p.panes.maximized ? all.filter((l) => l.key === p.panes.maximized) : all;
      return `threads|${p.workspace}|${shown.map((l) => contentId(l.content)).sort().join(' ')}`;
    }
    case 'app-page':
      return `app|${p.workspace}|${p.app?.key}`;
    case 'plugin-page':
      return `plugin|${p.workspace}|${p.plugin?.id}#${p.plugin?.hash}`;
    default:
      return `${p.view}|${p.workspace}|${JSON.stringify(p.inside)}|${p.detail ?? ''}`;
  }
}
const same = (a: Place, b: Place) => keyOf(a) === keyOf(b);

/** Whether a pane still has something to show. Another workspace's threads aren't in the list: only deleted ones are known to be gone. */
function paneUsable(content: ReturnType<typeof leaves>[number]['content'], workspace: string | null): boolean {
  if (content?.kind !== 'thread') return !!content;
  const { sessions, threadsLoaded, workspaceId } = useAppStore.getState();
  if (wasDeleted(content.id)) return false;
  return workspace !== workspaceId || !threadsLoaded || sessions.some((s) => s.id === content.id);
}

function usable(p: Place): boolean {
  const { workspaces } = useAppStore.getState();
  if (p.workspace && workspaces.length && !workspaces.some((w) => w.id === p.workspace)) return false;
  switch (p.view) {
    case 'threads':
      return leaves(p.panes.tree).some((l) => paneUsable(l.content, p.workspace));
    case 'inbox':
    case 'events':
    case 'workspace-events': {
      const at = p.inside as InboxSelection | null;
      if (at?.kind === 'app') return at.app.kind === 'local' || workspaces.some((w) => w.id === at.of);
      if (at?.kind === 'plugin') return usePlugins.getState().plugins.some((x) => x.id === at.id && x.enabled);
      return at?.kind !== 'thread' || !wasDeleted(at.sessionId);
    }
    case 'app-page':
      return !!p.app && (!!p.app.app || usePinnedApps.getState().pinned.some((a) => a.key === p.app!.key));
    case 'plugin-page':
      return usePlugins.getState().plugins.some((x) => x.id === p.plugin?.id && x.enabled);
    default:
      return true;
  }
}

/* ── Going somewhere ─────────────────────────────────────────────── */

/** Counts what the user asked for: only the last one may still change what is on screen. */
let turn = 0;
/** On the way: a step not finished yet. `from`: where it started, or, for Back, where it leads. */
let way: { from: Place; before: Stack<Place>; back: boolean } | null = null;
/** The stores change because a place is brought back, not because the user goes somewhere. */
let quiet = false;

function depart(from: Place): () => void {
  const start = way?.from ?? from;
  const before = way?.before ?? useHistory.getState().stack;
  const mine = ++turn;
  way = { from: start, before, back: false };
  useHistory.setState({ stack: leave(before, start), returning: false });
  return () => {
    if (mine !== turn) return;
    way = null;
    // It led nowhere new.
    if (same(start, placeNow())) useHistory.setState({ stack: before });
  };
}

/** Runs what takes the user somewhere, and records the place left. Calls inside one another make one step. */
export function navigate(go: () => void | Promise<unknown>): void {
  const arrived = depart(placeNow());
  let going: void | Promise<unknown>;
  try {
    going = go();
  } finally {
    if (!(going! instanceof Promise)) arrived();
  }
  if (going instanceof Promise) going.then(arrived, (e) => (console.warn('going there failed:', e), arrived()));
}

/** Changes the view without a step: for what isn't the user's doing, and inside `navigate`. */
export function stayAt(view: ViewMode, inside: unknown = null): void {
  useHistory.setState((s) => ({ view, inside: { ...s.inside, [view]: inside } }));
  try {
    localStorage.setItem(VIEW_KEY, view);
  } catch {
    /* best-effort */
  }
}

/** The user opens a view, or something inside it. `inside` is plain JSON; null is the view's start. */
export const goTo = (view: ViewMode, inside: unknown = null): void => navigate(() => stayAt(view, inside));

/** The user closes what is open inside a view, up to `to`, its start. Right after opening it from there, that is Back. */
export function goUp(view: ViewMode, to: unknown = null): void {
  const { stack } = useHistory.getState();
  const last = stack.past[stack.past.length - 1];
  const start = { ...placeNow(), view, inside: to, detail: null };
  if (!way && last && same(last, start)) return travel('back');
  goTo(view, to);
}

/** What is open inside the view: set it with `goTo` (the user's click) or `stayAt`. */
export const usePlaceIn = <T>(view: ViewMode): T | null => useHistory((s) => (s.inside[view] as T | undefined) ?? null);

/** Drops places that turned out to be gone, by what is open inside the view. */
export function forget(view: ViewMode, gone: (inside: unknown) => boolean): void {
  const { workspaceId } = useAppStore.getState();
  useHistory.setState((s) => ({ stack: without(s.stack, (p) => p.view === view && p.workspace === workspaceId && p.inside !== null && gone(p.inside)) }));
}

/* ── Back and Forward ────────────────────────────────────────────── */

/** Null when there is nowhere to go. */
function next(stack: Stack<Place>, dir: 'back' | 'forward', here: Place | null) {
  return step(stack, dir, here, usable, same);
}

export function travel(dir: 'back' | 'forward'): void {
  // Leaving before a step arrived: what it left is already the last one.
  const here = way ? (way.back ? way.from : null) : placeNow();
  const mine = ++turn;
  void (async () => {
    let { stack } = useHistory.getState();
    let moved = false;
    for (;;) {
      const to = next(stack, dir, here);
      if (!to) break;
      way = { from: to.to, before: to.stack, back: true };
      useHistory.setState({ stack: to.stack, returning: true });
      moved = true;
      const there = await bring(to.to, () => mine === turn);
      if (mine !== turn) return;
      if (there) return arrive(to.to);
      // Its threads are gone, which only shows once its workspace is open.
      stack = without(stack, (p) => p === to.to);
    }
    useHistory.setState({ stack });
    if (moved && here) {
      way = { from: here, before: stack, back: true };
      await bring(here, () => mine === turn);
    }
    if (mine === turn) arrive(moved ? here : null);
  })();
}

function arrive(at: Place | null) {
  way = null;
  useHistory.setState({ returning: false });
  if (at) scrollBack(at.scrolls);
}

/** A thread selected as part of a place: its panes are already as they should be. */
let placed: string | null = null;
export function justPlaced(id: string): boolean {
  const was = placed === id;
  placed = null;
  return was;
}

/** Puts a place back on screen; false when nothing of it is left. */
async function bring(p: Place, current: () => boolean): Promise<boolean> {
  const { workspaceId, enterWorkspace } = useAppStore.getState();
  let opening: Promise<boolean> | null = null;
  quiet = true;
  try {
    if (p.workspace && p.workspace !== workspaceId) opening = enterWorkspace(p.workspace);
    if (p.view === 'catalog') useAppsScreen.getState().show(p.detail);
    if (p.view === 'app-page') usePinnedApps.setState({ opened: p.app });
    if (p.view === 'plugin-page') usePlugins.setState({ target: p.plugin });
    stayAt(p.view, p.inside);
  } finally {
    quiet = false;
  }
  if (opening && !(await opening)) return false;
  if (!current()) return false;
  return p.view !== 'threads' || bringPanes(p);
}

function bringPanes({ panes: { tree, focusedKey, maximized, group, selected }, workspace }: Place): boolean {
  const panes = usePanes.getState();
  const gone = new Set(leaves(tree).flatMap((l) => (paneUsable(l.content, workspace) ? [] : [l.key])));
  if (gone.size === leaves(tree).length) return false;
  const app = useAppStore.getState();
  const groups = useGroups.getState();
  const known = groups.groups.some((g) => g.id === group) ? group : null;
  // An open group follows the layout: another one's must not go into it.
  if (groups.activeId !== known) useGroups.setState({ activeId: null, naming: false });
  if (panes.tree !== tree || gone.size) panes.restore(tree, focusedKey, { maximized, without: gone });
  else usePanes.setState({ focusedKey, maximized });
  if (groups.activeId !== known) useGroups.setState({ activeId: known });

  const now = usePanes.getState();
  const focused = leaves(now.tree).find((l) => l.key === now.focusedKey);
  const thread = (focused && threadOf(focused)) || [selected, ...leaves(now.tree).map(threadOf)].find((id) => id && app.sessions.some((s) => s.id === id));
  if (thread && thread !== app.selectedId) {
    placed = thread;
    app.select(thread);
  }
  return true;
}

/** Whether there is somewhere to go; follows what gets deleted. */
export function useCanTravel(): { back: boolean; forward: boolean } {
  const stack = useHistory((s) => s.stack);
  // What decides it besides the steps themselves.
  useHistory((s) => s.view);
  useHistory((s) => s.inside);
  usePanes((s) => s.tree);
  useAppStore((s) => s.sessions);
  useAppStore((s) => s.workspaces);
  usePlugins((s) => s.plugins);
  usePinnedApps((s) => s.pinned);
  const here = way ? (way.back ? way.from : null) : placeNow();
  return { back: !!next(stack, 'back', here), forward: !!next(stack, 'forward', here) };
}

/** What is open in the events of the workspaces left, for coming back to them. */
const eventsAt = new Map<string, unknown>();

/** Joins the stores that have ways of their own to open something; returns what stops it. */
export function watchPlaces(): () => void {
  const stops = [
    // Another server or account: none of it is there.
    onAccountChange((joined) => {
      if (joined) return;
      turn++;
      way = null;
      eventsAt.clear();
      useHistory.setState({ stack: empty(), inside: {}, returning: false });
      if (useHistory.getState().view === 'app-page') stayAt('threads');
    }),
    // An app opened from the sidebar or the Catalog: full-width.
    usePinnedApps.subscribe((s, was) => {
      if (s.opened === was.opened || !s.opened || quiet) return;
      const arrived = depart({ ...placeNow(), app: was.opened });
      stayAt('app-page');
      arrived();
    }),
    // A plugin opened (sidebar entry, Catalog, or its own ui.open): just its page.
    usePlugins.subscribe((s, was) => {
      if (s.target === was.target || !s.target || quiet) return;
      const arrived = depart({ ...placeNow(), plugin: was.target });
      stayAt('plugin-page');
      arrived();
    }),
    useAppsScreen.subscribe((s, was) => {
      if (s.detail === was.detail || quiet || useHistory.getState().view !== 'catalog') return;
      depart({ ...placeNow(), detail: was.detail })();
    }),
    useAppStore.subscribe((s, was) => {
      if (s.workspaceId === was.workspaceId) return;
      const { inside } = useHistory.getState();
      if (was.workspaceId) eventsAt.set(was.workspaceId, inside['workspace-events']);
      // The inbox and the events are above the workspaces; the rest is about the one left.
      useHistory.setState({ inside: { inbox: inside.inbox, events: inside.events, 'workspace-events': s.workspaceId ? eventsAt.get(s.workspaceId) : null } });
    }),
  ];
  return () => stops.forEach((stop) => stop());
}
