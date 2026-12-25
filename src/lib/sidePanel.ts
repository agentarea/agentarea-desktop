/**
 * The panel at the right of a thread: which tabs each thread has open there,
 * the one on top and how wide it is, also after a restart. Only that: what a
 * tab shows is read again when it is shown.
 */
import { create } from 'zustand';
import type { AppRef } from './pinnedApps';

/** What a tab can show. */
export type Surface =
  | { kind: 'browser'; connectionId: string; name: string }
  | { kind: 'files'; from?: 'task' | 'workspace'; file?: string | null }
  | { kind: 'changes' }
  | { kind: 'context' }
  | { kind: 'app'; app: AppRef }
  | { kind: 'plugin'; id: string };

export interface Panel {
  open: boolean;
  tabs: Surface[];
  /** the tab on top; null: the list of what can be opened */
  active: string | null;
  /** null: as wide as the last one was made */
  width: number | null;
}

/** One tab of each: opened again it comes to the front. */
export const tabId = (s: Surface) => (s.kind === 'browser' ? `browser:${s.connectionId}` : s.kind === 'app' ? `app:${s.app.key}` : s.kind === 'plugin' ? `plugin:${s.id}` : s.kind);

/** Whether the panel is out beside a split, and its width there: it shows the thread in use, and must not jump as that changes. */
export const SPLIT = 'split';

const KEY = 'aa.sidePanels';
const KEPT = 150;
const CLOSED: Panel = { open: false, tabs: [], active: null, width: null };
const KINDS = new Set(['browser', 'files', 'changes', 'context', 'app', 'plugin']);

/** Most recently changed last. */
function load(): Record<string, Panel> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return Object.fromEntries(
      Object.entries<any>(saved).flatMap(([id, p]) => {
        if (!p || !Array.isArray(p.tabs)) return [];
        const tabs: Surface[] = p.tabs.filter((t: any) => KINDS.has(t?.kind) && (t.kind !== 'app' || t.app?.key));
        return [[id, { open: p.open === true, tabs, active: tabs.some((t) => tabId(t) === p.active) ? p.active : null, width: typeof p.width === 'number' ? p.width : null }]];
      }),
    );
  } catch {
    return {};
  }
}

interface SidePanels {
  panels: Record<string, Panel>;
  /** covers the conversation; not kept, so that a restart shows the conversation */
  expanded: string | null;
  /** the panel on screen: where its openness is kept, and whose tabs it shows */
  onScreen: { holder: string; thread: string } | null;
  /** the list of surfaces should take the keyboard: the user asked for it */
  focusList: boolean;
  update: (id: string, change: Partial<Panel>) => void;
  setExpanded: (id: string | null) => void;
}

export const useSidePanels = create<SidePanels>((set, get) => ({
  panels: load(),
  expanded: null,
  onScreen: null,
  focusList: false,
  update: (id, change) => {
    const { [id]: was = CLOSED, ...rest } = get().panels;
    const panels = Object.fromEntries([...Object.entries(rest), [id, { ...was, ...change }] as const].slice(-KEPT));
    set({ panels });
    try {
      localStorage.setItem(KEY, JSON.stringify(panels));
    } catch {
      /* best-effort */
    }
  },
  setExpanded: (expanded) => set({ expanded }),
}));

export const panelOf = (id: string): Panel => useSidePanels.getState().panels[id] ?? CLOSED;
export const usePanel = (id: string): Panel => useSidePanels((s) => s.panels[id]) ?? CLOSED;

/** Puts the surface on top of the thread's panel and brings the panel out. */
export function openSurface(holder: string, thread: string, surface: Surface) {
  const { update } = useSidePanels.getState();
  const { tabs } = panelOf(thread);
  const id = tabId(surface);
  update(thread, { tabs: tabs.some((t) => tabId(t) === id) ? tabs : [...tabs, surface], active: id });
  update(holder, { open: true });
}

export function hidePanel(holder: string) {
  const { update, expanded, setExpanded } = useSidePanels.getState();
  if (expanded === holder) setExpanded(null);
  update(holder, { open: false });
}

/** Brings the panel out as it was left; with nothing in it, the list takes the keyboard. */
export function showPanel(holder: string, thread: string) {
  if (!panelOf(thread).active) useSidePanels.setState({ focusList: true });
  useSidePanels.getState().update(holder, { open: true });
}

export function showList(thread: string) {
  useSidePanels.setState({ focusList: true });
  useSidePanels.getState().update(thread, { active: null });
}

export function closeTab(thread: string, id: string) {
  const { tabs, active } = panelOf(thread);
  const at = tabs.findIndex((t) => tabId(t) === id);
  if (at < 0) return;
  const left = tabs.filter((_, i) => i !== at);
  const next = left[at] ?? left[at - 1];
  useSidePanels.getState().update(thread, { tabs: left, active: active === id ? (next ? tabId(next) : null) : active });
}

export function moveTab(thread: string, id: string, to: number) {
  const { tabs } = panelOf(thread);
  const tab = tabs.find((t) => tabId(t) === id);
  if (!tab || tabs.indexOf(tab) === to) return;
  const rest = tabs.filter((t) => t !== tab);
  rest.splice(to, 0, tab);
  useSidePanels.getState().update(thread, { tabs: rest });
}

/** What a tab remembers of itself, such as the open file. */
export function updateTab(thread: string, id: string, change: Partial<Extract<Surface, { kind: 'files' }>>) {
  useSidePanels.getState().update(thread, { tabs: panelOf(thread).tabs.map((t) => (tabId(t) === id ? ({ ...t, ...change } as Surface) : t)) });
}

/** ⌘W: the tab on top closes; the list goes back to a tab, or away with the panel. False: no panel on screen. */
export function closeOnScreen(): boolean {
  const at = useSidePanels.getState().onScreen;
  if (!at) return false;
  const { tabs, active } = panelOf(at.thread);
  if (active) closeTab(at.thread, active);
  else if (tabs.length) useSidePanels.getState().update(at.thread, { active: tabId(tabs[tabs.length - 1]) });
  else hidePanel(at.holder);
  return true;
}
