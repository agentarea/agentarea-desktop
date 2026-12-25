/**
 * The catalog of connectors and skills. Signed in, the platform pages, searches
 * and counts it for the workspace; otherwise the same published files are read
 * here, so it can be browsed before signing in.
 */
import { apiRequest, inWorkspace } from './api';
import { POPULAR } from './publicCatalog';

export type CatalogKind = 'connectors' | 'skills';

export interface CatalogEntry {
  /** the platform's id; null when read from the published file */
  id: string | null;
  /** its unique name in the catalog */
  key: string;
  name: string;
  description: string;
  icons: string[];
  category: string | null;
  /** connectors: an HTTP API, connected right here; an MCP server is set up in the web app */
  inApp: boolean;
  /** connectors: the publisher's id of the server, shared by all its packages and addresses */
  source: string;
  /** connectors: where it answers; null for one AgentArea runs */
  endpoint: string | null;
  /** its registry logo, ahead of the guessed ones in `icons` */
  logo: string | null;
  /** tells it from another of the same name */
  origin: string;
  /** connectors: every way to connect the same service, the default first; empty when there is one */
  variants: CatalogEntry[];
  /** what the workspace already made from it */
  connections: { id: string; name: string }[];
  facts: { label: string; value: string }[];
  /** what it asks for when it is set up */
  needs: { name: string; about: string }[];
  /** its website, or a skill's source */
  link: string | null;
}

export interface CatalogPage {
  items: CatalogEntry[];
  total: number;
  categories: { value: string; count: number }[];
}

export interface CatalogQuery {
  /** the workspace to ask; null reads the published files */
  slug: string | null;
  query: string;
  category: string | null;
  offset: number;
  limit: number;
}

const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : []);
/** An https address that parses: some published ones are templates like "https://{host}/mcp". */
const https = (v: unknown): string | null => (typeof v === 'string' && /^https:\/\//i.test(v) && URL.canParse(v) ? v : null);

const ACRONYMS = new Set(['ai', 'api', 'cli', 'csv', 'docx', 'html', 'json', 'mcp', 'pdf', 'pptx', 'seo', 'sql', 'ui', 'ux', 'xlsx']);
/** "frontend-design--owner-repo--1f2e" → "Frontend Design", as the web app names skills. */
export function skillTitle(name: string, repo = ''): string {
  let head = name.split('--')[0];
  const suffix = `-${repo.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  if (head === name && repo && head.toLowerCase().endsWith(suffix)) head = head.slice(0, -suffix.length);
  const words = head.replace(/[-_]+/g, ' ').trim().split(' ');
  return words.map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ') || name;
}

/** The platform files a skill under these names; the published file has the source's own. */
const SKILL_CATEGORY: Record<string, string> = { agent: 'agents', analysis: 'data', creative: 'design' };

function toSkill(raw: any, spec: any): CatalogEntry {
  const from = spec.provenance ?? {};
  const repo = String(from.repo ?? '');
  const tag = listOf(raw.tags).find((t) => String(t).startsWith('category:'))?.slice(9) as string | undefined;
  const about = String(raw.description ?? '');
  const source = https(spec.source_url);
  const owner = repo.split('/')[0];
  return {
    id: raw.id ? String(raw.id) : null,
    key: String(raw.name),
    // A few were published without a name; the source's folder is it.
    name: skillTitle(
      spec.original_name === 'unknown' ? (source?.split('/').slice(-2)[0] ?? raw.name) : String(spec.original_name ?? raw.name),
      repo,
    ),
    // The published descriptions are cut at 200 characters.
    description: about.length >= 199 && !/[.!?]$/.test(about) ? `${about.trimEnd()}…` : about,
    icons: owner ? [`https://github.com/${owner}.png?size=128`] : [],
    category: raw.category ?? (tag ? (SKILL_CATEGORY[tag] ?? tag) : null),
    inApp: true,
    source: repo,
    endpoint: null,
    logo: null,
    origin: repo,
    variants: [],
    connections: [],
    facts: [
      ...(repo ? [{ label: 'From', value: repo }] : []),
      ...(from.stars ? [{ label: 'Stars', value: Number(from.stars).toLocaleString('en-US') }] : []),
      ...(from.license && from.license !== 'NOASSERTION' ? [{ label: 'License', value: String(from.license) }] : []),
    ],
    needs: [],
    link: source,
  };
}

function toConnector(raw: any, spec: any): CatalogEntry {
  const server = spec.raw_spec ?? {};
  const full = String(server.name ?? raw.name);
  const name = String(server.title ?? spec.title ?? (full.slice(full.lastIndexOf('/') + 1).replace(/[-_]+/g, ' ').trim() || full));
  const type = spec.connection_type;
  const icons = [...listOf(server.icons), ...listOf(spec.icons)].map((i) => https(i?.src));
  const logo = icons.find((u) => u) ?? null;
  const kind = type === 'openapi' ? 'HTTP API' : 'MCP server';
  const site = https(server.websiteUrl) ?? https(server.repository?.url);
  const endpoint = https(spec.url) ?? https(spec.base_url);
  if (endpoint) {
    const host = new URL(endpoint).hostname.replace(/^(api|www|mcp)\./, '');
    icons.push(`https://${host}/favicon.ico`);
  }
  return {
    id: raw.id ? String(raw.id) : null,
    key: String(raw.name),
    name,
    description: String(raw.description ?? ''),
    icons: [...new Set(icons.filter((u): u is string => !!u))],
    category: raw.category ?? server.metadata?.['agentarea:category'] ?? null,
    inApp: type === 'openapi',
    source: full,
    endpoint,
    logo,
    origin: `${kind} · ${endpoint ? new URL(endpoint).hostname : full.replace(/^io\.github\./, '')}`,
    variants: [],
    connections: listOf(raw.workspace_connections).map((c) => ({ id: String(c.id), name: String(c.name) })),
    facts: [
      { label: 'Type', value: kind },
      { label: 'Runs', value: type === 'command' || type === 'docker' ? 'On AgentArea' : 'At the vendor' },
    ],
    needs: listOf(spec.env_schema)
      .filter((f) => f?.isRequired ?? f?.required)
      .map((f) => ({ name: String(f.name), about: String(f.description ?? '') })),
    link: site,
  };
}

const toEntry = (kind: CatalogKind, raw: any, spec: any) => (kind === 'skills' ? toSkill(raw, spec) : toConnector(raw, spec));

/** Hosts that give each customer a name of its own: sharing one says nothing about who runs it. */
const SHARED_HOSTS = /(^|\.)(onrender\.com|vercel\.app|netlify\.app|workers\.dev|pages\.dev|herokuapp\.com|fly\.dev|run\.app|railway\.app|azurewebsites\.net|amazonaws\.com|github\.io|ngrok\.app|supabase\.co|hf\.space|smithery\.ai)$/;

/** "mcp.stripe.com" → "stripe.com": whose service answers there. */
function vendor(endpoint: string | null): string | null {
  if (!endpoint) return null;
  const host = new URL(endpoint).hostname;
  if (SHARED_HOSTS.test(host)) return host;
  return host.split('.').slice(/\.(co|com|net|org|gov|ac)\.[a-z]{2}$/.test(host) ? -3 : -2).join('.');
}

/** The same service: one title, and either one publisher's server or one vendor's domain. A title alone proves nothing. */
const sameService = (a: CatalogEntry, b: CatalogEntry) =>
  a.source === b.source || (!!a.endpoint && vendor(a.endpoint) === vendor(b.endpoint));

/** How a way to connect is told from the others: its address, or the package it is run from. */
export const wayOf = (e: CatalogEntry) =>
  e.endpoint ? e.endpoint.replace(/^https:\/\/|\/$/g, '') : e.key.startsWith(`${e.source}/`) ? e.key.slice(e.source.length + 1) : e.source;

const RANK = (e: CatalogEntry) => (e.inApp ? 0 : e.endpoint ? 1 : 2);

/** One entry per service: an API and an MCP server of one vendor, or a server's packages, become ways to connect it. */
export function mergeWays(list: CatalogEntry[]): CatalogEntry[] {
  const groups: CatalogEntry[][] = [];
  const byName = new Map<string, CatalogEntry[][]>();
  for (const e of list) {
    const name = e.name.trim().toLowerCase();
    const same = byName.get(name) ?? [];
    byName.set(name, same);
    const ways = e.variants.length ? e.variants : [e];
    const group = same.find((g) => g.some((x) => ways.some((w) => sameService(x, w))));
    if (group) group.push(...ways);
    else {
      const fresh = [...ways];
      same.push(fresh);
      groups.push(fresh);
    }
  }
  return groups.map((group) => {
    if (group.length === 1) return group[0];
    // What connects in the app first, then what the vendor runs, then packages.
    const ways = [...group].sort((a, b) => RANK(a) - RANK(b));
    const best = ways[0];
    return {
      ...best,
      logo: ways.find((w) => w.logo)?.logo ?? null,
      icons: [...new Set([...ways.flatMap((w) => w.logo ?? []), ...ways.flatMap((w) => w.icons)])],
      connections: [...new Map(ways.flatMap((w) => w.connections).map((c) => [c.id, c])).values()],
      variants: ways,
    };
  });
}

const PUBLISHED = 'https://agentarea-mcp-registry.s3.amazonaws.com/registry/system/';
const FILES = { connectors: ['mcp-servers.json', 'servers'], skills: ['skills.json', 'skills'] } as const;
const published: Partial<Record<CatalogKind, Promise<CatalogEntry[]>>> = {};

function readPublished(kind: CatalogKind): Promise<CatalogEntry[]> {
  const [file, field] = FILES[kind];
  const load = (published[kind] ??= (async () => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const res = await fetch(PUBLISHED + file);
    if (!res.ok) throw new Error(`The catalog failed to load (${res.status})`);
    return listOf((await res.json())[field]).map((x) => toEntry(kind, x, { ...x, ...(x.json_spec ?? {}) }));
  })());
  // A failed load isn't kept.
  load.catch(() => delete published[kind]);
  return load;
}

async function browsePublished(kind: CatalogKind, o: CatalogQuery): Promise<CatalogPage> {
  const q = o.query.trim().toLowerCase();
  const all = await readPublished(kind);
  // By name first, then by description; the catalog's own order within each.
  const named = q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;
  const every = q ? [...named, ...all.filter((c) => !named.includes(c) && c.description.toLowerCase().includes(q))] : named;
  const found = kind === 'connectors' ? mergeWays(every) : every;
  const counts = new Map<string, number>();
  for (const c of found) if (c.category) counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
  const shown = o.category ? found.filter((c) => c.category === o.category) : found;
  return {
    items: shown.slice(o.offset, o.offset + o.limit),
    total: shown.length,
    categories: [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count),
  };
}

/**
 * The logo of the service answering at `endpoint`, for a connection whose own
 * record has none. By address, else by host if all it serves share one logo.
 */
export async function logoAt(endpoint: string): Promise<string | null> {
  const plain = (u: string) => u.replace(/[?#].*$/, '').replace(/\/$/, '');
  const known = (await readPublished('connectors')).filter((e) => e.logo && e.endpoint);
  const exact = known.find((e) => plain(e.endpoint!) === plain(endpoint));
  if (exact) return exact.logo;
  const { hostname } = new URL(endpoint);
  const logos = new Set(known.filter((e) => new URL(e.endpoint!).hostname === hostname).map((e) => e.logo));
  return logos.size === 1 ? [...logos][0] : null;
}

/** One page of the catalog. */
export async function browseCatalog(kind: CatalogKind, o: CatalogQuery): Promise<CatalogPage> {
  if (!o.slug) return browsePublished(kind, o);
  const p = new URLSearchParams({
    registry_type: kind === 'skills' ? 'skills' : 'mcp_servers',
    limit: String(o.limit),
    offset: String(o.offset),
  });
  if (o.query.trim()) p.set('q', o.query.trim());
  if (o.category) p.set('category', o.category);
  const res = await apiRequest(`${inWorkspace(o.slug)}/registries/catalog/browse?${p}`);
  if (!res.ok) throw new Error(`The catalog failed to load (${res.status})`);
  const body = await res.json();
  const items = listOf(body.items).map((x) => toEntry(kind, x, x.spec ?? {}));
  return { items, total: Number(body.total ?? items.length), categories: listOf(body.categories) };
}

/** Well-known connectors, there before anything has loaded. */
export const POPULAR_ENTRIES: CatalogEntry[] = POPULAR.map((c) => ({
  id: null,
  key: c.name,
  name: c.name,
  description: c.description,
  icons: c.icon ? [c.icon] : [],
  category: null,
  inApp: false,
  source: c.name,
  endpoint: null,
  logo: c.icon || null,
  origin: '',
  variants: [],
  connections: [],
  facts: [],
  needs: [],
  link: null,
}));

/** Copy a catalog skill into the workspace; its id there. Adding it twice gives the same one. */
export async function addSkill(slug: string, itemId: string): Promise<string> {
  const res = await apiRequest(`${inWorkspace(slug)}/skills/${encodeURIComponent(itemId)}/install`, { method: 'POST' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `The skill couldn’t be added (${res.status})`);
  return String(body.id);
}
