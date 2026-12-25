/**
 * What an outsider's event carries, before it is shown, kept or given to an
 * agent. Here a value goes by its name, whatever it looks like; hideSecrets
 * finds the ones that show by themselves. Rather one too many than one left.
 * The text is someone else's: every step takes time in line with its length.
 */
import { hideSecrets } from './redact';

const OUT = '[left out]';
const HEADERS = /^(headers?|cookies?|set-cookie|authorization|x-.*-(token|signature|key))$/i;
/** Nothing real is nested deeper, and what is could exhaust whatever walks through it. */
const DEEPEST = 60;
/** Longer ones are no names. */
const NAME_MAX = 100;

/** `awsSecretAccessKey`, `AWS_SECRET-ACCESS KEY2` → aws secret access key */
const wordsOf = (name: string) =>
  name
    .slice(-NAME_MAX)
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\d]+/u)
    .map((w) => w.replace(/^\d+|\d+$/g, ''))
    .filter(Boolean);

/** Also run together: `clientsecret`, `PGPASSWORD`. */
const SECRET = /(?:secrets?|passwords?|passwd|passphrase|passcode|pwd|pswd|tokens?|jwt|credentials?|creds|cookies?|authorization|sessid|(?:api|access|secret|private|signing|encryption|master|auth|account)keys?|sessionid|connectionstring|connstr)$|^(?:bearer|otp|dsn|csrf|cvv|cvc)$/;
const KEY_OF = /^(?:api|access|secret|private|signing|encryption|master|auth|account|client|service|deploy|shared|webhook|hmac|ssh|app|consumer|license)$/;
const PAIRS = new Set(['pass phrase', 'seed phrase', 'recovery phrase', 'recovery code', 'recovery codes', 'backup codes', 'mfa code', 'card number', 'session id', 'connection string', 'conn string', 'connection str']);
/** What follows makes it something about a secret: `token_type`, `password_changed_at`, `secretName`. */
const ABOUT =
  /^(?:id|ids|name|names|type|types|kind|count|counts|total|totals|limit|limits|usage|used|budget|length|size|min|max|expiry|expires|expired|expiration|expire|exp|ttl|age|changed|updated|created|rotated|reset|required|enabled|disabled|valid|invalid|verified|exists|present|policy|strength|status|state|scope|scopes|field|label|hint|description|scanning|alert|alerts|location|locations|consent|banner|provider|issuer|version|algorithm|arn|details|symbol|address|fingerprint)$/;

/** Whether what has this name is a credential. `tokens` may also be a number of them. */
function named(name: string): 'secret' | 'tokens' | 'maybe' | null {
  if (HEADERS.test(name)) return 'secret';
  const words = wordsOf(name);
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    const two = i ? `${words[i - 1]} ${w}` : '';
    const hit = SECRET.test(w) || PAIRS.has(two) || (/^keys?$/.test(w) && i > 0 && KEY_OF.test(words[i - 1]));
    if (hit) return words.slice(i + 1).some((x) => ABOUT.test(x)) ? null : /tokens$/.test(w) ? 'tokens' : 'secret';
  }
  // Common words too: only a text of that name is one.
  return /^(?:pass|pw|pin|auth|signature|sig)$/.test(words[words.length - 1] ?? '') ? 'maybe' : null;
}

const AMOUNT = /^[\d.,_]{1,12}$/;
/** `{ input: 5, output: 7 }` stays, a list of tokens doesn't. */
function amounts(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return AMOUNT.test(v) ? v : OUT;
  if (!v || typeof v !== 'object') return v;
  if (depth > DEEPEST) return OUT;
  if (Array.isArray(v)) return v.map((x) => amounts(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, amounts(x, depth + 1)]));
}

/** The shell's `PWD=/a/folder` is no password. */
const FOLDER = /^(?:~|\.{0,2})\/[\w.@/-]*$/;
const isFolder = (name: string, v: unknown) => /^(?:old)?pwd$/i.test(name) && typeof v === 'string' && FOLDER.test(v);

function field(name: string, v: unknown, depth: number): unknown {
  if (v === null || v === undefined || v === '') return v;
  // A heading, not what a request was sent with.
  if (/^header$/i.test(name) && typeof v === 'string') return cleanText(v, depth + 1);
  const what = named(name);
  if (what === 'secret') return typeof v === 'boolean' || isFolder(name, v) ? v : OUT;
  if (what === 'tokens') return amounts(v, depth + 1);
  // A sentence signed or passed is not one.
  if (what === 'maybe' && typeof v === 'number' && /pin$/i.test(name)) return OUT;
  if (what === 'maybe' && typeof v === 'string' && !/\s/.test(v.trim()) && !SAID.test(v)) return OUT;
  return walk(v, depth + 1);
}

function walk(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return cleanText(v, depth);
  if (!v || typeof v !== 'object') return v;
  if (depth > DEEPEST) return '[nested too deep]';
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
  const all = Object.entries(v);
  // { "name": "DB_PASSWORD", "value": … }
  const called = all.find(([k, x]) => /^(?:name|key)$/i.test(k) && typeof x === 'string')?.[1] as string | undefined;
  return Object.fromEntries(all.map(([k, x]) => [k, field(called && /^value$/i.test(k) ? called : k, x, depth)]));
}

/* ── In text ─────────────────────────────────────────────────────── */

/** Said about a secret, not one: `token: expired`. */
const SAID =
  /^(?:true|false|null|nil|none|undefined|unknown|empty|missing|required|optional|expired|invalid|valid|revoked|rotated|changed|updated|ok|okay|yes|no|n\/a|passed|failed|success|pending|enabled|disabled|string|str|number|boolean|bool|any|basic|bearer|oauth2?|\[hidden\]|\[left|\[secret:.*|\$\{?\w+\}?|\{\{.*|<[\w -]+>|\*{3,})[.,;!)\]}]*$/i;
const nameChar = (c: number) => (c > 47 && c < 58) || (c > 64 && c < 91) || (c > 96 && c < 123) || c === 95 || c === 45 || c === 46;
const isQuote = (c: string | undefined) => c === '"' || c === "'" || c === '`';

/** The end of what a quote opened: the same quote, escaped as often; else the end of the line. */
function closing(text: string, from: number, slashes: number, quote: string): number {
  let run = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') return i;
    if (c === '\\') run++;
    else {
      if (c === quote && run <= slashes) return i - run;
      run = 0;
    }
  }
  return text.length;
}

/** `name=value`, `name: value`, `"name": "value"`, escaped or not, in a header, a query, a log. */
function byName(text: string): string {
  let out = '';
  let done = 0;
  const sign = /[:=]|%3[ad]/gi;
  for (let m = sign.exec(text); m; m = sign.exec(text)) {
    // Back over the quote to the name.
    let end = m.index;
    while (end > done && (text[end - 1] === ' ' || text[end - 1] === '\t') && m.index - end < 8) end--;
    let inQuotes = false;
    if (text[end - 1] === ']') end--;
    if (isQuote(text[end - 1])) {
      inQuotes = true;
      end--;
      while (text[end - 1] === '\\' && m.index - end < 24) end--;
    }
    let start = end;
    while (start > done && end - start < NAME_MAX && nameChar(text.charCodeAt(start - 1))) start--;
    if (start === end) continue;
    let name = text.slice(start, end);
    // What stands before an escaped name: \nPASSWORD=
    if (text[start - 1] === '\\' && /^[nrt]./.test(name)) name = name.slice(1);
    let what = named(name);
    if (!what && /^(?:keys?|id|string)$/i.test(name)) {
      // Written apart: "API key: …"
      const before = /([A-Za-z]{2,12})[ \t]$/.exec(text.slice(Math.max(done, start - 14), start));
      if (before) what = named(`${before[1]} ${name}`);
    }
    if (!what) continue;

    const colon = /:|a$/i.test(m[0]);
    let at = m.index + m[0].length;
    // := => ==
    while (/[=>]/.test(text[at] ?? '') && at < m.index + m[0].length + 2) at++;
    const spaced = at;
    while (/\s/.test(text[at] ?? '') && at - spaced < 20 && (inQuotes || text[at] !== '\n')) at++;
    let slashes = 0;
    while (text[at + slashes] === '\\' && slashes < 32) slashes++;
    const quote = text[at + slashes];
    let from = at;
    let to: number;
    if (isQuote(quote)) {
      from = at + slashes + 1;
      to = closing(text, from, slashes, quote);
      if (what === 'maybe' && /\s/.test(text.slice(from, Math.min(to, from + 400)))) continue;
    } else {
      if (/[{[]/.test(text[at] ?? '')) {
        // A list or an object: what is in it has names or quotes of its own.
        if (text[at] === '{' || what !== 'secret') continue;
        to = text.indexOf(']', at);
        const line = text.indexOf('\n', at);
        if (to < 0 || (line >= 0 && line < to)) to = line < 0 ? text.length : line;
        from = at + 1;
      } else {
        const query = /[?&%]/.test(text[start - 1] ?? '') || m[0].length > 1;
        const whole = /^(?:proxy-)?authorization$|cookie$/i.test(name);
        const stop = whole ? /["'`\n]|\\[nr"']/g : query ? /[\s"'`<>&#\\]/g : /[\s"'`<>]|\\[nrt"']/g;
        stop.lastIndex = at;
        to = stop.exec(text)?.index ?? text.length;
        const value = text.slice(at, Math.min(to, at + 2000));
        const prose = colon && !query && !whole;
        // `password: |`: the lines under it are found by hideSecrets.
        if (/^[|>][+-]?\d?$/.test(value)) continue;
        if (isFolder(name, value) || (prose && !inQuotes && /^https?:\/\//i.test(value))) continue;
        if (/^\d{1,3}$/.test(value) && prose && inQuotes) continue;
        // In prose more words follow, and this one is just a word.
        if (prose && !inQuotes && /^[A-Za-z]+[.,!?]?$/.test(value) && /^[ \t]+[A-Za-z]/.test(text.slice(to, to + 12))) continue;
        // `token = getToken()`, `password: str = …`
        if (!query && !whole && /^(?:await$|new$|process\.env|os\.environ|import\.meta|[\w$.?]+\()/.test(value)) continue;
      }
    }
    const value = text.slice(from, to);
    if (!value || SAID.test(value.length > 200 ? '' : value) || (what === 'tokens' && AMOUNT.test(value.replace(/[,;)\]}]+$/, '')))) {
      sign.lastIndex = Math.max(sign.lastIndex, Math.min(to, sign.lastIndex + 200));
      continue;
    }
    // Brackets at its end belong to the text around it.
    if (from === at) while (to > from + 1 && '),;]}'.includes(text[to - 1])) to--;
    out += text.slice(done, from) + OUT;
    done = sign.lastIndex = to;
  }
  return out + text.slice(done);
}

/** The login in an address, however short: `redis://:pw@host`. */
const LOGIN = /(:\/\/)([^\s/@"'<>\\]{0,500})@/g;

/** Text without credentials; JSON in it is read as such, also JSON in that. */
export function cleanText(text: string, depth = 0): string {
  if (text.length < 5) return text;
  if (depth <= DEEPEST && /^\s*[{[]/.test(text)) {
    try {
      const is = JSON.parse(text);
      const next = walk(is, depth + 1);
      const now = JSON.stringify(next);
      if (now !== JSON.stringify(is)) return now;
    } catch {
      // Not JSON, or cut off: read as text.
    }
  }
  if (/&(?:quot|#34);/.test(text)) {
    // JSON in a page: only taken apart where it hides something.
    const plain = text.replace(/&(?:quot|#34);/g, '"');
    if (cleanText(plain, depth) !== plain) return cleanText(plain, depth);
  }
  return hideSecrets(byName(text.replace(LOGIN, (all, sign: string, login: string) => (login.includes(':') ? `${sign}${OUT}@` : all)))).text;
}

/** The body without headers and credentials, by name and by look. Never throws. */
export function clean(v: unknown): unknown {
  try {
    if (typeof v === 'string' && /^\s*[{[]/.test(v)) {
      try {
        return walk(JSON.parse(v), 1);
      } catch {
        return cleanText(v);
      }
    }
    return walk(v, 0);
  } catch (e) {
    console.warn('cleaning an event failed:', e);
    return OUT;
  }
}
