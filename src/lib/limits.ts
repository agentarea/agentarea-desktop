/**
 * What is left of the user's subscriptions: Claude and ChatGPT (Codex) 5-hour
 * and weekly windows (read in Rust, see `src-tauri/src/usage.rs`), and the
 * AgentArea workspace's balance and plan allowance (enterprise billing routes;
 * absent on servers without billing).
 */
import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { onAccountChange, sameAccount } from './account';
import { apiRequest, getWorkspaceRef, workspacePath } from './api';

export interface LimitWindow {
  label: string;
  used_percent: number;
  /** Unix seconds (Codex) or an RFC 3339 string (Claude). */
  resets_at: number | string | null;
}

export interface RunnerLimits {
  /** `signed_out`: CLI missing or not signed in — nothing to show. */
  state: 'ok' | 'signed_out' | 'error';
  plan: string | null;
  windows: LimitWindow[];
  message: string | null;
}

/** Money in the currency's minor units (kopecks for RUB). */
export interface CloudLimits {
  currency: string;
  balance: number | null;
  creditLimit: number;
  plan: {
    name: string;
    status: string;
    allowance: number;
    remaining: number;
    periodEnd: string | null;
  } | null;
}

export function resetDate(w: LimitWindow): Date | null {
  if (w.resets_at === null || w.resets_at === undefined) return null;
  const d = typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000) : new Date(w.resets_at);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The window closest to running out, by percent used. */
export function tightest(l: RunnerLimits | null): LimitWindow | null {
  if (!l || l.state !== 'ok' || l.windows.length === 0) return null;
  return l.windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
}

async function readCloud(/** the workspace that pays */ of: string): Promise<CloudLimits | null> {
  const at = workspacePath(of);
  const json = async (path: string) => {
    const res = await apiRequest(path);
    return res.ok ? res.json() : null;
  };
  // 404: the server has no billing; 403 on /plan: only the payer sees it.
  const [overview, plan] = await Promise.all([
    json(`${at}/billing/overview`).catch(() => null),
    json(`${at}/billing/plan`).catch(() => null),
  ]);
  const balance = overview?.balance;
  if (!balance && !plan) return null;
  return {
    currency: balance?.currency ?? plan?.currency ?? 'RUB',
    balance: typeof balance?.amount === 'number' ? balance.amount : null,
    creditLimit: typeof balance?.credit_limit === 'number' ? balance.credit_limit : 0,
    plan:
      plan && plan.status !== 'none' && plan.plan
        ? {
            name: plan.plan.name,
            status: plan.status,
            allowance: plan.allowance_credits ?? 0,
            remaining: plan.allowance_remaining_credits ?? 0,
            periodEnd: plan.period_end ?? null,
          }
        : null,
  };
}

/** Automatic refreshes come at most this often; Claude's endpoint answers 429 to more. */
const MIN_GAP = 60_000;

interface LimitsState {
  claude: RunnerLimits | null;
  codex: RunnerLimits | null;
  /** by workspace; missing: not known */
  cloud: Record<string, CloudLimits | null>;
  loading: boolean;
  fetchedAt: number;
  refresh: (opts?: { cloud?: boolean; force?: boolean }) => Promise<void>;
}

/** Workspaces other than the open one whose balance is on screen, by how many places show it. */
const shown = new Map<string, number>();
/** The newest read of each workspace: only its answer counts. */
const turns = new Map<string, number>();
let turn = 0;
async function readBalance(of: string) {
  const mine = ++turn;
  turns.set(of, mine);
  const same = sameAccount();
  const cloud = await readCloud(of).catch(() => null);
  if (same() && turns.get(of) === mine) useLimits.setState((s) => ({ cloud: { ...s.cloud, [of]: cloud } }));
}
async function refreshCloud(on: boolean): Promise<void> {
  if (!on) {
    turns.clear();
    useLimits.setState({ cloud: {} });
    return;
  }
  const open = getWorkspaceRef();
  await Promise.all([...new Set([...(open ? [open] : []), ...shown.keys()])].map(readBalance));
}
/** Keeps this workspace's balance read while it is on screen; returns what ends that. */
export function showBalance(of: string): () => void {
  shown.set(of, (shown.get(of) ?? 0) + 1);
  if (!(of in useLimits.getState().cloud)) void readBalance(of);
  return () => {
    const left = shown.get(of)! - 1;
    if (left) shown.set(of, left);
    else shown.delete(of);
  };
}
onAccountChange(() => void refreshCloud(false));

export const useLimits = create<LimitsState>((set, get) => ({
  claude: null,
  codex: null,
  cloud: {},
  loading: false,
  fetchedAt: 0,
  refresh: async ({ cloud = false, force = false } = {}) => {
    const s = get();
    // Our own server is asked each time: just signed in or switched workspace.
    const balance = refreshCloud(cloud);
    if (s.loading || Date.now() - s.fetchedAt < (force ? 15_000 : MIN_GAP)) return balance;
    set({ loading: true, fetchedAt: Date.now() });
    const err = (e: unknown): RunnerLimits => ({ state: 'error', plan: null, windows: [], message: String(e) });
    await Promise.all([
      invoke<RunnerLimits>('claude_limits').catch(err).then((claude) => set({ claude })),
      invoke<RunnerLimits>('codex_limits').catch(err).then((codex) => set({ codex })),
      balance,
    ]);
    set({ loading: false });
  },
}));

export function formatMoney(minor: number, currency: string): string {
  try {
    const fmt = new Intl.NumberFormat(undefined, { style: 'currency', currency });
    const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
    return fmt.format(minor / 10 ** digits);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

/** "in 2h 10m", "in 3d", or a weekday and time for later resets. */
export function formatReset(d: Date | null, now = Date.now()): string | null {
  if (!d) return null;
  const mins = Math.round((d.getTime() - now) / 60_000);
  if (mins <= 0) return 'resetting now';
  if (mins < 60) return `resets in ${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `resets in ${h}h${m ? ` ${m}m` : ''}`;
  }
  return `resets ${d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
}
