/**
 * Hiding what looks like a secret in text that leaves this computer. The
 * vault's own values are hidden by the vault (Rust); this is for the rest.
 *
 * A secret is hidden whole, in quotes up to the closing one and otherwise up
 * to the next space: half of one left standing would look dealt with. Ordinary
 * code should stay as it is. Every step takes time in line with the length of
 * the text, whatever is in it: some of it was written by others.
 */
export const HIDDEN = '[hidden]';

/** A title out of what someone wrote. Secrets first: half of one isn’t told any more. */
export const titleFrom = (text: string, max = 60) => hideSecrets(text.slice(0, 2000)).text.slice(0, max);

/** Recognised by their own look, wherever they stand. */
const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b(?:sk|pk|rk|whsec|hf)[-_][A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bxox[abeprs]-[\w-]{10,}|\bxapp-[\w-]{10,}|\bA[KS]IA[0-9A-Z]{16}\b|\bAIza[\w-]{30,}|\bnpm_[A-Za-z0-9]{30,}/g,
  /\bhttps:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks)\/[\w/.-]+/g,
  /\bSG\.[\w-]{16,}\.[\w-]{16,}|\bya29\.[\w.-]{20,}|\b1\/\/0[\w-]{20,}|\bdop_v1_\w{20,}|\bshp(?:at|ss|ca|pa)_\w{20,}/g,
  /\bGOCSPX-[\w-]{16,}|\bglsa_\w{20,}|\blin_(?:api|oauth)_\w{20,}|\bntn_\w{20,}|\bATATT3[\w=-]{20,}|\bpypi-[\w-]{20,}|\bhv[sbr]\.[\w-]{20,}|\bsntry[su]_[\w=+/-]{20,}|\bAGE-SECRET-KEY-1\w{20,}/g,
  // a Telegram bot
  /\b(?:bot)?\d{6,12}(?::|%3A)[\w-]{30,}/gi,
  /\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)*/g,
];

const QUOTE = String.raw`\\{0,3}["'\x60]`;
const NAMES = String.raw`secret|token|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|client[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|auth[_-]?key|credential|session[_-]?(?:id|key)|_pass|_pwd|_key|_dsn`;

/** `name = `, `"name": `, `x["name"] = `; the name's beginning is looked at when it is found. */
const NAMED = new RegExp(String.raw`(?:(?:${NAMES})[\w-]{0,40}|pass|pwd)(?:\[\w{0,20}\])?(?:${QUOTE})?\]?\s{0,20}(?:\?\?|\|\|)?(?::=|=>|[:=])\s{0,20}`, 'gi');
/** `setPassword("`, `.api_key("`, `set("x-api-key", "`, `getenv("API_KEY") or "`, `env.API_KEY || "` */
const CALL = new RegExp(String.raw`(?:(?:${NAMES})[\w-]{0,40}|pass|pwd)(?:\(|${QUOTE}\s{0,4}(?:,|[)\]]\s{0,20}(?:\|\||\?\?|or\b))|\s{0,20}(?:\|\||\?\?|\bor\b))\s{0,20}(?=${QUOTE})`, 'gi');
/** `<password>` */
const TAG_TEXT = /(<([\w.:-]{1,100})(?:\s[^<>]{0,200})?>\s{0,60}(?:<!\[CDATA\[)?)([^<>\s][^<>]{0,2000})(?=<\/\2>|\]\]>)/g;
/** Docker's `ENV DB_PASSWORD `, fish's `set -x DB_PASSWORD ` */
const ENV = /\b(?:ENV|ARG|setx|setenv|set\s{1,4}-\w{1,4})[ \t]{1,20}(\w{1,100})[ \t]{1,20}(?=[^\s=])/g;
/** SQL */
const SQL = /\b(?:identified\s{1,4}by|password)\s{1,4}(?=\\{0,3}['"])/gi;
/** `{"name": "DB_PASSWORD", "value": `, and the same in YAML */
const PAIR = new RegExp(
  String.raw`\b(?:name|key)(?:${QUOTE})?\s{0,20}[:=]\s{0,20}(?:${QUOTE})?([\w.-]{1,100})(?:${QUOTE})?\s{0,4},?[\s+]{0,60}(?:${QUOTE})?value(?:${QUOTE})?\s{0,20}[:=][^\S\n]{0,20}`,
  'gi',
);
const SECRET_NAME = new RegExp(`(?:${NAMES})`, 'i');
/** `--password ` */
const FLAG = /--?(?:[a-z]{1,20}-)?(?:password|passwd|pass|token|secret|api-?key|access-?key|secret-?key|private-?key)(?:\s{1,4}|=)/gi;
/** `curl -u user:` */
const CURL = /(\bcurl\b[^\n]{0,200}?\s(?:-u|--user|--proxy-user)(?:\s{1,4}|=)?["']?[^\s:"'$]{1,100}:)([^\s"']{3,})/g;
/** `mysql -ppassword`, `redis-cli -a password` */
const CLIENT = /(\b(?:mysql(?:dump|admin)?\b[^\n]{0,200}?\s-p|(?:redis-cli\b[^\n]{0,200}?\s-a|sshpass\s{1,4}-p)\s{0,4}["']?))([^\s"']{4,})/g;
const NETRC = /(\blogin\s{1,20}\S{1,200}\s{1,20}password\s{1,20})(\S{3,})/g;
/** Docker's config: `"auth": "dXNlcjpwYXNz"` */
const DOCKER = /(\\{0,3}"auth\\{0,3}"\s{0,20}:\s{0,20}\\{0,3}")([A-Za-z0-9+/]{8,}={0,2})(?=\\{0,3}")/g;
const HEADER = /(\b(?:Bearer|Basic|authorization\\{0,3}["']?\s{0,4}[:=]\s{0,4}\\{0,3}["']?(?:[a-z-]{1,20}\s{1,4})?)\s{0,4})(?!Bearer|Basic)([^\s"'\\]{12,})/gi;
const COOKIE = /(\b(?:set-)?cookie\\{0,3}["']?\s{0,4}[:=]\s{0,4}\\{0,3}["']?)([\w.-]{1,100}=[^\n"'\\]{8,})/gi;
const SIGNED = /([?&](?:X-Amz-(?:Signature|Credential|Security-Token)|sig|signature|access_token|id_token|refresh_token|code|key)=)([^&\s"'\\<>]{8,})/gi;
/** To the last `@` before the path: a password may hold one itself. */
const LOGIN = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/:@"'<>]{0,200}:[^\s/"'<>]{1,500})@/gi;

const PLACEHOLDER = /^(?:\$|\{\{|<[\w -]+>|%\w+%|\*{3,}|x{4,}$|\.{3}|\[(?:hidden|secret:))/i;
const CODE = /^(?:process\.env|import\.meta|os\.environ|env\.|await$|new$|[\w$]+(?:\??\.[\w$]+)*(?:<[\w, ]*>)?\()/;
/** `config.password`, `user.accessToken`: names a value, isn't one. */
const MEMBER = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\??\.[\w$]*(?:pass|pwd|secret|token|key|cred|value|env)[\w$]*!?$/i;
/** `Mutex<Option<String>>` */
const TYPE = /^&?(?:\w+::)*[A-Z]\w*(?:<|::)/;
/** `compass` and `bypass` end that way too. */
const SHORT = /(?:^|[_-])(?:[Pp]ass|PASS|[Pp]wd|PWD)$|[a-z\d](?:Pass|Pwd)$/;
const WORD = /^(?:true|false|null|undefined|none|nil|string|number|boolean|optional|required|unknown|secretstr|password|passwd|passphrase|credentials?)(?:[[|?].*)?$/i;

/** Without the brackets and commas at its end, which may belong to the text around it. */
function bare(value: string): string {
  let end = value.length;
  while (end > 0 && '),;]}'.includes(value[end - 1])) end--;
  return value.slice(0, end);
}

/** Letters without words, as far as one can tell: AbCdEfGh…, a name has fewer capitals. */
const random = (v: string) =>
  /^(?:[a-z]{16,}|[A-Z]{16,})$/.test(v) || (/^[\w+/=-]{16,}$/.test(v) && /[a-z]/.test(v) && v.replace(/[^A-Z]/g, '').length >= v.length * 0.3);

/** Whether what stands after such a name is a value, not code or a type. */
function isValue(name: string, value: string, quoted: boolean): boolean {
  const v = bare(value);
  const env = /^[A-Z][A-Z0-9_]*$/.test(name) && /[A-Z]{3}/.test(name);
  const pass = /pass|pwd/i.test(name);
  // Else it is `pwd = "/a/folder"`, `compass: …`
  if (!SECRET_NAME.test(name) && (!SHORT.test(name) || /^[\s/~.+,]/.test(v) || (!quoted && !/^(?=.*[\d!#$%&*@^~+=?])[^{}()[\]"'`]+$/.test(v)))) return false;
  if (v.length < (env && pass ? 4 : 6) || PLACEHOLDER.test(v) || WORD.test(v) || v.startsWith('--')) return false;
  // Names and types aren't that long, and looking for them in long text is slow.
  if (!quoted && value.length <= 200 && (CODE.test(value) || MEMBER.test(v) || TYPE.test(value))) return false;
  // bearer_token_env_var = "AGENTAREA_TOKEN"
  if (/_(?:var|env|name)$/i.test(name) && /^[A-Z][A-Z0-9_]*$/.test(v)) return false;
  const digit = /\d/.test(v);
  // MAX_TOKENS=200000
  if (/tokens?[\w-]*$/i.test(name) && /^[\d_.]+$/.test(v) && v.length < 10) return false;
  // Any `_key` may name a field or a storage slot: only long ones with a digit.
  if (/_key[\w-]*$/i.test(name) && !/(?:api|access|private|secret|signing|encryption|master|auth|service|deploy)_?key/i.test(name)) return digit && v.length >= 16;
  if (env || pass) return quoted || env || v.length >= 8;
  if (random(v)) return true;
  // A sentence in quotes: only if a word of it could be one.
  return v.split(/\s+/).some((w) => w.length >= 8 && /\d/.test(w));
}

interface Found {
  start: number;
  end: number;
  quoted: boolean;
}

/** A closing quote at most twenty lines further down, if the next one is that and not the start of another text. */
function laterEnd(text: string, from: number, quote: string): number {
  const at = quote.endsWith('`') ? -1 : text.slice(from, from + 4000).indexOf(quote);
  if (at < 0 || text.slice(from, from + at).split('\n').length > 20) return -1;
  const i = from + at;
  return /[^\s=:([{,\\]/.test(text[i - 1]) && !/[\w"'`]/.test(text[i + quote.length] ?? '') ? i : -1;
}

/** The value that begins at `at`: what is in the quotes, or everything up to a space or a quote. */
function valueAt(text: string, at: number): Found {
  // password: str = "…"
  const typed = /(?:&(?:'\w{1,20} )?)?[A-Za-z_][\w.|[\] ]{0,60}=\s{0,4}(?=\\{0,3}["'`])/y;
  typed.lastIndex = at;
  if (typed.test(text)) at = typed.lastIndex;
  const triple = /(\\{0,3}["'])\1\1/y;
  triple.lastIndex = at;
  const three = triple.exec(text);
  if (three) {
    const close = text.indexOf(three[0], triple.lastIndex);
    if (close >= 0) return { start: triple.lastIndex, end: close, quoted: true };
  }
  const open = /(\\{0,3})(["'`])/y;
  open.lastIndex = at;
  const q = open.exec(text);
  if (!q) {
    const plain = /(?:[^\s"'`\\]|\\(?!\\{0,2}["'`nrt]))*/y;
    plain.lastIndex = at;
    plain.test(text);
    return { start: at, end: plain.lastIndex, quoted: false };
  }
  // Text in text has its quotes escaped once more on each level: \" ends what \" began, \\\" is inside.
  const [level, start] = [q[1].length, open.lastIndex];
  let slashes = 0;
  let i = start;
  for (; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') slashes++;
    else if (text[i] === q[2] && slashes % (2 * (level + 1)) === level) return { start, end: i - level, quoted: true };
    else slashes = 0;
  }
  const later = text[i] === '\n' ? laterEnd(text, i + 1, q[1] + q[2]) : -1;
  return { start, end: later < 0 ? i : later, quoted: true };
}

/** What stands for a value: each of its lines hidden but still there, a patch counts them. */
const cover = (value: string) =>
  value
    .split('\n')
    .map((line, i) => (i === 0 ? HIDDEN : line.trim() && /^([+ -]?[ \t]*)/.exec(line)![1] + HIDDEN))
    .join('\n');

/** `password: |` and the lines under it. */
function blockAt(text: string, name: number, at: number): { end: number; lines: string } | null {
  const mark = /[|>][+-]?\d?[ \t]{0,20}(?:#[^\n]{0,200})?\r?\n/y;
  mark.lastIndex = at;
  if (!mark.test(text)) return null;
  const line = text.lastIndexOf('\n', name) + 1;
  // Far from the line's start it isn't YAML.
  if (name - line > 200) return null;
  const outer = /^[+ -]?[ \t]*/.exec(text.slice(line, name))![0].length;
  let end = mark.lastIndex;
  let lines = text.slice(at, end);
  let any = false;
  while (end < text.length) {
    const stop = text.indexOf('\n', end);
    const next = text.slice(end, stop < 0 ? text.length : stop);
    const indent = /^[+ -]?[ \t]*/.exec(next)![0];
    const empty = !next.slice(indent.length).trim();
    if (!empty && indent.length <= outer) break;
    lines += (empty ? next : indent + HIDDEN) + (stop < 0 ? '' : '\n');
    any ||= !empty;
    end += next.length + (stop < 0 ? 0 : 1);
  }
  return any ? { end, lines } : null;
}

/** `text` without what looks like a secret, and how many were hidden. */
export function hideSecrets(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const hide = () => {
    hidden++;
    return HIDDEN;
  };
  let out = text;
  for (const re of SHAPES) out = out.replace(re, hide);
  const after = (all: string, before: string, value: string) => (PLACEHOLDER.test(value) ? all : before + hide());
  out = out.replace(LOGIN, (all, scheme: string, login: string) => (login.endsWith(HIDDEN) ? all : `${scheme}${hide()}@`));
  out = out.replace(COOKIE, after).replace(SIGNED, after).replace(CURL, after).replace(CLIENT, after).replace(NETRC, after);
  // "Basic understanding" is no login; after "Authorization:" anything is.
  const mixed = /[\d=]|[a-z][A-Z]/;
  out = out.replace(HEADER, (all, before: string, value: string) => (/^auth/i.test(before) || mixed.test(value) ? after(all, before, value) : all));
  out = out.replace(DOCKER, (all, before: string, value: string) => (mixed.test(value) ? after(all, before, value) : all));

  /** Hides the value after each match of `re` that `wanted` takes for one. */
  const values = (re: RegExp, wanted: (m: RegExpExecArray, value: string, quoted: boolean) => boolean, blocks = false) => {
    let done = 0;
    let made = '';
    re.lastIndex = 0;
    for (let m = re.exec(out); m; m = re.exec(out)) {
      const at = re.lastIndex;
      const block = blocks && out[at - 1] !== '=' ? blockAt(out, m.index, at) : null;
      if (block) {
        if (!block.lines.includes(HIDDEN) || out.slice(at, block.end) === block.lines) continue;
        hidden++;
        made += out.slice(done, at) + block.lines;
        done = re.lastIndex = block.end;
        continue;
      }
      // ["one", "two"]: each is looked at.
      const list = /\[[\s+-]{0,60}(?=\\{0,3}["'`])/y;
      list.lastIndex = at;
      if (list.test(out)) {
        let next = list.lastIndex;
        for (;;) {
          const { start, end } = valueAt(out, next);
          const value = out.slice(start, end);
          if (value && value !== HIDDEN && wanted(m, value, true)) {
            hidden++;
            made += out.slice(done, start) + cover(value);
            done = end;
          }
          const more = /\\{0,3}["'`]{1,3}\s{0,20},[\s+-]{0,60}(?=\\{0,3}["'`])/y;
          more.lastIndex = end;
          re.lastIndex = end;
          if (!more.test(out)) break;
          next = more.lastIndex;
        }
        continue;
      }
      let { start, end, quoted } = valueAt(out, at);
      // ${NAME:-what it is otherwise}
      const other = /\$\{\w{1,100}:?[-=]/y;
      other.lastIndex = start;
      if (other.test(out) && other.lastIndex <= end) {
        start = other.lastIndex;
        const close = out.slice(start, end).indexOf('}');
        if (close >= 0) end = start + close;
      }
      // API_KEY = process.env.API_KEY || "…"
      const or = /\s{0,20}(?:\|\||\?\?|or\b)\s{0,20}(?=\\{0,3}["'`])/y;
      or.lastIndex = end;
      if (!quoted && end > start && or.test(out)) ({ start, end, quoted } = valueAt(out, or.lastIndex));
      const value = out.slice(start, end);
      // `password:` and on the next line `description: …`
      const nested = !quoted && value.endsWith(':') && m[0].includes('\n');
      if (!value || nested || !wanted(m, value, quoted)) {
        if (!quoted && end > at) re.lastIndex = end;
        continue;
      }
      // Closing brackets belong to the text around it.
      if (!quoted) end = start + bare(value).length;
      hidden++;
      made += out.slice(done, start) + cover(out.slice(start, end));
      done = re.lastIndex = end;
    }
    out = made + out.slice(done);
  };
  values(FLAG, (_, value, quoted) => value.length >= 4 && !value.startsWith('-') && !PLACEHOLDER.test(value) && (quoted || value.length > 200 || !CODE.test(value)));
  values(SQL, (_, value) => value.length >= 4 && !/\s/.test(value) && !PLACEHOLDER.test(value) && !WORD.test(value));
  // Whole up to the next tag; words in a page aren't a value.
  out = out.replace(TAG_TEXT, (all, before: string, name: string, value: string) => {
    const v = value.trimEnd();
    if (!SECRET_NAME.test(name) || v.startsWith('{') || (/\s/.test(v) && !/\d/.test(v)) || !isValue(name, v, true)) return all;
    hidden++;
    return before + cover(v) + value.slice(v.length);
  });
  values(ENV, (m, value, quoted) => SECRET_NAME.test(m[1]) && isValue(m[1], value, quoted));
  values(PAIR, (m, value, quoted) => SECRET_NAME.test(m[1]) && isValue(m[1], value, quoted));
  const nameOf = (m: RegExpExecArray) => /[\w-]{0,60}$/.exec(out.slice(Math.max(0, m.index - 60), m.index))![0] + /^[\w-]*/.exec(m[0])![0];
  values(NAMED, (m, value, quoted) => isValue(nameOf(m), value, quoted), true);
  // getPassword("database"), t.passwordError("Enter it again") name something else.
  // Of two texts side by side, the first has to be a name and the second not.
  const pair = (m: RegExpExecArray, value: string) => /(?:\(|\|\||\?\?|or\s*)\s*$/.test(m[0]) || (!SECRET_NAME.test(value) && /["'`][\w.:/-]{0,80}$/.test(out.slice(Math.max(0, m.index - 81), m.index)));
  values(
    CALL,
    (m, value) =>
      !/\s|^[{[]|:\/\/|^[A-Z][A-Z0-9_]*$|^[\d._]+$/.test(value) && (/\d|[^\w.:/-]/.test(value) || random(value)) && isValue(nameOf(m), value, true) && pair(m, value),
  );
  return { text: out, hidden };
}
