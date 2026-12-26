/**
 * What became of an Allow or Deny for a local agent: it is only said to be so
 * once the agent's process has it.
 */
import { create } from 'zustand';
import { liveTurns, type Decision } from './local';

export interface Sent {
  /** tells this answer from one to another request with the same id */
  at: number;
  decision: Decision;
  /** `slow`: no answer for a while; `failed`: it didn't get there; `unknown`: it may have */
  state: 'sending' | 'slow' | 'done' | 'failed' | 'unknown';
  error?: string;
}
/** By `requestKey`. */
export const useDecisions = create<Record<string, Sent>>(() => ({}));

/** An agent may count its requests from 0 in each process: the id alone may be another thread's as well. */
export const requestKey = (sessionId: string, id: string) => `${sessionId}\n${id}`;

let count = 0;
export function begin(key: string, decision: Decision): number {
  useDecisions.setState({ [key]: { at: ++count, decision, state: 'sending' } });
  return count;
}
/** Whether what is asked under this key is still the request that answer was for. */
export const isFor = (key: string, at: number) => useDecisions.getState()[key]?.at === at;
export function note(key: string, at: number, state: Sent['state'], error?: string) {
  const sent = useDecisions.getState()[key];
  if (sent?.at === at) useDecisions.setState({ [key]: { ...sent, state, error } });
}
/** A new request came: what was answered to an older one of that id says nothing of it. Until then a row that keeps its place needs it. */
export function forget(key: string) {
  if (!(key in useDecisions.getState())) return;
  const { [key]: _, ...rest } = useDecisions.getState();
  useDecisions.setState(rest, true);
}

export const SAID: Record<Decision, string> = { allow: 'Allowed', allow_session: 'Allowed', allow_thread: 'Allowed in this thread', deny: 'Denied' };
/** For a row that shows no more than this. */
export const sentLabel = (s: Sent) => (s.state === 'done' ? SAID[s.decision] : { sending: 'Sending…', slow: 'Still sending…', failed: 'Couldn’t send', unknown: 'No answer yet' }[s.state]);
export const onItsWay = (s: Sent | undefined) => s?.state === 'sending' || s?.state === 'slow';
export const MAYBE = 'No answer yet: it may have arrived.';

/** Asks again about one of which it isn't known; what the agent no longer waits for is `gone`. */
export async function checkAgain(sessionId: string, id: string, gone: () => void) {
  const key = requestKey(sessionId, id);
  const before = useDecisions.getState()[key];
  if (before?.state !== 'unknown') return;
  note(key, before.at, 'sending');
  const asked = await stillAsked(sessionId, id);
  // Its answer may have come meanwhile.
  if (!isFor(key, before.at) || useDecisions.getState()[key].state !== 'sending') return;
  note(key, before.at, asked ? 'failed' : 'unknown', asked ? 'The agent still asks.' : before.error);
  if (asked === false) gone();
}

/** Whether the agent still waits for this one; null when that can't be found out. */
export async function stillAsked(sessionId: string, id: string): Promise<boolean | null> {
  try {
    return (await liveTurns(sessionId)).some((t) => t.session_id === sessionId && t.approvals.some((a) => a.id === id));
  } catch (e) {
    console.warn('asking what the agent waits for failed:', e);
    return null;
  }
}
