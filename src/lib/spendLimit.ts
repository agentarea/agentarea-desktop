/**
 * What a new cloud task may cost at most. The agent's or the workspace's policy
 * sets a ceiling; the user can set less for the tasks they start, kept per
 * account and agent. The server refuses more than the policy allows.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { useAppStore } from '@/store';
import { accountKey, onAccountChange, sameAccount } from './account';
import { apiRequest, workspacePath } from './api';
import { runLimitOf, useCurrency } from './cost';
import { inTime } from './inTime';

interface AgentMoney {
  /** the policy's; null: none */
  ceiling: number | null;
}
interface Limits {
  agents: Record<string, AgentMoney>;
  own: Record<string, number>;
  /** agents whose policy couldn't be read */
  failed: Record<string, boolean>;
}

const storageKey = () => `aa.taskLimits:${accountKey()}`;
function saved(): Record<string, number> {
  try {
    const all = JSON.parse(localStorage.getItem(storageKey()) ?? '{}');
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0));
  } catch {
    return {};
  }
}

const useStore = create<Limits>(() => ({ agents: {}, own: saved(), failed: {} }));
const asked = new Map<string, number>();
/** A policy may be changed on the web meanwhile. */
const FRESH_MS = 60_000;

onAccountChange(() => {
  asked.clear();
  useStore.setState({ agents: {}, own: saved(), failed: {} }, true);
});

const keyOf = (of: string, agentId: string) => `${of}/${agentId}`;

async function read(of: string, agentId: string) {
  const key = keyOf(of, agentId);
  if (Date.now() - (asked.get(key) ?? 0) < FRESH_MS) return;
  asked.set(key, Date.now());
  const same = sameAccount();
  // It only works out what would hold; nothing is changed.
  const res = await inTime(apiRequest(`${workspacePath(of)}/governance/effective-policy/preview`, { method: 'POST', body: JSON.stringify({ agent_id: agentId }) })).catch(() => null);
  if (!same()) return;
  const ceiling = res?.ok ? runLimitOf(await res.json().catch(() => null)) : null;
  // Not known is not "no limit": it is asked again the next time.
  if (!res?.ok) {
    asked.delete(key);
    return useStore.setState((s) => ({ failed: { ...s.failed, [key]: true } }));
  }
  useStore.setState((s) => ({ agents: { ...s.agents, [key]: { ceiling } }, failed: { ...s.failed, [key]: false } }));
}

/** The user's own limit for this agent's next tasks, where it is less than the policy's; null: the policy's holds. */
export function ownLimit(of: string | null, agentId: string | null): number | null {
  if (!of || !agentId) return null;
  const { own, agents } = useStore.getState();
  const key = keyOf(of, agentId);
  const ceiling = agents[key]?.ceiling ?? null;
  const mine = own[key] ?? null;
  return mine !== null && (ceiling === null || mine < ceiling) ? mine : null;
}

function setOwn(of: string, agentId: string, n: number | null) {
  const own = { ...useStore.getState().own };
  if (n === null) delete own[keyOf(of, agentId)];
  else own[keyOf(of, agentId)] = n;
  useStore.setState({ own });
  try {
    localStorage.setItem(storageKey(), JSON.stringify(own));
  } catch {
    /* best-effort */
  }
}

/** `task_policy` of a new task. */
export const limitPolicy = (n: number) => ({ budget: { run_budget_usd: String(n) } });

export interface SpendLimit extends AgentMoney {
  /** false until the policy was asked for */
  known: boolean;
  /** it was, and couldn't be read */
  failed: boolean;
  currency: string | null;
  own: number | null;
  setOwn: (n: number | null) => void;
}

export function useSpendLimit(of: string | null, agentId: string | null): SpendLimit {
  const connected = useAppStore((s) => s.connection === 'connected');
  const key = of && agentId ? keyOf(of, agentId) : '';
  const agent = useStore((s) => s.agents[key]);
  const mine = useStore((s) => s.own[key] ?? null);
  const failed = useStore((s) => !!s.failed[key]);
  const currency = useCurrency();
  useEffect(() => {
    if (connected && of && agentId) void read(of, agentId);
  }, [connected, of, agentId]);
  const ceiling = agent?.ceiling ?? null;
  return {
    known: !!agent,
    failed,
    ceiling,
    currency,
    own: mine !== null && (ceiling === null || mine < ceiling) ? mine : null,
    setOwn: (n) => of && agentId && setOwn(of, agentId, n),
  };
}
