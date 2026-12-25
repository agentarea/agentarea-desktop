/**
 * What a stopped run says happened, as a heading. Only from words that name it
 * (an error code, "forbidden"); two different ones, or none, and it isn't known.
 */
import { failedCalls, type CloudInboxItem, type FailedCall } from './api';
import { visible } from './toolCalls';

export type Happened = 'credit' | 'sign-in' | 'access' | 'limit' | 'missing' | 'silent';
export type App = Pick<FailedCall, 'id' | 'name'>;

/** In brackets a number is a status only after one of these. */
const FAILED = '(?:fail|error|refus|reject|denied|could ?n[o’\']t|can ?n?[o’\']t|unable|forbidden|ошибк|не удал|отказ)';
/** An HTTP status in an error, not just a number: "HTTP 404", "returned 404", "(404)", "404 not found"; not "returned 404 rows". */
const status = (codes: string, words: string) => {
  const said = '(?:http|status|error|returned|returns?|answered|responded|ответил\\p{L}*|вернул\\p{L}*|ошибк\\p{L}*|статус\\p{L}*)';
  const after = `(?=\\s*(?:$|[)\`'"»,.:;!](?!\\p{N})|(?:error|when|while|from|for|on|${words})(?!\\p{L})))`;
  return new RegExp(`(?:${FAILED}[^\\n]*\\(|(?:^|[^\\p{L}\\p{N}])${said}[^\\p{L}\\p{N}]{1,4}(?:(?:with|http|code|status|error)[^\\p{L}\\p{N}]{1,3}){0,3})(?:${codes})${after}|(?:^|[^\\p{N}])(?:${codes})[^\\p{L}\\p{N}]{1,3}(?:${words})(?!\\p{L})`, 'iu');
};

const MODEL = /\b(models?|llm)\b/i;
const REFUSED = status('403', 'forbidden');
const SIGNS: [Happened, RegExp[]][] = [
  // Credits, a quota or a balance may be anybody's.
  ['credit', [status('402', 'payment required'), /^(?=.*\b(llm|(model|ai) (provider|api|account))\b).*\b(out of (credits?|quota)|(insufficient|exceeded|not enough|no more)\b.{0,20}\b(credits?|quota|balance|funds))\b/i]],
  ['sign-in', [status('401', 'unauthori[sz]ed'), /\bunauthori[sz]ed\b|\bunauthenticated\b|\b(token|credentials?|api key|session|sign-?in|login)\b.{0,30}\b(expired|invalid|revoked|missing)|\b(expired|invalid|revoked) .{0,20}(token|credentials?|api key)/i]],
  ['access', [REFUSED, /\bforbidden\b|\b(permission|access) (was |is )?denied\b|\binsufficient (permissions?|scopes?)\b/i]],
  ['limit', [status('429', 'too many'), /\btoo many requests\b|\brate[- ]?limit/i]],
  ['missing', [status('404', 'not found'), /\b(page|file|resource|repository|project|channel|endpoint|url|record|document|model|tool)\b.{0,40}\b(not found|does(n.t| not) exist)\b/i]],
  ['silent', [status('50[234]', 'bad gateway|service unavailable|gateway time'), /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)\b|\bconnection (was )?(refused|reset)\b|\bbad gateway\b|\bservice unavailable\b|\bsocket hang up\b/i, /\b(timed[ -]?out|time-?out)\b/i]],
];
/** What ran out of time there is the run itself, or the user's answer. */
const OWN_TIME = /\b(task|run|agent|approval|answer|reply|session|step|user|you|wait\w*)\b[^.;\n]{0,40}\btime[d]?[ -]?out\b/i;

const clauses = (text: string) => text.split(/[\n;]+|[.!?]+(?=\s|$)|,?\s+(?:but|но|а)\s+/iu).filter((c) => c.trim());
const says = (kind: Happened, clause: string) => SIGNS.find(([k]) => k === kind)![1].some((re) => re.test(clause)) && !(kind === 'silent' && OWN_TIME.test(clause));

/** What happened, and the parts of the text that say so. */
export function whatHappened(reason: string | null): { kind: Happened; said: string[] } | null {
  if (!reason) return null;
  const all = clauses(reason.slice(0, 4000));
  const found = SIGNS.flatMap(([kind]) => {
    const said = all.filter((c) => says(kind, c));
    return said.length ? [{ kind, said }] : [];
  });
  // A refused sign-in is a refusal.
  const kinds = found.some((f) => f.kind === 'sign-in') ? found.filter((f) => f.kind !== 'access') : found;
  return kinds.length === 1 ? kinds[0] : null;
}

/** The heading; null: only the agent's own words say it. `app`: whose doing it is known to be. */
export function heading(reason: string | null, app?: string | null, /** the platform's own error, not what an agent wrote */ failed = false): string | null {
  const what = whatHappened(reason);
  if (!what) return null;
  const who = app && visible(app).slice(0, 60);
  switch (what.kind) {
    case 'credit':
      return what.said.some((c) => MODEL.test(c)) ? 'The model provider is out of credits' : 'Out of credits';
    case 'sign-in':
      return who ? `${who} refused the sign-in` : 'A sign-in was refused';
    case 'access':
      if (who) return `${who} refused access`;
      // A file or a command may be refused as well.
      return !failed && what.said.some((c) => REFUSED.test(c) && !MODEL.test(c)) ? 'An app refused access' : 'Access was refused';
    case 'limit':
      return who ? `${who}: limit reached` : 'A limit was reached';
    case 'missing':
      return who ? `Something wasn’t found in ${who}` : 'Something it needed wasn’t found';
    case 'silent':
      if (who) return `${who} didn’t respond`;
      if (what.said.some((c) => MODEL.test(c))) return 'The model provider didn’t respond';
      return failed ? null : 'An app didn’t respond';
  }
}

/* ── Which app it was ────────────────────────────────────────────── */

/**
 * The app whose own call failed in the way the run says it stopped for. The text
 * never names it: it may be about anybody. It can only speak against: an app it doesn't mention isn't taken.
 */
export function appFrom(reason: string, calls: FailedCall[]): App | null {
  const kind = whatHappened(reason)?.kind;
  if (!kind || kind === 'credit') return null;
  const text = ` ${reason.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const [one, ...more] = calls.filter((c) => {
    const name = c.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return name && text.includes(` ${name} `) && whatHappened(c.error)?.kind === kind;
  });
  return one && !more.length ? { id: one.id, name: one.name } : null;
}

/** Asked for once a card is opened. */
export const appOf = async (item: CloudInboxItem, reason: string): Promise<App | null> => appFrom(reason, await failedCalls(item));
