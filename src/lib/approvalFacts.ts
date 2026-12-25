/**
 * What an approval shows: the facts (which tool, with what), and apart from
 * them what the agent says it is for. Its words are someone's claim: nothing is
 * decided by them, and they never take the place of a fact.
 */
import type { Message, Runner } from '@/data';
import { RUNNER_LABEL } from '@/assets/icons';
import type { Approval } from './local';
import { hideSecrets } from './redact';
import { approvalName, approvalTitle, lookalikes, visible } from './toolCalls';

const LONGEST = 200;

/** The end of what was said, a sentence or two on one line: what comes right before the call is about it. */
export function agentWords(text: string | null | undefined): string | null {
  if (!text?.trim()) return null;
  const last = hideSecrets(text.slice(-4000)).text.trim().split(/\n\s*\n/).pop()!;
  const line = visible(last.replace(/\s+/g, ' ').trim());
  const sentences = line.match(/.+?(?:[.!?…]+["”»)\]*_`]*(?=\s|$)|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [line];
  const end = sentences.pop() ?? line;
  const two = sentences.length ? `${sentences.pop()} ${end}` : end;
  if (two.length <= LONGEST) return two;
  return end.length <= LONGEST ? end : `${[...end].slice(0, LONGEST - 1).join('').trimEnd()}…`;
}

export interface ApprovalFacts {
  title: string;
  /** the tool's own name, which has to be on screen where this is decided; null when the title is no paraphrase of one */
  raw: string | null;
  /** what the card has to say about that name */
  warning: string | null;
  /** its own words; shown as such (AgentSays) */
  says: string | null;
  /** an edit, as the chat has it */
  change: Message | null;
}

export function approvalFacts(a: Approval): ApprovalFacts {
  const name = a.tool ? approvalName(a.tool, a.server) : null;
  // Without the tool's name the title is its server's own wording.
  const named = name ? { ...name, title: `Use ${name.name}` } : a.server ? { title: `Use a tool of ${visible(a.server)}`, raw: null, warning: null } : approvalTitle(a.title);
  const like = lookalikes(a.server ?? '');
  const unnamed = a.kind === 'tool' && !named.raw ? `It wasn’t said what the tool is really called.${a.server ? ` Its server calls this “${visible(a.title)}”.${like ? ` Not the usual letters, though they look it: ${like}.` : ''}` : ''}` : null;
  const cut = a.change?.text !== undefined ? `Too long to show whole: this is only its beginning, ${a.change.text.length.toLocaleString('en-US')} of ${a.change.length?.toLocaleString('en-US')} characters.` : null;
  return {
    title: named.title,
    raw: named.raw,
    warning: cut ?? unnamed ?? named.warning,
    says: agentWords(a.says),
    change: a.change ? { id: a.id, role: 'tool', tool: a.change.tool, text: a.change.text ?? JSON.stringify(a.change.input) } : null,
  };
}

/** Who says it: "Claude", "Codex", or a cloud agent by its name. */
export const speaker = (runner: Runner | undefined, agent?: string | null) => (runner && runner !== 'cloud' ? RUNNER_LABEL[runner] : agent ? visible(agent) : 'The agent');

/** An argument in which a tool has the agent explain the call. */
const EXPLAINS = ['explanation', 'justification', 'rationale', 'purpose', 'reason'];
function explained(args: unknown): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  for (const key of EXPLAINS) {
    const v = Object.prototype.hasOwnProperty.call(args, key) ? (args as Record<string, unknown>)[key] : null;
    // One word is a value ("duplicate").
    if (typeof v === 'string' && /\s/.test(v.trim())) return v;
  }
  return null;
}

/**
 * What a cloud agent said for a call that waits: in its arguments, else what it
 * wrote with that very call, by the task's log. `args` alone for a call from
 * outside AgentArea, which has no log.
 */
export function cloudSays(args: unknown, events: any[] = [], escalationId?: string | null): string | null {
  const own = explained(args);
  if (own) return agentWords(own);
  const data = (e: any) => ({ ...(e?.data ?? {}), ...e });
  const at = escalationId ? events.map((e) => e?.event_type === 'approval.requested' && String(data(e).escalation_id) === escalationId).lastIndexOf(true) : -1;
  if (at < 0) return null;
  const call = data(events[at]).tool_call_id;
  let after = false;
  for (let i = at - 1; i >= 0; i--) {
    const type = events[i]?.event_type;
    // Another call was done in between: what was said before that isn't about this one, unless both came with it.
    if (type === 'tool.result') after = true;
    if (type === 'message.received') return null;
    if (type !== 'llm.call.completed') continue;
    const d = data(events[i]);
    const with_ = Array.isArray(d.tool_calls) && d.tool_calls.some((c: any) => c?.id === call);
    return with_ || !after ? agentWords(typeof d.said === 'string' && d.said.trim() ? d.said : typeof d.content === 'string' ? d.content : null) : null;
  }
  return null;
}
