import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { ArrowUp, Bell, BellOff, Check, ChevronDown, ChevronRight, Columns3, LoaderCircle, Pause, Play, Radio, Search, TriangleAlert, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { create } from 'zustand';
import { EventDetail, EventMark } from '@/components/EventCard';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { EventWorkspace, useEventPage, useEventsView, useScope } from '@/components/eventsScope';
import { AlertActions, AlertsActions, useLook, type OpenAlert } from '@/components/EventFeed';
import { ago } from '@/components/format';
import { NewTask, type CommandContext } from '@/components/NewTask';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import { SourceMark } from '@/components/SourceMark';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { onAccountChange, sameAccount } from '@/lib/account';
import { useKnownWorkspaces } from '@/lib/allAgents';
import { webAppUrl } from '@/lib/config';
import { alertState, fullTime, isSent, kindName, kindOption, moreText, nameOf, readCard, shortName } from '@/lib/eventCard';
import { followed, knownStreams, useEvents } from '@/lib/events';
import {
  bursts, commandText, forText, GONE, keepEvent, knownEvent, lineOf, listed, loadBodies, loadSites, pack, pageOf, readForText, senderName, TICK, useEventStream, type Placed,
} from '@/lib/eventStream';
import { isDenied } from '@/lib/failing';
import { goTo, goUp, stayAt, useHistory } from '@/lib/history';
import type { InboxSelection } from '@/lib/inbox';
import { EVENT_KEYS } from '@/lib/inboxKeys';
import { useSteady } from '@/lib/steady';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/* ── Names ───────────────────────────────────────────────────────── */

const NO_ACCESS_NAME = 'Stream';
/** Names of streams and workspaces, for what is on screen. */
function useNames() {
  const feeds = useEvents((s) => s.feeds);
  const workspaces = useKnownWorkspaces();
  const scope = useScope();
  return useMemo(() => {
    const streams = new Map(workspaces.flatMap((w) => (feeds[w.id]?.streams ?? knownStreams(w.id)).map((s) => [s.id, s.name] as const)));
    return {
      stream: (e: { streamId: string; kind: string }) => streams.get(e.streamId) ?? NO_ACCESS_NAME,
      workspace: (of: string) => workspaces.find((w) => w.id === of)?.name ?? '',
      many: !scope && workspaces.length > 1,
    };
  }, [feeds, workspaces, scope]);
}

const plural = (n: number, one: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`;
const list = (names: string[]) => (names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and '));

/* ── How the table looks: kept ───────────────────────────────────── */

/** Those that can be hidden, in the order they go when there is no room. */
const COLUMNS = [
  { id: 'kind', name: 'Kind', width: 136 },
  { id: 'workspace', name: 'Workspace', width: 128 },
] as const;
type ColumnId = (typeof COLUMNS)[number]['id'];
type Sized = ColumnId | 'source';
const SOURCE_WIDTH = 168;
const PANEL_WIDTH = 480;
const LOOK_KEY = 'aa.eventsTable';

interface Look {
  hidden: ColumnId[];
  widths: Partial<Record<Sized, number>>;
  panel: number;
  /** the alerts on top are folded away */
  folded: boolean;
}
const LOOK: Look = { hidden: [], widths: {}, panel: PANEL_WIDTH, folded: false };
function savedLook(): Look {
  try {
    return { ...LOOK, ...JSON.parse(localStorage.getItem(LOOK_KEY) ?? '{}') };
  } catch {
    return LOOK;
  }
}
export const useTableLook = create<Look>(() => savedLook());
const setLook = (part: Partial<Look>) => {
  useTableLook.setState(part);
  try {
    localStorage.setItem(LOOK_KEY, JSON.stringify(useTableLook.getState()));
  } catch {
    /* best-effort */
  }
};

/** Where each page's table was left; for this account, while the app runs. */
const NOWHERE = { top: 0, unfolded: new Set<string>() as ReadonlySet<string>, what: '' };
const places = new Map<string, typeof NOWHERE>();
onAccountChange(() => places.clear());

/** Follows the pointer; `done` once it is let go. */
function drag(e: ReactPointerEvent, move: (dx: number) => void) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const x0 = e.clientX;
  document.body.classList.add('pane-resizing-row');
  const on = (ev: PointerEvent) => move(ev.clientX - x0);
  const up = () => {
    window.removeEventListener('pointermove', on);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    document.body.classList.remove('pane-resizing-row');
    setLook({});
  };
  window.addEventListener('pointermove', on);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

/** Between the table and what is open beside it. `room`: the width of both. */
export function PanelHandle({ room }: { room: number }) {
  const panel = panelWidth(useTableLook((s) => s.panel), room);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the panel"
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => drag(e, (dx) => useTableLook.setState({ panel: panelWidth(panel - dx, room) }))}
      onDoubleClick={() => setLook({ panel: PANEL_WIDTH })}
      className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize hover:bg-ring/50"
    />
  );
}
/** Under it what is open covers the table. */
export const TABLE_AND_PANEL = 760;
export const panelWidth = (wanted: number, room: number) => Math.round(Math.max(340, Math.min(wanted, room - 400)));

/* ── The table ───────────────────────────────────────────────────── */

const ROW = 36;
/** Two lines, as in the inbox. */
const TALL_ROW = 60;
const HEAD = 32;
const OVER = 10;
/** Alerts shown on top; the others are a click away. */
const FEW = 5;
const TITLE_MIN = 260;
const TICK_WIDTH = 16;
const TIME_WIDTH = 72;
const GAP = 12;
const SIDES = 32;

interface EventLine {
  type: 'event';
  key: string;
  event: Placed;
  /** all of the burst, on its first line */
  burst: Placed[];
  open: boolean;
  inside: boolean;
  alert: OpenAlert | null;
  /** how many times it happened */
  times: number;
  /** when it first did, ms */
  first: number;
}
type Line = EventLine | { type: 'alerts'; key: string } | { type: 'rest'; key: string };
const isEvent = (l: Line): l is EventLine => l.type === 'event';

const FIELD = 'input:not([type=checkbox]), textarea, select, [contenteditable=true]';
const POPUP = '[role=menu], [role=dialog], [role=listbox]';

/** Which columns there is room for. */
function useColumns(width: number, many: boolean) {
  const { hidden, widths } = useTableLook();
  return useMemo(() => {
    const size = (c: (typeof COLUMNS)[number]) => widths[c.id] ?? c.width;
    let source = widths.source ?? SOURCE_WIDTH;
    let shown = COLUMNS.filter((c) => !hidden.includes(c.id) && (c.id !== 'workspace' || many));
    const title = () => width - SIDES - TICK_WIDTH - TIME_WIDTH - source - shown.reduce((n, c) => n + size(c) + GAP, 0) - 3 * GAP;
    while (shown.length && title() < TITLE_MIN) shown = shown.slice(1);
    // The mark alone still says where it is from.
    if (title() < TITLE_MIN) source = 20;
    const has = (id: ColumnId) => shown.some((c) => c.id === id);
    const of = (id: ColumnId) => (has(id) ? [`${size(COLUMNS.find((c) => c.id === id)!)}px`] : []);
    return {
      workspace: has('workspace'),
      kind: has('kind'),
      named: source > 20,
      grid: [`${TICK_WIDTH}px`, `${source}px`, 'minmax(0,1fr)', ...of('workspace'), ...of('kind'), `${TIME_WIDTH}px`].join(' '),
    };
  }, [hidden, widths, width, many]);
}
type Columns = ReturnType<typeof useColumns>;

const unclear = (e: Placed) =>
  // The feed's own line doesn't say it: who a chat's number is, or what the event is at all.
  e.title === undefined && (!e.summary || e.sourceType === 'mcp_tool' || (!!e.sender && !senderName(e.sender)));

/** Every event of every stream the page is of, live, with a way to choose some for an agent. `alerts`: open ones of the streams that notify. */
export function EventsTable({ selected, covered, narrow, alerts: allAlerts }: { selected: InboxSelection | null; /** something open lies over it */ covered: boolean; narrow: boolean; alerts: OpenAlert[] }) {
  const known = useKnownWorkspaces();
  const connected = useAppStore((s) => s.connection === 'connected');
  const offline = useAppStore((s) => s.connection === 'offline');
  const { scope, parts, filter, shown, paused, ticked, loadingOlder, recall, tick, loadOlder, showNew, setTicked, setFilter } = useEventPage();
  const view = useEventsView();
  const bodies = useEventStream((s) => s.bodies);
  const [place] = useState(() => places.get(scope) ?? NOWHERE);
  const feeds = useEvents((s) => s.feeds);
  const names = useNames();
  const folded = useTableLook((s) => s.folded);
  const [allOfThem, setAllOfThem] = useState(false);
  const [unfolded, setUnfolded] = useState(place.unfolded);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  const [height, setHeight] = useState(800);
  /** the first row on screen: a scroll inside it changes nothing */
  const [start, setStart] = useState(0);
  const hovering = useRef(false);
  const lastTicked = useRef<string | null>(null);
  /** the row the keys are at */
  const [cursor, setCursor] = useState<string | null>(null);
  const { look, busy, error } = useLook();
  const chosen = selected?.kind === 'event' ? selected.id : null;
  const row = narrow ? TALL_ROW : ROW;
  const columns = useColumns(width, names.many);

  const ids = scope || known.map((w) => w.id).join(' ');
  const what = JSON.stringify([filter.of, filter.stream, filter.kind, filter.platform]);
  useLayoutEffect(() => {
    if (ids) recall(ids.split(' '));
  }, [ids, what, recall]);
  const hiddenNow = useRef(covered);
  hiddenNow.current = covered;
  useEffect(() => {
    if (!connected || !ids) return;
    const all = ids.split(' ');
    const go = (now?: 'opened') => void (document.visibilityState === 'visible' && !hiddenNow.current && tick(all, now));
    go('opened');
    // Asked more often than read: what another page has just read isn't due yet.
    const t = setInterval(() => go(), TICK / 4);
    const seen = () => go();
    document.addEventListener('visibilitychange', seen);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [connected, ids, what, tick]);
  // Names come with the events. Without any: is there a stream at all?
  const bare = !!scope && !!parts[scope]?.loaded && !parts[scope].events.length;
  useEffect(() => {
    if (connected && bare && !useEvents.getState().feeds[scope]?.listed) void useEvents.getState().loadStreams(scope);
  }, [connected, bare, scope]);

  // Searched by whose they are too, as far as it is read.
  const read = filter.text.trim() ? bodies : null;
  const { events, fresh, loaded } = useMemo(() => listed({ parts, filter, shown }, (e) => [names.stream(e), read && nameOf(e, read[e.id] ?? null)]), [parts, filter, shown, names, read]);

  // Alerts that pass the filter, on top of the others and not once more among them.
  const passing = useMemo(() => {
    const q = filter.text.trim().toLowerCase();
    const kind = filter.kind;
    return allAlerts.filter(
      ({ of, event: e }) =>
        (!filter.of || of === filter.of) &&
        (!filter.stream || e.streamId === filter.stream) &&
        (!kind || (kind.endsWith('.*') ? e.kind.startsWith(kind.slice(0, -1)) : e.kind === kind)) &&
        (!q || [e.summary, e.sender, e.kind, e.title, e.text, names.stream(e), feeds[of]?.bodies[e.id] ? lineOf(e, feeds[of].bodies) : null].some((x) => x?.toLowerCase().includes(q))),
    );
  }, [allAlerts, filter, names, feeds]);
  const alerts = useSteady(passing, passing.map((a) => `${a.key}@${a.event.id}`).join(' '), box);

  const { lines, index, all } = useMemo(() => {
    const top: Line[] = [];
    const taken = new Set<string>();
    const unfoldedHas = (l: Placed[]) => l.length > 1 && l.some((e) => unfolded.has(e.id));
    const put = (burst: Placed[], alert: OpenAlert | null, times: number, first: number): EventLine[] => {
      const open = unfoldedHas(burst);
      const line: EventLine = { type: 'event', key: burst[0].id, event: burst[0], burst, open, inside: false, alert, times, first };
      return open ? [line, ...burst.slice(1).map((event): EventLine => ({ type: 'event', key: event.id, event, burst: [event], open: false, inside: true, alert: null, times: 1, first: event.at }))] : [line];
    };
    if (alerts.length) {
      top.push({ type: 'alerts', key: 'alerts' });
      if (!folded)
        for (const a of alerts.slice(0, allOfThem ? undefined : FEW)) {
          keepEvent(a.event, a.of);
          const newest = knownEvent(a.event.id)!;
          // Its repeats, back to where it was last resolved.
          const same = a.event.sessionKey
            ? events.filter((e) => e.of === a.of && e.streamId === a.event.streamId && e.sessionKey === a.event.sessionKey && e.sequence > a.since && e.sequence < a.event.sequence)
            : [];
          for (const e of [newest, ...same]) taken.add(e.id);
          top.push(...put([newest, ...same], a, Math.max(a.times, same.length + 1), Math.min(a.first, (same[same.length - 1] ?? newest).at)));
        }
      top.push({ type: 'rest', key: 'rest' });
    }
    const rest = bursts(taken.size ? events.filter((e) => !taken.has(e.id)) : events).flatMap((b) => put(b.events, null, b.events.length, b.events[b.events.length - 1].at));
    const lines = [...top, ...rest];
    return { lines, index: new Map(lines.map((l, i) => [l.key, i])), all: lines.filter(isEvent) };
  }, [events, alerts, unfolded, folded, allOfThem]);

  // What arrives goes on top by itself only when nobody is looking at a row.
  const calm = !paused && !ticked.length && !chosen && !cursor;
  const settle = useCallback(() => {
    if (fresh && calm && !hovering.current && (box.current?.scrollTop ?? 0) < 4) showNew();
  }, [fresh, calm, showNew]);
  useEffect(settle, [settle]);

  const from = Math.max(0, start - OVER);
  const seen = lines.slice(from, start + Math.ceil(height / row) + OVER);
  const more = Object.values(parts).some((p) => p.older !== null);
  const reading = connected && !Object.values(parts).some((p) => p.loaded || p.error || p.events.length);
  const feed = scope ? feeds[scope] : undefined;
  const noAccess = !!scope && isDenied(parts[scope]?.error) && !events.length;
  const noStreams = !!scope && !!feed?.listed && !feed.streams.length;
  const slug = known.find((w) => w.id === scope)?.slug;
  const web = noStreams && slug ? webAppUrl(`/w/${encodeURIComponent(slug)}/events`) : null;

  /* What is on screen stays where it is, whatever comes or goes above it. */
  const held = useRef<{ key: string; off: number } | null>(null);
  const hold = () => {
    const el = box.current!;
    const open = chosen ? index.get(chosen) : undefined;
    const top = el.scrollTop;
    const inView = open !== undefined && open * row >= top - row && (open + 1) * row < top + el.clientHeight;
    const at = inView ? open : Math.floor(top / row);
    held.current = lines[at] && (top > 0 || inView) ? { key: lines[at].key, off: (at * row - top) / row } : null;
  };
  useLayoutEffect(() => {
    const el = box.current!;
    const at = held.current && index.get(held.current.key);
    if (at !== undefined && at !== null) {
      const top = (at - held.current!.off) * row;
      if (Math.abs(top - el.scrollTop) > 1) el.scrollTop = Math.max(0, top);
    }
    hold();
    setStart(Math.floor(el.scrollTop / row));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `index` is new with every list
  }, [index, row, chosen]);

  // Back from elsewhere: where it was. Another question: its beginning.
  const asked = `${what}${filter.text}`;
  const wasAsked = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    const back = wasAsked.current === null && place.what === asked;
    if (back) el.scrollTop = place.top;
    else if (wasAsked.current !== asked) {
      el.scrollTop = 0;
      lastTicked.current = null;
      setCursor(null);
    }
    wasAsked.current = asked;
    held.current = null;
    hold();
    setStart(Math.floor(el.scrollTop / row));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the question changes
  }, [asked]);
  const leaving = useRef({ unfolded, asked });
  leaving.current = { unfolded, asked };
  useLayoutEffect(() => {
    const el = box.current!;
    const measure = () => {
      setWidth(el.clientWidth);
      setHeight(el.clientHeight);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => {
      watch.disconnect();
      places.set(scope, { top: el.scrollTop, unfolded: leaving.current.unfolded, what: leaving.current.asked });
    };
  }, [scope]);
  const onScroll = () => {
    const el = box.current!;
    hold();
    setStart(Math.floor(el.scrollTop / row));
    if (more && !loadingOlder && el.scrollTop + el.clientHeight > el.scrollHeight - 12 * row) void loadOlder();
    settle();
  };

  // What the feed's own line leaves open, for the rows that stay on screen.
  const mute = seen.filter(isEvent).filter((l) => unclear(l.event)).map((l) => l.event.id).join(' ');
  useEffect(() => {
    if (!mute || covered) return;
    let live = true;
    const t = setTimeout(() => void loadBodies(mute.split(' ').filter((id) => !(id in useEventStream.getState().bodies)).map((id) => knownEvent(id)!).filter(Boolean), () => live), 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [mute, covered]);
  useEffect(() => void loadSites(events), [events]);

  const show = useCallback((e: Placed, more = false) => (more ? stayAt : goTo)(view, { kind: 'event', id: e.id, of: e.of } satisfies InboxSelection), [view]);
  const listedIds = useMemo(() => new Set(all.flatMap((l) => l.burst.map((e) => e.id))), [all]);
  const toggle = (l: EventLine, range: boolean) => {
    const on = new Set(ticked);
    const own = (x: EventLine) => (x.open ? [x.event] : x.burst).map((e) => e.id);
    const at = range && lastTicked.current ? all.findIndex((x) => x.key === lastTicked.current) : -1;
    const to = all.indexOf(l);
    const span = at < 0 ? own(l) : all.slice(Math.min(at, to), Math.max(at, to) + 1).flatMap(own);
    const add = !own(l).every((id) => on.has(id));
    for (const id of span) if (add) on.add(id);
    else on.delete(id);
    lastTicked.current = l.key;
    setCursor(l.key);
    // In the order on screen, then those whose row is folded away or not in this list.
    setTicked([...new Set([...listedIds].filter((id) => on.has(id)).concat([...on]))]);
    // The panel shows what the command is about: the ticked ones now, not the one that was open.
    if (chosen && on.size) goUp(view);
  };
  const fold = (l: EventLine) => {
    const next = new Set(unfolded);
    if (l.open) for (const e of l.burst) next.delete(e.id);
    else next.add(l.burst[l.burst.length - 1].id);
    setUnfolded(next);
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  const byKeys = useRef<unknown>(null);
  /** the row to give the focus to, once it is drawn */
  const toFocus = useRef<string | null>(null);
  keys.current = (e) => {
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || e.isComposing || !target.closest || target.closest(POPUP) || document.querySelector('[role=dialog], [role=menu]')) return;
    const key = EVENT_KEYS.find((k) => k.on(e, !!target.closest(FIELD)))?.id;
    // What is open beside the table has keys and buttons of its own.
    const beside = !!target.closest('[data-events-panel]');
    if (!key || (covered && key !== 'close')) return;
    if (key === 'close') {
      if (selected) goUp(view);
      else if (ticked.length) setTicked([]);
      else if (cursor) setCursor(null);
      else return;
      return e.preventDefault();
    }
    const at = all.findIndex((l) => l.key === (cursor ?? chosen));
    if (key === 'next' || key === 'previous') {
      if (!all.length || (beside && e.code.startsWith('Arrow') && !e.altKey)) return;
      e.preventDefault();
      const firstSeen = all.findIndex((l) => index.get(l.key)! >= (box.current!.scrollTop || 0) / row);
      const next = at < 0 ? Math.max(0, firstSeen) : Math.min(all.length - 1, Math.max(0, at + (key === 'next' ? 1 : -1)));
      const l = all[next];
      setCursor(l.key);
      if (!target.closest(FIELD)) toFocus.current = l.key;
      // Going through the events with one open is one step back, however far.
      if (chosen) {
        const inside = () => useHistory.getState().inside[view];
        show(l.event, !!byKeys.current && byKeys.current === inside());
        byKeys.current = inside();
      }
      const el = box.current!;
      const line = index.get(l.key)!;
      if (line * row < el.scrollTop) el.scrollTop = Math.max(0, line * row - (next === 0 ? HEAD : 0));
      else if ((line + 1) * row + HEAD > el.scrollTop + el.clientHeight) el.scrollTop = (line + 1) * row + HEAD - el.clientHeight;
      return;
    }
    if (beside || target.closest('button:not([data-event-row]), a, summary, [role=separator]')) return;
    if (key === 'mark') {
      if (target.closest('input') && e.code === 'Space') return;
      const el = box.current!;
      const mid = at < 0 ? -1 : HEAD + (index.get(all[at].key)! + 0.5) * row;
      // Only what the user sees is marked; else Space goes on down the list, as anywhere.
      if (mid < el.scrollTop + HEAD || mid > el.scrollTop + el.clientHeight) {
        if (e.code !== 'Space') return;
        el.scrollBy({ top: el.clientHeight - HEAD - row });
        return e.preventDefault();
      }
    }
    if (at < 0) return;
    const l = all[at];
    e.preventDefault();
    if (key === 'open') return show(l.event);
    if (key === 'mark') return toggle(l, false);
    if (l.burst.length > 1 && l.open !== (key === 'unfold')) fold(l);
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  useEffect(() => {
    if (!toFocus.current) return;
    box.current?.querySelector<HTMLElement>(`[data-event-row="${CSS.escape(toFocus.current)}"]`)?.focus({ preventScroll: true });
    toFocus.current = null;
  });

  // Rows are drawn again only when they change: they get functions that stay the same.
  const act = useRef({ toggle, fold, open: (_: EventLine) => {}, look: (a: OpenAlert[]) => void look(a) });
  act.current = {
    toggle,
    fold,
    look: (a) => void look(a),
    open: (l) => {
      setCursor(l.key);
      show(l.event);
    },
  };

  const on = useMemo(() => new Set(ticked), [ticked]);
  const elsewhere = ticked.filter((id) => !listedIds.has(id)).length;
  const allOn = useMemo(() => all.length > 0 && all.every((l) => l.burst.every((e) => on.has(e.id))), [all, on]);
  const everything = () => setTicked([...new Set([...listedIds, ...ticked])]);
  const failed = Object.entries(parts).filter(([, p]) => p.error);
  const narrowed = !!((filter.of && !scope) || filter.stream || filter.kind || filter.text.trim());
  const marks = (
    <Tick
      checked={allOn}
      some={!allOn && ticked.length > 0}
      disabled={!all.length}
      label={allOn || ticked.length ? 'Clear the selection' : `Select all ${events.length} loaded`}
      onChange={() => (allOn || ticked.length ? setTicked([]) : everything())}
    />
  );
  const again = (of: string[]) => {
    void tick(of, true);
    void useEvents.getState().refresh(of);
  };
  const troubles = noAccess || !connected ? [] : [
    ...failed.flatMap(([of, p]) => (p.stuck ? [{ of, what: 'events', error: p.error! }] : [])),
    ...Object.entries(feeds).flatMap(([of, f]) => ((!scope || of === scope) && f.stuck && !parts[of]?.stuck ? [{ of, what: 'alerts', error: f.error! }] : [])),
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-events inert={covered}>
      <Toolbar
        narrow={narrow}
        many={names.many}
        fresh={fresh}
        onFresh={() => {
          showNew();
          held.current = null;
          box.current?.scrollTo(0, 0);
        }}
      >
        <Troubles all={troubles} name={names.workspace} onAgain={again} />
        <span className="truncate tabular-nums">
          {ticked.length ? `${plural(ticked.length, 'event')} selected${elsewhere ? `, ${elsewhere.toLocaleString('en-US')} not in this list` : ''}` : filter.text.trim() ? `${events.length.toLocaleString('en-US')} ${events.length === 1 ? 'match' : 'matches'} in ${loaded.toLocaleString('en-US')} loaded` : `${plural(events.length, 'event')} loaded`}
        </span>
        {ticked.length > 0 && !allOn && listedIds.size > 0 && (
          <button type="button" className="shrink-0 text-link underline-offset-2 hover:underline" onClick={everything}>
            Select all {listedIds.size.toLocaleString('en-US')}
          </button>
        )}
        {narrow && ticked.length > 0 && (
          <Button size="xs" variant="outline" className="shrink-0" onClick={() => goTo(view, { kind: 'new', of: '' } satisfies InboxSelection)}>
            Give to an agent
          </Button>
        )}
      </Toolbar>
      {offline && all.length > 0 && (
        <p role="status" className="shrink-0 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">
          Not connected. These are the events loaded before.
        </p>
      )}
      {error && <p role="alert" title={`${error.text}\n${error.detail}`} className="shrink-0 truncate border-b border-border px-4 py-1.5 text-caption text-status-danger">{error.text}</p>}
      <div
        ref={box}
        data-events-scroll
        role="table"
        aria-label="Events"
        aria-rowcount={lines.length}
        onScroll={onScroll}
        onPointerEnter={() => (hovering.current = true)}
        onPointerLeave={() => {
          hovering.current = false;
          settle();
        }}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto scrollbar-sleek [overflow-anchor:none]"
      >
        <TableHead columns={columns} narrow={narrow} marks={marks} />
        <div role="rowgroup" style={{ height: lines.length * row, position: 'relative' }}>
          {seen.map((l, i) =>
            isEvent(l) ? (
              <ErrorBoundary key={l.key} of={bodies[l.event.id]} fallback={() => <PlainRow event={l.event} top={(from + i) * row} height={row} onOpen={() => act.current.open(l)} />}>
                <EventRow
                  line={l}
                  top={(from + i) * row}
                  body={bodies[l.event.id]}
                  has={l.event.id in bodies}
                  stream={names.stream(l.event)}
                  columns={columns}
                  narrow={narrow}
                  open={chosen === l.event.id}
                  current={cursor === l.key}
                  checked={(l.open ? [l.event] : l.burst).every((e) => on.has(e.id))}
                  some={(l.open ? [l.event] : l.burst).some((e) => on.has(e.id))}
                  busy={busy}
                  act={act}
                />
              </ErrorBoundary>
            ) : (
              <div key={l.key} role="row" style={{ top: (from + i) * row, height: row }} className="absolute inset-x-0 flex items-center gap-1.5 border-b border-border bg-sidebar px-4 text-caption text-muted-foreground">
                {l.type === 'rest' ? (
                  <span role="cell" className="font-medium text-foreground">Latest</span>
                ) : (
                  <>
                    <button type="button" aria-expanded={!folded} onClick={() => setLook({ folded: !folded })} className="flex items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      {folded ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                      <span className="font-medium text-foreground">Needs attention</span>
                      <span className="tabular-nums">{alerts.length}</span>
                    </button>
                    {!folded && alerts.length > FEW && (
                      <button type="button" className="ml-1.5 text-link underline-offset-2 hover:underline" onClick={() => setAllOfThem(!allOfThem)}>
                        {allOfThem ? `Show ${FEW}` : `Show all ${alerts.length}`}
                      </button>
                    )}
                    <span className="ml-auto">
                      <AlertsActions alerts={alerts} busy={busy} onLook={(a, runner) => void look(a, runner)} />
                    </span>
                  </>
                )}
              </div>
            ),
          )}
        </div>
        {!connected && !all.length ? (
          <Empty title="Not connected" text="Events come from your AgentArea streams once you are signed in and online." />
        ) : noAccess ? (
          <Empty title="You have no access to these events" text="An admin of the workspace can give it to you." />
        ) : reading ? (
          <p className="flex items-center justify-center gap-2 py-8 text-caption text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" /> Loading events…
          </p>
        ) : (
          <>
            {!all.length && !failed.length && noStreams && !narrowed ? (
              <Empty title="This workspace has no streams yet">
                {web && (
                  <button type="button" className="mt-1 text-caption text-link underline-offset-2 hover:underline" onClick={() => void import('@tauri-apps/plugin-opener').then((o) => o.openUrl(web))}>
                    Open its streams in AgentArea
                  </button>
                )}
              </Empty>
            ) : !all.length && !failed.length && (
              <Empty
                title={narrowed ? 'Nothing matches' : 'No events yet'}
                text={filter.text.trim() ? 'Only loaded events are searched. Load older ones to look further back.' : narrowed ? 'No event passes this filter.' : 'What your streams receive shows up here: messages, alerts, webhooks.'}
              >
                {narrowed && (
                  <Button size="xs" variant="outline" className="mt-3" onClick={() => setFilter({ of: null, stream: null, in: null, kind: null, text: '' })}>
                    Clear the filter
                  </Button>
                )}
              </Empty>
            )}
            {!all.length && failed.length > 0 && (
              <Empty title="Couldn’t load events">
                <Button size="xs" variant="outline" className="mt-3" onClick={() => again(failed.map(([of]) => of))}>
                  Try again
                </Button>
              </Empty>
            )}
            {more && connected && (
              <div className="flex flex-col items-center gap-1 px-4 py-2 text-center text-caption text-muted-foreground">
                {lines.length > 0 && filter.text.trim() && <p>Searched only the {loaded.toLocaleString('en-US')} loaded events. Older ones may match too.</p>}
                <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={loadingOlder} onClick={() => void loadOlder()}>
                  {loadingOlder && <LoaderCircle className="animate-spin" />} Load older
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

interface Trouble {
  of: string;
  what: string;
  error: string;
}
/** What keeps failing, in the toolbar: a line of its own would push the table down and up again. */
function Troubles({ all, name, onAgain }: { all: Trouble[]; name: (of: string) => string; onAgain: (of: string[]) => void }) {
  if (!all.length) return null;
  const denied = all.every((t) => isDenied(t.error));
  const which = all.length === 1 ? name(all[0].of) || 'events' : `${all.length} workspaces`;
  const retry = all.filter((t) => !isDenied(t.error));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" className="min-w-0 shrink text-muted-foreground" data-troubles>
          <TriangleAlert className="text-status-attention" />
          <span className="truncate">{denied ? `No access to ${which}` : `Couldn’t update ${which}`}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-y-auto">
        {all.map(({ of, what, error }) => (
          <p key={of} title={error} className="px-2 py-1 text-caption text-muted-foreground">
            <span className="text-foreground">{name(of) || 'Events'}</span>: {isDenied(error) ? `you don’t have access to its ${what}` : `couldn’t load ${what}`}
          </p>
        ))}
        {retry.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onAgain(retry.map((t) => t.of))}>Try again</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TableHead({ columns: c, narrow, marks }: { columns: Columns; narrow: boolean; marks: React.ReactNode }) {
  const widths = useTableLook((s) => s.widths);
  if (narrow) {
    return (
      <label className="sticky top-0 z-10 flex h-8 items-center gap-2.5 border-b border-border bg-background px-4 text-caption text-muted-foreground">
        {marks} Select all
      </label>
    );
  }
  const cell = (name: string, id?: Sized) => {
    const usual = id === 'source' ? SOURCE_WIDTH : (COLUMNS.find((x) => x.id === id)?.width ?? 0);
    const now = (id && widths[id]) ?? usual;
    // The title takes what is left: the columns after it grow to the left.
    const sign = id === 'source' ? 1 : -1;
    return (
      <div role="columnheader" className="relative flex h-full min-w-0 items-center">
        <span className="truncate">{name}</span>
        {id && (
          <span
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize ${name}`}
            title="Drag to resize · double-click to reset"
            onPointerDown={(e) => drag(e, (dx) => useTableLook.setState((s) => ({ widths: { ...s.widths, [id]: Math.min(360, Math.max(80, now + sign * dx)) } })))}
            onDoubleClick={() => setLook({ widths: { ...widths, [id]: undefined } })}
            className={cn('absolute inset-y-0 w-3 cursor-col-resize after:absolute after:inset-y-2 after:left-1/2 after:w-px after:bg-border hover:after:bg-ring', id === 'source' ? '-right-3' : '-left-3')}
          />
        )}
      </div>
    );
  };
  return (
    <div role="row" style={{ gridTemplateColumns: c.grid, height: HEAD }} className="sticky top-0 z-10 grid items-center gap-x-3 border-b border-border bg-background px-4 text-meta tracking-wide text-muted-foreground uppercase">
      <div role="columnheader" className="flex">
        {marks}
      </div>
      {cell(c.named ? 'Source' : '', c.named ? 'source' : undefined)}
      {cell('Event')}
      {c.workspace && cell('Workspace', 'workspace')}
      {c.kind && cell('Kind', 'kind')}
      <div role="columnheader" className="text-right">
        Time
      </div>
    </div>
  );
}

/** In place of a row that can't be drawn: still there, still opens. */
const PlainRow = ({ event, top, height, onOpen }: { event: Placed; top: number; height: number; onOpen: () => void }) => (
  <button type="button" data-plain-row onClick={onOpen} style={{ top, height }} className="absolute inset-x-0 flex items-center border-b border-border px-4 text-left text-compact text-muted-foreground hover:bg-muted/40">
    <span className="truncate">{event.summary ?? event.kind}</span>
  </button>
);

interface RowProps {
  line: EventLine;
  top: number;
  body: unknown;
  has: boolean;
  stream: string;
  columns: Columns;
  narrow: boolean;
  open: boolean;
  /** the keys are at it */
  current: boolean;
  checked: boolean;
  some: boolean;
  busy: boolean;
  act: { current: { toggle: (l: EventLine, range: boolean) => void; fold: (l: EventLine) => void; open: (l: EventLine) => void; look: (a: OpenAlert[]) => void } };
}

const EventRow = memo(function EventRow({ line: l, top, body, has, stream, columns: c, narrow, open, current, checked, some, busy, act }: RowProps) {
  const e = l.event;
  const card = useMemo(() => readCard(e, has ? body : null), [e, body, has]);
  const state = card.state ?? alertState(e);
  const more = moreText(card);
  const name = shortName(card);
  const sender = name && isSent(card) && <span className="max-w-[min(12rem,40%)] shrink-0 truncate text-muted-foreground">{name}:</span>;
  const by = name && !isSent(card) ? `by ${name}` : null;
  const style: CSSProperties = { top, height: narrow ? TALL_ROW : ROW, ...(!narrow && { gridTemplateColumns: c.grid }) };
  const shell = cn(
    'group absolute inset-x-0 border-b border-border px-4 text-compact',
    open ? 'bg-accent' : current ? 'bg-accent/60' : 'hover:bg-muted/40',
    current && 'shadow-[inset_2px_0_0_var(--ring)]',
  );
  const button = (
    <button
      type="button"
      data-event-row={l.key}
      aria-current={open}
      aria-label={card.title}
      tabIndex={current || open ? 0 : -1}
      onClick={() => act.current.open(l)}
      className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    />
  );
  const tick = <Tick checked={checked} some={some} label={`Select: ${card.title}`} onChange={(range) => act.current.toggle(l, range)} />;
  // Those that are here can be shown one by one.
  const each = l.burst.length > 1;
  const count = l.times > 1 && (
    <button
      type="button"
      tabIndex={each ? undefined : -1}
      aria-expanded={each ? l.open : undefined}
      title={`First ${fullTime(l.first)}, last ${fullTime(e.at)}${each ? `. Click to ${l.open ? 'fold' : l.burst.length < l.times ? `show the ${l.burst.length} loaded` : 'show each'}` : ''}`}
      onClick={() => (each ? act.current.fold(l) : act.current.open(l))}
      className={cn('pointer-events-auto relative ml-auto shrink-0 rounded-sm text-caption text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring', each && 'hover:text-foreground')}
    >
      {l.times.toLocaleString('en-US')} times
    </button>
  );
  const status = state && <StatusIndicator kind={state.kind} label={state.label} />;
  const time = (
    <span className={cn('shrink-0 text-right text-caption text-muted-foreground tabular-nums', l.alert && !narrow && 'group-hover:invisible group-focus-within:invisible')} title={fullTime(e.at)}>
      {ago(e.at)}
    </span>
  );
  // Over the end of the row: it keeps its height and its columns.
  const actions = l.alert && (
    <div
      className={cn(
        'flex items-center gap-1',
        narrow ? 'pointer-events-auto relative shrink-0' : 'absolute inset-y-0 right-3 pl-2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
        // As the row is under it, but not see-through.
        !narrow && (open ? 'bg-accent' : current ? 'bg-[color-mix(in_oklab,var(--accent)_60%,var(--background))]' : 'bg-[color-mix(in_oklab,var(--muted)_40%,var(--background))]'),
      )}
    >
      <AlertActions alert={l.alert} title={card.title} busy={busy} onLook={(a) => act.current.look(a)} />
    </div>
  );

  if (narrow) {
    return (
      <div role="row" style={style} className={cn(shell, 'flex items-center gap-2.5', l.inside && 'pl-10')}>
        {button}
        {tick}
        <EventMark event={e} card={card} className="pointer-events-none relative size-5" />
        <div className="pointer-events-none @container relative min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {status}
            {sender}
            <span className="min-w-0 truncate text-control">{card.title}</span>
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {count}
              {time}
            </span>
          </div>
          <div className="mt-0.5 flex h-5 min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">{[by ?? stream, more].filter(Boolean).join(' · ')}</span>
            {!l.alert && <EventWorkspace of={e.of} />}
            {actions}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div role="row" style={style} className={cn(shell, 'grid items-center gap-x-3')}>
      {button}
      <div role="cell" className="relative flex">
        {tick}
      </div>
      <div role="cell" className="pointer-events-none relative flex min-w-0 items-center gap-2 text-muted-foreground" title={stream}>
        <EventMark event={e} card={card} />
        {c.named && <span className="min-w-0 truncate">{stream}</span>}
      </div>
      <div role="cell" className={cn('pointer-events-none relative flex min-w-0 items-center gap-2', l.inside && 'pl-5', !c.workspace && !c.kind && 'pr-8')}>
        {status}
        {sender}
        <span className="min-w-0 truncate font-medium">{card.title}</span>
        {/* What the title leaves. What doesn't fit there wraps out of sight: a name is whole or not there. */}
        {(by || more) && (
          <span className="flex h-5 min-w-0 flex-1 flex-wrap gap-x-2 overflow-hidden leading-5 text-muted-foreground before:h-5 before:w-0 before:-mr-2">
            {by && <span className="max-w-56 shrink-0 truncate">· {by}</span>}
            {more && <span className="min-w-0 flex-[1_1_3rem] truncate">{more}</span>}
          </span>
        )}
        {count}
      </div>
      {c.workspace && (
        <div role="cell" className="pointer-events-none relative flex min-w-0">
          <EventWorkspace of={e.of} />
        </div>
      )}
      {c.kind && (
        <div role="cell" className="pointer-events-none relative min-w-0 truncate text-muted-foreground" title={e.kind}>
          {kindName(e, stream === NO_ACCESS_NAME ? null : stream, card)}
        </div>
      )}
      <div role="cell" className="pointer-events-none relative flex justify-end">
        {time}
      </div>
      {actions}
    </div>
  );
});

function Empty({ title, text, children }: { title: string; text?: string; children?: React.ReactNode }) {
  return (
    <div className="px-6 py-10 text-center">
      <p className="text-control">{title}</p>
      {text && <p className="mt-1 text-caption text-pretty text-muted-foreground">{text}</p>}
      {children}
    </div>
  );
}

function Tick({ checked, some, disabled, label, onChange }: { checked: boolean; some?: boolean; disabled?: boolean; label: string; onChange: (range: boolean) => void }) {
  const range = useRef(false);
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      ref={(el) => {
        if (el) el.indeterminate = !checked && !!some;
      }}
      aria-label={label}
      title={label}
      onClick={(e) => (range.current = e.shiftKey)}
      onChange={() => onChange(range.current)}
      className="relative size-3.5 shrink-0 cursor-pointer rounded-sm accent-primary dark:[color-scheme:dark] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
    />
  );
}

/* ── Filters ─────────────────────────────────────────────────────── */

/** Everything that decides what the table shows. */
function Toolbar({ narrow, many, fresh, onFresh, children }: { narrow: boolean; many: boolean; fresh: number; onFresh: () => void; /** how many there are */ children: React.ReactNode }) {
  const { filter, paused, setFilter, setPaused, showNew } = useEventPage();
  const hidden = useTableLook((s) => s.hidden);
  return (
    <div className="@container shrink-0 border-b border-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5">
        <div className="flex h-7 min-w-40 flex-[1_1_100%] items-center gap-2 rounded-md border border-input px-2 focus-within:border-ring @min-[38rem]:max-w-72 @min-[38rem]:flex-[1_1_10rem]">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            value={filter.text}
            onChange={(e) => setFilter({ text: e.target.value })}
            onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), filter.text ? setFilter({ text: '' }) : e.currentTarget.blur())}
            aria-label="Search loaded events"
            placeholder="Search loaded events"
            className="min-w-0 flex-1 bg-transparent text-compact outline-none placeholder:text-muted-foreground"
          />
          {filter.text && (
            <button type="button" aria-label="Clear the search" onClick={() => setFilter({ text: '' })} className="text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          )}
        </div>
        {many && <WorkspaceFilter />}
        <StreamFilter />
        <KindFilter />
        <div className="ml-auto flex min-w-0 items-center gap-2 text-caption text-muted-foreground">{children}</div>
        {fresh > 0 && (
          <Button size="xs" className="ml-1 shrink-0" onClick={onFresh}>
            <ArrowUp /> {fresh > 99 ? '99+' : fresh} new
          </Button>
        )}
        <Button
          size="xs"
          variant="ghost"
          className="shrink-0 text-muted-foreground"
          aria-pressed={paused}
          title={paused ? 'Show new events as they arrive' : 'Keep the list as it is; new events are counted'}
          onClick={() => {
            if (paused) showNew();
            setPaused(!paused);
          }}
        >
          {paused ? <Play /> : <Pause />} {paused ? 'Resume' : 'Pause'}
        </Button>
        {!narrow && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="ghost" className="shrink-0 text-muted-foreground" aria-label="Columns" title="Columns">
                <Columns3 />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {[...COLUMNS].reverse().filter((c) => c.id !== 'workspace' || many).map((c) => (
                <DropdownMenuCheckboxItem
                  key={c.id}
                  checked={!hidden.includes(c.id)}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(on) => setLook({ hidden: on ? hidden.filter((x) => x !== c.id) : [...hidden, c.id] })}
                >
                  {c.name}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}

function KindFilter() {
  const { scope, filter, setFilter } = useEventPage();
  const seen = useEventStream((s) => s.kinds);
  const one = scope || filter.of;
  const kinds = [...new Set(one ? seen[one] : Object.values(seen).flat())];
  // `alert.*`, where there is more than one of them.
  const prefixes = [...new Set(kinds.filter((k) => k.includes('.')).map((k) => k.slice(0, k.indexOf('.'))))].filter((p) => kinds.filter((k) => k.startsWith(`${p}.`)).length > 1);
  const all = [...new Set([...prefixes.map((p) => `${p}.*`), ...kinds, ...(filter.kind ? [filter.kind] : [])])].sort();
  const name = kindOption;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" className={cn('min-w-0 shrink', !filter.kind && 'text-muted-foreground')} aria-label={`Kind: ${filter.kind ? name(filter.kind) : 'all'}`}>
          <span className="truncate">{filter.kind ? name(filter.kind) : 'All kinds'}</span> <ChevronDown className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
        <DropdownMenuItem onSelect={() => setFilter({ kind: null })}>
          <Check className={cn(filter.kind && 'invisible')} /> All kinds
        </DropdownMenuItem>
        {all.map((k) => (
          <DropdownMenuItem key={k} title={k} onSelect={() => setFilter({ kind: k })}>
            <Check className={cn(filter.kind !== k && 'invisible')} /> <span className="truncate">{name(k)}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={filter.platform} onCheckedChange={(platform) => setFilter({ platform })}>
          AgentArea’s own events
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Of all workspaces, or of one. */
function WorkspaceFilter() {
  const { filter, setFilter } = useEventPage();
  const workspaces = useKnownWorkspaces();
  const one = workspaces.find((w) => w.id === filter.of);
  // A stream is of one workspace: another one has it no more.
  const pick = (of: string | null) => setFilter({ of, ...(of && filter.stream && filter.in !== of && { stream: null, in: null }) });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" className={cn('min-w-0 shrink', !one && 'text-muted-foreground')} aria-label={`Workspace: ${one?.name ?? 'all'}`}>
          {one && <WorkspaceAvatar workspace={one} className="size-3.5 rounded-[4px] text-[7px]" />}
          <span className="truncate">{one?.name ?? 'All workspaces'}</span> <ChevronDown className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
        <DropdownMenuItem onSelect={() => pick(null)}>
          <Check className={cn(one && 'invisible')} /> All workspaces
        </DropdownMenuItem>
        {workspaces.map((w) => (
          <DropdownMenuItem key={w.id} onSelect={() => pick(w.id)}>
            <Check className={cn(one !== w && 'invisible')} /> <WorkspaceAvatar workspace={w} className="size-4 rounded-sm text-[7px]" /> <span className="truncate">{w.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Which stream to look at; and, apart from that, whose alerts are counted and notify. */
function StreamFilter() {
  const { scope, filter, setFilter } = useEventPage();
  const known = useKnownWorkspaces();
  const one = scope || filter.of;
  const workspaces = one ? known.filter((w) => w.id === one) : known;
  const feeds = useEvents((s) => s.feeds);
  const { loadStreams, setFollow } = useEvents.getState();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const pick = (of: string | null, stream: string | null) => {
    setFilter({ in: of, stream });
    setOpen(false);
  };
  const stream = filter.stream ? workspaces.flatMap((w) => feeds[w.id]?.streams ?? []).find((s) => s.id === filter.stream) : undefined;
  const label = filter.stream ? (stream?.name ?? 'One stream') : 'All streams';
  const match = (name: string) => name.toLowerCase().includes(q.trim().toLowerCase());
  const groups = workspaces
    .map((w) => ({ w, streams: (feeds[w.id]?.streams ?? knownStreams(w.id)).filter((s) => match(s.name) || match(w.name)) }))
    .filter((g) => !q.trim() || g.streams.length || match(g.w.name));
  const item = 'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-compact outline-none hover:bg-accent focus-visible:bg-accent';
  const arrows = (e: React.KeyboardEvent<HTMLElement>) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!by) return;
    e.preventDefault();
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('input, [data-pick]')];
    all[Math.min(all.length - 1, Math.max(0, all.indexOf(document.activeElement as HTMLElement) + by))]?.focus();
  };
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQ('');
        if (next) for (const w of workspaces) void loadStreams(w.id);
      }}
    >
      <Popover.Trigger asChild>
        <Button size="xs" variant="ghost" className={cn('min-w-0 shrink', !filter.stream && 'text-muted-foreground')} aria-label={`Stream: ${label}`}>
          {stream ? <SourceMark type={stream.sourceTypes[0] ?? null} className="size-3.5" /> : <Radio />} <span className="truncate">{label}</span> <ChevronDown className="opacity-60" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          role="dialog"
          aria-label="Choose a stream"
          onKeyDown={arrows}
          className="z-50 flex max-h-(--radix-popover-content-available-height) w-[min(22rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md"
        >
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
            <Search className="size-3.5 text-muted-foreground" />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                const first = groups.find((g) => g.streams.length);
                if (e.key === 'Enter' && q.trim() && first) pick(first.w.id, first.streams[0].id);
              }}
              aria-label="Find a stream"
              placeholder="Find a stream"
              className="min-w-0 flex-1 bg-transparent text-compact outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="max-h-80 min-h-0 overflow-y-auto p-1 scrollbar-sleek">
            {!q.trim() && (
              <button type="button" data-pick className={item} aria-pressed={!filter.stream} onClick={() => pick(null, null)}>
                <Check className={cn('size-3.5', filter.stream && 'invisible')} /> All streams
              </button>
            )}
            {groups.map(({ w, streams }) => (
              <div key={w.id} role="group" aria-label={w.name}>
                {workspaces.length > 1 && (
                  <p className="mt-1 truncate px-2 py-1 text-caption text-muted-foreground">{w.name}</p>
                )}
                {feeds[w.id]?.error && !feeds[w.id].streams.length && <p className="px-2 py-1 pl-7.5 text-caption text-muted-foreground">Its streams couldn’t be loaded</p>}
                {streams.map((s) => {
                  const feed = feeds[w.id];
                  const bell = !!feed && followed(feed).includes(s.id);
                  return (
                    <div key={s.id} className="flex items-center gap-0.5">
                      <button type="button" data-pick className={item} aria-pressed={filter.stream === s.id} onClick={() => pick(w.id, s.id)}>
                        <Check className={cn('size-3.5 shrink-0', filter.stream !== s.id && 'invisible')} />
                        {(s.sourceTypes.length ? s.sourceTypes.slice(0, 3) : [null]).map((t) => (
                          <SourceMark key={t} type={t} className="size-3.5" />
                        ))}
                        <span className="truncate">{s.name}</span>
                      </button>
                      {feed && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className={cn('shrink-0', !bell && 'text-muted-foreground')}
                          aria-pressed={bell}
                          aria-label={`Count alerts of ${s.name} and notify`}
                          title={bell ? 'Its alerts are counted, and notify you' : 'Its alerts don’t notify you'}
                          onClick={() => setFollow(w.id, s.id, !bell)}
                        >
                          {bell ? <Bell /> : <BellOff className="opacity-60" />}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <p className="flex shrink-0 items-center gap-1.5 border-t border-border px-3 py-2 text-caption text-muted-foreground">
            <Bell className="size-3 shrink-0" /> Count its alerts and notify. It doesn’t change this list.
          </p>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ── One event ───────────────────────────────────────────────────── */

const SHOWN = 200;
/** The ticked events, in place of an open one: what the command will be about. */
export function TickedEvents({ onStarted }: { onStarted: (s: InboxSelection) => void }) {
  const { ticked, setTicked } = useEventPage();
  const view = useEventsView();
  const bodies = useEventStream((s) => s.bodies);
  const events = ticked.slice(0, SHOWN).map((id) => knownEvent(id)!).filter(Boolean);
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Selected events">
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-5 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-section">{plural(ticked.length, 'event')} selected</h2>
          <p className="mt-0.5 text-caption text-muted-foreground">Your command will be about {ticked.length === 1 ? 'it' : 'these'}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => setTicked([])}>
          Clear
        </Button>
      </header>
      <ul className="min-h-0 shrink overflow-y-auto scrollbar-sleek">
        {events.map((e) => (
          <li key={e.id} className="flex items-center gap-2 border-b border-border pr-4 hover:bg-accent/50">
            <button
              type="button"
              onClick={() => goTo(view, { kind: 'event', id: e.id, of: e.of } satisfies InboxSelection)}
              className="flex min-w-0 flex-1 items-center gap-2.5 py-2 pl-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <EventMark event={e} card={readCard(e, bodies[e.id] ?? null)} className="size-4" />
              <span className="min-w-0 flex-1 truncate text-control">{readCard(e, bodies[e.id] ?? null).title}</span>
              <EventWorkspace of={e.of} />
              <span className="shrink-0 text-caption text-muted-foreground tabular-nums" title={fullTime(e.at)}>
                {ago(e.at)}
              </span>
            </button>
            <Button size="icon-xs" variant="ghost" className="shrink-0 text-muted-foreground" aria-label={`Leave out: ${lineOf(e, bodies)}`} title="Leave out" onClick={() => setTicked(ticked.filter((id) => id !== e.id))}>
              <X />
            </Button>
          </li>
        ))}
        {ticked.length > events.length && <li className="px-5 py-2 text-caption text-muted-foreground tabular-nums">and {(ticked.length - events.length).toLocaleString('en-US')} more</li>}
      </ul>
      <EventCommand selected={null} onStarted={onStarted} />
    </section>
  );
}

/** What is given to an agent about the ticked events, or the open one. */
function EventCommand(props: Parameters<typeof CommandAbout>[0]) {
  const { ticked } = useEventPage();
  return (
    <ErrorBoundary
      of={ticked}
      fallback={(retry) => (
        <p role="alert" className="shrink-0 border-t border-border px-5 py-3 text-caption text-muted-foreground">
          The command field couldn’t be shown.{' '}
          <button type="button" className="text-link underline-offset-2 hover:underline" onClick={retry}>
            Try again
          </button>
        </p>
      )}
    >
      <CommandAbout {...props} />
    </ErrorBoundary>
  );
}
function CommandAbout({ selected, onStarted }: { selected: InboxSelection | null; onStarted: (s: InboxSelection) => void }) {
  const context = useEventContext(selected);
  const scope = useScope();
  if (!context) return null;
  return (
    <div className="max-h-[70%] shrink-0 overflow-y-auto border-t border-border px-5 py-3 scrollbar-sleek">
      <div className="max-w-[720px]">
        <NewTask slot="events" at={scope} context={context} onStarted={onStarted} />
      </div>
    </div>
  );
}

/** An event opened from the table, with the command under it. */
export function OpenEvent({ id, onClose, onStarted }: { id: string; onClose: () => void; onStarted: (s: InboxSelection) => void }) {
  const { ticked } = useEventPage();
  const names = useNames();
  useEventStream((s) => s.dropped);
  const of = knownEvent(id)?.of ?? '';
  return (
    <EventDetail
      id={id}
      stream={names.stream}
      onClose={onClose}
      notice={
        ticked.length > 0 && (
          <p className="flex shrink-0 items-center gap-2 border-t border-border px-5 py-1.5 text-caption text-muted-foreground" data-ticked>
            <span>
              Your command is about the {plural(ticked.length, 'selected event')}
              {!ticked.includes(id) && ', not this one'}
            </span>
            <button type="button" className="text-link underline-offset-2 hover:underline" onClick={onClose}>
              Show {ticked.length === 1 ? 'it' : 'them'}
            </button>
          </p>
        )
      }
    >
      <EventCommand selected={{ kind: 'event', id, of }} onStarted={onStarted} />
    </EventDetail>
  );
}

/* ── A command about events ──────────────────────────────────────── */

const READY = [
  { label: 'Look into it', text: 'Look into this: find out what is going on and why. Only read for now, then tell me what you found and what you propose.' },
  { label: 'Summarise', text: 'Summarise this for me: what matters, what needs me, what can wait.' },
  { label: 'Draft a reply', text: 'Draft a reply for me to look over. Don’t send it.' },
];

const size = (n: number) => (n < 1000 ? 'under 1 KB' : `about ${Math.round(n / 1000)} KB`);

/** The ticked events, else the opened one, for the command field; undefined when there are none. */
function useEventContext(selected: InboxSelection | null): CommandContext | undefined {
  const { scope, ticked, setTicked } = useEventPage();
  const view = useEventsView();
  const bodies = useEventStream((s) => s.bodies);
  const unread = useEventStream((s) => s.unread);
  const names = useNames();
  const opened = selected?.kind === 'event' ? selected.id : null;
  const key = ticked.length ? ticked.join(' ') : (opened ?? '');
  const dropped = useEventStream((s) => s.dropped);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `dropped`: some of them may be gone
  const events = useMemo(() => key.split(' ').map((id) => knownEvent(id)!).filter(Boolean), [key, dropped]);
  const where = useCallback((e: Placed) => (names.many ? `${names.stream(e)} (${names.workspace(e.of)})` : names.stream(e)), [names]);
  const missing = useMemo(() => (events.length ? forText(events).filter((e) => !(e.id in bodies) && !(e.id in unread)) : []), [events, bodies, unread]);
  const failed = useMemo(() => forText(events).filter((e) => !(e.id in bodies) && e.id in unread), [events, bodies, unread]);

  // Read ahead, so what is said about the size is so.
  useEffect(() => {
    if (!events.length) return;
    let live = true;
    const t = setTimeout(() => void loadBodies(forText(events), () => live), 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [events]);

  const parcel = useMemo(() => (events.length ? pack(events, bodies, where) : null), [events, bodies, where]);
  return useMemo(() => {
    if (!parcel) return undefined;
    const n = events.length;
    const less = [parcel.short && `${parcel.short} as one line without their text`, parcel.cut && `${parcel.cut} shortened`, parcel.out && `${parcel.out} left out`].filter(Boolean).join(', ');
    const lost = failed.length ? `The text of ${failed.length === n ? (n === 1 ? 'this event' : 'these events') : plural(failed.length, 'event')} couldn’t be read.` : '';
    return {
      key: events.map((e) => e.id).join(' '),
      title: n === 1 ? lineOf(events[0], bodies) : undefined,
      label: `${plural(n, 'event')} from ${list([...new Set(events.map(names.stream))])}`,
      note: missing.length ? 'Reading the events…' : `Sends ${size(parcel.data.length)} of text`,
      loss: missing.length ? undefined : [less && `Not sent whole: ${less}.`, lost].filter(Boolean).join(' ') || undefined,
      of: [...new Set(events.map((e) => e.of))],
      ready: READY,
      onClear: () => (ticked.length ? setTicked([]) : goUp(view)),
      build: async (command) => {
        const same = sameAccount();
        // Those it was already said of aren't waited for once more.
        const lacking = await readForText(events, unread);
        // Signed out, or out of their workspace, while they were read.
        if (!same() || events.some((e) => !knownEvent(e.id))) throw new Error(GONE);
        if (lacking) throw new Error(`The text of ${plural(lacking, 'event')} couldn’t be read. Send again to go on without it.`);
        const now = useEventStream.getState().bodies;
        const first = command.split('\n')[0];
        const about = lineOf(events[0], now);
        return { text: commandText(command, n, pack(events, now, where)), title: `${READY.find((r) => r.text === command)?.label ?? first}: ${about}`.slice(0, 60) };
      },
      // Not those marked while it was on its way.
      onSent: () => {
        const sent = new Set(events.map((e) => e.id));
        setTicked(pageOf(useEventStream.getState(), scope).ticked.filter((id) => !sent.has(id)));
      },
    };
  }, [parcel, events, bodies, missing, failed, unread, names, where, scope, view, ticked, setTicked]);
}
