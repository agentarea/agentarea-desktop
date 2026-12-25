import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronRight, Laptop, Search } from 'lucide-react';
import { agentLabel, CloudMark, RUNNER_LABEL, RunnerBadge } from '@/assets/icons';
import { AgentMark } from '@/components/AgentMark';
import { RunnerLimitsHint } from '@/components/RunnerLimits';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import type { CatalogItem } from '@/data';
import type { Workspace } from '@/lib/api';
import { inPlace } from '@/lib/lastKnown';
import { useLimits } from '@/lib/limits';
import type { LocalRunner } from '@/lib/local';
import { findModel, hasLevel, modelName, rowOf, useModels } from '@/lib/models';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/** Who works: an agent of a workspace, or a CLI on this computer with a model (null: its default). */
export type AgentChoice = { of: string; agentId: string } | { runner: LocalRunner; model: string | null };

export const choiceKey = (c: AgentChoice) => ('of' in c ? `${c.of}/${c.agentId}` : `${c.runner}:${c.model ?? ''}`);

type Tab = 'local' | 'cloud';

interface Item {
  key: string;
  /** null: shows the older models */
  choice: AgentChoice | null;
  name: string;
  /** quietly after the name */
  note?: string;
  title?: string;
  /** one of the older models */
  more?: boolean;
  /** what the name is found and told apart by among all of them */
  full: string;
  /** an agent's own face; a model has its CLI's logo next to the group */
  mark?: ReactNode;
}
interface Group {
  key: string;
  tab: Tab;
  name: string;
  mark: ReactNode;
  items: Item[];
  /** shown over the items, or in place of them */
  notice: ReactNode;
}

const RUNNERS: LocalRunner[] = ['claude', 'codex'];
const COMMAND = { claude: 'claude', codex: 'codex login' } as const;
const LEVEL: Record<string, string> = { xhigh: 'X-High' };
const levelLabel = (e: string) => LEVEL[e] ?? e[0].toUpperCase() + e.slice(1);
const MORE = 'more';
const TAB_LABEL: Record<Tab, string> = { local: 'Local', cloud: 'Cloud' };

/**
 * The menu to choose who works: Local or Cloud, its groups on the left (CLIs,
 * workspaces), what to choose from the group on the right. Goes in a popover;
 * the keys stay with the search field, so typing always searches everything.
 * Below, how much the chosen model thinks. `only`: a thread that has started
 * keeps its agent, so just the models are there.
 */
export function AgentPicker({
  workspaces,
  agents: now,
  onReload,
  current,
  effort,
  only,
  onPick,
  onEffort,
}: {
  workspaces: Workspace[];
  /** by workspace id; null: they couldn't be loaded, missing: not yet */
  agents: Record<string, CatalogItem[] | null>;
  onReload: () => void;
  current: AgentChoice | null;
  effort: string | null;
  only?: LocalRunner;
  onPick: (c: AgentChoice) => void;
  onEffort: (effort: string | null) => void;
}) {
  const connection = useAppStore((s) => s.connection);
  // What is known can be chosen from before the server answered.
  const connected = connection === 'connected' || (connection === 'connecting' && workspaces.some((w) => now[w.id]?.length));
  // While the menu is open, rows don't move from under the pointer.
  const held = useRef(now);
  const agents = useMemo(
    () =>
      (held.current = Object.fromEntries(
        Object.entries(now).map(([of, list]) => [of, list && inPlace(held.current[of] ?? [], list, (a) => a.id, true)]),
      )),
    [now],
  );
  const lists = useModels();
  const claude = useLimits((s) => s.claude);
  const codex = useLimits((s) => s.codex);
  const refreshLimits = useLimits((s) => s.refresh);
  const checking = useLimits((s) => s.loading);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- `current` by its key
  const groups = useMemo((): Group[] => {
    const local = (only ? [only] : RUNNERS).map((r): Group => {
      const models = lists[r];
      const missing = (r === 'claude' ? claude : codex)?.state === 'signed_out';
      const own = current && 'runner' in current && current.runner === r ? current.model : null;
      const item = (id: string | null, name: string, rest?: Partial<Item>): Item => {
        const choice = { runner: r, model: id };
        return { key: choiceKey(choice), choice, name, full: `${RUNNER_LABEL[r]} ${name}`, ...rest };
      };
      return {
        key: r,
        tab: 'local',
        name: RUNNER_LABEL[r],
        mark: <RunnerBadge runner={r} className="size-4 shrink-0" />,
        items: [
          ...models.filter((m) => rowOf(models, m) === m).map((m) => item(m.id, m.name, { note: m.note, title: m.about, more: m.more })),
          // Chosen before and not listed any more: it still runs.
          ...(own && !findModel(models, own) ? [item(own, modelName(own), { note: 'Not listed any more', title: own })] : []),
        ].sort((x, y) => Number(!!x.more) - Number(!!y.more)),
        notice: missing ? (
          <Notice action={{ label: 'Check again', busy: checking, run: () => void refreshLimits({ force: true }) }}>
            Not installed or not signed in. Run <code className="font-mono">{COMMAND[r]}</code> in a terminal.
          </Notice>
        ) : models.length < 2 ? (
          <Notice>Run Codex once to load its models.</Notice>
        ) : null,
      };
    });
    if (only) return local;
    const cloud = !connected
      ? []
      : workspaces.map((w): Group => {
          const list = agents[w.id];
          return {
            key: w.id,
            tab: 'cloud',
            name: w.name,
            mark: <WorkspaceAvatar workspace={w} className="size-4 rounded-sm text-[7px]" />,
            items: (list ?? []).map((a) => ({ key: choiceKey({ of: w.id, agentId: a.id }), choice: { of: w.id, agentId: a.id }, name: agentLabel(a.name), full: agentLabel(a.name), mark: <AgentMark runner="cloud" agentId={a.id} name={a.name} size={16} /> })),
            notice:
              list === undefined ? (
                <Notice>Loading agents…</Notice>
              ) : list === null ? (
                <Notice action={{ label: 'Try again', run: onReload }}>The agents couldn’t be loaded.</Notice>
              ) : list.length === 0 ? (
                <Notice>No agents in this workspace.</Notice>
              ) : null,
          };
        });
    return [...local, ...cloud];
  }, [workspaces, agents, connected, lists, claude, codex, checking, refreshLimits, onReload, only, current && choiceKey(current)]);

  /** The chosen model as it is listed: a full id may be there under its alias. */
  const model = current && 'runner' in current ? findModel(lists[current.runner], current.model) : undefined;
  const listed = current && 'runner' in current && model ? rowOf(lists[current.runner], model) : undefined;
  const at = current && choiceKey('runner' in current && listed ? { ...current, model: listed.id } : current);
  const [older, setOlder] = useState(!!listed?.more);
  const [tab, setTab] = useState<Tab>(current && 'runner' in current ? 'local' : 'cloud');
  const [chosen, setChosen] = useState<string | null>(current ? ('of' in current ? current.of : current.runner) : null);
  const [pane, setPane] = useState<'groups' | 'items'>('items');
  const [active, setActive] = useState<string | null>(at);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const listId = useId();

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const shown = groups.filter((g) => g.tab === tab);
  const group = shown.find((g) => g.key === chosen) ?? shown[0];
  const rows = searching
    ? groups.flatMap((g) =>
        g.items
          .filter((i) => words.every((w) => `${i.full} ${i.note ?? ''} ${g.name} ${TAB_LABEL[g.tab]}`.toLowerCase().includes(w)))
          .map((item) => ({ item, group: g })),
      )
    : !group
      ? []
      : [
          ...group.items.filter((i) => !i.more),
          ...(group.items.some((i) => i.more) ? [{ key: MORE, choice: null, name: 'More models', full: 'More models' }] : []),
          ...group.items.filter((i) => i.more && older),
        ].map((item: Item) => ({ item, group }));
  const row = rows.find((r) => r.item.key === active) ?? rows[0];
  const activeKey = row?.item.key;
  // The checked row may stand for a saved alias, which picking it again keeps.
  const pick = (i: Item) => (i.choice ? onPick(current && i.key === at ? current : i.choice) : (setOlder(!older), setActive(MORE)));
  const levels = current && 'runner' in current && (searching || group?.key === current.runner) ? (model?.efforts ?? []) : [];
  /** chosen, and the model hasn't it */
  const lacks = current && 'runner' in current && effort && model && !hasLevel(current.runner, current.model, effort) ? effort : null;
  const inGroups = !searching && (pane === 'groups' || rows.length === 0);

  useEffect(() => {
    root.current?.querySelectorAll('[data-active=true]').forEach((el) => el.scrollIntoView({ block: 'nearest' }));
  }, [activeKey, group?.key, searching]);

  const goTo = (g: Group) => {
    setChosen(g.key);
    // Coming back to the group of the current choice finds that choice.
    setActive(at);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || (e.target as Element).closest('[role=radiogroup]')) return;
    const typing = e.target === input.current;
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      e.preventDefault();
      if (inGroups) {
        const next = shown[shown.indexOf(group!) + step];
        if (next) goTo(next);
      } else {
        const next = rows[rows.indexOf(row!) + step];
        if (next) setActive(next.item.key);
        // Below the last one is how much it thinks.
        else if (step > 0) root.current?.querySelector<HTMLElement>('[role=radio][tabindex="0"]')?.focus();
      }
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !searching) {
      e.preventDefault();
      setPane(e.key === 'ArrowLeft' ? 'groups' : 'items');
    } else if (e.key === 'Enter' && typing) {
      e.preventDefault();
      if (inGroups) setPane('items');
      else if (row) pick(row.item);
    }
  };

  const option = (r: { item: Item; group: Group }, i: number) => {
    const { key, choice, note, title } = r.item;
    const on = !inGroups && key === activeKey;
    return (
      <button
        key={key}
        id={`${listId}-${i}`}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={key === at}
        aria-expanded={choice ? undefined : older}
        data-active={on}
        // The search field keeps the keys.
        onMouseDown={(e) => e.preventDefault()}
        onMouseMove={() => {
          if (!on) {
            setPane('items');
            setActive(key);
          }
        }}
        onClick={() => pick(r.item)}
        className={cn('flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-compact', !choice && 'text-muted-foreground', on && 'bg-accent')}
      >
        {r.item.mark ?? (searching && r.group.mark)}
        <span className="min-w-0 truncate" title={title ?? r.item.full}>
          {searching ? r.item.full : r.item.name}
        </span>
        {note && <span className="shrink-0 text-caption text-muted-foreground">· {note}</span>}
        {!choice && <ChevronRight aria-hidden className={cn('-ml-1 size-3.5 shrink-0 transition-transform', older && 'rotate-90')} />}
        {searching && (
          <span className="ml-auto max-w-[45%] shrink-0 truncate pl-2 text-caption text-muted-foreground">{r.group.tab === 'local' ? 'Local' : r.group.name}</span>
        )}
        {key === at && <Check aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground', !searching && 'ml-auto')} />}
      </button>
    );
  };

  return (
    <div ref={root} role="dialog" aria-label={only ? 'Choose a model' : 'Choose an agent'} onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-1 pl-3">
        <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          ref={input}
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(null);
            setPane('items');
          }}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={!inGroups && row ? `${listId}-${rows.indexOf(row)}` : undefined}
          aria-label={only ? 'Find a model' : 'Find an agent'}
          placeholder={only ? 'Find a model' : 'Find an agent'}
          className="h-full min-w-0 flex-1 bg-transparent text-compact outline-none placeholder:text-muted-foreground"
        />
        {!only && <SegmentedControl
          label="Where it runs"
          value={tab}
          onChange={(t) => {
            setTab(t);
            setQuery('');
            setPane('items');
            setActive(at);
          }}
          items={(['local', 'cloud'] as const).map((t) => ({ value: t, label: <>{t === 'cloud' ? <CloudMark className="size-3.5" /> : <Laptop className="size-3.5" />} {TAB_LABEL[t]}</> }))}
        />}
      </div>
      {searching ? (
        <div id={listId} role="listbox" aria-label="Agents found" className="flex h-64 min-h-0 flex-col overflow-y-auto scrollbar-sleek p-1">
          {rows.map(option)}
          {rows.length === 0 && <Notice>Nothing matches “{query.trim()}”.</Notice>}
        </div>
      ) : tab === 'cloud' && !connected ? (
        <div className="h-64 min-h-0 p-1">
          <Offline />
        </div>
      ) : (
        <div className="flex h-64 min-h-0">
          {!only && <div role="group" aria-label={tab === 'local' ? 'On this computer' : 'Workspaces'} className="flex w-2/5 max-w-44 shrink-0 flex-col overflow-y-auto border-r border-border scrollbar-sleek p-1">
            {shown.map((g) => {
              const on = g === group;
              return (
                <button
                  key={g.key}
                  type="button"
                  tabIndex={-1}
                  aria-pressed={on}
                  data-active={on}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    goTo(g);
                    setPane('items');
                  }}
                  className={cn(
                    'flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-compact',
                    on ? (inGroups ? 'bg-accent dark:bg-foreground/15' : 'bg-muted dark:bg-foreground/10') : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {g.mark}
                  <span className="min-w-0 truncate" title={g.name}>
                    {g.name}
                  </span>
                </button>
              );
            })}
          </div>}
          <div id={listId} role="listbox" aria-label={group?.name} className="flex min-w-0 flex-1 flex-col overflow-y-auto scrollbar-sleek p-1">
            {group?.notice}
            {rows.map(option)}
            {group?.tab === 'local' && (
              <div className="mt-auto flex px-2 pt-1 pb-0.5 empty:hidden">
                {/* The chosen one's are under the composer. */}
                <RunnerLimitsHint runner={group.key as LocalRunner} labelled onlyLow={!!current && 'runner' in current && current.runner === group.key} />
              </div>
            )}
          </div>
        </div>
      )}
      {lacks && (
        <p role="status" className="flex shrink-0 items-center gap-2 border-t border-border py-1.5 pr-1 pl-3 text-caption text-pretty text-muted-foreground">
          {model!.name} has no “{levelLabel(lacks)}” level
          <Button size="xs" variant="ghost" className="ml-auto shrink-0" onClick={() => onEffort(null)}>
            Clear
          </Button>
        </p>
      )}
      {levels.length > 0 && <Thinking levels={levels} usual={model?.defaultEffort} value={effort} onChange={onEffort} onLeave={() => input.current?.focus()} />}
    </div>
  );
}

/** How much the chosen model thinks. Choosing it leaves the menu open. */
function Thinking({ levels, usual, value, onChange, onLeave }: { levels: string[]; usual?: string; value: string | null; onChange: (effort: string | null) => void; onLeave: () => void }) {
  const all = [null, ...levels];
  const at = all.includes(value) ? value : null;
  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-border py-1 pr-1 pl-3">
      <span className="mr-auto text-caption text-muted-foreground max-[25rem]:sr-only">Thinking</span>
      <div
        role="radiogroup"
        aria-label="Thinking"
        className="flex min-w-0 items-center"
        onKeyDown={(e) => {
          const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          if (!step && e.key !== 'ArrowUp') return;
          e.preventDefault();
          if (!step) return onLeave();
          const i = all.indexOf(at) + step;
          if (i < 0 || i >= all.length) return;
          onChange(all[i]);
          (e.currentTarget.children[i] as HTMLElement).focus();
        }}
      >
        {all.map((l) => (
          <button
            key={l ?? ''}
            type="button"
            role="radio"
            aria-checked={l === at}
            tabIndex={l === at ? 0 : -1}
            title={l === null && usual ? `Default: ${usual}` : undefined}
            onClick={() => onChange(l)}
            className={cn(
              'h-7 shrink-0 rounded-md px-2 text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              l === at ? 'bg-muted text-foreground dark:bg-foreground/10' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {l === null ? 'Default' : levelLabel(l)}
          </button>
        ))}
      </div>
    </div>
  );
}

function Notice({ children, action }: { children: ReactNode; action?: { label: string; busy?: boolean; run: () => void } }) {
  return (
    <div className="flex shrink-0 flex-col items-start gap-1.5 px-2 py-1.5 text-caption text-pretty text-muted-foreground">
      <p>{children}</p>
      {action && (
        <Button size="xs" variant="outline" disabled={action.busy} onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

/** Cloud agents live in AgentArea: the way to reach it. */
function Offline() {
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connecting = useAppStore((s) => s.connection === 'connecting');
  const connect = useAppStore((s) => s.connect);
  const login = useAppStore((s) => s.login);
  return signedIn ? (
    <Notice action={{ label: connecting ? 'Connecting…' : 'Try again', busy: connecting, run: () => void connect() }}>AgentArea can’t be reached right now.</Notice>
  ) : (
    <Notice action={{ label: 'Sign in', run: () => void login() }}>Sign in to use the agents of your workspaces.</Notice>
  );
}
