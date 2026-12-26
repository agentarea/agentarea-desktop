/**
 * AgentArea REST client. Uses Tauri's http (no CORS) with the Bearer token from
 * the session. Endpoints verified against the running backend OpenAPI.
 */
import { cloudSays } from './approvalFacts';
import { cleanText } from './clean';
import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/app-bridge';
import { EXTENSION_ID } from '@modelcontextprotocol/ext-apps/server';
import { resolveLinkTool, uiResourceUri, visibility, type LinkTool } from './appLinks';
import { config } from './config';
import { accountKey, sameAccount } from './account';
import { stableHash } from './avatar';
import { hideFailed, canBeOver, notHidden, noteDone, showFailed, stillStopped } from './failed';
import { inTime } from './inTime';
import { useInboxScope } from './inboxScope';
import { freshAccessToken } from './session';

/** Active workspace (org) for every request; null = the user's default. */
let workspaceRef: string | null = null;
export function setWorkspaceRef(ref: string | null) {
  workspaceRef = ref;
}
export function getWorkspaceRef(): string | null {
  return workspaceRef;
}

/** Workspace id → slug, from the last listWorkspaces(); the API addresses workspaces by slug. */
const slugs = new Map<string, string>();

/**
 * The API names the workspace in the path only (`/v1/workspaces/{slug}/...`;
 * the old X-AgentArea-Workspace header is retired and ignored). Every `/v1/...`
 * call except the workspace list itself, `/v1/me/` and `/v1/pricing/` is scoped to the active workspace.
 */
function scoped(path: string): string {
  if (!workspaceRef || !path.startsWith('/v1/') || path.startsWith('/v1/me/') || path.startsWith('/v1/pricing/') || path === '/v1/workspaces' || path.startsWith('/v1/workspaces/') || path.startsWith('/v1/workspaces?'))
    return path;
  const slug = slugs.get(workspaceRef) ?? workspaceRef;
  return `/v1/workspaces/${encodeURIComponent(slug)}${path.slice(3)}`;
}
import type { CatalogItem } from '../data';

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const res = await apiRequest(path, init);
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} failed (${res.status})`);
  return res;
}

/**
 * Like apiFetch, but hands back non-2xx responses instead of throwing. The
 * token is renewed before it expires; a 401 gets one forced refresh and retry.
 */
export async function apiRequest(path: string, init?: RequestInit, /** `left`: the server may have it, also when this throws */ way?: { left: boolean }): Promise<Response> {
  // Where it goes is settled now: the server, the workspace or the account may
  // change while the token is renewed, and none may get what was meant for another.
  const url = `${config.apiBaseUrl}${scoped(path)}`;
  const same = sameAccount();
  const token = async (force?: boolean) => {
    const t = await freshAccessToken(force);
    if (!same()) throw new Error('The account changed before this was sent.');
    return t;
  };
  const go = (t: string | null) => {
    if (way) way.left = navigator.onLine;
    return send(url, init, t);
  };
  const res = await go(await token());
  if (way && res.status === 401) way.left = false;
  if (res.status !== 401 || !same()) return res;
  const renewed = await token(true);
  return renewed ? go(renewed) : res;
}

async function send(url: string, init: RequestInit | undefined, token: string | null): Promise<Response> {
  const { fetch } = await import('@tauri-apps/plugin-http');
  if (import.meta.env.DEV) console.debug(`[api] ${init?.method ?? 'GET'} ${url}`);
  return fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  /** Presigned, lives an hour; refetched with the list on every connect. */
  logoUrl: string | null;
  /** the user's own one */
  personal?: boolean;
}

/** GET /v1/workspaces — every workspace (org) the user belongs to. */
export async function listWorkspaces(): Promise<Workspace[]> {
  const raw: any[] = await (await apiFetch('/v1/workspaces')).json();
  const list = raw.map((w) => ({
    id: String(w.id),
    slug: String(w.slug ?? w.id),
    name: String(w.name ?? w.slug ?? w.id),
    logoUrl: typeof w.logo_url === 'string' && w.logo_url ? w.logo_url : null,
    personal: !!w.owner_user_id && w.owner_user_id === w.id,
  }));
  for (const w of list) slugs.set(w.id, w.slug);
  return list;
}

function items(raw: any): any[] {
  return Array.isArray(raw) ? raw : (raw.items ?? raw.agents ?? raw.data ?? []);
}

function toCatalogItem(x: any): CatalogItem {
  return { id: String(x.id), name: x.name ?? x.display_name ?? String(x.id), description: x.description ?? undefined };
}

/**
 * One connection (`/v1/connections/`), its kind's own fields (`mcp` or
 * `openapi`) lifted to the top level next to the common ones.
 */
function flatConnection(c: any): any {
  return { ...(c.mcp ?? {}), ...(c.openapi ?? {}), ...c };
}

const CONNECTIONS_PAGE = 100;

/** Every connection of a workspace (the active one without `slug`), all pages. */
export async function listConnections(opts: { kind?: 'mcp' | 'openapi'; slug?: string } = {}): Promise<any[]> {
  const base = opts.slug ? `/v1/workspaces/${encodeURIComponent(opts.slug)}/connections/` : '/v1/connections/';
  const all: any[] = [];
  for (;;) {
    const q = new URLSearchParams({ limit: String(CONNECTIONS_PAGE), offset: String(all.length) });
    if (opts.kind) q.set('kind', opts.kind);
    const page = items(await (await apiFetch(`${base}?${q}`)).json());
    all.push(...page.map(flatConnection));
    if (page.length < CONNECTIONS_PAGE) return all;
  }
}

/**
 * Id and name of every MCP connection in that workspace (plugin backends
 * match `server.cloud.instance` against the name).
 */
export async function listWorkspaceMcpInstances(slug: string): Promise<{ id: string; name: string }[]> {
  const raw = await listConnections({ kind: 'mcp', slug });
  return raw.map((i: any) => ({ id: String(i.id), name: String(i.name ?? '') }));
}

/** GET /v1/agents/ — the cloud agents a session can delegate to. */
export async function listAgents(place = '/v1'): Promise<CatalogItem[]> {
  return items(await (await apiFetch(`${place}/agents/`)).json()).map((a: any) => ({ ...toCatalogItem(a), bundle: a.bundle ?? undefined }));
}

/** First icon URL declared by a registry ServerJSON spec (`icons[0].src`). */
function firstIcon(spec: any): string | undefined {
  const src = Array.isArray(spec?.icons) ? spec.icons[0]?.src : undefined;
  return typeof src === 'string' && src ? src : undefined;
}

/** Two letters from the domain of an API, as the web app shows it. */
function domainInitials(url: unknown, name: unknown): string {
  const named = String(name ?? '').slice(0, 2).toUpperCase() || 'API';
  try {
    const labels = new URL(String(url)).hostname.replace(/^api\./, '').replace(/^www\./, '').split('.').filter(Boolean);
    return (labels.length > 1 ? labels[labels.length - 2] : labels[0])?.slice(0, 2).toUpperCase() || 'API';
  } catch {
    return named;
  }
}

/** `https://host/favicon.ico` for the service an endpoint points at (api./mcp. stripped). */
function favicon(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const host = new URL(url).hostname;
    const site = host.replace(/^(api|www|mcp)\./, '');
    return `https://${site.includes('.') ? site : host}/favicon.ico`;
  } catch {
    return undefined;
  }
}

/** The specs these were made from, by id: the whole catalog is far longer than a page. */
async function specsOf(instances: any[], place = '/v1'): Promise<Map<string, any>> {
  const ids = [...new Set(instances.flatMap((i) => (i.server_spec_id ? [String(i.server_spec_id)] : [])))];
  const specs = new Map<string, any>();
  for (let i = 0; i < ids.length; i += CONNECTIONS_PAGE) {
    const q = new URLSearchParams({ page_size: String(CONNECTIONS_PAGE) });
    for (const id of ids.slice(i, i + CONNECTIONS_PAGE)) q.append('ids', id);
    for (const s of items(await (await apiFetch(`${place}/mcp-servers/?${q}`)).json())) specs.set(String(s.id), s);
  }
  return specs;
}

/**
 * The workspace's connections, MCP servers and HTTP APIs alike (a client takes
 * either). The logo is the connection's own, else that of the catalog item it was
 * made from, else (`logoFrom`, see logos.ts) of the catalog's service at its
 * address, then the host's favicon. The UI falls back to initials.
 */
export async function listMcpInstances(/** another workspace than the open one */ slug?: string): Promise<CatalogItem[]> {
  const instances = await listConnections({ slug });
  // Specs only add icons; a failure here must not hide the instances.
  const specs = await specsOf(instances, slug ? inWorkspace(slug) : undefined).catch(() => new Map<string, any>());
  return instances.map((inst: any) => {
    const spec = specs.get(String(inst.server_spec_id));
    const endpoint = inst.endpoint_url ?? inst.json_spec?.url ?? inst.json_spec?.remotes?.[0]?.url ?? spec?.remote_url ?? inst.base_url;
    const logo = inst.icon_url || firstIcon(inst.json_spec) || firstIcon(spec?.json_spec);
    return {
      ...toCatalogItem(inst),
      icons: [logo, favicon(endpoint)].filter((x): x is string => !!x),
      fallback: inst.openapi ? domainInitials(inst.base_url, inst.name) : 'mcp',
      catalogId: inst.registry_item_id ?? spec?.registry_item_id ?? undefined,
      logoFrom: !logo && favicon(endpoint) ? String(endpoint) : undefined,
    };
  });
}

/**
 * GET /v1/skills. The API merges the workspace's own skills with the platform's
 * built-in catalog, which is the same in every workspace; `builtin` marks those.
 * A non-catalog skill from another workspace would be a scoping bug, so it is
 * dropped (and logged) rather than shown.
 */
export async function listSkills(/** another workspace than the open one */ other?: { id: string; slug: string }): Promise<CatalogItem[]> {
  // Taken before the answer: the user may move on meanwhile.
  const of = other?.id ?? workspaceRef;
  const raw = items(await (await apiFetch(`${other ? inWorkspace(other.slug) : '/v1'}/skills?page_size=100`)).json());
  return raw
    .filter((s: any) => {
      const foreign = !s.is_catalog && of && s.workspace_id && s.workspace_id !== of;
      if (foreign) console.warn('skill from another workspace dropped', s.id, s.workspace_id);
      return !foreign;
    })
    .map((s: any) => ({ ...toCatalogItem(s), builtin: !!s.is_catalog, catalogId: s.registry_item_id ?? undefined }));
}

export interface Client {
  id: string;
  mcpEndpointUrl: string;
}

/** POST /v1/clients/ — one client per desktop session. `place`: the thread's workspace path. */
export async function createClient(name: string, place = '/v1'): Promise<Client> {
  const res = await apiFetch(`${place}/clients/`, {
    method: 'POST',
    body: JSON.stringify({ name, kind: 'desktop' }),
  });
  const c = await res.json();
  return { id: String(c.id), mcpEndpointUrl: c.mcp_endpoint_url };
}

export async function deleteClient(clientId: string, place = '/v1'): Promise<void> {
  await apiFetch(`${place}/clients/${clientId}`, { method: 'DELETE' });
}

type Member = 'connections' | 'skills';

export async function addClientMember(clientId: string, member: Member, id: string, place = '/v1'): Promise<void> {
  await apiFetch(`${place}/clients/${clientId}/${member}`, { method: 'POST', body: JSON.stringify({ id }) });
}

export async function removeClientMember(clientId: string, member: Member, id: string, place = '/v1'): Promise<void> {
  await apiFetch(`${place}/clients/${clientId}/${member}/${id}`, { method: 'DELETE' });
}

// ── MCP Apps ─────────────────────────────────────────────────────────────────
// Tools whose MCP server ships a UI resource (`ui://…`), rendered by McpAppFrame.

export interface McpApp {
  instance_id: string;
  instance_name: string;
  tool_name: string;
  title: string | null;
  description: string;
  resource_uri: string;
  /** the entry tool has required arguments; the host has no form for them yet */
  requires_input: boolean;
}

export interface McpAppResource {
  uri: string;
  mime_type: string;
  html: string;
  csp: Record<string, unknown> | null;
  permissions: Record<string, unknown> | null;
  prefers_border: boolean | null;
}

export interface McpAppToolCall {
  name: string;
  arguments: Record<string, unknown>;
  /** "host" for the entry call, "app" for calls the app makes itself */
  caller: 'host' | 'app';
}

export interface McpAppToolCallResult {
  content: unknown[];
  structured_content: unknown;
  is_error: boolean;
}

/** Like apiFetch + json(), but the error carries the API's `detail` message. */
async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiRequest(path, init);
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(detail || `${init?.method ?? 'GET'} ${path} failed (${res.status})`);
  }
  return res.json();
}

/**
 * GET /v1/connections/{id} — the tools the connection advertised when
 * verified (the web app reads the same list), with input schemas and `_meta.ui`.
 * In the open workspace unless another is named.
 */
export async function listMcpInstanceTools(instanceId: string, workspaceId?: string): Promise<unknown[]> {
  const place = workspaceId ? workspacePath(workspaceId) : '/v1';
  const inst = flatConnection(await apiJson(`${place}/connections/${encodeURIComponent(instanceId)}`));
  const raw = inst.tools?.length ? inst.tools : inst.json_spec?.available_tools;
  return Array.isArray(raw) ? raw : [];
}

/**
 * The workspace's MCP Apps: entry tools (model-visible, with a `ui://` resource)
 * of its MCP server instances, read from the tools each connection advertised.
 */
export async function listMcpApps(): Promise<McpApp[]> {
  const instances = await listConnections({ kind: 'mcp' });
  return instances.flatMap((inst: any) => {
    const raw = inst.tools?.length ? inst.tools : inst.json_spec?.available_tools;
    const tools: LinkTool[] = Array.isArray(raw) ? raw : [];
    return tools.flatMap((tool: any) => {
      const resource = uiResourceUri(tool);
      if (!resource || !visibility(tool).includes('model')) return [];
      const required = tool.inputSchema?.required ?? tool.input_schema?.required;
      return [
        {
          instance_id: String(inst.id),
          instance_name: String(inst.name ?? inst.id),
          tool_name: String(tool.name),
          title: tool.title ?? tool.annotations?.title ?? null,
          description: String(tool.description ?? ''),
          resource_uri: resource,
          requires_input: Array.isArray(required) && required.length > 0,
        },
      ];
    });
  });
}

/**
 * One MCP session with a connection through the platform's governed proxy
 * (`/v1/mcp/{instance_id}/mcp`), which owns access control, governance and
 * credential injection, as the web app's MCP Apps host does. It belongs to the
 * account it was asked for (`same`): nothing in it goes out as anyone else.
 */
async function withMcpConnection<T>(instanceId: string, run: (client: McpClient) => Promise<T>, same = sameAccount()): Promise<T> {
  const url = new URL(`${config.apiBaseUrl}/v1/mcp/${encodeURIComponent(instanceId)}/mcp`);
  const { fetch } = await import('@tauri-apps/plugin-http');
  const authorized = async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = await freshAccessToken();
    if (!same()) throw new Error('The account changed before this was sent.');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(String(url), { ...init, headers });
  };
  const transport = new StreamableHTTPClientTransport(url, { fetch: authorized });
  const client = new McpClient(
    { name: 'AgentArea Desktop MCP Apps host', version: '0.1.0' },
    {
      capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } },
      versionNegotiation: { mode: 'auto' },
    },
  );
  await client.connect(transport);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function decodeBase64Utf8(value: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
}

/** The app's HTML and its declared CSP, read as the `ui://` resource it names. */
export async function readMcpAppResource(instanceId: string, uri: string): Promise<McpAppResource> {
  const result = await withMcpConnection(instanceId, (client) => client.readResource({ uri }));
  if (result.contents.length !== 1) throw new Error('MCP UI resource must contain exactly one content item');
  const content: any = result.contents[0];
  if (content.mimeType !== RESOURCE_MIME_TYPE)
    throw new Error(`MCP UI resource must use MIME type "${RESOURCE_MIME_TYPE}"; received "${content.mimeType}"`);
  const html =
    typeof content.blob === 'string' ? decodeBase64Utf8(content.blob) : typeof content.text === 'string' ? content.text : null;
  if (html === null) throw new Error('MCP UI resource must provide text or a base64 blob');
  const ui = content._meta?.ui ?? {};
  return {
    uri: content.uri || uri,
    mime_type: content.mimeType,
    html,
    csp: ui.csp ?? null,
    permissions: ui.permissions ?? null,
    prefers_border: ui.prefersBorder ?? null,
  };
}

/**
 * Call a tool for an app. The host opens only entry tools; an app may call
 * only tools visible to apps. The proxy then governs the call itself.
 */
export async function callMcpAppTool(instanceId: string, call: McpAppToolCall, workspaceId?: string): Promise<McpAppToolCallResult> {
  const same = sameAccount();
  const tools = await listMcpInstanceTools(instanceId, workspaceId);
  if (!same()) throw new Error('The account changed before this was sent.');
  if (call.caller === 'host') {
    resolveLinkTool(tools, call.name);
  } else {
    const tool = tools.find((t: any) => t?.name === call.name) as LinkTool | undefined;
    if (!tool) throw new Error(`Tool "${call.name}" is not exposed by this connection`);
    if (!visibility(tool).includes('app')) throw new Error(`Tool "${call.name}" is not callable from an MCP App`);
  }
  const result: any = await withMcpConnection(
    instanceId,
    (client) => client.callTool({ name: call.name, arguments: call.arguments }),
    same,
  );
  return {
    content: Array.isArray(result.content) ? result.content : [],
    structured_content: result.structuredContent ?? null,
    is_error: Boolean(result.isError),
  };
}

/** Something in AgentArea that waits on a person: a task, or a tool call held for approval. */
export interface CloudInboxItem {
  /** a task, or a connector call an agent outside AgentArea wants to make */
  kind: 'task' | 'tool_call';
  /** the task's or the held call's id */
  taskId: string;
  /** null from a server without /v1/me/inbox: the open workspace */
  workspaceId: string | null;
  workspaceSlug: string | null;
  agentId: string;
  agentName: string | null;
  description: string;
  /** of its saved task, or of the trigger that started it */
  name?: string | null;
  /** which of those it was: runs with the same one are listed as one */
  source?: string | null;
  /** the work itself: once a later run with the same one went through, this one is done as well. Null: nothing says so. */
  work?: string | null;
  status: 'waiting_for_approval' | 'waiting_for_input' | 'waiting_for_continuation' | 'blocked' | string;
  createdAt: string;
  escalationId: string | null;
  escalationTool: string | null;
  /** user id of who started the task */
  createdBy?: string | null;
  /** of the agent it ran on: the same one has the same model */
  agentVersion?: number | null;
  /** what it failed for is over: the agent's model has worked since */
  causeOver?: boolean;
  /** which limit a task stopped at */
  failureReason?: string | null;
  /** failed ones: why, without credentials; not to be shown as anything but text */
  error?: string | null;
  /** held calls: what exactly would run, and why it is held */
  call?: { connector: string; tool: string; arguments: unknown; reason: string | null; policy: string | null; expiresAt: string | null };
}

/** The platform writes the trigger's name itself; what an event says of itself is in `trigger_data`, and never a name. */
function startedBy(t: any): Pick<CloudInboxItem, 'name' | 'source' | 'work'> {
  const { origin_type, origin_id, task_definition_id } = t.provenance ?? {};
  const trigger = origin_type === 'trigger' && typeof t.parameters?.trigger_name === 'string' ? t.parameters.trigger_name.trim() : '';
  const source = task_definition_id ? `task:${task_definition_id}` : trigger && origin_id ? `trigger:${origin_id}` : null;
  return { name: trigger || null, source, work: source && workOfRun(source, origin_type, t.parameters ?? {}) };
}

/** What a trigger writes into the parameters of every run it starts. */
const OF_THE_START = ['trigger_id', 'trigger_type', 'trigger_name', 'trigger_data', 'execution_time', 'fired_by'];
/**
 * A schedule and a saved task repeat the same work as long as they are given the
 * same. What an event starts works on that event: the next one is other work.
 */
function workOfRun(source: string, origin: unknown, parameters: Record<string, unknown>): string | null {
  const { trigger_type, trigger_data, fired_by } = parameters;
  if ((origin === 'trigger' || trigger_type) && trigger_type !== 'cron') return null;
  // Started by hand with data of its own.
  if (fired_by && trigger_data) return null;
  const given = JSON.stringify(Object.entries(parameters).filter(([k]) => !OF_THE_START.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
  // It is kept on this computer: not the inputs themselves.
  return `${source}:${given.length}:${stableHash(given)}:${stableHash([...given].reverse().join(''))}`;
}

/** Names of the saved tasks, by account and workspace. */
const saved = new Map<string, { at: number; names: Map<string, string> }>();
/** Not asked again for a saved task that wasn't in the list. */
const SAVED_MS = 5 * 60_000;

/** The same items under the names of their saved tasks: one request per workspace, and only for names not known yet. */
async function withNames(items_: CloudInboxItem[]): Promise<CloudInboxItem[]> {
  const idOf = (i: CloudInboxItem) => (i.source?.startsWith('task:') ? i.source.slice(5) : null);
  const keyOf = (i: CloudInboxItem) => `${accountKey()}\n${i.workspaceId ?? workspaceRef}`;
  const places = new Map<string, string>();
  for (const i of items_) {
    const id = idOf(i);
    const known = saved.get(keyOf(i));
    if (id && !known?.names.has(id) && !(known && Date.now() - known.at < SAVED_MS)) places.set(keyOf(i), placeOf(i));
  }
  await Promise.all(
    [...places].map(async ([key, place]) => {
      try {
        const list = items(await (await inTime(apiFetch(`${place}/task-definitions/?limit=1000`), 5000)).json());
        saved.set(key, { at: Date.now(), names: new Map(list.map((d) => [String(d.id), String(d.name ?? '').trim()])) });
      } catch (e) {
        // The trigger's name, or the text, says it too.
        console.warn('loading the names of saved tasks failed:', e);
        saved.set(key, { at: Date.now(), names: saved.get(key)?.names ?? new Map() });
      }
    }),
  );
  return items_.map((i) => {
    const name = saved.get(keyOf(i))?.names.get(idOf(i) ?? '');
    return name ? { ...i, name } : i;
  });
}

export const taskItem = (t: any, workspaceId: string | null = null, workspaceSlug: string | null = null): CloudInboxItem => ({
  kind: 'task',
  taskId: String(t.id),
  workspaceId,
  workspaceSlug,
  agentId: String(t.agent_id),
  agentName: t.agent_name ?? null,
  description: String(t.description ?? ''),
  status: String(t.status),
  createdAt: String(t.created_at),
  escalationId: t.escalation_id ?? null,
  escalationTool: t.escalation_tool_name ?? null,
  createdBy: t.created_by ? String(t.created_by) : null,
  ...(t.status === 'failed' && { error: errorOf(t) }),
  ...(t.status === 'waiting_for_continuation' && { failureReason: t.failure_reason ? String(t.failure_reason) : null }),
  agentVersion: typeof t.agent_version === 'number' ? t.agent_version : null,
  ...startedBy(t),
});

const ERROR_MAX = 4000;
/** Why a task stopped: partly in words of an agent, or of what it read. */
const errorOf = (t: any): string | null => (typeof t.error === 'string' && cleanText(t.error.slice(0, 5 * ERROR_MAX)).trim().slice(0, ERROR_MAX)) || null;

/** How many tasks of one workspace /v1/me/inbox has at most, and the longest page there is. */
const INBOX_PAGE = 200;

/** All pages of a list from page `first` on; each task once, though the pages move while they are read. */
async function pagesOf(path: string, size: number, first = 1): Promise<any[]> {
  const all = new Map<string, any>();
  const still = sameAccount();
  for (let page = first; ; page++) {
    const body = await (await apiFetch(`${path}?page=${page}&page_size=${size}`)).json();
    const list = items(body);
    if (!still()) throw new Error('The account changed meanwhile.');
    for (const t of list) all.set(String(t.id), t);
    const more = typeof body?.total === 'number' ? page * size < body.total : list.length >= size;
    if (!list.length || !more) return [...all.values()];
  }
}

/** Failed runs older than this are left out: the server's list has no such filter. */
const FAILED_MS = 7 * 864e5;
/** The newest of all workspaces together. */
const FAILED_MOST = 300;
/** The inbox is also asked for every few seconds while something works. */
const FAILED_AGAIN_MS = 25_000;
/** With their results these are long, so rarer and fewer. */
const DONE_AGAIN_MS = 5 * 60_000;
const DONE_MOST = 50;
/** The last answers, or the ones on their way, for this account. */
let failedAsked: { of: string; at: number; list: Promise<CloudInboxItem[] | null> } | null = null;
let doneAsked = new Map<string, number>();
/** Ask for them at the next load: one of them goes on. */
export const failedChanged = () => void (failedAsked &&= { ...failedAsked, at: -Infinity });

export const doneChanged = () => doneAsked.clear();

/** GET /v1/me/tasks: the runs that failed lately, why included, in one request; null when that went wrong. */
function askFailed(): Promise<CloudInboxItem[] | null> {
  const of = accountKey();
  if (failedAsked?.of !== of) {
    failedAsked = null;
    doneAsked = new Map();
    useInboxScope.setState({ failed: false });
  }
  if (failedAsked && Date.now() - failedAsked.at < FAILED_AGAIN_MS) return failedAsked.list;
  const still = sameAccount();
  const list = inTime(apiRequest(`/v1/me/tasks?status=failed&top_level=true&limit=${FAILED_MOST}`), 10_000)
    .then(async (res) => {
      if (!res.ok && res.status !== 404) throw new Error(`failed (${res.status})`);
      const all = res.ok ? items(await res.json()) : [];
      if (!still()) return null;
      return all
        .map((x: any) => taskItem(x.task, String(x.workspace_id), String(x.workspace_slug)))
        .filter((i) => i.status === 'failed' && Date.now() - Date.parse(i.createdAt) < FAILED_MS);
    })
    .catch((e) => {
      console.warn('loading the failed tasks failed:', e);
      if (failedAsked?.list === list) failedChanged();
      return null;
    });
  failedAsked = { of, at: Date.now(), list };
  return list;
}

/** What went through lately in the workspaces of these: one request each. */
async function askDone(stopped: CloudInboxItem[]): Promise<void> {
  const due = [...new Set(stopped.flatMap((i) => (i.workspaceSlug ? [i.workspaceSlug] : [])))].filter((w) => Date.now() - (doneAsked.get(w) ?? -Infinity) >= DONE_AGAIN_MS);
  const still = sameAccount();
  await Promise.all(
    due.map(async (w) => {
      doneAsked.set(w, Date.now());
      try {
        const res = await inTime(apiRequest(`/v1/me/tasks?workspace=${encodeURIComponent(w)}&status=completed&top_level=true&limit=${DONE_MOST}`), 15_000);
        if (!res.ok) throw new Error(`failed (${res.status})`);
        const list = items(await res.json());
        if (still()) noteDone(list.map((x: any) => taskItem(x.task, String(x.workspace_id), String(x.workspace_slug))).filter((i) => i.status === 'completed'), stopped);
      } catch (e) {
        // They stay listed until it is known.
        console.warn('loading what went through failed:', e);
      }
    }),
  );
}

/** Let a failed task go on from where it failed; the server takes no others. */
export async function retryTask(item: CloudInboxItem): Promise<void> {
  const still = sameAccount();
  await apiFetch(`${placeOf(item)}/agents/${item.agentId}/tasks/${item.taskId}/retry`, { method: 'POST' });
  if (!still()) return;
  showFailed(item.taskId);
  failedChanged();
  doneChanged();
}

/**
 * Everything that waits on the user, in every workspace they read, newest
 * first: GET /v1/me/inbox, and the tasks stopped at a limit, which it leaves
 * out, as it does the failed ones: while those can't be loaded, the ones already known stay. A server
 * without it answers for the open workspace only.
 */
export async function listInbox(/** the list shown now */ before: CloudInboxItem[] = []): Promise<CloudInboxItem[]> {
  const still = sameAccount();
  const res = await apiRequest('/v1/me/inbox');
  if (res.status === 404) {
    const all = await pagesOf('/v1/inbox/', 100);
    if (still()) useInboxScope.setState({ every: false, partly: [], failed: false });
    return withNames(all.map((t) => taskItem(t)));
  }
  if (!res.ok) throw new Error(`The inbox failed to load (${res.status})`);
  const mine = await res.json();
  const placed = (x: any) => taskItem(x.task, String(x.workspace_id), String(x.workspace_slug));
  const failedNow = askFailed();
  const waiting: CloudInboxItem[] = (mine.tasks ?? []).map(placed);
  // It has only the newest of each workspace: what waits longest may be behind them.
  const partly: string[] = [];
  const full = [...new Set(waiting.map((i) => i.workspaceId!))].filter((of) => waiting.filter((i) => i.workspaceId === of).length >= INBOX_PAGE);
  await Promise.all(
    full.map(async (of) => {
      const known = new Set(waiting.map((i) => i.taskId));
      const slug = waiting.find((i) => i.workspaceId === of)!.workspaceSlug!;
      const rest = await pagesOf(`${inWorkspace(slug)}/inbox/`, INBOX_PAGE, 2).then(
        (l) => l.map((t) => taskItem(t, of, slug)),
        (e) => {
          console.warn('loading the rest of the inbox failed:', e);
          partly.push(of);
          return before.filter((i) => i.workspaceId === of && i.kind === 'task' && i.status !== 'waiting_for_continuation' && i.status !== 'failed');
        },
      );
      waiting.push(...rest.filter((i) => !known.has(i.taskId)));
    }),
  );
  if (still()) useInboxScope.setState({ every: true, partly });
  const stopped = await apiRequest('/v1/me/tasks?status=waiting_for_continuation&top_level=true&limit=1000')
    .then(async (r): Promise<CloudInboxItem[]> => {
      if (r.status === 404) return [];
      if (!r.ok) throw new Error(`failed (${r.status})`);
      return items(await r.json()).map(placed);
    })
    .catch((e) => {
      console.warn('loading the tasks stopped at a limit failed:', e);
      return before.filter((i) => i.status === 'waiting_for_continuation' && !waiting.some((t) => t.taskId === i.taskId));
    });
  // What waits on the user doesn't wait for these: a late answer counts at the next load.
  const soon = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
  const asked = await soon(failedNow, 3000);
  const elsewhere = new Set([...waiting, ...stopped].map((i) => i.taskId));
  const failed = (asked ? notHidden(asked) : before.filter((i) => i.status === 'failed')).filter((i) => !elsewhere.has(i.taskId));
  const over = [...waiting.filter((i) => i.status === 'blocked'), ...failed];
  await soon(askDone(over.filter(canBeOver)), 1500);
  if (!still()) throw new Error('The account changed meanwhile.');
  const tasks = await withNames([...waiting.filter((i) => i.status !== 'blocked'), ...stopped, ...stillStopped(over)]);
  // Only right before the list that has them is shown: what is in the first one isn't news.
  if (asked && still()) useInboxScope.setState({ failed: true });
  const calls = (mine.tool_calls ?? [])
    .filter((x: any) => x.approval?.can_decide)
    .map(
      (x: any): CloudInboxItem => ({
        kind: 'tool_call',
        taskId: String(x.approval.id),
        workspaceId: String(x.workspace_id),
        workspaceSlug: String(x.workspace_slug),
        agentId: '',
        agentName: x.approval.client_name ?? null,
        description: `${x.approval.connector}: ${x.approval.tool}`,
        status: 'waiting_for_approval',
        createdAt: String(x.approval.created_at),
        escalationId: String(x.approval.id),
        escalationTool: String(x.approval.tool),
        call: {
          connector: String(x.approval.connector),
          tool: String(x.approval.tool),
          arguments: x.approval.arguments ?? {},
          reason: x.approval.reason || null,
          policy: x.approval.policy_name || null,
          expiresAt: x.approval.expires_at ?? null,
        },
      }),
    );
  // The same order each time, whatever the server's.
  return [...calls, ...tasks].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || (a.taskId < b.taskId ? -1 : 1));
}

const WORKING = ['submitted', 'pending', 'preparing', 'running', 'working', 'waiting_for_infrastructure'];

/** GET /v1/me/tasks — what agents work on now, in every workspace the user reads; none from a server without it. */
export async function listWorking(): Promise<CloudInboxItem[]> {
  const res = await apiRequest(`/v1/me/tasks?${WORKING.map((s) => `status=${s}&`).join('')}top_level=true&limit=100`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`The running tasks failed to load (${res.status})`);
  // Checked again: a server that ignores the filter must not make everything look busy.
  return withNames(
    items(await res.json())
      .map((x: any) => taskItem(x.task, String(x.workspace_id), String(x.workspace_slug)))
      .filter((t) => WORKING.includes(t.status)),
  );
}

/** How a task stands, and why when it stopped. */
export async function taskState(taskId: string, place: string): Promise<{ status: string; error: string | null }> {
  const t = await (await apiFetch(`${place}/tasks/${taskId}`)).json();
  return { status: String(t.status), error: errorOf(t) };
}

/** What exactly a task waits to run. The event log leaves the arguments out. Null when it is decided by now. */
export async function pendingArguments(item: CloudInboxItem): Promise<unknown> {
  const list = items(await (await apiFetch(`${placeOf(item)}/agents/${item.agentId}/tasks/${item.taskId}/escalations`)).json());
  return list.find((e) => String(e.escalation_id) === item.escalationId)?.tool_args ?? null;
}

/** What the agent said right before the call it waits with, in its own words (lib/approvalFacts.ts); null when it said nothing. */
export async function pendingWords(item: CloudInboxItem, args: unknown): Promise<string | null> {
  return cloudSays(args) ?? cloudSays(args, await listTaskEvents(item.agentId, item.taskId, placeOf(item)), item.escalationId);
}

/** What a limit-stopped task may be given more of. */
export const GRANTS = {
  iteration_limit: { field: 'additional_iterations', unit: 'steps', amount: 10 },
  token_limit: { field: 'additional_tokens', unit: 'tokens', amount: 100_000 },
  tool_call_limit: { field: 'additional_tool_calls', unit: 'tool calls', amount: 50 },
  budget_exceeded: { field: 'additional_budget_usd', unit: 'USD', amount: null },
} as const;
export type Limit = keyof typeof GRANTS;

/** The limit a task stopped at; the steps when its log doesn't say. */
export async function reachedLimit(item: CloudInboxItem): Promise<Limit> {
  const log = await listTaskEvents(item.agentId, item.taskId, placeOf(item));
  const last = log.filter((e) => e.event_type === 'task.awaiting_continuation').pop();
  const reason = last?.data?.failure_reason ?? last?.failure_reason;
  return reason in GRANTS ? (reason as Limit) : 'iteration_limit';
}

/** Let a task that stopped at its limit go on with this much more. */
export async function continueTask(item: CloudInboxItem, limit: Limit, amount: number): Promise<void> {
  const { field } = GRANTS[limit];
  await apiFetch(`${placeOf(item)}/tasks/${item.taskId}/continue`, {
    method: 'POST',
    body: JSON.stringify({ [field]: limit === 'budget_exceeded' ? String(amount) : amount }),
  });
}

/** The item's own workspace, which needn't be the open one. */
export const placeOf = (item: CloudInboxItem) => (item.workspaceSlug ? inWorkspace(item.workspaceSlug) : '/v1');

/** Approve or deny what a cloud task, or an agent outside AgentArea, wants to run. */
export async function resolveEscalation(item: CloudInboxItem, approved: boolean): Promise<void> {
  if (item.kind === 'tool_call')
    await apiFetch(`${placeOf(item)}/tool-call-approvals/${item.taskId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approved, comment: null }),
    });
  else
    await apiFetch(`${placeOf(item)}/agents/${item.agentId}/tasks/${item.taskId}/resolve-escalation`, {
      method: 'POST',
      body: JSON.stringify({ escalation_id: item.escalationId, approved }),
    });
}

/** Why a stopped task stands still; the inbox list leaves it out. */
export async function taskError(item: CloudInboxItem): Promise<string | null> {
  return errorOf(await (await apiFetch(`${placeOf(item)}/tasks/${item.taskId}`)).json());
}

/** A connection's call that failed in a run, with what it answered. */
export interface FailedCall {
  id: string;
  name: string;
  error: string;
}
/** Of each connection the run called: its last call, where that one failed. */
export async function failedCalls(item: CloudInboxItem): Promise<FailedCall[]> {
  const last = new Map<string, FailedCall | null>();
  for (const e of await listTaskEvents(item.agentId, item.taskId, placeOf(item))) {
    const d = { ...(e.data ?? {}), ...e };
    if (e.event_type !== 'tool.result' || !d.server_instance_id) continue;
    const id = String(d.server_instance_id);
    last.set(id, d.success === false ? { id, name: String(d.server_name ?? ''), error: typeof d.error === 'string' ? d.error : JSON.stringify(d.error ?? '') } : null);
  }
  return [...last.values()].filter((c) => c !== null);
}

/** Take a stopped task out of the inbox; a failed one only here (lib/failed.ts). */
export async function dismissTask(item: CloudInboxItem): Promise<void> {
  if (item.status === 'failed') return hideFailed(item.taskId);
  await apiFetch(`${placeOf(item)}/agents/${item.agentId}/tasks/${item.taskId}/dismiss`, { method: 'POST' });
}

export interface Question {
  id: string;
  type?: string;
  options?: string[];
}

/** What the agent of a task asked and still waits for, or null. `place`: the task's workspace path. */
export async function openQuestion(
  agentId: string,
  taskId: string,
  place = '/v1',
): Promise<{ id: string; text: string; questions: Question[]; ownWords: boolean } | null> {
  const { status } = await (await apiFetch(`${place}/tasks/${taskId}`)).json();
  if (status !== 'waiting_for_input') return null;
  const asked = (await listTaskEvents(agentId, taskId, place)).filter((e) => e.event_type === 'input.request').pop();
  const d = { ...(asked?.data ?? {}), ...asked };
  return d.input_request_id ? { id: String(d.input_request_id), text: String(d.question ?? d.questions?.[0]?.question ?? ''), questions: d.questions ?? [], ownWords: d.allow_custom_response !== false } : null;
}

/** One event of a stream as the workspace feed lists it, without what the sender sent. */
export interface StreamEvent {
  id: string;
  sequence: number;
  streamId: string;
  kind: string;
  /** events about the same thing share it: an alert group, a conversation */
  sessionKey: string | null;
  sender: string | null;
  summary: string | null;
  receivedAt: string;
  /** what kind of source it came through (`telegram`, `rss`), and which of the stream's */
  sourceType: string | null;
  sourceId: string | null;
  /** what a row says, where the server read it off the body; undefined: it doesn't do that */
  title?: string | null;
  text?: string | null;
  /** the sender by name */
  senderName?: string | null;
  /** the site its feed source reads */
  host?: string | null;
}

const EVENT_PAGES = 5;

/**
 * GET /v1/streams/events: the newest events the user can read, newest first; not
 * the platform's own. At most `EVENT_PAGES` pages; `more` when that left some out.
 */
export async function listStreamEvents(place: string, filter: { stream?: string; kind?: string; since: string }): Promise<{ events: StreamEvent[]; more: boolean }> {
  const q = new URLSearchParams({ limit: '200', platform: 'false', since: filter.since });
  if (filter.stream) q.set('stream_id', filter.stream);
  if (filter.kind) q.set('kind', filter.kind);
  const raw: any[] = [];
  let more = false;
  for (let page = 0; page < EVENT_PAGES; page++) {
    const got = await (await apiFetch(`${place}/streams/events?${q}`)).json();
    raw.push(...(got.events ?? []));
    more = got.next_before != null;
    if (!more) break;
    q.set('before', String(got.next_before));
  }
  return { events: raw.map(toEvent), more };
}

/** What an outsider's event says of itself is text, or it isn't there. */
const words = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);
const toEvent = (e: any): StreamEvent => ({
  id: String(e.event_id),
  sequence: Number(e.sequence),
  streamId: String(e.stream_id),
  kind: String(e.kind),
  sessionKey: words(e.session_key),
  sender: words(e.sender),
  // Its text goes to agents as well.
  summary: typeof e.summary === 'string' ? cleanText(e.summary) : words(e.summary),
  receivedAt: String(e.received_at),
  sourceType: words(e.source_type),
  sourceId: words(e.source_id),
});

/** One page of the same feed, newest first; `older`: where the next one starts, null at the end. */
export async function pageEvents(
  place: string,
  q: { stream: string | null; kind: string | null; platform: boolean; limit: number; before?: number },
): Promise<{ events: StreamEvent[]; older: number | null }> {
  const params = new URLSearchParams({ limit: String(q.limit), platform: String(q.platform) });
  if (q.stream) params.set('stream_id', q.stream);
  if (q.kind) params.set('kind', q.kind);
  if (q.before !== undefined) params.set('before', String(q.before));
  const got = await (await apiFetch(`${place}/streams/events?${params}`)).json();
  return { events: (got.events ?? []).map(toEvent), older: got.next_before ?? null };
}

/** Servers known to have /v1/me/events and /v1/me/alerts, or not to; the first answer to either tells. */
const hasMine = new Map<string, boolean>();
const deciding = new Map<string, Promise<void>>();

/** One of the two; null where the server doesn't have them. */
async function getMine(path: string): Promise<any | null> {
  const server = config.apiBaseUrl;
  await deciding.get(server);
  if (hasMine.get(server) === false) return null;
  const answer = inTime(apiRequest(path));
  // Any other failure says nothing about it: the next one asks again.
  const told = answer.then((res) => void ((res.ok || res.status === 404) && hasMine.set(server, res.ok)), () => {});
  if (!hasMine.has(server)) {
    deciding.set(server, told);
    void told.then(() => deciding.get(server) === told && deciding.delete(server));
  }
  const res = await answer;
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path.split('?')[0]} failed (${res.status})`);
  return res.json();
}

/** An event of any workspace, and the stream it is in. */
export interface MyEvent {
  of: string;
  stream: StreamInfo;
  event: StreamEvent;
}
const toMine = (x: any): MyEvent => ({
  of: String(x.workspace_id),
  stream: { id: String(x.stream.id), name: String(x.stream.name), sourceTypes: Array.isArray(x.stream.source_types) ? x.stream.source_types.map(String) : [] },
  event: { ...toEvent(x.event), title: said(x.event.title), text: said(x.event.text), senderName: words(x.event.sender_name), host: words(x.event.source_host) },
});
/** Its text goes to agents as well. */
const said = (v: unknown) => (typeof v === 'string' ? cleanText(v) : null);
/** Workspaces the answer is not about, and why, in the words of the requests for one: `isDenied`. */
const missingOf = (got: any) =>
  new Map<string, string>((got.missing ?? []).map((m: any) => [String(m.workspace_id), m.reason === 'no_access' ? 'its events are not yours to read (403)' : 'the server could not read its events now']));

/** More streams than this don't fit in one address. */
export const MOST_WATCHED = 100;
export interface MyAlert extends MyEvent {
  times: number;
  first: number;
  /** sequence of the resolution before it, or 0 */
  since: number;
}
/** GET /v1/me/alerts: what is open in every workspace, or in one; of the `watched` streams every event counts. Null where the server doesn't have it. */
export async function listMyAlerts(q: { since: string; watched: string[]; workspace?: string }): Promise<{ alerts: MyAlert[]; truncated: boolean; missing: Map<string, string> } | null> {
  const params = new URLSearchParams({ since: q.since, limit: '500' });
  if (q.workspace) params.set('workspace', q.workspace);
  for (const id of q.watched) params.append('watched_stream_id', id);
  const got = await getMine(`/v1/me/alerts?${params}`);
  return got && {
    alerts: (got.alerts ?? []).map((a: any): MyAlert => ({ ...toMine(a), times: Number(a.times), first: Date.parse(a.first_at), since: Number(a.resolved_sequence) })),
    truncated: !!got.truncated,
    missing: missingOf(got),
  };
}

/** GET /v1/me/events: a page of every workspace's events together, or of one's. Null where the server doesn't have it. */
export async function pageMyEvents(
  q: { workspace: string | null; stream: string | null; kind: string | null; platform: boolean; limit: number; before?: number },
): Promise<{ events: MyEvent[]; older: number | null; missing: Map<string, string> } | null> {
  const params = new URLSearchParams({ limit: String(q.limit), platform: String(q.platform) });
  if (q.workspace) params.set('workspace', q.workspace);
  if (q.stream) params.set('stream_id', q.stream);
  if (q.kind) params.set('kind', q.kind);
  if (q.before !== undefined) params.set('before', String(q.before));
  const got = await getMine(`/v1/me/events?${params}`);
  return got && { events: (got.events ?? []).map(toMine), older: got.next_before ?? null, missing: missingOf(got) };
}

/** What the sender sent; its request headers are left out. */
export async function getEventBody(place: string, eventId: string): Promise<unknown> {
  const { data } = await (await apiFetch(`${place}/streams/events/${eventId}`)).json();
  return data?.body ?? (data?.body_ref ? 'The body is too large to include; open the event in AgentArea.' : null);
}

export interface StreamInfo {
  id: string;
  name: string;
  /** of its sources, the first added first */
  sourceTypes: string[];
}

export async function listStreams(place: string): Promise<StreamInfo[]> {
  const raw = items(await (await apiFetch(`${place}/streams/?limit=200`)).json());
  return raw.filter((s: any) => s.kind !== 'platform').map((s: any) => ({ id: String(s.id), name: String(s.name), sourceTypes: Array.isArray(s.source_types) ? s.source_types.map(String) : [] }));
}

/** The site each feed source of a stream reads, by source id: from its settings, not from what it brought. */
export async function listSourceSites(place: string, streamId: string): Promise<Record<string, string>> {
  const raw = items(await (await apiFetch(`${place}/streams/${streamId}/sources`)).json());
  return Object.fromEntries(
    raw.flatMap((s: any) => {
      const url = Object.values(s.config ?? {}).find((v) => typeof v === 'string' && /^https?:\/\//i.test(v)) as string | undefined;
      return url && URL.canParse(url) ? [[String(s.id), new URL(url).hostname]] : [];
    }),
  );
}

export interface ServerTask {
  id: string;
  agentId: string;
  agentName: string | null;
  description: string;
  name?: string | null;
  createdAt: number;
  createdBy: string | null;
  /** the message of a desktop thread it was started by */
  ref?: string;
}

/** GET /v1/tasks/ — the workspace's latest tasks the user can read, from any channel. */
export async function listServerTasks(limit = 50): Promise<ServerTask[]> {
  const raw = items(await (await apiFetch(`/v1/tasks/?limit=${limit}`)).json());
  return raw.map((t) => ({
    id: String(t.id),
    agentId: String(t.agent_id),
    agentName: t.agent_name ?? null,
    description: String(t.description ?? ''),
    name: startedBy(t).name,
    createdAt: Date.parse(t.created_at) || Date.now(),
    createdBy: t.created_by ? String(t.created_by) : null,
    ref: t.parameters?.interaction?.ref ?? undefined,
  }));
}

/** One page of the agent's tasks, newest first, with what they were started with. */
export async function listAgentTasks(place: string, agentId: string, offset: number, limit: number): Promise<{ id: string; created_at?: string; parameters?: { interaction?: { ref?: string } } }[]> {
  return items(await (await apiFetch(`${place}/tasks/?agent_id=${encodeURIComponent(agentId)}&limit=${limit}&offset=${offset}`)).json());
}

/** GET /v1/agents/{id}/tasks/{id}/events — the task's whole log, oldest first. */
export async function listTaskEvents(agentId: string, taskId: string, place = '/v1', /** read before: only its last page is asked for again */ known: any[] = []): Promise<any[]> {
  const full = Math.floor(known.length / 100);
  const events: any[] = known.slice(0, full * 100);
  for (let page = full + 1; ; page++) {
    const body = await (
      await apiFetch(`${place}/agents/${agentId}/tasks/${taskId}/events?page=${page}&page_size=100`)
    ).json();
    events.push(...(body.events ?? []));
    if (!body.has_next) return events;
  }
}

// ── Connecting an app from the catalog ───────────────────────────────────────

// These calls name their workspace: a sign-in takes minutes, and the user may
// switch to another one meanwhile.
export const inWorkspace = (slug: string) => `/v1/workspaces/${encodeURIComponent(slug)}`;
/** The same from a workspace's id. */
export const workspacePath = (id: string) => inWorkspace(slugs.get(id) ?? id);

export interface ConnectorForm {
  auth: 'oauth' | 'api_key';
  fields: { name: string; label: string; description?: string | null }[];
}

/** What connecting a catalog API asks for: a sign-in, or these keys. */
export async function connectorForm(slug: string, itemId: string): Promise<ConnectorForm> {
  const f = await apiJson<any>(`${inWorkspace(slug)}/connections/openapi/from-catalog/${encodeURIComponent(itemId)}`);
  return { auth: f.auth, fields: f.fields ?? [] };
}

/** Connect a catalog API with keys; returns the new connection's id. */
export async function connectWithKeys(slug: string, itemId: string, credentials: { name: string; value: string }[]): Promise<string> {
  const c = await apiJson<{ id: string }>(`${inWorkspace(slug)}/connections/openapi/from-catalog/${encodeURIComponent(itemId)}`, {
    method: 'POST',
    body: JSON.stringify({ credentials }),
  });
  return String(c.id);
}

/** Start signing in to a catalog API: the page to open, and the connection it will complete. */
export async function startConnectorSignIn(slug: string, itemId: string): Promise<{ url: string; connectionId: string }> {
  const r = await apiJson<{ authorize_url: string; connection_id: string }>(`${inWorkspace(slug)}/oauth/authorize`, {
    method: 'POST',
    body: JSON.stringify({ catalog_item_id: itemId }),
  });
  return { url: r.authorize_url, connectionId: String(r.connection_id) };
}

/** Whether the sign-in has landed: the platform attaches the credential only once it has it. */
export async function connectorSignedIn(slug: string, connectionId: string): Promise<boolean> {
  const c = await apiJson<{ auth_config_id: string | null }>(`${inWorkspace(slug)}/connections/${encodeURIComponent(connectionId)}`);
  return !!c.auth_config_id;
}

export async function deleteConnection(slug: string, connectionId: string): Promise<void> {
  await apiFetch(`${inWorkspace(slug)}/connections/${encodeURIComponent(connectionId)}`, { method: 'DELETE' });
}
