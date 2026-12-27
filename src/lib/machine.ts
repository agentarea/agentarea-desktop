/**
 * This Mac as the user's own machine in a workspace: threads run as platform
 * tasks, done here by Claude Code or Codex. Rust (src-tauri/src/machine.rs)
 * keeps the process; this side joins it to the workspace, asks AgentArea
 * whether it is really there, and finds the agent a thread's tasks go to.
 *
 * Off until the user turns it on, per deployment, workspace and account.
 */
import { create } from 'zustand';
import {
  createPersonalJoinToken,
  getPersonalMachine,
  hasPersonalMachines,
  machineAgent,
  revokeMachine,
  type MachineCli,
  type PersonalMachine,
} from './api';
import { config } from './config';
import type { CatalogItem } from '../data';

export interface Place {
  api: string;
  workspaceId: string;
  slug: string;
  account: string;
}

/** What Rust says of the process. */
interface Status {
  state: 'off' | 'starting' | 'connected' | 'failed';
  reason: string | null;
  joined: boolean;
  machine_id: string | null;
  unavailable: string | null;
}

export interface MachineView extends Status {
  /** the user's choice; `state` is what came of it */
  on: boolean;
  /** as AgentArea sees it, once connected */
  machine: PersonalMachine | null;
}

const OFF: MachineView = { state: 'off', reason: null, joined: false, machine_id: null, unavailable: null, on: false, machine: null };
const CONFIRM_TRIES = 10;
const CONNECT_WAIT_MS = 30_000;

export const scopeOf = (p: Place) => `${p.api} ${p.workspaceId} ${p.account}`;

export const useMachine = create<{
  views: Record<string, MachineView>;
  /** per deployment: why it can't be offered there, null when it can */
  unsupported: Record<string, string | null>;
}>(() => ({ views: {}, unsupported: {} }));

const onKey = (scope: string) => `aa.machine:${scope}`;

const isOn = (scope: string) => {
  try {
    return localStorage.getItem(onKey(scope)) === '1';
  } catch {
    return false;
  }
};

function setOn(scope: string, on: boolean) {
  try {
    if (on) localStorage.setItem(onKey(scope), '1');
    else localStorage.removeItem(onKey(scope));
  } catch {
    /* private storage: kept for this run only */
  }
  patch(scope, { on });
}

const view = (scope: string) => useMachine.getState().views[scope] ?? { ...OFF, on: isOn(scope) };
const patch = (scope: string, change: Partial<MachineView>) =>
  useMachine.setState((st) => ({ views: { ...st.views, [scope]: { ...view(scope), ...change } } }));

async function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** API calls go to the current server: a job begun on another one ends here. */
function here(p: Place) {
  if (config.apiBaseUrl !== p.api) throw new Error('Switched to another server');
}

/** Moves on when the machines are stopped, so a start under way goes no further. */
let era = 0;
const places = new Map<string, Place>();

/** The process is connected; it counts once AgentArea says so too, which may refuse it right after. */
async function confirm(p: Place) {
  const scope = scopeOf(p);
  let why = "AgentArea doesn't show this Mac as connected";
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    const id = view(scope).machine_id;
    try {
      here(p);
      const machine = id ? await getPersonalMachine(p.slug, id) : null;
      if (machine?.connected && machine.clis.length) {
        if (last.get(scope) === 'connected') patch(scope, { state: 'connected', reason: null, machine });
        return;
      }
    } catch (e) {
      why = errorText(e);
    }
    await new Promise((r) => setTimeout(r, 1000));
    if (last.get(scope) !== 'connected') return;
  }
  patch(scope, { state: 'failed', reason: why, machine: null });
}

/** The last state the process reported, before AgentArea's word on it. */
const last = new Map<string, Status['state']>();

function heard(scope: string, status: Status) {
  const p = places.get(scope);
  const before = last.get(scope);
  last.set(scope, status.state);
  const { unavailable: _, ...rest } = status;
  if (status.state !== 'connected') {
    patch(scope, { ...rest, machine: null });
    // Revoked, or it never joined: only the user can join it again.
    if (status.state === 'failed' && !status.joined) setOn(scope, false);
  } else if (before !== 'connected' && p) {
    patch(scope, { ...rest, state: 'starting', machine: null });
    void confirm(p);
  }
}

const listening = import('@tauri-apps/api/event')
  .then(({ listen }) => listen<{ scope: string; status: Status }>('machine-status', (e) => heard(e.payload.scope, e.payload.status)))
  .catch(() => undefined); // not running inside Tauri (plain `vite`)
import.meta.hot?.dispose(() => void listening.then((off) => off?.()));

/** Whether the server and this Mac can do it, for the UI; asks the server once. */
export async function checkMachine(p: Place): Promise<void> {
  const scope = scopeOf(p);
  if (useMachine.getState().unsupported[p.api] === undefined) {
    let why: string | null;
    let sure = true;
    try {
      here(p);
      why = (await hasPersonalMachines()) ? null : "This AgentArea server doesn't support it yet";
    } catch (e) {
      sure = false;
      why = `Couldn't ask the AgentArea server whether it supports this: ${errorText(e)}`;
    }
    if (sure) useMachine.setState((st) => ({ unsupported: { ...st.unsupported, [p.api]: why } }));
    else return patch(scope, { unavailable: why });
  }
  const { unavailable, joined, machine_id } = await invoke<Status>('machine_status', { scope });
  patch(scope, { unavailable, joined, machine_id });
}

async function start(p: Place, joinToken: string | null) {
  const scope = scopeOf(p);
  places.set(scope, p);
  await listening;
  // Events that come while it starts are newer than its answer.
  last.delete(scope);
  const status = await invoke<Status>('machine_start', { scope, api: p.api, joinToken });
  if (!last.has(scope)) heard(scope, status);
}

export async function turnOnMachine(p: Place): Promise<void> {
  const scope = scopeOf(p);
  await checkMachine(p);
  // Before a join token is made: an older server would make one that shares this Mac.
  const why = useMachine.getState().unsupported[p.api] ?? view(scope).unavailable;
  if (why) throw new Error(why);
  here(p);
  const token = view(scope).joined ? null : await createPersonalJoinToken(p.slug);
  setOn(scope, true);
  try {
    await start(p, token);
  } catch (e) {
    setOn(scope, false);
    throw e;
  }
}

export async function turnOffMachine(p: Place): Promise<void> {
  setOn(scopeOf(p), false);
  await invoke('machine_stop', { scope: scopeOf(p) });
  patch(scopeOf(p), { state: 'off', reason: null, machine: null });
}

/** Take this Mac out of the workspace; the key here goes only after AgentArea has dropped it. */
export async function removeMachine(p: Place): Promise<void> {
  const scope = scopeOf(p);
  await turnOffMachine(p);
  here(p);
  const id = view(scope).machine_id;
  if (id) await revokeMachine(p.slug, id);
  await invoke('machine_forget', { scope });
  patch(scope, { joined: false, machine_id: null });
}

/** Start the machines the user left on. They join nothing: one that lost its key waits for the user. */
export async function startMachines(all: Place[]): Promise<void> {
  const now = era;
  for (const p of all) {
    const scope = scopeOf(p);
    if (!isOn(scope)) continue;
    try {
      const { joined } = await invoke<Status>('machine_status', { scope });
      if (now !== era) return;
      setOn(scope, joined);
      if (joined) await start(p, null);
    } catch (e) {
      patch(scope, { state: 'failed', reason: errorText(e) });
    }
  }
}

/** Signed out, or on another server: nothing keeps working for the account left behind. */
export async function stopMachines(): Promise<void> {
  era++;
  last.clear();
  useMachine.setState({ views: {} });
  await invoke('machine_stop_all').catch(() => {});
}

async function connected(p: Place): Promise<MachineView> {
  const scope = scopeOf(p);
  const until = Date.now() + CONNECT_WAIT_MS;
  for (;;) {
    const v = view(scope);
    if (v.state === 'connected') return v;
    if (!v.on) throw new Error('Running on this Mac through AgentArea is turned off. Turn it on to continue this thread.');
    if (Date.now() > until) throw new Error(`This Mac isn't connected to AgentArea. ${v.reason ?? ''}`.trim());
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** One at a time, so two threads starting together don't make two clients. */
let finding: Promise<unknown> = Promise.resolve();

/** The agent this Mac's `cli` works for, ready to be given a task. */
export async function agentHere(p: Place, cli: MachineCli): Promise<CatalogItem> {
  const { machine, machine_id } = await connected(p);
  if (!machine?.clis.includes(cli)) throw new Error(`${cli === 'claude' ? 'Claude Code' : 'Codex'} wasn't found on this Mac when it was connected`);
  const next = finding.then(() => {
    here(p);
    return machineAgent(p.slug, machine_id!, machine, cli);
  });
  finding = next.catch(() => {});
  return next;
}

/** The key AgentArea is given for `path`; the path itself stays on this Mac. */
export const folderKey = (p: Place, path: string, key: string | null) =>
  invoke<string>('machine_folder', { scope: scopeOf(p), path, key });
