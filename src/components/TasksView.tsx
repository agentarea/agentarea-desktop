/** Tasks of the open workspace: what agents ran, and the saved tasks with what starts them. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, Bookmark, Bot, Clock, ListTodo, Loader2, Pause, Pencil, Play, X } from 'lucide-react';
import { agentLabel } from '@/assets/icons';
import { AgentAvatar, AgentLine } from '@/components/AgentMark';
import { Choice, PickList } from '@/components/Choice';
import { openExternal } from '@/components/FileChip';
import { ago, exactTime, firstSentence, shortTitle } from '@/components/format';
import { InboxDetail, STATUS } from '@/components/InboxDetail';
import { InboxNotices } from '@/components/InboxKeys';
import { LIST_AND_PANE } from '@/components/InboxView';
import { Offline } from '@/components/Offline';
import { RunLimit, useAgentsOf } from '@/components/TaskDialogs';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { StatusIndicator } from '@/components/ui/status-indicator';
import type { CatalogItem } from '@/data';
import { sameAccount } from '@/lib/account';
import type { CloudInboxItem } from '@/lib/api';
import { cleanText } from '@/lib/clean';
import { webAppUrl } from '@/lib/config';
import { goTo, goUp, usePlaceIn } from '@/lib/history';
import { formatMoney, useCurrency } from '@/lib/taskMoney';
import { taskTitle } from '@/lib/names';
import { whenLocal } from '@/lib/schedule';
import { useTaskDialog } from '@/lib/taskDialog';
import { costText, inputsOf, NO_FILTER, noteRefused, Problem, readOlder, setLook, startProblem, startsWhen, switchTrigger, tasksChanged, useLook, useRefused, useRuns, useSaved, useStarts, useStreamNames, useTriggers, usualCost, type Look, type Read, type Run, type RunGroup, type Runs, type SavedTask, type TasksPlace, type Trigger, type Where } from '@/lib/tasks';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/** The page's start is null, for Back and Forward to know it by. */
const placed = (p: TasksPlace) => (p.tab === 'runs' && !p.run && !p.saved ? null : p);
const go = (p: TasksPlace) => goTo('tasks', placed(p));

/** A saved task, or a schedule or event that carries its own text. */
interface Entry {
  /** as in a run's `source` */
  key: string;
  saved: SavedTask | null;
  /** what starts it */
  triggers: Trigger[];
  name: string;
  agentId: string;
  /** what starts it runs a saved task that can't be read */
  lost?: boolean;
}

export function TasksView({ onOpenThread }: { onOpenThread: (id: string) => void }) {
  const id = useAppStore((s) => s.workspaceId);
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.slug ?? null);
  const known = useAppStore((s) => !!s.auth.user && s.connection !== 'connecting');
  if (!id) return known ? <Offline what="tasks" icon={ListTodo} about="What agents run, and the tasks saved to run again." /> : null;
  return <Page w={{ id, slug }} onOpenThread={onOpenThread} />;
}

function Page({ w, onOpenThread }: { w: Where; onOpenThread: (id: string) => void }) {
  const at = usePlaceIn<TasksPlace>('tasks') ?? { tab: 'runs' as const };
  const look = useLook((s) => s.by[w.id]) ?? NO_FILTER;
  const connected = useAppStore((s) => s.connection === 'connected');
  const currency = useCurrency(connected);
  const [picking, setPicking] = useState(false);
  const filter = at.tab === 'runs' ? look : NO_FILTER;
  const runs = useRuns(w, filter);
  const saved = useSaved(w);
  const triggers = useTriggers(w, at.tab === 'saved' || picking || !!look.source?.startsWith('trigger:'));
  const streams = useStreamNames(w, !!triggers.value?.some((t) => t.type === 'stream' && t.streamId));
  const agents = useAgentsOf(w);
  const entries = useMemo(() => entriesOf(saved.value, triggers.value ?? [], !!saved.problem), [saved.value, triggers.value, saved.problem]);
  const named = useMemo(() => new Map(entries.map((e) => [e.key, e.name])), [entries]);
  const nameOf = <T extends CloudInboxItem>(r: T): T => ({ ...r, name: (r.source && named.get(r.source)) || r.name, agentName: r.agentName ?? agents?.find((a) => a.id === r.agentId)?.name ?? null });

  const page = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const el = page.current!;
    const watch = new ResizeObserver(([e]) => setWide(e.contentRect.width >= LIST_AND_PANE));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const entry = at.saved ? entries.find((e) => e.key === at.saved) : undefined;
  const fresh = at.run && (runs.value?.list.find((r) => r.taskId === at.run!.taskId) ?? at.run);
  const closeRun = () => goUp('tasks', placed({ tab: at.tab, saved: at.saved }));
  const closeSaved = () => goUp('tasks', { tab: 'saved' } satisfies TasksPlace);
  const pane = !!at.run || !!at.saved;
  const list = !pane || wide;

  const detail = fresh ? (
    <InboxDetail key={fresh.taskId} item={{ kind: 'cloud', item: nameOf(fresh), of: w.id }} onClose={closeRun} onOpenFull={onOpenThread} />
  ) : at.saved ? (
    entry ? (
      <OpenEntry key={entry.key} w={w} entry={entry} savedName={(x) => named.get(`task:${x}`)} agents={agents} streams={streams.value ?? {}} triggers={triggers} currency={currency} nameOf={nameOf} onClose={closeSaved} />
    ) : (
      <Empty>
        {(at.saved.startsWith('task:') ? saved : triggers).value ? 'This task is gone.' : <Missing read={at.saved.startsWith('task:') ? saved : triggers} what="the saved tasks" />}
        <Button variant="outline" size="sm" onClick={closeSaved}>
          Close
        </Button>
      </Empty>
    )
  ) : null;

  return (
    <div ref={page} className="relative flex min-h-0 min-w-0 flex-1 border-t border-border">
      {list && (
        <div className={cn('flex min-h-0 min-w-0 flex-col', pane ? 'w-[340px] shrink-0 border-r border-border' : 'flex-1')}>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 border-b border-border px-2 py-1">
            <SegmentedControl
              label="Tasks"
              items={[
                { value: 'runs', label: 'Runs' },
                { value: 'saved', label: 'Saved', count: saved.value?.length || undefined },
              ]}
              value={at.tab}
              onChange={(tab) => go({ tab })}
            />
            {at.tab === 'runs' && <Filters look={look} entries={entries} agents={agents} loading={!triggers.value && !triggers.problem} onOpen={() => setPicking(true)} onChange={(x) => setLook(w.id, x)} />}
          </div>
          <Stale read={at.tab === 'runs' ? runs : saved} />
          <div data-scroll={`tasks:${at.tab}`} className="@container min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
            {at.tab === 'runs' ? (
              <RunList key={`${look.agent} ${look.group}`} w={w} runs={runs} look={look} currency={currency} open={at.run?.taskId} nameOf={nameOf} />
            ) : (
              <SavedList saved={saved} triggers={triggers} streams={streams.value ?? {}} entries={entries} runs={runs} agents={agents} currency={currency} open={at.saved} />
            )}
          </div>
        </div>
      )}
      {pane && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {!wide && (
            <div className="flex shrink-0 border-b border-border p-1.5">
              <Button variant="ghost" size="sm" onClick={at.run ? closeRun : closeSaved}>
                <ArrowLeft /> {at.run && at.saved ? 'Saved task' : at.tab === 'saved' ? 'Saved' : 'Runs'}
              </Button>
            </div>
          )}
          {detail}
        </div>
      )}
      <InboxNotices />
    </div>
  );
}

/** `failed`: the saved tasks couldn't be read; while they are only on their way, what needs them isn't listed. */
function entriesOf(saved: SavedTask[] | undefined, triggers: Trigger[], failed: boolean): Entry[] {
  const known = new Set(saved?.map((d) => d.id));
  const lost = new Map<string, Trigger[]>();
  for (const t of triggers) if (t.savedId && !known.has(t.savedId) && (saved || failed)) lost.set(t.savedId, [...(lost.get(t.savedId) ?? []), t]);
  return [
    ...(saved ?? []).map((d) => ({ key: `task:${d.id}`, saved: d, triggers: triggers.filter((t) => t.savedId === d.id), name: d.name, agentId: d.agentId })),
    ...triggers.filter((t) => !t.savedId).map((t) => ({ key: `trigger:${t.id}`, saved: null, triggers: [t], name: t.name, agentId: t.agentId })),
    ...[...lost].map(([id, by]) => ({ key: `task:${id}`, saved: null, triggers: by, name: by[0].name, agentId: by[0].agentId, lost: true })),
  ];
}

/* ── States of a list ────────────────────────────────────────────── */

const Empty = ({ children }: { children: ReactNode }) => <div className="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-16 text-center text-compact text-muted-foreground">{children}</div>;

/** Instead of a list that isn't there: never "nothing". */
function Missing({ read, what }: { read: Read<unknown>; what: string }) {
  const connected = useAppStore((s) => s.connection === 'connected');
  const connect = useAppStore((s) => s.connect);
  if (connected && !read.problem) return <p>Loading…</p>;
  if (read.problem?.status === 403) return <p>You have no access to {what} of this workspace. Its admins can give it to you.</p>;
  return (
    <>
      <p>{connected ? `Couldn’t load ${what}. ${read.problem?.message}` : `Offline: ${what} can’t be loaded.`}</p>
      <Button variant="outline" size="sm" onClick={() => (connected ? read.again() : void connect())}>
        Try again
      </Button>
    </>
  );
}

/** Over a list that couldn't be read again. */
function Stale({ read }: { read: Read<unknown> }) {
  const connected = useAppStore((s) => s.connection === 'connected');
  if (!read.value || (connected && !read.problem)) return null;
  return (
    <p role="status" className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">
      <span className="min-w-0 flex-1">AgentArea can’t be reached: this may be out of date.</span>
      {connected && (
        <Button variant="outline" size="xs" onClick={read.again}>
          Try again
        </Button>
      )}
    </p>
  );
}

/* ── Rows ────────────────────────────────────────────────────────── */

const LINE = 'flex h-[1.125rem] min-w-0 items-center gap-1.5 text-caption text-muted-foreground';

/** The inbox's row: every thing has its place, whatever it says. */
function Row({ id, on, title, full, top, right, who, slot, onSelect }: { id: string; on: boolean; title: string; full?: string; top: ReactNode; right: ReactNode; who: ReactNode; slot: ReactNode; onSelect: () => void }) {
  return (
    <div className={cn('relative h-[4.5rem] border-b border-border px-4 py-1.5 transition-colors', on ? 'bg-accent' : 'hover:bg-accent/50')}>
      <button
        type="button"
        data-task-row={id}
        aria-current={on}
        aria-label={title}
        title={full && full !== title ? full.slice(0, 600) : undefined}
        onClick={onSelect}
        className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      />
      <div className="pointer-events-none relative">
        <div className={LINE}>
          <span className="flex min-w-0 items-center gap-1.5">{top}</span>
          <span className="ml-auto shrink-0 pl-1 tabular-nums">{right}</span>
        </div>
        <p className="mt-0.5 h-5 truncate text-control/5 font-normal">{title}</p>
        <div className={cn(LINE, 'mt-0.5')}>
          {who}
          <span className="ml-auto shrink-0 pl-1 tabular-nums">{slot}</span>
        </div>
      </div>
    </div>
  );
}

const BY = { hand: '', schedule: 'on schedule', event: 'on event' };
/** `brief`: the glyph alone where the list is narrow. */
function Status({ run, brief }: { run: Run; brief?: boolean }) {
  const [kind, label] = STATUS[run.status] ?? ['attention', 'Needs action'];
  return (
    <StatusIndicator kind={kind} className={cn(brief && '@max-[34rem]:[&>span]:sr-only')}>
      {label}
    </StatusIndicator>
  );
}

function RunRow({ run, on, currency, onSelect }: { run: Run; on: boolean; currency: string | null; onSelect: () => void }) {
  const title = useMemo(() => {
    const whole = taskTitle({ ...run, description: cleanText(run.description.slice(0, 2000)) });
    return firstSentence(whole) || whole;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.name, run.description]);
  return (
    <Row
      id={run.taskId}
      on={on}
      title={title}
      full={run.error || cleanText(run.description.slice(0, 2000))}
      top={
        <>
          <Status run={run} />
          <span className="truncate">{BY[run.by]}</span>
        </>
      }
      right={<span title={exactTime(run.createdAt)}>{ago(run.createdAt)}</span>}
      who={<AgentLine runner="cloud" agentId={run.agentId} name={run.agentName} />}
      slot={costText(run, currency)}
      onSelect={onSelect}
    />
  );
}

/* ── Runs ────────────────────────────────────────────────────────── */

const GROUP_NAMES: Record<RunGroup, string> = { working: 'Working', waiting: 'Needs action', stopped: 'Stopped', done: 'Completed' };
const GROUP_KIND = { working: 'running', waiting: 'attention', stopped: 'failed', done: 'done' } as const;

function Filters({ look, entries, agents, loading, onOpen, onChange }: { look: Look; entries: Entry[]; agents?: CatalogItem[]; loading: boolean; onOpen: () => void; onChange: (x: Partial<Look>) => void }) {
  const agent = agents?.find((a) => a.id === look.agent);
  const source = entries.find((e) => e.key === look.source);
  const all = (name: string, mark: ReactNode) => ({ key: '', name, mark });
  const dot = <ListTodo className="size-3.5" />;
  return (
    <div role="group" aria-label="Filters" className="flex min-w-0 flex-wrap items-center">
      <Choice label="Status" mark={null} value={look.group ? GROUP_NAMES[look.group] : 'Any status'} className={cn(look.group && 'text-foreground')}>
        {(close) => (
          <PickList
            label="Status"
            current={look.group ?? ''}
            items={[all('Any status', dot), ...(Object.keys(GROUP_NAMES) as RunGroup[]).map((g) => ({ key: g, name: GROUP_NAMES[g], mark: <StatusIndicator kind={GROUP_KIND[g]} label={GROUP_NAMES[g]} /> }))]}
            onPick={(k) => (onChange({ group: (k || null) as RunGroup | null }), close())}
          />
        )}
      </Choice>
      <Choice label="Agent" mark={null} value={look.agent ? agentLabel(agent?.name) : 'All agents'} className={cn('max-w-44', look.agent && 'text-foreground')}>
        {(close) => (
          <PickList
            label="Agent"
            current={look.agent ?? ''}
            items={[all('All agents', <Bot className="size-3.5" />), ...(agents ?? []).map((a) => ({ key: a.id, name: agentLabel(a.name), mark: <AgentAvatar id={a.id} name={a.name} size={14} /> }))]}
            onPick={(k) => (onChange({ agent: k || null }), close())}
          />
        )}
      </Choice>
      <Choice label="Saved task or schedule" mark={null} value={look.source ? shortTitle(source?.name ?? 'Saved task') : 'All tasks'} className={cn('max-w-52', look.source && 'text-foreground')} onOpen={onOpen}>
        {(close) => (
          <PickList
            label={loading ? 'Loading the schedules…' : 'Saved task or schedule'}
            current={look.source ?? ''}
            items={[all('All tasks', dot), ...entries.map((e) => ({ key: e.key, name: shortTitle(e.name), mark: e.saved ? <Bookmark className="size-3.5" /> : <Clock className="size-3.5" /> }))]}
            onPick={(k) => (onChange({ source: k || null }), close())}
          />
        )}
      </Choice>
      {(look.agent || look.group || look.source) && (
        <Button variant="ghost" size="xs" onClick={() => onChange(NO_FILTER)}>
          Clear
        </Button>
      )}
    </div>
  );
}

function RunList({ w, runs, look, currency, open, nameOf }: { w: Where; runs: Read<Runs>; look: Look; currency: string | null; open?: string; nameOf: (r: Run) => Run }) {
  const connected = useAppStore((s) => s.connection === 'connected');
  const [older, setOlder] = useState<'busy' | 'failed' | null>(null);
  if (!runs.value)
    return (
      <Empty>
        <Missing read={runs} what="the runs" />
      </Empty>
    );
  const { list, more } = runs.value;
  const shown = look.source ? list.filter((r) => r.source === look.source) : list;
  const load = () => {
    setOlder('busy');
    readOlder(w, look).then(
      () => setOlder(null),
      (e) => (console.warn('loading older runs failed:', e), setOlder('failed')),
    );
  };
  return (
    <>
      {shown.map((r) => {
        const run = nameOf(r);
        return <RunRow key={r.taskId} run={run} on={r.taskId === open} currency={currency} onSelect={() => go({ tab: 'runs', run })} />;
      })}
      {!shown.length && !more && <Empty>{look.agent || look.group || look.source ? 'No runs like this.' : 'No agent has run in this workspace yet.'}</Empty>}
      {more && (
        <div className="flex flex-wrap items-center justify-center gap-2 px-4 py-4 text-caption text-muted-foreground">
          {look.source && <span>{shown.length ? 'From' : 'None in'} the last {list.length} runs.</span>}
          {older === 'failed' && <span className="text-status-danger">Couldn’t load older runs.</span>}
          <Button variant="outline" size="xs" disabled={older === 'busy' || !connected} onClick={load}>
            {older === 'busy' && <Loader2 className="animate-spin" />} Load older
          </Button>
        </div>
      )}
    </>
  );
}

/* ── Saved ───────────────────────────────────────────────────────── */

/** When it runs, in words; `known`: what starts tasks could be read. */
function whenOf(e: Entry, streams: Record<string, string>, known: boolean): string {
  if (!e.triggers.length) return known ? 'By hand' : 'Schedule not known';
  const first = e.triggers.find((t) => t.on) ?? e.triggers[0];
  return startsWhen(first, streams) + (e.triggers.length > 1 ? ` and ${e.triggers.length - 1} more` : '');
}
/** Every one of them stands still. */
const paused = (e: Entry) => e.triggers.length > 0 && e.triggers.every((t) => !t.on);
const nextOf = (e: Entry) => e.triggers.flatMap((t) => (t.on && t.next ? [t.next] : [])).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
const usualText = (runs: Run[], currency: string | null) => {
  const u = usualCost(runs);
  return u && `${formatMoney(u.amount, currency)}`;
};

function SavedList({ saved, triggers, streams, entries, runs, agents, currency, open }: { saved: Read<SavedTask[]>; triggers: Read<Trigger[]>; streams: Record<string, string>; entries: Entry[]; runs: Read<Runs>; agents?: CatalogItem[]; currency: string | null; open?: string }) {
  const of = useMemo(() => {
    const by = new Map<string, Run[]>();
    for (const r of runs.value?.list ?? []) if (r.source) by.set(r.source, [...(by.get(r.source) ?? []), r]);
    return by;
  }, [runs.value]);
  const row = (e: Entry) => {
    const mine = of.get(e.key) ?? [];
    const last = mine[0];
    const next = nextOf(e);
    const usual = usualText(mine, currency);
    return (
      <Row
        key={e.key}
        id={e.key}
        on={open === e.key}
        title={shortTitle(e.name)}
        full={e.name}
        top={
          <>
            <span className="min-w-0 truncate">{whenOf(e, streams, !!triggers.value)}</span>
            {paused(e) ? <StatusIndicator kind="paused" className="@max-[34rem]:[&>span]:sr-only">Paused</StatusIndicator> : next && <span className="min-w-0 shrink-[4] truncate text-muted-foreground/80 @max-[34rem]:hidden">next {whenLocal(next)}</span>}
          </>
        }
        right={
          last ? (
            <span className="flex items-center gap-1.5" title={exactTime(last.createdAt)}>
              <Status run={last} brief /> {ago(last.createdAt)}
            </span>
          ) : runs.value ? (
            runs.value.more ? 'No recent runs' : 'Not run yet'
          ) : (
            'Last run not known'
          )
        }
        who={<AgentLine runner="cloud" agentId={e.agentId} name={agents?.find((a) => a.id === e.agentId)?.name} />}
        slot={usual ? `Usually ${usual}` : 'Usual cost unknown'}
        onSelect={() => go({ tab: 'saved', saved: e.key })}
      />
    );
  };
  const tasks = entries.filter((e) => e.saved);
  const others = entries.filter((e) => !e.saved && !e.lost);
  const lost = entries.filter((e) => e.lost);
  return (
    <>
      {!saved.value ? (
        <Empty>
          <Missing read={saved} what="the saved tasks" />
        </Empty>
      ) : (
        !tasks.length && (
          <Empty>
            <p>No saved tasks yet. Open a finished cloud thread and choose “Save as task” to run it again or on a schedule.</p>
          </Empty>
        )
      )}
      {tasks.map(row)}
      {saved.value && !triggers.value && triggers.problem && (
        <p className="flex items-center gap-2 px-4 py-3 text-caption text-muted-foreground">
          {triggers.problem?.status === 403 ? 'You have no access to the schedules of this workspace.' : 'The schedules couldn’t be read.'}
          {triggers.problem?.status !== 403 && (
            <Button variant="outline" size="xs" onClick={triggers.again}>
              Try again
            </Button>
          )}
        </p>
      )}
      {others.length > 0 && (
        <section aria-label="Schedules and events without a saved task">
          <h2 className="border-b border-border bg-muted/40 px-4 py-1.5 text-caption text-muted-foreground">Schedules and events with their own instruction</h2>
          {others.map(row)}
        </section>
      )}
      {lost.length > 0 && (
        <section aria-label="Schedules and events of saved tasks that can’t be read">
          <h2 className="border-b border-border bg-muted/40 px-4 py-1.5 text-caption text-muted-foreground">Start saved tasks that couldn’t be read</h2>
          {lost.map(row)}
        </section>
      )}
    </>
  );
}

/* ── One of them, opened ─────────────────────────────────────────── */

const Part = ({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) => (
  <section className="flex flex-col gap-1.5">
    <div className="flex h-6 items-center gap-2">
      <h3 className="flex-1 text-control">{title}</h3>
      {action}
    </div>
    {children}
  </section>
);
const LAST = 10;

function OpenEntry({ w, entry, savedName, agents, streams, triggers, currency, nameOf, onClose }: { w: Where; entry: Entry; savedName: (id: string) => string | undefined; agents?: CatalogItem[]; streams: Record<string, string>; triggers: Read<Trigger[]>; currency: string | null; nameOf: (r: Run) => Run; onClose: () => void }) {
  const { saved, agentId, lost } = entry;
  const connected = useAppStore((s) => s.connection === 'connected');
  const refused = useRefused((s) => s.refused);
  // Its agent's runs: they reach further back than those of all agents.
  const runs = useRuns(w, { agent: agentId, group: null });
  const mine = (runs.value?.list ?? []).filter((r) => r.source === entry.key).map(nameOf);
  const usual = usualCost(mine);
  const usualSaid = usual ? `${formatMoney(usual.amount, currency)}, by the last ${usual.of === 1 ? 'completed run' : `${usual.of} completed runs`}` : 'Not known: no completed run with a known cost';
  const agentName = (id: string | null) => agentLabel(agents?.find((a) => a.id === id)?.name);
  const inputs = saved ? inputsOf(saved) : [];
  const id = saved?.id ?? entry.triggers[0].id;
  const startable = !!saved || (!lost && entry.triggers[0].type === 'cron');
  const mayRun = !refused[`run:${id}`];
  const mayEdit = !refused[`edit:${id}`] && startable;
  const started = useStarts((s) => s.by[`run:${id}`]);
  const url = w.slug && webAppUrl(`/w/${encodeURIComponent(w.slug)}${saved ? '/tasks/saved' : `/triggers/${encodeURIComponent(id)}`}`);
  const dialog = (kind: 'run' | 'edit') =>
    useTaskDialog.setState({
      open: kind === 'run' ? { kind, of: w.id, saved, trigger: saved ? null : entry.triggers[0], usual: usualSaid } : { kind, of: w.id, saved, triggers: triggers.value ? entry.triggers : null },
    });

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border px-4 py-2">
        <div className="min-w-40 flex-1">
          <h2 className="truncate text-control" title={entry.name}>
            {shortTitle(entry.name)}
          </h2>
          <div className="mt-0.5 flex h-5 items-center gap-1.5 text-caption text-muted-foreground">
            <AgentLine runner="cloud" agentId={agentId} name={agents?.find((a) => a.id === agentId)?.name} />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {url && (
            <Button variant="ghost" size="icon-xs" aria-label="Open in AgentArea" title="Open in AgentArea" onClick={() => void openExternal(url)}>
              <ArrowUpRight />
            </Button>
          )}
          {mayEdit && (
            <Button variant="outline" size="xs" disabled={!connected} onClick={() => dialog('edit')}>
              <Pencil /> Edit
            </Button>
          )}
          {startable && mayRun && (
            <Button size="xs" disabled={!connected} onClick={() => dialog('run')}>
              <Play /> Run now…
            </Button>
          )}
          <Button variant="ghost" size="icon-xs" aria-label="Close" onClick={onClose}>
            <X />
          </Button>
        </div>
      </header>
      <div data-scroll={`tasks:${entry.key}`} className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
        <div className="mx-auto flex max-w-[720px] flex-col gap-5 px-5 py-4 text-compact">
          {(!mayRun || refused[`edit:${id}`]) && (
            <p className="text-caption text-muted-foreground">Your role in this workspace doesn’t let you {[!mayRun && 'run', refused[`edit:${id}`] && 'change'].filter(Boolean).join(' or ')} this task.</p>
          )}
          {started && (started.busy || started.problem) && started.problem?.status !== 403 && (
            <p role="status" className={cn('text-caption break-words', started.problem ? 'text-status-danger' : 'text-muted-foreground')}>
              {started.busy ? 'Starting…' : `The last start: ${startProblem(started.problem!)}`}
            </p>
          )}
          <Part title="What it does">
            <p className="break-words whitespace-pre-wrap select-text">{lost ? <span className="text-muted-foreground">Its saved task couldn’t be read: it may be deleted, or closed to you.</span> : cleanText(saved?.text ?? entry.triggers[0].text) || <span className="text-muted-foreground">It has no instruction of its own.</span>}</p>
          </Part>
          {saved && saved.steps.length > 0 && (
            <Part title="Steps">
              <ol className="flex flex-col divide-y divide-border rounded-md border border-border">
                {saved.steps.map((s) => (
                  <li key={s.key} className="flex flex-col gap-0.5 px-3 py-2">
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-control">{s.key}</span>
                      <span className="text-caption text-muted-foreground">
                        {s.savedId ? `Saved task: ${shortTitle(savedName(s.savedId) ?? 'not found')}` : agentName(s.agentId)}
                        {s.after.length > 0 && `, after ${s.after.join(', ')}`}
                      </span>
                    </span>
                    {s.text && <span className="line-clamp-3 break-words text-muted-foreground">{cleanText(s.text)}</span>}
                  </li>
                ))}
              </ol>
            </Part>
          )}
          {inputs.length > 0 && (
            <Part title="Parameters">
              <dl className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-4 gap-y-1">
                {inputs.map((i) => (
                  <div key={i.key} className="contents">
                    <dt className="truncate text-muted-foreground">{i.key}</dt>
                    <dd className="line-clamp-3 min-w-0 break-words select-text">{i.hidden ? 'Not shown: looks like a secret' : i.value || 'Empty'}</dd>
                  </div>
                ))}
              </dl>
            </Part>
          )}
          <Part title="When it runs">
            {entry.triggers.map((t) => (
              <Starts key={t.id} w={w} trigger={t} streams={streams} />
            ))}
            {!entry.triggers.length && (
              <p className="text-muted-foreground">
                {triggers.value ? 'By hand' : triggers.problem ? (triggers.problem.status === 403 ? 'You have no access to the schedules of this workspace.' : 'Its schedule couldn’t be read.') : connected ? 'Loading…' : 'Not known while offline'}
              </p>
            )}
          </Part>
          <Part title="Cost">
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Usual</dt>
              <dd>{runs.value ? usualSaid : 'Not known yet'}</dd>
              <dt className="text-muted-foreground">Limit</dt>
              <dd>
                <RunLimit w={w} agentId={agentId} />
              </dd>
              {saved?.check && (
                <>
                  <dt className="text-muted-foreground">Check</dt>
                  <dd>
                    {agentName(saved.check.agentId)} checks each result{saved.check.repairs > 0 && `, up to ${saved.check.repairs} ${saved.check.repairs === 1 ? 'correction' : 'corrections'}`}
                  </dd>
                </>
              )}
            </dl>
          </Part>
          <Part
            title="Last runs"
            action={
              mine.length > 0 && (
                <Button variant="ghost" size="xs" onClick={() => (setLook(w.id, { ...NO_FILTER, agent: agentId, source: entry.key }), go({ tab: 'runs' }))}>
                  Show in Runs
                </Button>
              )
            }
          >
            {mine.length ? (
              <div className="-mx-1 overflow-hidden rounded-md border border-border [&>div:last-child]:border-b-0">
                {mine.slice(0, LAST).map((r) => (
                  <RunRow key={r.taskId} run={r} on={false} currency={currency} onSelect={() => go({ tab: 'saved', saved: entry.key, run: r })} />
                ))}
              </div>
            ) : (
              <div className="flex flex-col items-start gap-2 text-muted-foreground">
                {runs.value ? <p>{runs.value.more ? `None among the last ${runs.value.list.length} runs of this agent.` : 'Not run yet.'}</p> : <Missing read={runs} what="the runs" />}
              </div>
            )}
          </Part>
        </div>
      </div>
    </div>
  );
}

/** One thing that starts it, with Pause and Resume. */
function Starts({ w, trigger: t, streams }: { w: Where; trigger: Trigger; streams: Record<string, string> }) {
  const connected = useAppStore((s) => s.connection === 'connected');
  const refused = useRefused((s) => !!s.refused[`switch:${t.id}`]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turn = async () => {
    const same = sameAccount();
    setBusy(true);
    setError(null);
    try {
      await switchTrigger(w, t, !t.on);
    } catch (e) {
      if (!same()) return;
      noteRefused(`switch:${t.id}`, e);
      if (!(e instanceof Problem && e.status === 403)) setError(`${e instanceof Error ? e.message : String(e)}${e instanceof Problem && e.unsure ? ' It may have worked all the same.' : ''}`);
    } finally {
      setBusy(false);
      if (same()) tasksChanged(w);
    }
  };
  return (
    <div className="flex items-start gap-3 rounded-md border border-border px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="break-words">{startsWhen(t, streams)}</p>
        <p className="text-caption text-muted-foreground">
          {t.trouble ?? (t.on ? (t.type === 'cron' ? (t.next ? `Next run ${whenLocal(t.next)}, your time` : 'The next run isn’t known') : 'Listening') : 'Paused')}
          {refused && '. Your role in this workspace doesn’t let you pause or resume it.'}
        </p>
        {error && (
          <p role="alert" className="text-caption break-words text-status-danger">
            {error}
          </p>
        )}
      </div>
      {!refused && (
        <Button variant="outline" size="xs" disabled={busy || !connected} onClick={() => void turn()}>
          {busy ? <Loader2 className="animate-spin" /> : t.on ? <Pause /> : <Play />}
          {t.on ? 'Pause' : 'Resume'}
        </Button>
      )}
    </div>
  );
}
