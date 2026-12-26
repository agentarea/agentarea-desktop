/**
 * The Tasks page: what agents ran in a workspace, its saved tasks (the
 * platform's task definitions) and what starts them. Read as whole lists, never
 * per row, kept in memory only: they hold the texts of runs.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useAppStore } from '../store';
import { onAccountChange, sameAccount } from './account';
import { apiRequest, inWorkspace, listStreams, taskItem, type CloudInboxItem } from './api';
import { cleanText } from './clean';
import { inTime } from './inTime';
import { lastKnown, outdated, readAgain, remember, useLastKnown } from './lastKnown';
import { formatMoney } from './taskMoney';
import { cronWords, nextRun, zoneNote } from './schedule';

/** The workspace a page is about. */
export interface Where {
  id: string;
  slug: string | null;
}
/** Without its address a request would go to the open workspace: only right for that one. */
function placeOf(w: Where): string {
  if (w.slug) return inWorkspace(w.slug);
  if (w.id !== useAppStore.getState().workspaceId) throw new Problem(null, 'This workspace isn’t among yours any more.');
  return '/v1';
}

/* ── Asking ──────────────────────────────────────────────────────── */

/** What the server refused; `status` null: it wasn't reached. */
export class Problem extends Error {
  constructor(
    readonly status: number | null,
    message: string,
    /** a change that may have been made all the same */
    readonly unsure = false,
  ) {
    super(message);
  }
}
const LONGEST_ERROR = 300;

async function ask<T>(path: string, init?: RequestInit): Promise<T> {
  const way = { left: false };
  let res: Response;
  let body: any;
  try {
    [res, body] = await inTime(apiRequest(path, init, way).then(async (r) => [r, await r.json().catch(() => undefined)] as const));
  } catch (e) {
    console.warn('asking AgentArea failed:', e);
    throw new Problem(null, 'AgentArea can’t be reached.', !!init && way.left);
  }
  if (res.ok && body === undefined && res.status !== 204) throw new Problem(null, 'The answer of AgentArea was cut off.', !!init);
  if (res.ok) return body as T;
  const detail = Array.isArray(body?.detail) ? body.detail[0]?.msg : body?.detail;
  const said = typeof detail === 'string' ? cleanText(detail.slice(0, 2000)).trim().slice(0, LONGEST_ERROR) : '';
  throw new Problem(res.status, said || `AgentArea answered with an error (${res.status}).`, !!init && res.status >= 500);
}
const send = <T,>(method: string, path: string, body?: unknown) => ask<T>(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
const rows = (raw: any): any[] => (Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : []);

/* ── Runs ────────────────────────────────────────────────────────── */

export interface Run extends CloudInboxItem {
  /** in the billing currency; null: the server doesn't know (yet) */
  cost: number | null;
  tokens: number | null;
  /** what started it */
  by: 'hand' | 'schedule' | 'event';
}

const GROUPS = {
  working: ['submitted', 'pending', 'preparing', 'scheduled', 'running', 'working', 'waiting_for_infrastructure'],
  waiting: ['waiting_for_input', 'waiting_for_approval', 'waiting_for_continuation'],
  stopped: ['blocked', 'failed', 'cancelled'],
  done: ['completed'],
} as const;
export type RunGroup = keyof typeof GROUPS;
export const groupOf = (status: string): RunGroup => (Object.keys(GROUPS) as RunGroup[]).find((g) => (GROUPS[g] as readonly string[]).includes(status)) ?? 'working';

const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function toRun(t: any, w: Where): Run {
  const type = t.parameters?.trigger_type;
  return {
    ...taskItem(t, w.id, w.slug),
    cost: number(t.total_cost),
    tokens: number(t.total_tokens),
    by: t.provenance?.origin_type !== 'trigger' || t.parameters?.fired_by ? 'hand' : type === 'cron' ? 'schedule' : 'event',
  };
}

/** A zero for work that used a model means that nobody knows its price. */
export const knownCost = (r: Run): number | null => (r.cost === null || (r.cost === 0 && r.tokens !== 0) ? null : r.cost);
export function costText(r: Run, currency: string | null): string {
  const cost = knownCost(r);
  if (cost !== null) return cost === 0 ? 'Nothing spent' : formatMoney(cost, currency);
  const group = groupOf(r.status);
  return group === 'working' || group === 'waiting' ? 'Cost not known yet' : 'Cost unknown';
}

/** Completed runs the usual cost is taken from. */
const USUAL_OF = 5;
/** The middle one of the last completed runs with a known cost. */
export function usualCost(runs: Run[]): { amount: number; of: number } | null {
  const costs = runs.filter((r) => r.status === 'completed').flatMap((r) => knownCost(r) ?? []).slice(0, USUAL_OF).sort((a, b) => a - b);
  if (!costs.length) return null;
  const mid = costs.length >> 1;
  return { amount: costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2, of: costs.length };
}

export interface Runs {
  /** newest first, without gaps */
  list: Run[];
  /** there are older ones */
  more: boolean;
}
export interface RunFilter {
  agent: string | null;
  group: RunGroup | null;
}
const PAGE = 100;
/** Read again at most this many; older ones stay as they were. */
const AGAIN_MOST = 200;
const runsName = (f: RunFilter) => `tasks:runs:${f.agent ?? ''}:${f.group ?? ''}`;

async function pageOfRuns(w: Where, f: RunFilter, limit: number, offset = 0): Promise<Run[]> {
  const q = new URLSearchParams({ top_level: 'true', limit: String(limit), offset: String(offset) });
  if (f.agent) q.set('agent_id', f.agent);
  for (const s of f.group ? GROUPS[f.group] : []) q.append('status', s);
  return rows(await ask(`${placeOf(w)}/tasks/?${q}`)).map((t) => toRun(t, w));
}

const age = (r: Run) => Date.parse(r.createdAt) || 0;
async function readRuns(w: Where, f: RunFilter): Promise<Runs> {
  const known = () => lastKnown<Runs>(runsName(f), w.id);
  const limit = Math.min(AGAIN_MOST, Math.max(PAGE, known()?.list.length ?? 0));
  const list = await pageOfRuns(w, f, limit);
  const before = known();
  if (!before || list.length < limit) return { list, more: list.length >= limit };
  // Those that new ones pushed off the page are still there.
  const ids = new Set(list.map((r) => r.taskId));
  const end = age(list[list.length - 1]);
  const older = before.list.filter((r) => !ids.has(r.taskId) && age(r) <= end);
  // Nothing in common: what lies between isn't known.
  if (!before.list.some((r) => ids.has(r.taskId))) return { list, more: true };
  return { list: [...list, ...older], more: older.length ? before.more : true };
}

/** Asked for once more with the next page, to see that nothing was left out between them. */
const OVERLAP = 20;
const MOST = 1000;
export async function readOlder(w: Where, f: RunFilter): Promise<void> {
  const still = sameAccount();
  const known = () => lastKnown<Runs>(runsName(f), w.id)?.list ?? [];
  const from = Math.max(0, known().length - OVERLAP);
  const page = await pageOfRuns(w, f, PAGE + OVERLAP, from);
  if (!still()) return;
  const now = known();
  const ids = new Set(now.map((r) => r.taskId));
  if (!now.length || page.some((r) => ids.has(r.taskId))) {
    remember(runsName(f), w.id, { list: [...now, ...page.filter((r) => !ids.has(r.taskId))], more: page.length >= PAGE + OVERLAP } satisfies Runs, null);
    return;
  }
  // Runs left the list meanwhile (another status, say): all of it at once.
  const limit = Math.min(MOST, now.length + PAGE);
  const list = await pageOfRuns(w, f, limit);
  if (still()) remember(runsName(f), w.id, { list, more: list.length >= limit } satisfies Runs, null);
}

/* ── Saved tasks and what starts them ────────────────────────────── */

export interface Step {
  key: string;
  after: string[];
  agentId: string | null;
  savedId: string | null;
  text: string;
}
export interface SavedTask {
  id: string;
  name: string;
  text: string;
  agentId: string;
  parameters: Record<string, unknown>;
  steps: Step[];
  check: { agentId: string; repairs: number } | null;
}
export interface Trigger {
  id: string;
  name: string;
  text: string;
  agentId: string;
  type: 'cron' | 'stream';
  cron: string | null;
  zone: string | null;
  streamId: string | null;
  savedId: string | null;
  on: boolean;
  /** the platform turned it off, or nobody owns it: words for it */
  trouble: string | null;
  next: string | null;
  last: string | null;
}

const text = (v: unknown) => (typeof v === 'string' ? v : '');
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

const toSaved = (d: any): SavedTask => ({
  id: String(d.id),
  name: text(d.name).trim() || 'Saved task',
  text: text(d.description),
  agentId: String(d.agent_id),
  parameters: object(d.parameters),
  steps: rows(d.steps).map((s) => ({
    key: String(s.key),
    after: rows(s.after).map(String),
    agentId: s.agent_id ? String(s.agent_id) : null,
    savedId: s.task_definition_id ? String(s.task_definition_id) : null,
    text: text(s.description),
  })),
  check: d.acceptance ? { agentId: String(d.acceptance.agent_id), repairs: Number(d.acceptance.repairs) || 0 } : null,
});

function toTrigger(t: any): Trigger {
  const failures = Number(t.consecutive_failures) || 0;
  const most = Number(t.failure_threshold) || 0;
  return {
    id: String(t.id),
    name: text(t.name).trim() || 'Schedule',
    text: text(t.task_parameters?.text) || text(t.description),
    agentId: String(t.agent_id),
    type: t.trigger_type === 'cron' ? 'cron' : 'stream',
    cron: t.cron_expression ?? null,
    zone: t.timezone ?? null,
    streamId: t.stream_id ? String(t.stream_id) : null,
    savedId: t.task_definition_id ? String(t.task_definition_id) : null,
    on: !!t.is_active && t.status !== 'needs_owner',
    trouble: t.status === 'needs_owner' ? 'Stopped: needs a new owner' : !t.is_active && most > 0 && failures >= most ? `Turned off after ${failures} failures` : null,
    next: t.is_active && t.status !== 'needs_owner' ? (t.next_run_time ?? (t.trigger_type === 'cron' && t.cron_expression ? nextRun(t.cron_expression, t.timezone ?? null) : null)) : null,
    last: t.last_execution_at ?? null,
  };
}

/** "Every Monday, 09:00", "On event: Tenders". */
export const startsWhen = (t: Trigger, streams: Record<string, string> = {}) =>
  t.type === 'cron' ? (t.cron ? cronWords(t.cron) + zoneNote(t.zone) : 'On a schedule') : `On event${t.streamId && streams[t.streamId] ? `: ${streams[t.streamId]}` : ''}`;

/** Parameters the platform itself reads at the start of a run (its RunReadParameters and reserved ones): settings, not inputs. */
const SETTINGS = new Set(
  'connections mcps mcp mcp_servers skills files attachments model_override reasoning_effort reasoning_max_tokens success_criteria interaction max_iterations trigger_id trigger_type source delivery_address follow_up_context follow_up_message message_context session trigger_event trigger_event_file'.split(' '),
);
/** Of them, what a saved task may keep from the run it is made of. */
const KEPT = ['connections', 'mcps', 'mcp', 'mcp_servers', 'skills', 'model_override', 'reasoning_effort', 'reasoning_max_tokens', 'success_criteria', 'max_iterations'];

export interface TaskInput {
  key: string;
  /** as it is typed */
  value: string;
  /** not a text: typed as JSON */
  json: boolean;
  /** it looks like a secret: it is used as it was saved, and not shown */
  hidden: boolean;
}
export const inputsOf = (d: SavedTask): TaskInput[] =>
  Object.entries(d.parameters)
    .filter(([k]) => !SETTINGS.has(k))
    .map(([key, v]) => {
      const value = typeof v === 'string' ? v : JSON.stringify(v);
      const pair = JSON.stringify({ [key]: v });
      return { key, value, json: typeof v !== 'string', hidden: cleanText(pair) !== pair };
    });

/* ── Reading them on screen ──────────────────────────────────────── */

export interface Read<T> {
  value: T | undefined;
  problem: Problem | null;
  again: () => void;
}

/** Counts the changes made here, by workspace: what is on screen is read again. */
const useChanges = create<{ by: Record<string, number> }>(() => ({ by: {} }));
/** Something was changed or started: the lists are read again. */
export function tasksChanged(w: Where) {
  outdated('tasks:', w.id);
  useChanges.setState((s) => ({ by: { ...s.by, [w.id]: (s.by[w.id] ?? 0) + 1 } }));
}

/** One list, shown as last known and read again behind it; nothing is asked for while offline. */
function useRead<T>(name: string | null, of: string, read: () => Promise<T>): Read<T> {
  const connected = useAppStore((s) => s.connection === 'connected');
  const value = useLastKnown<T>(name, of);
  const [failed, setFailed] = useState<{ of: string; problem: Problem } | null>(null);
  const id = `${of} ${name}`;
  const go = useCallback(
    (force: boolean) => {
      if (!name || !connected) return () => {};
      let live = true;
      const same = sameAccount();
      readAgain(name, of, read, { force, saved: () => null }).then(
        () => live && setFailed(null),
        (e) => live && same() && setFailed({ of: id, problem: e instanceof Problem ? e : new Problem(null, 'AgentArea can’t be reached.') }),
      );
      return () => void (live = false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is what the name says
    [id, connected],
  );
  const changes = useChanges((s) => s.by[of]);
  useEffect(() => go(false), [go, changes]);
  // Refused by now: what was known before isn't for this user any more.
  const problem = failed?.of === id ? failed.problem : null;
  return { value: problem?.status === 403 ? undefined : value, problem, again: () => void go(true) };
}

/** How often the runs on screen are looked at again: while one of them goes on, and while all rest. */
const LOOK_AGAIN_MS = 30_000;
const REST_MS = 120_000;
export function useRuns(w: Where, f: RunFilter | null): Read<Runs> {
  const read = useRead<Runs>(f && runsName(f), w.id, () => readRuns(w, f!));
  const again = useRef(read.again);
  again.current = read.again;
  const every = read.value?.list.some((r) => groupOf(r.status) === 'working') ? LOOK_AGAIN_MS : REST_MS;
  useEffect(() => {
    const t = setInterval(() => !document.hidden && again.current(), every);
    return () => clearInterval(t);
  }, [every]);
  return read;
}
export const useSaved = (w: Where) => useRead<SavedTask[]>('tasks:saved', w.id, async () => rows(await ask(`${placeOf(w)}/task-definitions/?limit=1000`)).map(toSaved));
export const useTriggers = (w: Where, wanted: boolean) => useRead<Trigger[]>(wanted ? 'tasks:triggers' : null, w.id, async () => rows(await ask(`${placeOf(w)}/triggers/?limit=1000`)).map(toTrigger));
/** Names of the streams, by id. */
export const useStreamNames = (w: Where, wanted: boolean) =>
  useRead<Record<string, string>>(wanted ? 'tasks:streams' : null, w.id, async () => Object.fromEntries((await listStreams(placeOf(w))).map((s) => [s.id, s.name])));
/** What one run of this agent may spend at most; `amount` null: the server named none. */
export const useRunLimit = (w: Where, agentId: string) =>
  useRead<{ amount: number | null }>(`limit:${agentId}`, w.id, async () => {
    const r = await send<any>('POST', `${placeOf(w)}/governance/effective-policy/preview`, { agent_id: agentId });
    if (!r?.effective_policy) throw new Problem(200, 'The server gave no limits.');
    const amount = Number(r.effective_policy.budget?.run_budget_usd ?? NaN);
    return { amount: Number.isFinite(amount) ? amount : null };
  });

/* ── Doing ───────────────────────────────────────────────────────── */

/** `changed`: only the inputs the user changed; the others stay as saved. */
export async function runSaved(w: Where, d: SavedTask, changed: Record<string, unknown>): Promise<Run> {
  const t = await send<any>('POST', `${placeOf(w)}/task-definitions/${encodeURIComponent(d.id)}/run`, Object.keys(changed).length ? { parameters: changed } : {});
  if (!t?.id) throw new Problem(null, 'AgentArea didn’t say which run it started.', true);
  return { ...toRun(t, w), name: d.name };
}
/** What a schedule or an event starts, once, now. */
export async function runTrigger(w: Where, t: Trigger): Promise<Run> {
  const r = await send<any>('POST', `${placeOf(w)}/triggers/${encodeURIComponent(t.id)}/run`);
  if (r?.status === 'skipped') throw new Problem(200, `It didn’t start: ${cleanText(text(r.reason).slice(0, 2000)).trim().slice(0, LONGEST_ERROR) || 'its conditions weren’t met'}`);
  if (!r?.task_id) throw new Problem(null, 'AgentArea didn’t say which run it started.', true);
  // What is known of it is enough to open it; the lists read the rest.
  return { ...toRun({ id: r.task_id, agent_id: t.agentId, description: t.text, status: 'submitted', created_at: new Date().toISOString() }, w), name: t.name };
}
export async function switchTrigger(w: Where, t: Trigger, on: boolean): Promise<void> {
  const same = sameAccount();
  await send('POST', `${placeOf(w)}/triggers/${encodeURIComponent(t.id)}/${on ? 'enable' : 'disable'}`);
  const known = lastKnown<Trigger[]>('tasks:triggers', w.id);
  // Until it is read again: the button must not offer the same once more.
  if (same() && known) remember('tasks:triggers', w.id, known.map((x) => (x.id === t.id ? { ...x, on, trouble: null, next: on && x.cron ? nextRun(x.cron, x.zone) : null } : x)), null);
}
export const changeSaved = (w: Where, id: string, patch: { name?: string; description?: string; agent_id?: string }) => send<unknown>('PUT', `${placeOf(w)}/task-definitions/${encodeURIComponent(id)}`, patch);
export const changeSchedule = (w: Where, id: string, cron: string) => send<unknown>('PUT', `${placeOf(w)}/triggers/${encodeURIComponent(id)}`, { cron_expression: cron });
export const addSchedule = (w: Where, d: SavedTask, cron: string, zone: string) =>
  send<unknown>('POST', `${placeOf(w)}/triggers/`, { name: d.name, agent_id: d.agentId, trigger_type: 'cron', cron_expression: cron, timezone: zone, task_definition_id: d.id, enabled: true });

/** What a finished run gives a saved task. */
export interface Draft {
  text: string;
  agentId: string;
  /** settings of the run that go along */
  parameters: Record<string, unknown>;
  /** the saved task it already comes from */
  savedId: string | null;
  /** its text came from an event: from outsiders */
  outside: boolean;
}
export async function draftOf(w: Where, taskId: string): Promise<Draft> {
  const t = await ask<any>(`${placeOf(w)}/tasks/${encodeURIComponent(taskId)}`);
  const run = toRun(t, w);
  return {
    text: run.description,
    agentId: run.agentId,
    parameters: Object.fromEntries(Object.entries(object(t.parameters)).filter(([k, v]) => KEPT.includes(k) && v !== null)),
    savedId: t.provenance?.task_definition_id ? String(t.provenance.task_definition_id) : null,
    outside: t.provenance?.origin_type === 'trigger' && t.parameters?.trigger_type !== 'cron',
  };
}
export const saveTask = async (w: Where, d: { name: string; text: string; agentId: string; parameters: Record<string, unknown> }) =>
  toSaved(await send('POST', `${placeOf(w)}/task-definitions/`, { name: d.name, description: d.text, agent_id: d.agentId, parameters: d.parameters }));

/* ── Starts: each costs money, so none is lost sight of ──────────── */

/** `busy`: on its way. `problem`: how the last try ended, kept when the dialog is closed. */
export interface Start {
  busy: boolean;
  problem: Problem | null;
}
export const useStarts = create<{ by: Record<string, Start> }>(() => ({ by: {} }));
const setStart = (key: string, start: Start) => useStarts.setState((s) => ({ by: { ...s.by, [key]: start } }));

/** Does it unless the same is still on its way. Null: it was, it failed (see `useStarts`), or the account changed. */
export async function startOnce<T>(w: Where, key: string, run: () => Promise<T>): Promise<T | null> {
  if (useStarts.getState().by[key]?.busy) return null;
  const same = sameAccount();
  setStart(key, { busy: true, problem: null });
  try {
    const done = await run();
    if (!same()) return null;
    setStart(key, { busy: false, problem: null });
    tasksChanged(w);
    return done;
  } catch (e) {
    if (!same()) return null;
    console.warn('starting a task failed:', e);
    // One we can't explain came after the request was sent.
    setStart(key, { busy: false, problem: e instanceof Problem ? e : new Problem(null, 'The answer of AgentArea couldn’t be read.', true) });
    noteRefused(key, e);
    tasksChanged(w);
    return null;
  }
}
export const startProblem = (p: Problem) =>
  p.unsure
    ? `${p.message} It may have started all the same: look at Runs before you start it again.`
    : p.status === 403
      ? 'You can’t run this: your role in this workspace doesn’t allow it for this agent.'
      : p.message;

/* ── What the server refused, and the filters ────────────────────── */

/** Actions the server refused this user, by `verb:id`: they aren't offered again. */
export const useRefused = create<{ refused: Record<string, true> }>(() => ({ refused: {} }));
export const noteRefused = (what: string, e: unknown) => {
  if (e instanceof Problem && e.status === 403) useRefused.setState((s) => ({ refused: { ...s.refused, [what]: true } }));
};

export interface Look extends RunFilter {
  /** `task:id` or `trigger:id`, as in a run's `source` */
  source: string | null;
}
export const NO_FILTER: Look = { agent: null, group: null, source: null };
/** By workspace, until the app is closed. */
export const useLook = create<{ by: Record<string, Look> }>(() => ({ by: {} }));
export const setLook = (of: string, change: Partial<Look>) => useLook.setState((s) => ({ by: { ...s.by, [of]: { ...NO_FILTER, ...s.by[of], ...change } } }));

onAccountChange(() => {
  useStarts.setState({ by: {} });
  useRefused.setState({ refused: {} });
  useLook.setState({ by: {} });
});

/** What is open on the page: plain JSON, for Back and Forward. */
export interface TasksPlace {
  tab: 'runs' | 'saved';
  run?: CloudInboxItem;
  /** `task:id` or `trigger:id` */
  saved?: string;
}
