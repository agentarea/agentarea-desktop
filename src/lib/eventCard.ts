/**
 * An event laid out for a person: what kind of thing it is, its title, who it is
 * from, its text and where it leads. Everything here was written by outsiders:
 * it stays text, and a link is only one the browser may open.
 */
import type { StatusKind } from '@/components/ui/status-indicator';
import type { StreamEvent } from './api';
import { describe } from './events';
import { senderName } from './eventStream';

export type EventKind = 'feed' | 'message' | 'alert' | 'code' | 'mail' | 'platform' | 'other';

export interface Fact {
  label: string;
  value: string;
  /** when the value is one */
  link?: URL;
}

export interface EventCard {
  kind: EventKind;
  title: string;
  author: string | null;
  text: string | null;
  /** where it was said */
  chat: string | null;
  reply: { author: string | null; text: string } | null;
  state: { kind: StatusKind; label: string } | null;
  /** severity, labels */
  tags: string[];
  /** worth reading at once */
  facts: Fact[];
  /** the main one first */
  links: { label: string; url: URL }[];
  /** the site it belongs to, when there is one */
  site: string | null;
  /** what is left */
  details: Fact[];
}

type Json = Record<string, any>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
/** Of a list, those that are objects; nothing of what isn't a list. */
const objs = (v: unknown): Json[] => (Array.isArray(v) ? v.slice(0, 200).map(obj) : []);
const first = (text: string | null) => text?.split('\n').find((l) => /[\p{L}\p{N}]/u.test(l))?.trim() ?? null;

/** http and https only, as the browser reads it: the host of a lookalike comes out as punycode. Telegram's own scheme becomes its web address. */
export function safeLink(v: unknown): URL | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  const text = v.trim();
  const tg = /^tg:\/\/resolve\?/i.test(text) ? new URLSearchParams(text.slice(text.indexOf('?'))) : null;
  if (tg) {
    const name = tg.get('domain');
    const post = tg.get('post');
    return name && /^\w+$/.test(name) ? new URL(`https://t.me/${name}${post && /^\d+$/.test(post) ? `/${post}` : ''}`) : null;
  }
  if (!/^https?:\/\/\S+$/i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.hostname ? url : null;
  } catch {
    return null;
  }
}

export const hostName = (url: URL) => url.host.replace(/^www\./, '');

/** `published_at`, `companySize`: "Published at", "Company size". */
export function label(key: string): string {
  const words = key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_\-.:/]+/g, ' ').trim().toLowerCase();
  return words.replace(/\b(id|url|ip|api|utm)\b/g, (w) => w.toUpperCase()).replace(/^./, (c) => c.toUpperCase());
}

const MAIL = ['imap', 'email', 'gmail', 'postmark'];
/** Kinds an event has when nothing says what it is. */
const UNSAID: Record<string, string> = { item: 'Posts and new entries', webhook: 'Webhooks without a kind', event: 'Events without a kind' };
/** Kinds whose own name is for programs. */
const PLAIN: Record<string, string> = {
  callback_query: 'Button pressed',
  inline_query: 'Inline search',
  my_chat_member: 'Bot’s access changed',
  chat_member: 'Member changed',
  chat_join_request: 'Request to join',
};
/** What a link leads to, where its address tells. */
function linked(card: Pick<EventCard, 'links'>): string | null {
  const url = card.links[0]?.url;
  if (!url) return null;
  if (/\/(pull|pull-requests)\/\d+/.test(url.pathname)) return 'Pull request';
  if (/\/merge_requests\/\d+/.test(url.pathname)) return 'Merge request';
  return /\/issues?\/[\w-]*\d|\/browse\/[A-Z][A-Z\d]*-\d+/.test(url.pathname) ? 'Issue' : null;
}

/** What happened, in words: `pull_request.opened` is "Pull request opened". `stream`: the name of the one it is in, when known. */
export function kindName(e: Pick<StreamEvent, 'kind' | 'sourceType'>, stream?: string | null, card?: Pick<EventCard, 'kind' | 'links'>): string {
  const plain = PLAIN[e.kind];
  if (plain) return plain;
  if (MAIL.includes(e.sourceType ?? '') && /^(message_received|inbound)$/i.test(e.kind)) return 'Mail';
  if (e.sourceType === 'slack' && e.kind === 'command') return 'Slash command';
  if (e.sourceType === 'discord' && /^interaction\.\d+$/.test(e.kind)) return 'Interaction';
  if (!(e.kind in UNSAID)) return label(e.kind);
  if (e.sourceType === 'rss') return 'Post';
  const own = card && (card.kind === 'message' ? 'Message' : card.kind === 'mail' ? 'Mail' : linked(card));
  return own || (stream ? `New in ${stream}` : 'New entry');
}
/** A kind to filter by: of any source. */
export const kindOption = (kind: string) => (kind.endsWith('.*') ? `${kindName({ kind: kind.slice(0, -2), sourceType: null })}: all` : (UNSAID[kind] ?? kindName({ kind, sourceType: null })));

/** The words of HTML, its paragraphs apart. Parsed into a document that runs and loads nothing. */
export function plainText(v: string | null): string | null {
  if (v && v.length > 10 * MUCH) v = v.slice(0, 10 * MUCH);
  if (!v || !/<\/?[a-z][^>]*>|&[a-z#\d]+;/i.test(v)) return v;
  const { body } = new DOMParser().parseFromString(v, 'text/html');
  for (const e of body.querySelectorAll('script, style, template, noscript')) e.remove();
  // "Comments", linked: the link is offered anyway.
  const linked = [...body.querySelectorAll('a')].map((a) => a.textContent).join('');
  if (body.textContent?.trim() === linked.trim()) return null;
  for (const e of body.querySelectorAll('br')) e.replaceWith('\n');
  for (const e of body.querySelectorAll('li')) e.prepend('• ');
  for (const e of body.querySelectorAll('li, tr')) e.append('\n');
  for (const e of body.querySelectorAll('p, div, ul, ol, table, pre, blockquote, h1, h2, h3, h4, h5, h6')) e.append('\n\n');
  return (body.textContent ?? '').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() || null;
}

const STAMP = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d|[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} )/;
const TIME_KEY = /(^|_)(date|time|created|updated|timestamp|at)$|At$/;
export const fullTime = (at: number | string) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function valueOf(key: string, v: unknown): string | null {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number' && TIME_KEY.test(key) && v > 1e9 && v < 1e13) return fullTime(v < 1e11 ? v * 1000 : v);
  const s = str(v);
  return s && STAMP.test(s) && !Number.isNaN(Date.parse(s)) ? fullTime(s) : s;
}

const fact = (key: string, v: unknown, name = label(key)): Fact[] => {
  const value = valueOf(key, v);
  const link = safeLink(v) ?? undefined;
  return value ? [{ label: name, value, link }] : [];
};
const link = (name: string, v: unknown) => {
  const url = safeLink(v);
  return url ? [{ label: name, url }] : [];
};

const LONG = 300;
/** Plain values of the body that aren't on the card yet. */
function left(card: Omit<EventCard, 'details'>, from: Json[], skip: string[] = []): Fact[] {
  const said = new Set([card.title, card.author, card.text, card.chat, ...card.tags, ...card.facts.map((f) => f.value), ...card.links.map((l) => l.url.href)].filter(Boolean));
  const seen = new Set<string>();
  return from
    .flatMap((o) => Object.entries(o).flatMap(([k, v]) => (skip.includes(k) || typeof v === 'object' ? [] : fact(k, v))))
    .filter((f) => {
      const same = `${f.label}\n${f.value}`;
      const shown = seen.has(same) || said.has(f.value) || (f.link && said.has(f.link.href)) || f.value.length > LONG;
      seen.add(same);
      return !shown;
    });
}

const BLANK: Omit<EventCard, 'kind' | 'title' | 'details'> = { author: null, text: null, chat: null, reply: null, state: null, tags: [], facts: [], links: [], site: null };
type Draft = Omit<EventCard, 'details'>;

const person = (p: unknown): string | null => {
  const { first_name, last_name, title, username, global_name, real_name, name } = obj(p);
  return str([str(first_name), str(last_name)].filter(Boolean).join(' ')) ?? str(title) ?? str(global_name) ?? str(real_name) ?? str(name) ?? str(username);
};

function telegram(e: StreamEvent, m: Json): Draft {
  const text = str(m.text) ?? str(m.caption) ?? e.summary;
  const chat = obj(m.chat);
  const id = str(m.message_id);
  const username = str(chat.username);
  const inside = /^-100(\d+)$/.exec(str(chat.id) ?? '')?.[1];
  const at = id && (username && /^\w+$/.test(username) ? `https://t.me/${username}/${id}` : inside && `https://t.me/c/${inside}/${id}`);
  // Addresses hidden behind words.
  const hidden = [...objs(m.entities), ...objs(m.caption_entities)].flatMap((x) => link('Link', x.url));
  const author = person(m.from) ?? person(m.sender_chat) ?? senderName(e.sender);
  const answered = obj(m.reply_to_message);
  const quote = str(answered.text) ?? str(answered.caption);
  const place = str(chat.title);
  return {
    ...BLANK, kind: 'message', title: first(text) ?? 'Message without text', author, text,
    chat: place !== author ? place : null,
    reply: quote ? { author: person(answered.from), text: quote } : null,
    links: [...link('Open in Telegram', at), ...hidden],
  };
}

const PR_STATE = new Map<string, EventCard['state']>(Object.entries({
  open: { kind: 'active', label: 'Open' },
  draft: { kind: 'draft', label: 'Draft' },
  merged: { kind: 'done', label: 'Merged' },
  closed: { kind: 'cancelled', label: 'Closed' },
  success: { kind: 'done', label: 'Passed' },
  failure: { kind: 'failed', label: 'Failed' },
} as const));

/** GitHub, and GitLab by its own names. */
function code(e: StreamEvent, b: Json): Draft {
  const lab = obj(b.object_attributes);
  const about = obj(b.pull_request ?? b.issue ?? b.release ?? b.discussion ?? b.workflow_run ?? b.check_run ?? (b.object_attributes && lab));
  const repo = str(obj(b.repository).full_name) ?? str(obj(b.project).path_with_namespace);
  const number = str(about.number ?? about.iid);
  const state = about.merged ? 'merged' : about.draft ? 'draft' : (str(about.conclusion) ?? str(about.state))?.toLowerCase().replace('opened', 'open');
  const commits = objs(b.commits).flatMap((c) => first(str(c.message)) ?? []);
  const branch = str(obj(about.head).ref) ?? str(about.source_branch) ?? str(b.ref)?.replace(/^refs\/(heads|tags)\//, '');
  const into = str(obj(about.base).ref) ?? str(about.target_branch);
  const comment = str(obj(b.comment).body) ?? str(obj(b.review).body);
  const changed = str(about.additions) && str(about.deletions) ? `+${about.additions} −${about.deletions}` : null;
  const url = obj(b.comment).html_url ?? obj(b.review).html_url ?? about.html_url ?? about.url ?? b.compare;
  const on = safeLink(url)?.hostname === 'github.com' ? 'Open on GitHub' : 'Open';
  return {
    ...BLANK,
    kind: 'code',
    title: str(about.title) ?? str(about.display_title) ?? str(about.name) ?? e.summary ?? (commits.length ? commits[0] : kindName(e)),
    author: person(b.sender) ?? str(obj(b.sender).login) ?? person(b.user) ?? senderName(e.sender),
    text: comment ?? str(about.body) ?? str(about.description) ?? (commits.length > 1 ? commits.join('\n') : null),
    state: PR_STATE.get(state ?? '') ?? null,
    tags: objs(about.labels).flatMap((l) => str(l.name) ?? str(l.title) ?? []),
    facts: [
      ...(repo ? [{ label: 'Repository', value: number ? `${repo} #${number}` : repo }] : []),
      ...(branch ? [{ label: 'Branch', value: into ? `${branch} → ${into}` : branch }] : []),
      ...(changed ? [{ label: 'Changes', value: changed }] : []),
    ],
    links: link(on, url),
  };
}

/** What an alert is now, also where only its kind is known. */
export function alertState(e: Pick<StreamEvent, 'kind'>, status?: unknown): EventCard['state'] {
  const now = str(status) ?? /^alert\.(\w+)$/.exec(e.kind)?.[1];
  return now === 'resolved' ? { kind: 'done', label: 'Resolved' } : now ? { kind: now === 'firing' ? 'attention' : 'queued', label: label(now) } : null;
}

function alert(e: StreamEvent, b: Json): Draft {
  const own = describe(e, b);
  const { alertname: _, severity: __, ...labels } = obj(b.commonLabels);
  const one = objs(b.alerts)[0] ?? {};
  const notes = { ...obj(one.annotations), ...obj(b.commonAnnotations) };
  const each = objs(b.alerts).map((a) => str(obj(a.annotations).description) ?? str(obj(a.annotations).summary));
  return {
    ...BLANK,
    kind: 'alert',
    // Until its body is read, all that is known is what happened.
    title: own.title === e.kind ? kindName(e) : own.title,
    text: [...new Set([own.detail === e.kind ? null : own.detail, str(notes.description), ...each].filter(Boolean))].join('\n\n') || null,
    state: alertState(e, b.status),
    tags: [own.severity, ...Object.entries(labels).map(([k, v]) => `${k}: ${str(v) ?? ''}`)].filter((x) => x !== null),
    facts: [...fact('startsAt', one.startsAt, 'Since')],
    links: [...link('Open runbook', notes.runbook_url), ...link('Open the source', one.generatorURL), ...link('Open dashboard', one.dashboardURL), ...link('Open Alertmanager', b.externalURL)],
  };
}

function mail(e: StreamEvent, b: Json): Draft {
  return {
    ...BLANK,
    kind: 'mail',
    title: str(b.subject) ?? str(b.Subject) ?? e.summary ?? 'No subject',
    author: str(b.from) ?? str(b.From) ?? senderName(e.sender),
    text: str(b.text) ?? str(b.TextBody) ?? plainText(str(b.html) ?? str(b.HtmlBody)),
    facts: [...fact('to', b.to ?? b.To), ...fact('cc', b.cc ?? b.Cc)],
  };
}

function feed(e: StreamEvent, b: Json): Draft {
  const url = safeLink(b.link) ?? safeLink(b.url);
  const own = safeLink(b.id);
  const at = url ?? own;
  // The feed's own page about it (its comments), where the link leads elsewhere.
  const talk = own && url && own.hostname !== url.hostname ? own : null;
  const text = plainText(str(b.content)) ?? plainText(str(b.summary)) ?? plainText(str(b.description)) ?? str(b.text);
  return {
    ...BLANK,
    kind: 'feed',
    title: str(b.title) ?? e.summary ?? first(text) ?? 'Without a title',
    author: str(b.author) ?? senderName(e.sender),
    text,
    links: [...(at ? [{ label: at.hostname === 't.me' ? 'Open in Telegram' : 'Open article', url: at }] : []), ...(talk ? [{ label: 'Open discussion', url: talk }] : [])],
    facts: fact('published', str(b.published) ?? str(b.date)),
    // Never by the item's id: whoever sends it may write any there.
    site: url?.hostname ?? null,
  };
}

const TEXTS = ['text', 'body', 'content', 'description', 'message'];
function other(e: StreamEvent, b: Json, body: unknown): Draft {
  const key = TEXTS.find((k) => typeof b[k] === 'string' && b[k].trim());
  const text = key ? str(b[key]) : typeof body === 'string' ? str(body) : null;
  const title = str(b.subject) ?? str(b.title) ?? e.summary;
  const card = { ...BLANK, title: title ?? kindName(e), author: senderName(e.sender) ?? person(b.user) ?? person(b.author) ?? str(b.from), text, kind: e.sourceType === 'platform' ? ('platform' as const) : ('other' as const) };
  return { ...card, facts: left(card, [b], ['type']).slice(0, 8) };
}

/** A name without what doesn't show or turns the text around: it can't pass for another. */
const named = (name: string | null) => name?.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').trim() || null;

/** `body`: null until it is read; then the feed's own line is all there is. One that can't be read as anything is shown plainly, with the raw event under it. */
export function readCard(e: StreamEvent, body: unknown): EventCard {
  const card = readSafely(e, body);
  return { ...card, author: named(card.author), chat: named(card.chat), reply: card.reply && { ...card.reply, author: named(card.reply.author) } };
}
function readSafely(e: StreamEvent, body: unknown): EventCard {
  try {
    return readAny(e, body);
  } catch (x) {
    console.warn('reading an event failed:', x);
    return { ...BLANK, kind: 'other', title: e.summary ?? kindName(e), author: senderName(e.sender), text: typeof body === 'string' ? body.slice(0, MUCH) : null, details: [] };
  }
}

/** More than anyone reads on a card; the raw event has it all. */
const MUCH = 50_000;

function readAny(e: StreamEvent, body: unknown): EventCard {
  const b = obj(body);
  const m = [b.message, b.edited_message, b.channel_post, b.edited_channel_post, obj(b.callback_query).message].map(obj).find((x) => x.chat || x.text || x.caption);
  // A tool's answer keeps what it found in `item`.
  const item = e.kind === 'item' && b.item ? obj(b.item) : b;
  let card: Draft;
  let from = [b];
  if (m || (e.sourceType === 'telegram' && !body)) {
    card = telegram(e, m ?? {});
    from = m ? [m] : [];
  } else if (e.sourceType === 'slack' && obj(b.event).text) {
    card = { ...BLANK, kind: 'message', title: first(str(b.event.text)) ?? 'Message', author: str(b.event.username), text: str(b.event.text), chat: str(b.event.channel_name) };
    from = [b.event];
  } else if (e.sourceType === 'discord' && str(b.content)) {
    card = { ...BLANK, kind: 'message', title: first(str(b.content)) ?? 'Message', author: person(b.author), text: str(b.content) };
  } else if (b.commonLabels || b.commonAnnotations || (e.kind.startsWith('alert.') && (!e.summary || (!body && e.title !== undefined)))) card = alert(e, b);
  else if ((b.repository && typeof b.repository === 'object') || b.object_attributes || (e.sourceType === 'github' && !body)) card = code(e, b);
  else if (MAIL.includes(e.sourceType ?? '')) card = mail(e, b);
  else if (e.kind === 'item' || e.sourceType === 'rss') {
    card = feed(e, item);
    from = [item];
  } else card = other(e, b, body);
  // Until its body is read, what the server read off it.
  if (!body && e.title !== undefined) {
    const title = plainText(e.title);
    const text = plainText(e.text ?? null);
    card.title = title ?? card.title;
    card.text = card.kind === 'message' && title ? (text && !text.startsWith(title) ? `${title}\n${text}` : (text ?? title)) : text;
    card.author = e.senderName ?? card.author;
  }
  card.title = card.title.slice(0, 1000);
  if (card.text && card.text.length > MUCH) card.text = `${card.text.slice(0, MUCH)}…`;
  card.tags = [...new Set(card.tags)].slice(0, 40);
  // Said once: a text that is only the title says nothing more.
  if (card.kind !== 'message' && card.text) {
    if (card.text === card.title) card.text = null;
    else if (card.text.startsWith(`${card.title}\n`)) card.text = card.text.slice(card.title.length).trim();
  }
  return { ...card, details: left(card, from, [...TEXTS, 'summary', 'html', 'title', 'subject', 'action']).slice(0, 24) };
}

/** Sent by someone; anything else was made by its author. */
export const isSent = (c: Pick<EventCard, 'kind'>) => c.kind === 'message' || c.kind === 'mail';

/** Whose it is, for its row. `Olga Petrova <olga@…>`: the name is enough there. Null where the title begins with it. */
export function shortName(c: EventCard): string | null {
  const name = (c.author ?? c.chat)?.slice(0, 200).replace(/(\S)\s*<[^<>]*>$/, '$1').replace(/\s+/g, ' ').trim();
  return name && !c.title.toLowerCase().startsWith(name.toLowerCase()) ? name : null;
}

const whose = new WeakMap<StreamEvent, { body: unknown; name: string | null }>();
/** Whose it is, in full: to search by. */
export function nameOf(e: StreamEvent, body: unknown): string | null {
  let kept = whose.get(e);
  if (!kept || kept.body !== body) {
    const card = readCard(e, body);
    whose.set(e, (kept = { body, name: card.author ?? card.chat }));
  }
  return kept.name;
}

/** What a row says after its title, on one line. */
export function moreText(c: EventCard): string {
  const flat = (c.text ?? '').replace(/\s+/g, ' ').trim();
  const title = c.title.replace(/\s+/g, ' ').trim();
  const rest = flat.startsWith(title) ? flat.slice(title.length).trim() : flat;
  return (rest || (c.kind === 'code' && c.facts[0]?.value) || (c.kind === 'other' && c.facts.filter((f) => !/\bID$/.test(f.label) && !/^(Yes|No)$/.test(f.value)).map((f) => `${f.label}: ${f.value}`).join(' · ')) || '').slice(0, 300);
}
