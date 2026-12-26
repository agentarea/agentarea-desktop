/**
 * Delegating a thread to a cloud AgentArea agent.
 *
 * The first message creates a task (`POST /v1/agents/{id}/tasks/`, answered with
 * an SSE stream). After a reply the task stays alive for ~30 min waiting for a
 * follow-up, which goes in as a `queue_message` command to the same task; its
 * events arrive on `/events/stream`. Once the task has stopped waiting (409), a
 * new task is started — like the web chat, it carries no history of the old one.
 */
import { apiRequest, listAgentTasks, listTaskEvents, openQuestion, type Question } from './api';
import type { Lost, Message } from '../data';
import { Declined, declined, whyNotSent } from './notSent';
import { hideSecrets } from './redact';
import { limitPolicy } from './spendLimit';

type Out = Omit<Message, 'id'>;

/** Events after which the agent is waiting for the user (or done). */
const TURN_END = new Set([
  'task.completed',
  'task.awaiting_follow_up',
  'task.failed',
  'task.cancelled',
  'task_failed',
  'error',
  'input.request',
  'task.awaiting_continuation',
]);

/** The agent finished its turn and takes a new message; the other endings need the user first. */
export const READY_FOR_NEXT = new Set(['task.completed', 'task.awaiting_follow_up']);

/** The events stream replays history first; skip events already shown. */
const seen = new Map<string, Set<string>>();

/** Not sent, on purpose: the text stays with the user, who has to look again. */
export class Refused extends Error {
  /** the question that is open instead; undefined when it isn't about one */
  open?: string | null;
  /** the technical text behind the message */
  detail?: string;
  constructor(message: string, open?: string | null, detail?: string) {
    super(message);
    this.open = open;
    this.detail = detail;
  }
}

interface Turn {
  /** the thread's workspace path: the user may switch to another one meanwhile */
  place: string;
  agentId: string;
  taskId: string | null;
  prompt: string;
  /** goes with a new task, to find it by when the answer is lost */
  ref: string;
  /** what a new task may cost at most, when that is less than the policy says */
  limit?: number | null;
  /** the question the user saw and answers; null: none was on screen */
  answers: string | null;
  /** whether the account it began with is still the one in use */
  still: () => boolean;
  /** right before the message leaves: to this task, or to start one */
  onLeaving: (taskId: string | null) => void;
  onTaskId: (taskId: string) => void;
  /** the task took the message as the answer it waited for */
  onAnswered?: () => void;
  /** the server has it */
  onTaken?: () => void;
  onMessages: (msgs: Out[]) => void;
}

/**
 * Runs one turn; resolves with the event that ended it, null when the stream
 * just closed. Refused, in plain words, when the server didn't take the message;
 * Unanswered when it isn't known whether it did.
 */
export async function runCloud({ workspace, ...args }: Turn & { /** its name, for the user */ workspace: string }): Promise<string | null> {
  const sent = { taken: false, starts: !args.taskId, left: false };
  try {
    return await turn(args, sent);
  } catch (e) {
    if (e instanceof Refused || sent.taken) throw e;
    if (sent.left && !(e instanceof Declined && !noAnswer(e.status))) throw new Unanswered(e instanceof Error ? e.message : String(e));
    if (!args.still()) throw new Refused('The account changed before this was sent.');
    const { text, detail } = whyNotSent(e, workspace, sent.starts);
    throw new Refused(text, undefined, detail);
  }
}

/**
 * Only a 4xx says that the message wasn't taken. A 5xx may come from what stands
 * before the server, or from the server after it has stored the task.
 */
const noAnswer = (status: number) => status === 408 || status >= 500;

/** The message left and nothing came back: it may have arrived. */
export class Unanswered extends Error {}

export type Found = { taskId: string } | 'absent' | 'unclear' | 'gone';

const PAGE = 100;
const PAGES = 20;
/** How far this computer's clock and the server's may be apart. */
const CLOCKS_MS = 10 * 60_000;

/** What became of a message nobody answered for. Throws when the server can't be asked. */
export async function findLost(place: string, agentId: string, prompt: string, lost: Lost): Promise<Found> {
  if (!lost.taskId) return findStarted(place, agentId, lost);
  const found = { taskId: lost.taskId };
  try {
    if (lost.answers) return (await openQuestion(agentId, lost.taskId, place))?.id === lost.answers ? 'absent' : found;
    const there = findMessage(await listTaskEvents(agentId, lost.taskId, place), prompt, lost.at);
    return there === 'arrived' ? found : there;
  } catch (e) {
    if (e instanceof Error && /\(404\)$/.test(e.message)) return 'gone';
    throw e;
  }
}

/** Every task since the message left is looked at: only then it is known that none is its. */
async function findStarted(place: string, agentId: string, lost: Lost): Promise<Found> {
  for (let page = 0; page < PAGES; page++) {
    const tasks = await listAgentTasks(place, agentId, page * PAGE, PAGE);
    const mine = tasks.find((t) => t.parameters?.interaction?.ref === lost.message);
    if (mine) return { taskId: String(mine.id) };
    if (tasks.length < PAGE || tasks.some((t) => Date.parse(t.created_at ?? '') < lost.at - CLOCKS_MS)) return 'absent';
  }
  return 'unclear';
}

/** A log has a message's text only once the agent has read it; until then, its length. */
function findMessage(log: any[], prompt: string, at: number): 'arrived' | 'absent' | 'unclear' {
  const events = log.map((e) => ({ ...(e.data ?? {}), ...e }));
  const size = (text: unknown) => [...String(text ?? '')].length;
  const length = size(prompt);
  const removed = new Set(events.filter((d) => d.event_type === 'message.removed').map((d) => d.message_id));
  const queued = events.filter((d) => d.event_type === 'message.queued' && d.content_length === length && !removed.has(d.message_id));
  const received = events.filter((d) => d.event_type === 'message.received' && size(d.content) === length);
  const time = (d: any) => Date.parse(d.timestamp ?? d.created_at);
  const since = (d: any) => time(d) >= at - 2_000;
  // One of the same length may have waited there already: the next one read is that one.
  const waited = Math.max(0, queued.filter((d) => !since(d)).length - received.filter((d) => !since(d)).length);
  const same = received.filter((d) => d.content === prompt);
  if (same.filter(since).length > waited) return 'arrived';
  const near = same.some((d) => time(d) >= at - CLOCKS_MS);
  const unread = queued.length > received.length;
  const apart = events.some((d) => d.event_type === 'message.received' && d.content_stored_separately && since(d));
  return near || unread || apart ? 'unclear' : 'absent';
}

async function turn(args: Turn, sent: { taken: boolean; starts: boolean; left: boolean }): Promise<string | null> {
  const base = `${args.place}/agents/${args.agentId}/tasks`;
  const check = () => {
    if (!args.still()) throw new Refused('The account changed before this was sent.');
  };

  if (args.taskId) {
    const since = Date.now() - 2000;
    // A question waits for its answer, not for a new message.
    const asked = await openQuestion(args.agentId, args.taskId, args.place);
    check();
    if ((asked?.id ?? null) !== args.answers)
      throw new Refused(
        !asked
          ? 'Not sent: that question no longer waits for an answer. Send it again to write to the agent anyway.'
          : args.answers
            ? 'Not sent: the agent asks something else now. Read it, then answer.'
            : 'Not sent: the agent asks a question now. Read it, then answer.',
        asked?.id ?? null,
      );
    args.onLeaving(args.taskId);
    const res = asked
      ? await sendAnswer({ place: args.place, agentId: args.agentId, taskId: args.taskId }, asked, args.prompt, sent)
      : await apiRequest(`${base}/${args.taskId}/command`, {
          method: 'POST',
          body: JSON.stringify({ command: 'queue_message', message: args.prompt }),
        }, sent);
    if (res.ok) {
      sent.taken = true;
      if (asked) args.onAnswered?.();
      args.onTaken?.();
      const stream = await apiRequest(`${base}/${args.taskId}/events/stream`);
      if (!stream.ok) throw new Error(`event stream failed (${stream.status})`);
      return consume(stream, args.taskId, since, args);
    }
    if (res.status !== 409) throw await declined('follow-up', res);
    sent.left = false;
    // 409: the task is no longer waiting — fall through to a fresh task.
    check();
  }

  sent.starts = true;
  args.onLeaving(null);
  const res = await apiRequest(`${base}/`, {
    method: 'POST',
    body: JSON.stringify({
      description: args.prompt,
      // Beside `interaction` the agent would be told it.
      parameters: { task_type: 'chat', interaction: { channel: 'desktop', ref: args.ref } },
      ...(args.limit && { task_policy: limitPolicy(args.limit) }),
    }),
  }, sent);
  if (!res.ok) throw await declined('create task', res);
  return consume(res, null, 0, {
    ...args,
    onTaken: () => {
      sent.taken = true;
      args.onTaken?.();
    },
  });
}

export type Asked = NonNullable<Awaited<ReturnType<typeof openQuestion>>>;

/** Only the web app has the fields for it. */
export const isForm = (asked: Asked) => asked.questions.length !== 1 || asked.questions[0].type === 'secret';

/** Answer what a task waits on, in the user's own words. */
export async function sendAnswer(task: { place: string; agentId: string; taskId: string }, asked: Asked, text: string, way?: { left: boolean }): Promise<Response> {
  if (isForm(asked)) throw new Refused('This question is a form. Open the task in AgentArea to fill it in.');
  const [q] = asked.questions;
  const res = await apiRequest(`${task.place}/agents/${task.agentId}/tasks/${task.taskId}/input`, {
    method: 'POST',
    body: JSON.stringify({ input_request_id: asked.id, answers: { [q.id]: answerTo(q, text, asked.ownWords) } }),
  }, way);
  if (!res.ok) throw await declined('answer', res);
  return res;
}

/**
 * The user's words as the answer the question takes. The task drops an answer
 * of the wrong kind without a word, so what doesn't fit is refused here.
 */
function answerTo(q: Question, text: string, ownWords: boolean): string | number | boolean | string[] {
  const t = text.trim();
  if (q.type === 'boolean') {
    if (/^(yes|y|true|да|ага)[.!]*$/i.test(t)) return true;
    if (/^(no|n|false|нет|не)[.!]*$/i.test(t)) return false;
    throw new Refused('The agent takes only yes or no here.');
  }
  if (q.type === 'number') {
    const n = Number(t.replace(',', '.'));
    if (!t || !Number.isFinite(n)) throw new Refused('The agent takes only a number here.');
    return n;
  }
  const options = q.options ?? [];
  // The option's text goes before its place in the list: options may be numbers.
  const pick = (x: string) =>
    options.find((o) => o === x) ??
    options.find((o) => o.toLowerCase() === x.toLowerCase()) ??
    (/^\d+$/.test(x) ? options[Number(x) - 1] : undefined);
  const own = (x: string) => {
    const found = pick(x);
    if (found !== undefined) return found;
    if (options.length && !ownWords) throw new Refused(`Pick from the list: ${options.map((o, i) => `${i + 1}. ${o}`).join(', ')}`);
    return x;
  };
  if (q.type !== 'multiselect') return own(t);
  const whole = pick(t);
  return whole !== undefined ? [whole] : [...new Set(t.split(t.includes('\n') ? '\n' : /[,;]/).map((x) => x.trim()).filter(Boolean).map(own))];
}

/** What the agent asks, with the options to choose from. */
function questionText(d: any): string {
  const list: any[] = Array.isArray(d.questions) ? d.questions : [];
  if (list.length > 1) return [d.question, ...list.map((q) => `- ${q.question}`)].filter(Boolean).join('\n');
  const options = (list[0]?.options ?? []).map((o: string, i: number) => `${i + 1}. ${o}`);
  const asks = d.question ?? list[0]?.question ?? 'The agent needs more input.';
  return [list[0]?.type === 'boolean' ? `${asks} (yes or no)` : asks, ...(options.length ? ['', ...options] : [])].join('\n');
}

async function consume(
  res: Response,
  taskId: string | null,
  since: number,
  args: Pick<Turn, 'onTaskId' | 'onTaken' | 'onMessages'>,
): Promise<string | null> {
  // A new task that is refused is answered with 200 and an `error` event in place of the task.
  let waits = !taskId;
  if (!res.body) throw new Error('empty event stream');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let sawText = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (waits) throw new Error('the stream ended before the task was there');
        return null;
      }
      buf += value;
      let cut: number;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const { type, data } = parseFrame(frame);
        if (!type) continue;
        if (waits && type !== 'connected') {
          if (type === 'error') throw new Declined('create task', 0, data);
          waits = false;
          args.onTaken?.();
        }
        if (type === 'task_created' && data.task_id) {
          taskId = String(data.task_id);
          args.onTaskId(taskId);
          continue;
        }
        if (taskId && data.event_id) {
          const ids = seen.get(taskId) ?? new Set<string>();
          seen.set(taskId, ids);
          if (ids.has(data.event_id)) continue;
          ids.add(data.event_id);
        }
        if (since && data.timestamp && Date.parse(data.timestamp) < since) continue;
        const d = { ...(data.data ?? {}), ...data };
        const msgs = toMessages(type, d, sawText);
        if (msgs.some((m) => m.role === 'assistant')) sawText = true;
        if (msgs.length) args.onMessages(msgs);
        if (TURN_END.has(type)) return type;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function parseFrame(frame: string): { type: string | null; data: any } {
  let type: string | null = null;
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  try {
    const parsed = data.length ? JSON.parse(data.join('\n')) : {};
    return { type: type ?? parsed.event_type ?? null, data: parsed };
  } catch {
    return { type: null, data: {} };
  }
}

const eventId = (d: any): string | undefined => (d.event_id ? String(d.event_id) : undefined);

/** What an event says in the thread. */
function toMessages(type: string, d: any, sawText: boolean): Out[] {
  return outOf(type, d, sawText).map((m) => ({ ...m, eventId: eventId(d) }));
}

function outOf(type: string, d: any, sawText: boolean): Out[] {
  switch (type) {
    case 'llm.call.completed':
      return d.content?.trim() ? [{ role: 'assistant', text: d.content }] : [];
    case 'tool.call':
      return [
        {
          role: 'tool',
          tool: String(d.tool_name ?? 'tool'),
          text: typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {}),
        },
      ];
    case 'task.completed':
      // The answer usually already came as llm.call.completed.
      return !sawText && d.result ? [{ role: 'assistant', text: String(d.result) }] : [];
    case 'input.request':
      return [{ role: 'assistant', text: questionText(d), request: true, requestId: d.input_request_id ? String(d.input_request_id) : undefined }];
    case 'approval.requested':
      return [
        { role: 'note', text: `Waiting for your approval to run ${d.tool_name ?? 'a tool'}. Decide in the Inbox.` },
      ];
    case 'task.failed':
    case 'task_failed':
    case 'error':
      return [{ role: 'error', text: String(d.blocked_reason ?? d.error ?? 'Task failed') }];
    case 'task.awaiting_continuation':
      return [{ role: 'note', text: d.failure_reason === 'budget_exceeded' ? 'Stopped at its spending limit.' : 'Stopped at its limit. Raise it in AgentArea to go on.' }];
    case 'task.cancelled':
      return [{ role: 'error', text: 'Task cancelled' }];
    default:
      return [];
  }
}

/** A task's log as thread messages: what was asked, what the agent said and ran. */
export function historyMessages(events: any[]): Out[] {
  const out: Out[] = [];
  for (const e of events) {
    const d = { ...(e.data ?? {}), ...e };
    const type = String(e.event_type ?? '');
    if (type === 'message.received') {
      if (d.content) out.push({ role: 'user', text: String(d.content), eventId: eventId(d) });
      continue;
    }
    if (type === 'tool.call') {
      out.push({
        role: 'tool',
        tool: String(d.tool_name ?? 'tool'),
        callId: d.tool_call_id ? String(d.tool_call_id) : undefined,
        eventId: eventId(d),
        text: typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {}),
      });
      continue;
    }
    if (type === 'tool.result') {
      const call = [...out].reverse().find((m) => m.role === 'tool' && m.callId && m.callId === d.tool_call_id);
      if (!call) continue;
      const failed = d.success === false;
      const said = d.result ?? (failed ? hideSecrets(typeof d.error === 'string' ? d.error : JSON.stringify(d.error ?? '')).text : '');
      call.result = typeof said === 'string' ? said : JSON.stringify(said);
      call.failed = failed;
      if (d.cost_unknown) call.unpriced = true;
      if (d.server_name || d.server_instance_id)
        call.server = { ...(d.server_instance_id && { id: String(d.server_instance_id) }), ...(d.server_name && { name: String(d.server_name) }) };
      continue;
    }
    // A turn's answer usually came as llm.call.completed already.
    const lastUser = out.map((m) => m.role).lastIndexOf('user');
    const answered = out.slice(lastUser + 1).some((m) => m.role === 'assistant');
    // An approval asked for earlier has been decided since.
    if (type === 'approval.requested' && e !== events[events.length - 1]) continue;
    out.push(...toMessages(type, d, answered));
  }
  return out;
}

/**
 * The thread with what its task's log has and it lacks, each in its place.
 * What the thread already shows stays, also what the log doesn't hold (the
 * user's answers, errors on this side). Null when nothing is missing.
 */
export function caughtUp(messages: Message[], log: Out[], newId: () => string): Message[] | null {
  const out = [...messages];
  const used = new Set<Message>();
  // A trigger's task logs no message: what it was given to do still comes first.
  let at = messages[0]?.role === 'user' && log[0]?.role !== 'user' ? 1 : 0;
  let changed = false;
  for (const m of log) {
    const same = (x: Message) =>
      x.eventId && m.eventId ? x.eventId === m.eventId : x.role === m.role && x.tool === m.tool && x.text.trim() === m.text.trim();
    const i = out.findIndex((x) => !used.has(x) && same(x));
    if (i < 0) {
      const added = { ...m, id: newId() };
      used.add(added);
      out.splice(at++, 0, added);
      changed = true;
      continue;
    }
    const x = out[i];
    // The server has it after all.
    const full = { ...x, unsent: undefined, eventId: m.eventId ?? x.eventId, callId: x.callId ?? m.callId, result: (x.result === '""' ? undefined : x.result) ?? m.result, failed: x.failed ?? m.failed, server: x.server ?? m.server, request: x.request ?? m.request, requestId: x.requestId ?? m.requestId, ...((x.unpriced || m.unpriced) && { unpriced: true }) };
    if (x.unsent || full.eventId !== x.eventId || full.callId !== x.callId || full.result !== x.result || full.failed !== x.failed || full.server !== x.server || full.request !== x.request || full.requestId !== x.requestId || full.unpriced !== x.unpriced) {
      out[i] = full;
      changed = true;
    }
    used.add(out[i]);
    at = Math.max(at, i + 1);
  }
  return changed ? out : null;
}
