/**
 * AgentArea REST client. Uses Tauri's http (no CORS) with the Bearer token from
 * the session. Endpoints verified against the running backend OpenAPI.
 */
import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/app-bridge';
import { EXTENSION_ID } from '@modelcontextprotocol/ext-apps/server';
import { resolveLinkTool, uiResourceUri, visibility, type LinkTool } from './appLinks';
import { config } from './config';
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
 * call except the workspace list itself is scoped to the active workspace.
 */
function scoped(path: string): string {
  if (!workspaceRef || !path.startsWith('/v1/') || path === '/v1/workspaces' || path.startsWith('/v1/workspaces/') || path.startsWith('/v1/workspaces?'))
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
export async function apiRequest(path: string, init?: RequestInit): Promise<Response> {
  const res = await send(path, init, await freshAccessToken());
  if (res.status !== 401) return res;
  const renewed = await freshAccessToken(true);
  return renewed ? send(path, init, renewed) : res;
}

async function send(path: string, init: RequestInit | undefined, token: string | null): Promise<Response> {
  const { fetch } = await import('@tauri-apps/plugin-http');
  if (import.meta.env.DEV) console.debug(`[api] ${init?.method ?? 'GET'} ${scoped(path)}`);
  return fetch(`${config.apiBaseUrl}${scoped(path)}`, {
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
}

/** GET /v1/workspaces — every workspace (org) the user belongs to. */
export async function listWorkspaces(): Promise<Workspace[]> {
  const raw: any[] = await (await apiFetch('/v1/workspaces')).json();
  const list = raw.map((w) => ({
    id: String(w.id),
    slug: String(w.slug ?? w.id),
    name: String(w.name ?? w.slug ?? w.id),
    logoUrl: typeof w.logo_url === 'string' && w.logo_url ? w.logo_url : null,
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
async function listConnections(opts: { kind?: 'mcp' | 'openapi'; slug?: string } = {}): Promise<any[]> {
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
export async function listAgents(): Promise<CatalogItem[]> {
  return items(await (await apiFetch('/v1/agents/')).json()).map(toCatalogItem);
}

/** First icon URL declared by a registry ServerJSON spec (`icons[0].src`). */
function firstIcon(spec: any): string | undefined {
  const src = Array.isArray(spec?.icons) ? spec.icons[0]?.src : undefined;
  return typeof src === 'string' && src ? src : undefined;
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

/**
 * The workspace's connections, MCP servers and HTTP APIs alike (a client takes
 * either), with logos resolved the way the web app does: the connection's own registry icon, its server spec's icon, then the favicon
 * of the host it connects to. The UI falls back to initials.
 */
export async function listMcpInstances(): Promise<CatalogItem[]> {
  const [instances, specs] = await Promise.all([
    listConnections(),
    // Specs only add icons; a failure here must not hide the instances.
    apiFetch('/v1/mcp-servers/?page_size=100')
      .then((r) => r.json())
      .then(items)
      .catch(() => [] as any[]),
  ]);
  const specById = new Map(specs.map((s: any) => [String(s.id), s]));
  return instances.map((inst: any) => {
    const spec: any = specById.get(String(inst.server_spec_id));
    const endpoint = inst.endpoint_url ?? inst.json_spec?.remotes?.[0]?.url ?? spec?.remote_url ?? inst.base_url;
    const icons = [firstIcon(inst.json_spec), firstIcon(spec?.json_spec), favicon(endpoint)].filter(
      (x): x is string => !!x,
    );
    return { ...toCatalogItem(inst), icons };
  });
}

/**
 * GET /v1/skills. The API merges the workspace's own skills with the platform's
 * built-in catalog, which is the same in every workspace; `builtin` marks those.
 * A non-catalog skill from another workspace would be a scoping bug, so it is
 * dropped (and logged) rather than shown.
 */
export async function listSkills(): Promise<CatalogItem[]> {
  const raw = items(await (await apiFetch('/v1/skills?page_size=100')).json());
  return raw
    .filter((s: any) => {
      const foreign = !s.is_catalog && workspaceRef && s.workspace_id && s.workspace_id !== workspaceRef;
      if (foreign) console.warn('skill from another workspace dropped', s.id, s.workspace_id);
      return !foreign;
    })
    .map((s: any) => ({ ...toCatalogItem(s), builtin: !!s.is_catalog }));
}

export interface Client {
  id: string;
  mcpEndpointUrl: string;
}

/** POST /v1/clients/ — one client per desktop session. */
export async function createClient(name: string): Promise<Client> {
  const res = await apiFetch('/v1/clients/', {
    method: 'POST',
    body: JSON.stringify({ name, kind: 'desktop' }),
  });
  const c = await res.json();
  return { id: String(c.id), mcpEndpointUrl: c.mcp_endpoint_url };
}

export async function deleteClient(clientId: string): Promise<void> {
  await apiFetch(`/v1/clients/${clientId}`, { method: 'DELETE' });
}

type Member = 'connections' | 'skills';

export async function addClientMember(clientId: string, member: Member, id: string): Promise<void> {
  await apiFetch(`/v1/clients/${clientId}/${member}`, { method: 'POST', body: JSON.stringify({ id }) });
}

export async function removeClientMember(clientId: string, member: Member, id: string): Promise<void> {
  await apiFetch(`/v1/clients/${clientId}/${member}/${id}`, { method: 'DELETE' });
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
 */
export async function listMcpInstanceTools(instanceId: string): Promise<unknown[]> {
  const inst = flatConnection(await apiJson(`/v1/connections/${encodeURIComponent(instanceId)}`));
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
 * credential injection, as the web app's MCP Apps host does.
 */
async function withMcpConnection<T>(instanceId: string, run: (client: McpClient) => Promise<T>): Promise<T> {
  const { fetch } = await import('@tauri-apps/plugin-http');
  const authorized = async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = await freshAccessToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(String(url), { ...init, headers });
  };
  const transport = new StreamableHTTPClientTransport(
    new URL(`${config.apiBaseUrl}/v1/mcp/${encodeURIComponent(instanceId)}/mcp`),
    { fetch: authorized },
  );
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
export async function callMcpAppTool(instanceId: string, call: McpAppToolCall): Promise<McpAppToolCallResult> {
  const tools = await listMcpInstanceTools(instanceId);
  if (call.caller === 'host') {
    resolveLinkTool(tools, call.name);
  } else {
    const tool = tools.find((t: any) => t?.name === call.name) as LinkTool | undefined;
    if (!tool) throw new Error(`Tool "${call.name}" is not exposed by this connection`);
    if (!visibility(tool).includes('app')) throw new Error(`Tool "${call.name}" is not callable from an MCP App`);
  }
  const result: any = await withMcpConnection(instanceId, (client) =>
    client.callTool({ name: call.name, arguments: call.arguments }),
  );
  return {
    content: Array.isArray(result.content) ? result.content : [],
    structured_content: result.structuredContent ?? null,
    is_error: Boolean(result.isError),
  };
}

/** A cloud task that wants the user: approval, input, a failure, or (optionally) a result. */
export interface CloudInboxItem {
  taskId: string;
  agentId: string;
  agentName: string | null;
  description: string;
  status: 'waiting_for_approval' | 'waiting_for_input' | 'failed' | 'completed' | string;
  createdAt: string;
  escalationId: string | null;
  escalationTool: string | null;
  error: string | null;
}

/** GET /v1/inbox — the workspace's tasks needing attention, newest first. */
export async function listInbox(): Promise<CloudInboxItem[]> {
  const raw = await (await apiFetch('/v1/inbox/?page_size=100')).json();
  return items(raw).map((t: any) => ({
    taskId: String(t.id),
    agentId: String(t.agent_id),
    agentName: t.agent_name ?? null,
    description: String(t.description ?? ''),
    status: String(t.status),
    createdAt: String(t.created_at),
    escalationId: t.escalation_id ?? null,
    escalationTool: t.escalation_tool_name ?? null,
    error: t.error ?? t.failure_reason ?? null,
  }));
}

/** Approve or deny a cloud task's pending tool call. */
export async function resolveEscalation(item: CloudInboxItem, approved: boolean): Promise<void> {
  await apiFetch(`/v1/agents/${item.agentId}/tasks/${item.taskId}/resolve-escalation`, {
    method: 'POST',
    body: JSON.stringify({ escalation_id: item.escalationId, approved, comment: null }),
  });
}

export interface ServerTask {
  id: string;
  agentId: string;
  agentName: string | null;
  description: string;
  createdAt: number;
  createdBy: string | null;
}

/** GET /v1/tasks/ — the workspace's latest tasks the user can read, from any channel. */
export async function listServerTasks(limit = 50): Promise<ServerTask[]> {
  const raw = items(await (await apiFetch(`/v1/tasks/?limit=${limit}`)).json());
  return raw.map((t) => ({
    id: String(t.id),
    agentId: String(t.agent_id),
    agentName: t.agent_name ?? null,
    description: String(t.description ?? ''),
    createdAt: Date.parse(t.created_at) || Date.now(),
    createdBy: t.created_by ? String(t.created_by) : null,
  }));
}

/** GET /v1/agents/{id}/tasks/{id}/events — the task's whole log, oldest first. */
export async function listTaskEvents(agentId: string, taskId: string): Promise<any[]> {
  const events: any[] = [];
  for (let page = 1; ; page++) {
    const body = await (
      await apiFetch(`/v1/agents/${agentId}/tasks/${taskId}/events?page=${page}&page_size=100`)
    ).json();
    events.push(...(body.events ?? []));
    if (!body.has_next) return events;
  }
}

// ── Connecting an app from the catalog ───────────────────────────────────────

// These calls name their workspace: a sign-in takes minutes, and the user may
// switch to another one meanwhile.
const inWorkspace = (slug: string) => `/v1/workspaces/${encodeURIComponent(slug)}`;

export interface ConnectorItem {
  id: string;
  name: string;
  description: string;
  icons: string[];
  /** an HTTP API: signed in to, or given keys, right here; anything else needs the web form */
  inApp: boolean;
  /** connections the workspace already made from it */
  connected: number;
}

export interface ConnectorForm {
  auth: 'oauth' | 'api_key';
  fields: { name: string; label: string; description?: string | null }[];
}

/** GET /v1/registries/catalog/browse — connectors that can be added to the workspace. */
export async function browseConnectors(slug: string, query: string): Promise<ConnectorItem[]> {
  const q = new URLSearchParams({ registry_type: 'mcp_servers', limit: '40' });
  if (query.trim()) q.set('q', query.trim());
  const body = await apiJson<{ items?: any[] }>(`${inWorkspace(slug)}/registries/catalog/browse?${q}`);
  return (body.items ?? []).map((x) => ({
    id: String(x.id),
    name: String(x.spec?.title ?? x.name),
    description: String(x.description ?? ''),
    icons: [firstIcon(x.spec), favicon(x.spec?.remotes?.[0]?.url ?? x.spec?.base_url)].filter((u): u is string => !!u),
    inApp: x.spec?.connection_type === 'openapi',
    connected: x.workspace_connections?.length ?? 0,
  }));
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

// ── This Mac as the user's personal machine (src/lib/machine.ts) ─────────────

export type MachineCli = 'claude' | 'codex';

/** Whether the server knows personal machines: an older one ignores `personal` and joins the machine as everyone's. */
export async function hasPersonalMachines(): Promise<boolean> {
  const spec = await apiJson<any>('/openapi.json');
  return 'personal' in (spec.components?.schemas?.DataplaneJoinTokenCreate?.properties ?? {});
}

/** The secret of a personal join token: it admits one machine, for ten minutes. */
export async function createPersonalJoinToken(slug: string): Promise<string> {
  const t = await apiJson<{ id: string; token: string }>(`${inWorkspace(slug)}/dataplanes/join-tokens`, {
    method: 'POST',
    body: JSON.stringify({ name: 'AgentArea Desktop', personal: true, max_uses: 1 }),
  });
  if (t.token.startsWith('aadpm_')) return t.token;
  // Another release answered than the one asked before: this token would share the Mac.
  await apiFetch(`${inWorkspace(slug)}/dataplanes/join-tokens/${t.id}`, { method: 'DELETE' });
  throw new Error("This AgentArea server doesn't support personal machines yet");
}

export interface PersonalMachine {
  name: string;
  ownerId: string;
  connected: boolean;
  clis: string[];
}

export async function getPersonalMachine(slug: string, id: string): Promise<PersonalMachine | null> {
  const m = (await apiJson<any[]>(`${inWorkspace(slug)}/dataplanes`)).find((x) => x.id === id && !x.revoked_at && x.owner_id);
  return m ? { name: String(m.name), ownerId: String(m.owner_id), connected: !!m.connected, clis: m.harnesses ?? [] } : null;
}

/** Remove a machine from the workspace; one already gone is fine. */
export async function revokeMachine(slug: string, id: string): Promise<void> {
  const res = await apiRequest(`${inWorkspace(slug)}/dataplanes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new Error(`Couldn't remove this Mac from the workspace (${res.status})`);
}

/** The agent whose turns `cli` runs on the machine; its client is found, or made, and bound to it. */
export async function machineAgent(slug: string, machineId: string, machine: PersonalMachine, cli: MachineCli): Promise<CatalogItem> {
  const name = `${cli === 'claude' ? 'Claude Code' : 'Codex'} on ${machine.name}`;
  const mine = (await apiJson<any[]>(`${inWorkspace(slug)}/clients/?limit=1000`)).filter(
    (c) => c.kind === cli && c.created_by === machine.ownerId,
  );
  const client =
    mine.find((c) => c.dataplane_id === machineId) ??
    mine.find((c) => !c.dataplane_id && c.name === name) ??
    (await apiJson<any>(`${inWorkspace(slug)}/clients/`, { method: 'POST', body: JSON.stringify({ name, kind: cli }) }));
  if (client.dataplane_id !== machineId)
    await apiJson(`${inWorkspace(slug)}/clients/${client.id}/dataplane`, { method: 'PUT', body: JSON.stringify({ dataplane_id: machineId }) });
  return toCatalogItem(await apiJson(`${inWorkspace(slug)}/clients/${client.id}/agent`, { method: 'POST' }));
}
