/** Why a message to a cloud agent wasn’t sent: one short line for the user, the technical text for a tooltip. */
import { day, exactTime } from '@/components/format';

export interface NotSent {
  text: string;
  detail?: string;
}

/** The server turned it down. `code` and the rest are from its answer (a problem document, or the stream's `error` event). */
export class Declined extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(what: string, status: number, body: Record<string, unknown> = {}) {
    const said = [body.code ?? body.error_type, body.detail ?? body.error].filter((x) => typeof x === 'string').join(': ');
    super(`${what} failed${status ? ` (${status})` : ''}${said && `: ${said}`}`);
    this.status = status;
    this.body = body;
  }
}

export async function declined(what: string, res: Response): Promise<Declined> {
  const body: unknown = await res.json().catch(() => null);
  const after = Number(res.headers.get('retry-after'));
  return new Declined(what, res.status, { ...(after > 0 && { resets_at: Date.now() / 1000 + after }), ...(body && typeof body === 'object' ? body : {}) });
}

const AGAIN = 'Couldn’t send. Try again';
const SIGN_IN = 'Sign in again to send this';
export const OFFLINE = 'Not sent: AgentArea can’t be reached.';

/** The status of an answer: the API helpers put it at the end of what they throw. */
const statusOf = (e: unknown) => (e instanceof Declined ? e.status : Number(/\((\d{3})\)$/.exec(e instanceof Error ? e.message : String(e))?.[1] ?? 0));

/** `resets_at`: seconds, or a date. */
function resetOf(body: Record<string, unknown>): number | null {
  const at = body.resets_at;
  const ms = typeof at === 'number' ? at * 1000 : typeof at === 'string' ? Date.parse(at) : NaN;
  return ms > Date.now() ? ms : null;
}

/** `starts`: a new task, not a message to one there is. */
export function whyNotSent(e: unknown, workspace: string, starts: boolean): NotSent {
  const detail = e instanceof Error ? e.message : String(e);
  const status = statusOf(e);
  const body = e instanceof Declined ? e.body : {};
  const kind = String(body.error_type ?? body.code ?? '');
  const say = (text: string) => ({ text, detail });
  if (status === 401) return say(SIGN_IN);
  // A spending cap is a 402 too, with money left: it ends with the month (UTC).
  if (/^(monthly_spend_cap_exceeded|budget_cap_exceeded)$/.test(kind)) {
    const now = new Date();
    return say(`${/^Agent /.test(String(body.detail ?? body.error)) ? 'This agent' : workspace} has reached its monthly limit until ${day(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))}`);
  }
  if ([body.error_type, body.code].includes('policy_validation_error')) return say('The policy doesn’t allow this limit any more. Look at it and send again');
  const reset = resetOf(body);
  if (/credit|balance|funds/.test(kind) || (status === 402 && !reset)) return say(`${workspace} has no balance left`);
  if (reset && (status === 402 || status === 429 || !status)) return say(`${workspace} has reached its limit until ${exactTime(reset)}`);
  if (/limit|quota/.test(kind)) return say(`${workspace} has reached its limit`);
  if (status === 403) return say(starts ? 'You can’t start tasks for this agent' : 'You can’t write to this agent');
  if (starts && (status === 404 || kind === 'agent_not_found')) return say('This agent is no longer there, or you can’t use it');
  // The request itself broke: the HTTP plugin rejects with a string.
  if (!status && typeof e === 'string') return say(OFFLINE);
  return say(AGAIN);
}

/** What went wrong before anything was sent, such as reading the events: our own sentences stay as they are. */
export function whyNotReady(e: unknown): NotSent {
  const detail = e instanceof Error ? e.message : String(e);
  const status = statusOf(e);
  if (status === 401) return { text: SIGN_IN, detail };
  if (!status && e instanceof Error && e.constructor === Error) return { text: detail };
  return { text: !status && typeof e === 'string' ? OFFLINE : AGAIN, detail };
}
