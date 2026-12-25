/**
 * What a notification says. Pure: src/lib/notify.ts watches the stores and
 * shows them.
 *
 * It can be read on a locked screen, by anyone. So never what a command or a
 * tool call holds, nor what looks like a secret; and what agents and outsiders
 * wrote is plain text on one line.
 */
import type { InboxSelection } from './inbox';
import { hideSecrets } from './redact';

export type NoticeKind = 'approval' | 'question' | 'limit' | 'stopped' | 'reply' | 'failed' | 'shared' | 'event';

export interface Notice {
  /** one per thing: a newer one takes the older one's place */
  id: string;
  kind: NoticeKind;
  /** the workspace, to keep them together; '' without one */
  of: string;
  /** who needs or did something: an agent, a teammate; for events their streams */
  who: string;
  /** the thread's or the task's title; '' for events */
  about: string;
  /** this many events in one */
  many?: number;
  /** the workspace's name, when there are several */
  where?: string | null;
  /** the question, the reply, the reason */
  text?: string | null;
  /** what a click opens; null: the inbox */
  opens: InboxSelection | null;
  /**
   * What an answer typed in the notification is for: the id of a task's
   * question, or how many messages a local thread had. Missing: no field.
   */
  answers?: string | number;
}

/** As the system gets it. */
export interface Shown {
  id: string;
  group: string;
  title: string;
  subtitle: string | null;
  body: string;
  reply: boolean;
}

/** Given back by the system with a click or an answer. */
export interface Target {
  account: string;
  opens: InboxSelection | null;
  answers?: string | number;
}

/** This many at once are one notification. */
export const BURST = 4;
const READ = 2000;
/** Secrets are looked for in more than is read: one may begin before it. */
const LOOK = 20_000;

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(' ');
  // Not in the middle of a surrogate pair either.
  return `${(space > max * 0.6 ? head.slice(0, space) : head.replace(/[\uD800-\uDBFF]$/, '')).trimEnd()}…`;
}

/**
 * Without code blocks: code is what a command or a file holds. Of the whole
 * text, before it is cut or split: a part of a block doesn't look like one. A
 * block that isn't closed goes on to the end.
 */
export function withoutCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const end: string | undefined = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/)?.[1];
      if (end && end[0] === fence[0] && end.length >= fence.length) fence = null;
      continue;
    }
    const start = line.match(/^(?:[\s>]|[-*+]\s|\d+[.)]\s)*(`{3,}(?!.*`)|~{3,})/)?.[1];
    if (start) {
      fence = start;
      out.push('');
    } else out.push(line);
  }
  // Within a line, or opened in the middle of one.
  return out.join('\n').replace(/<pre\b[\s\S]*?(<\/pre>|$)/gi, ' ').replace(/(`{3,}|~{3,})[\s\S]*?(\1|$)/g, ' ');
}

/** Text without Markdown, line breaks and what looks like a secret. */
export function plain(text: string, max = 160): string {
  // Secrets before the rest: they are told by their lines and quotes.
  const safe = hideSecrets(withoutCode(text).slice(0, LOOK)).text.slice(0, READ);
  const bare = safe
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ')
    .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?)/gm, '')
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[\s(])[*_](?=\S)([^*_\n]*\S)[*_](?=$|[\s).,:;!?])/gm, '$1$2')
    .replace(/`+/g, '')
    .replace(/\s*\|\s*/g, ' ')
    // Control characters, and the ones that turn the reading direction.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cut(bare, max);
}

/** The part of a reply that ends with its question; the first line otherwise. */
export function gist(text: string, question: boolean): string {
  const prose = withoutCode(text);
  if (question) {
    const parts = hideSecrets(prose.slice(-LOOK)).text.slice(-READ).trim().split(/\n\s*\n/);
    const asks = parts.reverse().find((p) => /[?？]/.test(p));
    if (asks) return plain(asks);
  }
  for (const p of hideSecrets(prose.slice(0, LOOK)).text.slice(0, READ).split(/\n\s*\n/)) {
    const line = plain(p);
    if (line) return line;
  }
  return '';
}

const TITLE: Record<NoticeKind, (who: string) => string> = {
  approval: (who) => `${who} needs your approval`,
  question: (who) => `${who} needs an answer`,
  limit: (who) => `${who} stopped at a limit`,
  stopped: (who) => `${who} couldn’t go on`,
  reply: (who) => `${who} finished`,
  failed: (who) => `${who} failed`,
  shared: (who) => `${who} shared a session`,
  // Ours alone: what an outsider wrote is only in the text.
  event: (who) => `Event in ${who}`,
};
const NO_TEXT: Record<NoticeKind, string> = {
  approval: 'Open it to see what it wants to do.',
  question: 'Open it to read the question.',
  limit: 'Open it to let it go on.',
  stopped: 'Open it to see why.',
  reply: 'Open it to read the reply.',
  failed: 'Open it to see what went wrong.',
  shared: 'Open it to read along.',
  event: 'Open it to read more.',
};

export function present(n: Notice): Shown {
  const about = plain(n.about, 80);
  return {
    id: n.id,
    group: n.of || 'agentarea',
    title: n.many ? `Events in ${plain(n.who, 60) || 'a stream'}` : TITLE[n.kind](plain(n.who, 60) || (n.kind === 'event' ? 'a stream' : 'An agent')),
    subtitle: [about, n.where && plain(n.where, 40)].filter(Boolean).join(' · ') || null,
    // An approval never says what would run.
    body: (n.many ? `${n.many} new: ` : '') + ((n.kind !== 'approval' && n.text && (n.kind === 'question' || n.kind === 'reply' ? gist(n.text, n.kind === 'question') : plain(n.text))) || NO_TEXT[n.kind]),
    reply: n.kind === 'question' && n.answers !== undefined,
  };
}

const WAITS: readonly NoticeKind[] = ['approval', 'question', 'limit'];
/** It holds an agent up. */
export const holdsUp = (kind: NoticeKind) => WAITS.includes(kind);

/** The newest of each thing; what waits for the user isn't replaced by what doesn't. */
export function newest(list: Notice[]): Notice[] {
  const by = new Map<string, Notice>();
  for (const n of list) {
    const old = by.get(n.id);
    if (old && holdsUp(old.kind) && !holdsUp(n.kind)) continue;
    // Of two that say the same, the one that can be answered.
    if (old?.kind === n.kind && old.answers !== undefined && n.answers === undefined) continue;
    by.delete(n.id);
    by.set(n.id, n);
  }
  return [...by.values()];
}

/** One for all of them. */
export function summary(list: Notice[]): Shown {
  const waiting = list.filter((n) => holdsUp(n.kind)).length;
  const rest = list.length - waiting;
  return {
    id: 'summary',
    group: 'agentarea',
    title: waiting ? `${waiting} ${waiting === 1 ? 'thing needs' : 'things need'} you${rest ? `, ${rest} more ${rest === 1 ? 'update' : 'updates'}` : ''}` : `${rest} updates`,
    subtitle: null,
    body: plain([...new Set(list.map((n) => present(n).title))].join(', ')),
    reply: false,
  };
}
