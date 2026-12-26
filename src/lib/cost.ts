/**
 * What cloud tasks cost: read from AgentArea's ledger, never worked out here.
 * Held in memory only, and dropped when the account changes.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { Session } from '@/data';
import { useAppStore } from '@/store';
import { onAccountChange, sameAccount } from './account';
import { apiRequest, workspacePath } from './api';
import { inTime } from './inTime';
import { amountOf } from './money';

export interface ModelCost {
  name: string;
  /** `platform`: AgentArea's key, charged to the balance; `workspace`: the workspace's own key */
  payer: string;
  calls: number;
  tokens: number;
  amount: number;
}
export interface ToolCost {
  name: string;
  server: string | null;
  connectionId: string | null;
  calls: number;
  amount: number;
}
export interface TaskCost {
  currency: string;
  total: number;
  /** from the workspace's balance */
  charged: number;
  /** billed by the providers to the workspace's own keys */
  ownKeys: number;
  models: ModelCost[];
  tools: ToolCost[];
  /** what was handed to other agents, with everything under it */
  agents: { taskId: string; name: string | null; total: number }[];
}

interface Known {
  cost: TaskCost | null;
  /** what the task may cost at most, as its run was last allowed */
  limit: number | null;
}
interface Costs {
  tasks: Record<string, Known>;
  /** the server's billing currency; undefined: not known yet, null: it couldn't be read */
  currency: string | null | undefined;
}
export const useCosts = create<Costs>(() => ({ tasks: {}, currency: undefined }));

const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const dear = <T>(rows: T[], of: (r: T) => number) => [...rows].sort((a, b) => of(b) - of(a));

export function costOf(v: any): TaskCost | null {
  const total = amountOf(v?.total);
  if (total === null || typeof v.currency !== 'string') return null;
  const amount = (x: any) => amountOf(x?.amount) ?? 0;
  return {
    currency: v.currency,
    total,
    charged: amountOf(v.charged) ?? 0,
    ownKeys: amountOf(v.own_keys) ?? 0,
    models: dear(list(v.models).map((m) => ({ name: String(m.name ?? ''), payer: String(m.payer ?? ''), calls: Number(m.calls) || 0, tokens: Number(m.tokens) || 0, amount: amount(m) })), (m) => m.amount),
    tools: dear(
      list(v.tools).map((t) => ({ name: String(t.name ?? ''), server: t.server ? String(t.server) : null, connectionId: t.connection_id ? String(t.connection_id) : null, calls: Number(t.calls) || 0, amount: amount(t) })),
      (t) => t.amount,
    ),
    agents: dear(list(v.subtasks).map((s) => ({ taskId: String(s.task_id), name: s.agent_name ? String(s.agent_name) : null, total: amountOf(s.total) ?? 0 })), (s) => s.total),
  };
}

/** `run_budget_usd` is in the billing currency, whatever its name says. */
export const runLimitOf = (policy: any): number | null => amountOf(policy?.effective_policy?.budget?.run_budget_usd);

const json = async (path: string, init?: RequestInit) => {
  const res = await apiRequest(path, init);
  return res.ok ? res.json() : null;
};

const asking = new Map<string, { at: number; done: boolean }>();
/** Right after another read there is nothing new. */
const GAP_MS = 2500;

export interface CostedTask {
  /** the workspace's id */
  of: string;
  agentId: string;
  taskId: string;
}

/** Reads it again. `limit`: that too, although it is known; it changes only when the user raises it. */
export async function readCost({ of, agentId, taskId }: CostedTask, limit = false): Promise<void> {
  const before = asking.get(taskId);
  if (!limit && before && (!before.done || Date.now() - before.at < GAP_MS)) return;
  const mine = { at: Date.now(), done: false };
  asking.set(taskId, mine);
  const same = sameAccount();
  const place = workspacePath(of);
  const known = useCosts.getState().tasks[taskId];
  const [cost, policy] = await Promise.all([
    inTime(json(`${place}/agents/${agentId}/tasks/${taskId}/cost`)).then(costOf, () => null),
    limit || known?.limit == null ? inTime(json(`${place}/governance/task-policy-snapshots/${taskId}`)).catch(() => null) : null,
  ]);
  mine.done = true;
  if (!same() || asking.get(taskId) !== mine) return;
  useCosts.setState((s) => {
    const was = s.tasks[taskId];
    return { tasks: { ...s.tasks, [taskId]: { cost: cost ?? was?.cost ?? null, limit: runLimitOf(policy) ?? was?.limit ?? null } } };
  });
}

let currencyAsked = false;
export function askCurrency() {
  if (currencyAsked) return;
  currencyAsked = true;
  const same = sameAccount();
  void inTime(json('/v1/pricing/currency'))
    .catch(() => null)
    .then((v) => {
      if (!same()) return;
      currencyAsked = false;
      useCosts.setState({ currency: typeof v?.currency === 'string' ? v.currency : null });
    });
}
/** The billing currency; null until it is known. */
export function useCurrency(): string | null {
  const currency = useCosts((s) => s.currency);
  const connected = useAppStore((s) => s.connection === 'connected');
  useEffect(() => {
    if (connected && !currency) askCurrency();
  }, [connected, currency]);
  return currency ?? null;
}

onAccountChange(() => {
  asking.clear();
  currencyAsked = false;
  useCosts.setState({ tasks: {}, currency: undefined }, true);
});

/** The workspace a thread is in, also when another one is open. */
export const useWorkspaceOf = (sessionId: string) =>
  useAppStore((s) => (s.sessions.some((x) => x.id === sessionId) ? s.workspaceId : (s.away.find((a) => a.session.id === sessionId)?.workspaceId ?? null)));

/** The ledger is written a moment after the event. */
const LATE_MS = 3000;

/** What the thread's task has cost so far, read again as the thread goes on. */
export function useTaskCost(session: Session): (Known & { task: CostedTask }) | null {
  const of = useWorkspaceOf(session.id);
  const connected = useAppStore((s) => s.connection === 'connected');
  const running = useAppStore((s) => !!s.running[session.id]);
  const agentId = session.runner === 'cloud' ? session.agent?.id : undefined;
  const taskId = session.runner === 'cloud' ? session.resumeId : null;
  const known = useCosts((s) => (taskId ? s.tasks[taskId] : undefined));
  const last = session.messages[session.messages.length - 1]?.id;
  useEffect(() => {
    if (!connected || !of || !agentId || !taskId) return;
    const read = () => void readCost({ of, agentId, taskId });
    read();
    const late = setTimeout(read, LATE_MS);
    return () => clearTimeout(late);
  }, [connected, of, agentId, taskId, last, running]);
  return known && of && agentId && taskId ? { ...known, task: { of, agentId, taskId } } : null;
}

/* ── Going on after the limit ─────────────────────────────── */

/** Lets a task that stopped at its limit spend this much more. Throws what the user can read. */
export async function addToLimit(place: string, task: CostedTask, add: number): Promise<void> {
  const res = await apiRequest(`${place}/tasks/${task.taskId}/continue`, { method: 'POST', body: JSON.stringify({ additional_budget_usd: String(add) }) });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const reason = body?.reason ?? body?.detail?.reason;
    if (reason === 'policy_ceiling') throw new Error('The policy doesn’t allow this much for one task.');
    if (reason === 'not_waiting_for_continuation' || res.status === 404) throw new Error('This task no longer waits.');
    if (res.status === 402) throw new Error('There is no money left for it: the balance or the monthly limit is used up.');
    if (res.status === 403) throw new Error('You can’t raise the limit of this task.');
    throw new Error('Couldn’t raise the limit. Try again.');
  }
  void readCost(task, true);
}
