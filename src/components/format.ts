/** Last path segment for display; falls back to the whole string for a bare name. */
export function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A task's text as a one-line title: its first line without markdown marks. */
export function plainTitle(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line
    .replace(/^\s*(#{1,6}|[-*+>]|\d+\.)\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`+/g, '')
    .trim();
}

/** A line that only says what the next ones are: "Task:", "## Goal", "Режим «Одна задача»". */
const LABEL = /:$|^(?:task|goal|context|role|mode|instructions?|задача|задание|цель|контекст|роль|режим|инструкци[яи])(?![\p{L}])[^.!?]{0,30}$/iu;
/** Said before what is wanted. */
const FILLER = /^(?:(?:(?:hi|hello|hey|ok|okay|привет|здравствуйте|добрый день)(?: \p{L}+)?[,!.:—-]+|(?:please|(?:can|could|would) you(?: please)?|i (?:want|need) you to|пожалуйста|нужно|надо)(?![\p{L}])[,:]?)\s*)+(?=[\p{L}\p{N}«"(])/iu;

/** The first sentence that says something, links as their host. */
export function firstSentence(text: string): string {
  const lines = text.split('\n', 40).map(plainTitle).filter(Boolean);
  const said = lines.find((l) => !LABEL.test(l)) ?? lines[0] ?? '';
  const bare = said.replace(FILLER, '');
  const line = (bare === said ? said : bare.charAt(0).toUpperCase() + bare.slice(1)).replace(/https?:\/\/(?:www\.)?([^\s/?#]+)[^\s]*/g, (url, host) => host + (/[.,!?)»"]$/.exec(url.slice(host.length))?.[0] ?? ''));
  // Not at an abbreviation: "т. е.", "v. 2".
  const first = /^(.*?[\p{L}\p{N}»")]{3}[.!?…]+)\s+(?=[\p{Lu}\p{N}«"])/u.exec(line)?.[1];
  return (first && first.length >= 10 ? first : line).replace(/([^.])\.$/, '$1');
}

/** Said in capitals wherever they are a word of such a name. */
const SHORT_FORMS = /\b(?:seo|api|crm|ctrm|pr|ci|qa|ui|ux|hr|ai|url|sql|csv|pdf|mcp|sdk|cli|rss|kpi|ceo|cto)\b/gi;
/**
 * "constractio:quality-task-failed", "daily_digest" → words. Only what is
 * nothing but such a name: small Latin letters and - or _ between them; a
 * digit, a dot or a capital makes it a version, a file or a name of its own.
 */
export function slugWords(name: string): string {
  const [, prefix, rest] = /^([a-z][a-z\d_-]*:)?([a-z]{2,}(?:[-_][a-z]{2,})*)$/.exec(name.trim()) ?? [];
  if (!rest || (!prefix && !/[-_]/.test(rest))) return name.trim();
  // "seo:verify": not a workspace, a word of the name.
  const slug = prefix?.replace(SHORT_FORMS, '') === ':' ? prefix.replace(':', ' ') + rest : rest;
  return (slug.charAt(0).toUpperCase() + slug.slice(1).replace(/[-_]/g, ' ')).replace(SHORT_FORMS, (w) => w.toUpperCase());
}

const SHORT = 60;
/** What a task or a thread is called: its first sentence, cut at a word. */
export function shortTitle(text: string): string {
  const name = slugWords(firstSentence(text));
  if (name.length <= SHORT) return name;
  const cut = name.slice(0, SHORT);
  const word = cut.lastIndexOf(' ');
  return `${(word >= SHORT / 2 ? cut.slice(0, word) : cut.slice(0, -1)).replace(/[\s,;:.(«"—-]+$/, '')}…`;
}

/** The exact time, for telling apart what the age alone doesn't. */
export const exactTime = (at: number | string) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** "27 Dec" */
export const day = (at: number | string) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** "just now", "5m ago", "3h ago", "2d ago" */
export function ago(at: number | string, now = Date.now()): string {
  const min = Math.floor((now - new Date(at).getTime()) / 60_000);
  if (!Number.isFinite(min)) return '';
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);
