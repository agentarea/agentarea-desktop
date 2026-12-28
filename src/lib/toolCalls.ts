/**
 * What a tool call is called and whose logo it gets, for the thread, the
 * approvals and the inbox. Pure: names and arguments are someone else's text,
 * turned into plain text and into marks the app has itself (ToolMark).
 */
import type { CatalogItem, Message } from '@/data';
import { clean } from './clean';
import { hideSecrets } from './redact';

export type BuiltinIcon = 'terminal' | 'read' | 'write' | 'edit' | 'search' | 'files' | 'web' | 'browser' | 'agent' | 'skill' | 'todo' | 'wait' | 'ask' | 'history' | 'done' | 'tools' | 'tool';
/** Drawn by SourceMark, without a request. */
export type Glyph = 'github' | 'slack' | 'telegram' | 'discord' | 'gmail';

export type Mark =
  | { kind: 'builtin'; icon: BuiltinIcon }
  | { kind: 'agentarea' }
  | { kind: 'glyph'; glyph: Glyph }
  /** a file our API host serves (static/icons/mcp) */
  | { kind: 'served'; file: string }
  /** no logo to be had: its initials */
  | { kind: 'initials' };

export interface ToolName {
  /** whose tool it is: "GitHub"; null for what the agent can do by itself */
  service: string | null;
  /** "Get file contents" */
  action: string;
  /** "GitHub · Get file contents" */
  label: string;
  /** as it was called, with what can't be seen spelled out */
  raw: string;
  mark: Mark;
  /** the same for all calls that share a mark */
  markKey: string;
  /** what the mark stands for */
  markName: string;
}

type Connections = readonly Pick<CatalogItem, 'id' | 'name' | 'icons'>[];
const NONE: Connections = [];

/** Characters without a look of their own: control, zero width, filling, blank, and those that turn the text around. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** Of an emoji they are a part. */
const EMOJI = /\p{Extended_Pictographic}(?:[\ufe0f\u{1f3fb}-\u{1f3ff}]|\u200d(?=\p{Extended_Pictographic}))?/gu;
const code = (c: string) => `\\u{${c.codePointAt(0)!.toString(16)}}`;
const between = (text: string, f: (part: string) => string) => {
  let out = '', at = 0;
  for (const m of text.matchAll(EMOJI)) {
    out += f(text.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + f(text.slice(at));
};
/** For an approval: nothing in the name goes unnoticed, nor a space that is none. */
export const visible = (text: string) => between(text, (t) => t.replace(UNSEEN, code).replace(/(?! )\p{Zs}/gu, code));
/** The same for a longer text, which keeps its lines and tabs. */
export const visibleText = (text: string) => text.split(/([\n\t]+)/).map((t, i) => (i % 2 ? t : visible(t))).join('');
const plain = (text: string) => text.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/* ── Services ─────────────────────────────────────────────── */

interface Brand {
  name: string;
  file?: string;
  glyph?: Glyph;
}

/**
 * `file;Name;words`: the logos our API host serves. A connection called exactly
 * like the file or the name gets it; one of `words` is enough anywhere in the
 * name ("ad-github"). Everyday words (Box, Close, Linear) have none.
 */
const SERVED = `
activecampaign.png;ActiveCampaign;activecampaign
ahrefs.png;Ahrefs;ahrefs
airtable.ico;Airtable;airtable
apollo.png;Apollo
asana.ico;Asana;asana
atlassian.ico;Atlassian;atlassian
atlassian.ico;Jira;jira
atlassian.ico;Confluence;confluence
atlassian.ico;Bitbucket;bitbucket
attio.png;Attio;attio
base44.png;Base44;base44
benevity.png;Benevity;benevity
bitly.png;Bitly;bitly
box.png;Box
braintrust.png;Braintrust;braintrust
buildkite.png;Buildkite;buildkite
canva.ico;Canva;canva
clerk.png;Clerk
clickup.png;ClickUp;clickup
close.png;Close
cloudflare.ico;Cloudflare;cloudflare
cloudinary.png;Cloudinary;cloudinary
common-room.png;Common Room
consensus.png;Consensus
context7.png;Context7;context7
customgpt-ai.png;CustomGPT.ai;customgpt
databricks.png;Databricks;databricks
dremio-cloud.png;Dremio Cloud;dremio
egnyte.png;Egnyte;egnyte
elastic.png;Elastic;elasticsearch
factset.png;FactSet;factset
figma.png;Figma;figma
glean.png;Glean
godaddy.png;GoDaddy;godaddy
google-kubernetes-engine.png;Google Kubernetes Engine;gke
granola.png;Granola
guru.png;Guru
harvey.png;Harvey
heroku.jpg;Heroku;heroku
hex.png;Hex
hubspot.png;HubSpot;hubspot
intercom.png;Intercom;intercom
jam.png;Jam
jfrog.png;JFrog;jfrog
jotform.png;Jotform;jotform
klaviyo.png;Klaviyo;klaviyo
lemlist.png;lemlist;lemlist
linear.jpg;Linear
mercury.png;Mercury
mermaid-chart.png;Mermaid Chart;mermaid
miro.png;Miro;miro
mixpanel.png;Mixpanel;mixpanel
monday-com.png;monday.com
motherduck.png;MotherDuck;motherduck
neon.png;Neon
new-relic.png;New Relic;newrelic
notion.png;Notion;notion
outreach.png;Outreach
pagerduty.png;PagerDuty;pagerduty
paypal.png;PayPal;paypal
pendo.png;Pendo;pendo
perplexity.png;Perplexity;perplexity
plaid.png;Plaid
planetscale.png;PlanetScale;planetscale
posthog.png;PostHog;posthog
prisma.png;Prisma;prisma
ramp.png;Ramp
razorpay.png;Razorpay;razorpay
semgrep.png;Semgrep;semgrep
semrush.png;Semrush;semrush
sentry.png;Sentry;sentry
shopify-storefront.png;Shopify;shopify
similarweb.png;Similarweb;similarweb
snowflake.png;Snowflake;snowflake
square.png;Square
stack-overflow.png;Stack Overflow;stackoverflow
starburst.png;Starburst
statsig.png;Statsig;statsig
stripe.ico;Stripe;stripe
supabase.png;Supabase;supabase
supermetrics.png;Supermetrics;supermetrics
tavily.png;Tavily;tavily
telnyx.png;Telnyx;telnyx
thoughtspot.png;ThoughtSpot;thoughtspot
tigerdata-timescale.png;Tiger Data;timescale
twilio.png;Twilio;twilio
v0-dev.png;v0
vercel.png;Vercel;vercel
visier.png;Visier;visier
webflow.png;Webflow;webflow
weights-and-biases.png;Weights & Biases;wandb
wix.png;Wix;wix
wordpress-com.png;WordPress.com;wordpress
xero.png;Xero;xero
you-com.jpg;You.com
zapier.png;Zapier;zapier`;

const BY_NAME = new Map<string, Brand>();
const BY_WORD = new Map<string, Brand>();
const BY_FILE = new Map<string, Brand>();

const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');

for (const [glyph, name, file] of [['github', 'GitHub', 'github.ico'], ['slack', 'Slack', 'slack.png'], ['telegram', 'Telegram'], ['discord', 'Discord'], ['gmail', 'Gmail']] as [Glyph, string, string?][]) {
  const brand = { name, glyph };
  BY_NAME.set(glyph, brand);
  BY_WORD.set(glyph, brand);
  if (file) BY_FILE.set(file, brand);
}
for (const line of SERVED.trim().split('\n')) {
  const [file, name, words] = line.split(';');
  const brand = { name, file };
  BY_NAME.set(slug(name), brand);
  if (!BY_FILE.has(file)) {
    BY_FILE.set(file, brand);
    BY_NAME.set(slug(file.replace(/\.\w+$/, '')), brand);
  }
  for (const w of words?.split(',') ?? []) BY_WORD.set(w, brand);
}

/** Where Claude has it from: "claude_ai_Linear", "plugin_marketing_notion" */
const ORIGIN = /^claude_ai_|^plugin_[a-z0-9-]+_(?=.)/;
const brandNamed = (server: string): Brand | undefined =>
  BY_NAME.get(slug(server.replace(ORIGIN, ''))) ?? slug(server).split('_').map((w) => BY_WORD.get(w)).find((b) => b);

/** The catalog's logos lie in the registry's bucket and, under the same names, at our API host. */
const LOGO_FILE = /^https:\/\/(?:agentarea-mcp-registry\.s3\.amazonaws\.com\/registry\/system\/assets\/mcp-icons|api\.agentarea\.(?:ai|ru)\/static\/icons\/mcp)\/([\w-]+\.\w+)$/;
function brandOf(c: Connections[number]): Brand | undefined {
  const named = brandNamed(c.name);
  const file = c.icons?.map((u) => LOGO_FILE.exec(u)?.[1]).find((f) => f && BY_FILE.has(f));
  return !file || named?.file === file ? named : BY_FILE.get(file);
}

/* ── Connections ──────────────────────────────────────────── */

const CYRILLIC = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюяіїєґў';
const LATIN = 'a b v g d e e zh z i y k l m n o p r s t u f h ts ch sh sch - y - e yu ya i yi ye g u'.split(' ');
/** As the platform spells a connection's name in its tools (toolname.go, ASCIISlug). */
const translit = (s: string) =>
  [...s.toLowerCase()].map((c) => (CYRILLIC.includes(c) ? LATIN[CYRILLIC.indexOf(c)].replace('-', '') : c)).join('').normalize('NFKD').replace(/\p{M}/gu, '');

interface Known {
  id: string;
  key: string;
  name: string;
  brand?: Brand;
}

interface Index {
  list: Known[];
  /** brands that more than one connection has */
  shared: Set<Brand>;
  names: Map<string, ToolName>;
}

const indexes = new WeakMap<Connections, Index>();
function indexOf(connections: Connections): Index {
  let index = indexes.get(connections);
  if (index) return index;
  const list = connections.map((c) => ({ id: c.id, key: slug(translit(c.name)), name: c.name, brand: brandOf(c) }));
  const seen = new Set<Brand>();
  const shared = new Set<Brand>();
  for (const { brand } of list) if (brand) (seen.has(brand) ? shared : seen).add(brand);
  index = { list, shared, names: new Map() };
  indexes.set(connections, index);
  return index;
}

/** `github`, for a second one of that name `github_1a2b3c`, for one without a usable name its id's beginning. */
function connectionNamed(list: Known[], server: string): Known | undefined {
  const key = slug(translit(server));
  if (!key) return undefined;
  return (
    list.find((c) => c.key === key) ??
    list.find((c) => {
      const rest = c.key && key.startsWith(`${c.key}_`) ? key.slice(c.key.length + 1) : '';
      return rest.length >= 4 && c.id.replace(/-/g, '').includes(rest);
    }) ??
    (key.length === 8 ? list.find((c) => c.id.startsWith(key)) : undefined)
  );
}

/* ── Names ────────────────────────────────────────────────── */

/** By name in lower case, without what separates its words. */
const BUILTIN: Record<string, [label: string, icon: BuiltinIcon]> = {
  bash: ['Shell', 'terminal'], shell: ['Shell', 'terminal'], execcommand: ['Shell', 'terminal'], bashoutput: ['Shell output', 'terminal'], taskoutput: ['Task output', 'terminal'], killshell: ['Stop a command', 'terminal'], killbash: ['Stop a command', 'terminal'],
  runskillscript: ['Run a skill’s script', 'terminal'],
  read: ['Read file', 'read'], readfile: ['Read file', 'read'], notebookread: ['Read notebook', 'read'],
  write: ['Write file', 'write'], writefile: ['Write file', 'write'], createfile: ['Create file', 'write'],
  edit: ['Edit file', 'edit'], multiedit: ['Edit file', 'edit'], editfile: ['Edit file', 'edit'], applypatch: ['Edit files', 'edit'], notebookedit: ['Edit notebook', 'edit'],
  grep: ['Search in files', 'search'], glob: ['Find files', 'files'], ls: ['List files', 'files'], listfiles: ['List files', 'files'],
  websearch: ['Web search', 'search'], webfetch: ['Fetch page', 'web'], fetchurl: ['Fetch page', 'web'],
  task: ['Subagent', 'agent'], agent: ['Subagent', 'agent'],
  skill: ['Use skill', 'skill'], activateskill: ['Use skill', 'skill'],
  todowrite: ['Update to-dos', 'todo'], toolsearch: ['Find tools', 'tools'], loadtools: ['Load tools', 'tools'],
  wait: ['Wait', 'wait'], sleep: ['Wait', 'wait'],
  askuserquestion: ['Ask you', 'ask'], requestuserinput: ['Ask you', 'ask'],
  recallhistory: ['Recall history', 'history'], completion: ['Finish', 'done'], taskcomplete: ['Finish', 'done'],
};
const own = <T,>(o: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);

/** AgentArea's own tools (runs_list, context_list_org_files), and those of this app. */
const OURS =
  /^(?:runs|context|agents|workspace_files|workspaces?|workspace_config|triggers|skills|inbox|connections|projects|streams|stream_events|secrets|policies|models|providers|members|clients|audit|messages|task_definitions|network|mcp_servers|tools)_[a-z_]+$|^(?:list_secrets|request_secret|http_request|list_sources|cloud_list|cloud_read)$/;
const OUR_SERVER = /^(?:claude_ai_)?agentarea(?:_(?:secrets|data|api|ai|ru|eu))?$/;

const CAPITALS = new Set(['id', 'ids', 'url', 'urls', 'api', 'pr', 'prs', 'pdf', 'sql', 'csv', 'html', 'json', 'seo', 'mcp', 'ui', 'ai', 'sms', 'crm']);
/** "get_file_contents", "getFileContents" → "Get file contents" */
function words(name: string): string {
  const text = plain(name.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/[_\-./:]+/g, ' ')).toLowerCase();
  const said = text.split(' ').map((w) => (CAPITALS.has(w) ? w.toUpperCase().replace(/S$/, (s) => (w === 'ids' || w === 'urls' || w === 'prs' ? 's' : s)) : w)).join(' ');
  return cut(said.charAt(0).toUpperCase() + said.slice(1), 80);
}

/** AgentArea's names begin with what they are about: "runs_list" → "List runs", "runs_get" → "Get run", "context_list_org_files" → "List org files" */
function ourWords(tool: string): string {
  const [, about, verb] = /^(workspace_files|workspace_config|stream_events|task_definitions|mcp_servers|[a-z]+)_([a-z_]+)$/.exec(tool) ?? [];
  if (!about || /^(list|request|http|cloud)$/.test(about)) return words(tool);
  if (verb.includes('_')) return words(verb);
  return words(`${verb}_${/^(list|search)$/.test(verb) ? about : about.replace(/ies$/, 'y').replace(/s$/, '')}`);
}

/** A name people wrote stays; "ad-github" and "ad_github" are read as words. */
const serviceName = (name: string) => (/^[a-z0-9]+([-_.][a-z0-9]+)*$/.test(name) ? words(name) : cut(plain(name), 60)) || 'Connection';

/** `mcp__server__tool`, `server__tool` (one endpoint for all), `server.tool` (Codex in the cloud). */
function parts(raw: string, list: Known[]): { server: string; tool: string } | null {
  const name = raw.replace(/^mcp__agentarea__(?=.+__)/, '');
  const rest = name.replace(/^mcp__/, '');
  const at: number[] = [];
  for (let i = rest.indexOf('__', 1); i > 0 && at.length < 8; i = rest.indexOf('__', i + 1)) if (i + 2 < rest.length) at.push(i);
  if (at.length) {
    const i = [...at].reverse().find((x) => connectionNamed(list, rest.slice(0, x))) ?? at[0];
    return { server: rest.slice(0, i), tool: rest.slice(i + 2) };
  }
  const dot = /^([\w-]+)\.([\w-]+)$/.exec(name);
  return dot && { server: dot[1], tool: dot[2] };
}

/** A tool's name without that of its own server before it; any other stays, it is part of the name. */
function withoutServer(raw: string, server: Pick<Known, 'id' | 'key'>): string {
  for (const name of [raw.replace(/^mcp__agentarea__(?=.+__)/, '').replace(/^mcp__/, ''), raw.replace(/^mcp__/, '')])
    for (let i = name.indexOf('__', 1); i > 0 && i + 2 < name.length; i = name.indexOf('__', i + 1)) if (connectionNamed([server as Known], name.slice(0, i))) return name.slice(i + 2);
  return raw;
}

/**
 * A tool's name to read. `server` and `serverId`: the connection, where the call
 * says it. `connections`: those of the workspace the call was made in.
 */
export function toolName(raw: string, { server, serverId, connections = NONE }: { server?: string | null; serverId?: string | null; connections?: Connections } = {}): ToolName {
  const index = indexOf(connections);
  const key = `${raw}\0${server ?? ''}\0${serverId ?? ''}`;
  let known = index.names.get(key);
  if (!known) {
    known = nameOf(raw, server || null, serverId || null, index);
    if (index.names.size > 2000) index.names.clear();
    index.names.set(key, known);
  }
  return known;
}

function nameOf(raw: string, server: string | null, serverId: string | null, { list, shared }: Index): ToolName {
  const byId = serverId ? list.find((c) => c.id === serverId) : undefined;
  // Where the call says whose tool it is, the tool's own text has no say in it.
  const told = server !== null || !!byId;
  const split = told ? null : parts(raw, list);
  const from = split?.server ?? server;
  const connection = byId ?? (from ? connectionNamed(list, from) : undefined);
  const tool = told ? withoutServer(raw, connection ?? { id: '', key: slug(translit(server!)) }) : (split?.tool ?? raw);
  const make = (service: string | null, action: string, mark: Mark, markKey: string, markName: string): ToolName => {
    const said = action || cut(plain(raw), 80) || 'Unnamed tool';
    return { service, action: said, label: service ? `${service} · ${said}` : said, raw: visible(raw), mark, markKey, markName };
  };

  if (from !== null || connection) {
    const called = from ?? '';
    if (!connection && OUR_SERVER.test(slug(called))) return make('AgentArea', ourWords(tool), { kind: 'agentarea' }, 'agentarea', 'AgentArea');
    const brand = connection ? connection.brand : brandNamed(called);
    const service = brand && !shared.has(brand) ? brand.name : serviceName(connection?.name ?? called.replace(ORIGIN, ''));
    // "github_search_issues" of GitHub
    const short = brand ? tool.replace(new RegExp(`^${slug(brand.name)}[_-](?=.)`, 'i'), '') : tool;
    const mark: Mark = brand?.glyph ? { kind: 'glyph', glyph: brand.glyph } : brand?.file ? { kind: 'served', file: brand.file } : { kind: 'initials' };
    return make(service, words(short), mark, `service:${service}`, service);
  }

  const builtin = own(BUILTIN, tool.toLowerCase().replace(/[_-]/g, ''));
  if (builtin) return make(null, builtin[0], { kind: 'builtin', icon: builtin[1] }, `builtin:${builtin[1]}:${builtin[0]}`, builtin[0]);
  const other = /^delegate_to_(.+)$/.exec(tool);
  if (other) return make(null, `Delegate to ${words(other[1])}`, { kind: 'builtin', icon: 'agent' }, 'builtin:agent', 'Subagent');
  if (/^browser(_|$)/i.test(tool)) return make('Browser', words(tool.replace(/^browser_?/i, '')) || 'Use', { kind: 'builtin', icon: 'browser' }, 'builtin:browser', 'Browser');
  if (OURS.test(tool) || OURS.test(tool.replace(/^mcp__agentarea(_secrets|_data)?__/, ''))) return make('AgentArea', ourWords(tool), { kind: 'agentarea' }, 'agentarea', 'AgentArea');
  return make(null, words(tool), { kind: 'builtin', icon: 'tool' }, 'builtin:tool', 'Other tools');
}

/* ── Arguments ────────────────────────────────────────────── */

function parse(text: string): unknown {
  if (!/^\s*[{["]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const PATHS = ['file_path', 'path', 'notebook_path', 'filename', 'file', 'prefix'];
const SEARCHED = ['query', 'q', 'queryText', 'search', 'search_query', 'jql', 'pattern', 'sql'];
/** What says most, first things first. */
const TELLING = ['command', 'cmd', ...PATHS, 'url', 'uri', 'href', ...SEARCHED, 'title', 'subject', 'name', 'skill', 'agent', 'description', 'project', 'channel', 'to', 'text', 'message', 'prompt', 'reason'];
/** Where another argument says more than that order has it. By the name without its server, in lower case. */
const FIRST: Record<string, string[]> = {
  grep: ['pattern'], glob: ['pattern'], webfetch: ['url'], websearch: ['query'], web_search: SEARCHED,
  task: ['description'], agent: ['description'], skill: ['skill'], activate_skill: ['skill', 'name', 'skill_name'],
  create_issue: ['title'], create_pull_request: ['title'], list_tasks: ['project'], send_message: ['channel', 'to'],
};
const MONO = new Set(['command', 'cmd', 'pattern', 'sql', 'jql', 'url', 'uri', 'href', ...PATHS]);

export interface ToolArg {
  text: string;
  /** code, a path or an address */
  mono: boolean;
  path?: boolean;
}

const LEFT_OUT = '[left out]';
/** The value under one of `keys`, the nearest first: some APIs wrap theirs ({"body": {"query": …}}). */
function find(args: Record<string, unknown>, keys: string[]): [string, string] | null {
  let level = [args];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    for (const key of keys)
      for (const o of level) {
        const v = own(o, key);
        if (typeof v === 'string' && v.trim() && v !== LEFT_OUT) return [key, v];
      }
    level = level.flatMap((o) => Object.values(o).map(record).filter((v) => v !== null)).slice(0, 20);
  }
  return null;
}

/** One line of it, without secrets. They go first: half of one isn’t told any more. */
const line = (text: string) => cut(plain(hideSecrets(text.slice(0, 2000)).text), 200);

function shown(key: string, value: string): ToolArg {
  const mono = MONO.has(key);
  if (/^https?:\/\//i.test(value) && URL.canParse(value)) {
    const { protocol, host, pathname } = new URL(value);
    return { text: line(`${protocol}//${host}${pathname === '/' ? '' : pathname}`).replace(/^https?:\/\//, ''), mono: true };
  }
  if (key === 'command' || key === 'cmd') {
    const lines = value.slice(0, 4000).split('\n');
    return { text: line(lines.find((l) => l.trim() && !l.trim().startsWith('#')) ?? lines[0]), mono };
  }
  return { text: line(value), mono, ...(PATHS.includes(key) && { path: true }) };
}

function argOf(tool: string, text: string): ToolArg | null {
  const input = parse(text);
  if (typeof input === 'string') return input.trim() && !/^\s*(?:[{[]|null$)/.test(input) ? shown(/^(bash|shell)$/i.test(tool) ? 'command' : /^https?:/i.test(input) ? 'url' : '', input) : null;
  const args = record(clean(input));
  if (!args) return null;
  const first = own(FIRST, tool.toLowerCase());
  const told = (first && find(args, first)) ?? find(args, ['command', 'cmd', ...PATHS, 'url']);
  if (told) return shown(...told);
  const { owner, repo } = args;
  if (typeof repo === 'string' && repo) return { text: line(typeof owner === 'string' && owner ? `${owner}/${repo}` : repo), mono: true };
  const other = find(args, TELLING);
  if (other) return shown(...other);
  for (const [key, v] of Object.entries(args)) {
    if ((typeof v !== 'string' || !v.trim() || v === LEFT_OUT) && typeof v !== 'number' && typeof v !== 'boolean') continue;
    // An id is told by its beginning.
    if (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v)) return { text: v.slice(0, 8), mono: true };
    return { text: line(`${words(key).toLowerCase()}: ${v}`), mono: false };
  }
  return null;
}

/* ── Calls ────────────────────────────────────────────────── */

export interface ToolCall {
  name: ToolName;
  arg: ToolArg | null;
}

interface Meant {
  tool: string;
  text: string;
  server?: string;
  serverId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
/** Its answer begins with the connection's name; the call itself has only the id. */
const ANSWERED_BY = /^\s*\{"connector":\s*("(?:[^"\\]|\\.)*")/;

/** AgentArea's `call_tool`, `tools_call` and `tools_call_read` run another tool: that one is meant. */
function meant(m: Message): Meant {
  const tool = m.tool ?? 'tool';
  const as: Meant = { tool, text: m.text, server: m.server?.name, serverId: m.server?.id };
  if (tool === 'call_tool') {
    const args = record(parse(m.text));
    return typeof args?.tool_name === 'string' && args.tool_name ? { ...as, tool: args.tool_name, text: JSON.stringify(args.arguments ?? {}) } : as;
  }
  if (!/(?:^|__|\.)tools_call(?:_read)?$/.test(tool)) return as;
  const from = parts(tool, [])?.server;
  // Someone else's tool may have that name too.
  if (from && !OUR_SERVER.test(slug(from))) return as;
  const args = record(parse(m.text));
  if (typeof args?.tool !== 'string' || !args.tool || typeof args.connector !== 'string' || !args.connector) return as;
  const answered = ANSWERED_BY.exec(m.result ?? '');
  const byId = UUID.test(args.connector);
  const name = answered ? parse(answered[1]) : byId ? undefined : args.connector;
  return {
    tool: args.tool,
    text: JSON.stringify(args.arguments ?? {}),
    server: typeof name === 'string' ? name : undefined,
    serverId: byId ? args.connector : undefined,
  };
}

export function callName(m: Message, connections?: Connections): ToolName {
  const { tool, server, serverId } = meant(m);
  return toolName(tool, { server, serverId, connections });
}

const args = new WeakMap<Message, ToolArg | null>();
/** Read from what may be a long text: only for calls on screen. */
export function callArg(m: Message): ToolArg | null {
  let arg = args.get(m);
  if (arg === undefined) {
    const { tool, text } = meant(m);
    args.set(m, (arg = argOf(parts(tool, [])?.tool ?? tool, text)));
  }
  return arg;
}

export const hasFailed = (m: Message) => !!m.failed || (m.failed === undefined && !!m.result && /^\s*<tool_use_error>/.test(m.result));

/** All a call was given, but what it says about itself. */
export function givenTo(m: Message): string {
  const { tool, text } = meant(m);
  const input = record(parse(text));
  if (!input || !/^(bash|shell|exec_command)$/i.test(tool)) return text;
  const { description: _, ...rest } = input;
  return JSON.stringify(rest);
}

/** Calls of the same tool right after one another belong to one row; commands only when they are the same. */
export function foldCalls(calls: Message[], connections?: Connections): { name: ToolName; calls: Message[] }[] {
  const rows: { name: ToolName; calls: Message[] }[] = [];
  for (const m of calls) {
    const name = callName(m, connections);
    const last = rows[rows.length - 1];
    if (last?.name === name && (name.mark.kind !== 'builtin' || name.mark.icon !== 'terminal' || givenTo(last.calls[0]) === givenTo(m))) last.calls.push(m);
    else rows.push({ name, calls: [m] });
  }
  return rows;
}

/** What a group used, most used first; what has no look of its own comes last. */
export function usedMarks(rows: { name: ToolName; calls: Message[] }[]): { name: ToolName; count: number }[] {
  const by = new Map<string, { name: ToolName; count: number }>();
  for (const { name, calls } of rows) {
    const had = by.get(name.markKey);
    if (had) had.count += calls.length;
    else by.set(name.markKey, { name, count: calls.length });
  }
  const last = (x: { name: ToolName }) => Number(x.name.markKey === 'builtin:tool');
  return [...by.values()].sort((a, b) => last(a) - last(b) || b.count - a.count);
}

/* ── Approvals ────────────────────────────────────────────── */

/** Exactly a name we know: nearly the same may be someone who wants to be taken for it. */
const EXACT = new Map([...BY_NAME.values()].flatMap((b) => [b.name, slug(b.name)].map((n) => [n.toLowerCase(), b] as const)));
const OUR_OWN = /^agentarea(?:_secrets|_data)?$/;

/** Letters of other alphabets that look like Latin ones. */
const LIKE_LATIN = /[авекмнорстухіїјѕһԁԛԝӏьαβεζηικμνορτυχωϲϳ]/iu;
/** Latin letters, digits and signs that aren't the usual ones but look it. */
const ODD_LATIN = /[ıĸſ\u0250-\u02af\u1d00-\u1dbf\u2010-\u2012\u2212\u2044\u2215\ua730-\ua7ff]/u;

/** The characters in a name that make it look like another one; '' when there are none. */
export function lookalikes(name: string): string {
  const all = [...name].filter((c) => c > '\x7f' && (ODD_LATIN.test(c) || (/[\p{L}\p{N}\p{P}\p{S}]/u.test(c) && /^[\x21-\x7e]+$/.test(c.normalize('NFKC')))));
  const foreign = (word: string) => [...word].filter((c) => /\p{L}/u.test(c) && !/\p{Script=Latin}/u.test(c));
  const words = name.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  // Letters of two alphabets in one word, or none that would give the other alphabet away.
  for (const w of words) if (/\p{Script=Latin}/u.test(w)) all.push(...foreign(w));
  const others = foreign(name);
  if (others.length && others.every((c) => LIKE_LATIN.test(c))) all.push(...others);
  return [...new Set(all)].slice(0, 8).map((c) => `${c} (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`).join(', ');
}

export interface ApprovalName {
  name: string;
  raw: string;
  /** what has to be known about `raw`, which doesn't show it */
  warning: string | null;
}

/**
 * What an agent asks to run: `name` to read, and `raw`, the name as the agent
 * gave it, which has to be shown next to it. `server`: the connection, where
 * the request says it apart from the tool; it goes by its own name.
 */
export function approvalName(tool: string, server?: string | null): ApprovalName {
  const split = server ? null : parts(tool, []);
  const from = server || split?.server;
  const raw = server && !tool.startsWith(`mcp__${server}__`) ? `${visible(server)}: ${visible(tool)}` : visible(tool);
  const like = lookalikes(`${server ?? ''} ${tool}`);
  const warning = like ? `Not the usual letters, though they look it: ${like}.` : null;
  if (!from) return { name: toolName(tool).label, raw, warning };
  const service = EXACT.get(from.toLowerCase())?.name ?? (OUR_OWN.test(from) ? 'AgentArea' : cut(visible(from), 60));
  const action = server ? withoutServer(tool, { id: '', key: slug(translit(server)) }) : split!.tool;
  return { name: `${service} · ${words(action) || cut(visible(action), 80)}`, raw, warning };
}

/** The title of a local agent's request ("Use mcp__github__create_issue"); `raw` where the title is no longer the name itself. */
export function approvalTitle(title: string): { title: string; raw: string | null; warning: string | null } {
  const used = /^Use (\S+?)(?:: (.+))?$/s.exec(title);
  if (!used || !(used[2] || used[1].includes('__'))) return { title: visible(title), raw: null, warning: null };
  const { name, raw, warning } = used[2] ? approvalName(used[2], used[1]) : approvalName(used[1]);
  return { title: `Use ${name}`, raw, warning };
}
