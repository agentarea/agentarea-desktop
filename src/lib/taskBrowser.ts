/**
 * The live browser an agent uses in a cloud task, for a person beside it: what
 * the web app shows in its TaskBrowserPane. Each look is a call of the
 * browser server's own tool through the platform's MCP proxy, which decides
 * who may look. What the user types there may be a password: it is never
 * logged, kept or told to anyone but that server.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { create } from 'zustand';
import type { Session } from '@/data';
import { useAppStore } from '@/store';
import { accountKey, onAccountChange, sameAccount } from './account';
import { apiRequest, inWorkspace, listConnections } from './api';
import { config } from './config';
import { freshAccessToken } from './session';

/** The tool a browser server offers for a person to look at it and drive it. */
const VIEW_TOOL = 'browser_view';
/** Names the task whose own server a call goes to; the second lets that call start it. */
const TASK_HEADER = 'X-AgentArea-MCP-Task';
const TASK_START_HEADER = 'X-AgentArea-MCP-Task-Start';
/** Starting a browser can take this long. */
const TIMEOUT_MS = 120_000;

/** What a person does in the task's browser. */
export type BrowserAction =
  | { type: 'click'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number; dy: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'open' | 'new'; url: string }
  | { type: 'select' | 'close'; pageId: string }
  | { type: 'keep' | 'back' | 'forward' | 'reload' };

export interface BrowserPage {
  pageId: string;
  title: string;
  url: string;
  isActive: boolean;
}

export interface BrowserFrame {
  open: boolean;
  url?: string;
  /** what went wrong with the action; the picture still shows where the page is */
  error?: string;
  /** after `keep`: whether there was a login to keep */
  kept?: boolean;
  pages: BrowserPage[];
  /** the page as a data URL; absent while no page is open */
  image?: string;
}

const CLOSED: BrowserFrame = { open: false, pages: [] };

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn']);

/** The Latin character of a key with ⌘ or ⌃, whatever the layout: a page's Ctrl+A is not Ctrl+Ф. */
export function commandKey(e: { key: string; code: string }): string {
  if (e.key.length !== 1 || /^[\x21-\x7e]$/.test(e.key)) return e.key;
  return /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? /^Digit(\d)$/.exec(e.code)?.[1] ?? e.key;
}

/**
 * The action a key press stands for, or null for one the page does not get:
 * a bare modifier, a dead key, and paste, whose text comes with its own event.
 */
export function keyAction(e: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): BrowserAction | null {
  if (MODIFIERS.has(e.key) || e.key === 'Dead' || e.key === 'Process' || e.key === 'Unidentified') return null;
  // The browser runs on Linux: ⌘ there is Control.
  const command = e.ctrlKey || e.metaKey;
  const key = command ? commandKey(e) : e.key;
  if (command && key.toLowerCase() === 'v') return null;
  if (key.length === 1 && !command) return { type: 'text', text: key };
  const held = [command && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
  return { type: 'key', key: [...held, key].join('+') };
}

/** The next action of the queue, with the ones right behind it that make one with it: letters typed in a row, turns of the wheel. */
export function takeAction(queue: BrowserAction[]): BrowserAction | undefined {
  let action = queue.shift();
  for (let next = queue[0]; action && next; next = queue[0]) {
    if (action.type === 'text' && next.type === 'text') action = { type: 'text', text: action.text + next.text };
    else if (action.type === 'scroll' && next.type === 'scroll') action = { ...next, dy: action.dy + next.dy };
    else break;
    queue.shift();
  }
  return action;
}

const text = (x: unknown) => (typeof x === 'string' ? x : undefined);

function readFrame(content: any[]): BrowserFrame {
  const said = content.find((c) => c?.type === 'text')?.text;
  let state: any;
  try {
    state = JSON.parse(said);
  } catch {
    throw new Error('The browser gave an answer this app doesn’t understand');
  }
  const picture = content.find((c) => c?.type === 'image');
  return {
    open: state?.open === true,
    url: text(state?.url),
    error: text(state?.error),
    kept: state?.kept === true,
    pages: (Array.isArray(state?.pages) ? state.pages : []).map((p: any) => ({ pageId: String(p?.pageId), title: text(p?.title) ?? '', url: text(p?.url) ?? '', isActive: p?.isActive === true })),
    image: picture && /^image\/(jpeg|png|webp)$/.test(picture.mimeType) && /^[A-Za-z0-9+/=]+$/.test(picture.data) ? `data:${picture.mimeType};base64,${picture.data}` : undefined,
  };
}

export interface BrowserViewer {
  /** Does what the person did, if anything, and answers with a picture of the page. */
  look: (action?: BrowserAction, signal?: AbortSignal) => Promise<BrowserFrame>;
  close: () => void;
}

/**
 * Looks at one browser of one task, one look at a time. Only for the account
 * that opened it. Looking on starts no browser; opening an address in it does.
 */
export function browserViewer(taskId: string, connectionId: string): BrowserViewer {
  const url = new URL(`${config.apiBaseUrl}/v1/mcp/${encodeURIComponent(connectionId)}/mcp`);
  const same = sameAccount();
  let session: { client: Client; transport: StreamableHTTPClientTransport } | null = null;
  let start = false;
  let refused: { status: number; detail: string | null } | null = null;

  const request = async (to: string | URL, init?: RequestInit) => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const token = await freshAccessToken();
    if (!same()) throw new Error('The account changed.');
    const headers = new Headers(init?.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    headers.set(TASK_HEADER, taskId);
    if (start) headers.set(TASK_START_HEADER, 'true');
    const res = await fetch(String(to), { ...init, headers });
    if (init?.method !== 'POST') return res;
    if (res.ok) {
      refused = null;
      return res;
    }
    const body = await res.text();
    let detail: string | null = null;
    try {
      detail = text(JSON.parse(body).detail) ?? null;
    } catch {
      /* not from the platform */
    }
    refused = { status: res.status, detail };
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  const drop = () => {
    const old = session;
    session = null;
    // Best effort: the server also ends it by itself.
    if (old)
      void old.transport
        .terminateSession()
        .catch(() => {})
        .finally(() => void old.client.close().catch(() => {}));
  };

  const once = async (action: BrowserAction | undefined, signal: AbortSignal | undefined) => {
    const bounds = { timeout: TIMEOUT_MS, signal };
    if (!session) {
      const transport = new StreamableHTTPClientTransport(url, { fetch: request });
      const client = new Client({ name: 'AgentArea Desktop task browser', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
      session = { client, transport };
      await client.connect(transport, bounds);
    }
    return session.client.callTool({ name: VIEW_TOOL, arguments: action ? { action } : {} }, bounds);
  };

  const look = async (action?: BrowserAction, signal?: AbortSignal): Promise<BrowserFrame> => {
    start = action?.type === 'new';
    for (;;) {
      const reused = !!session;
      refused = null;
      try {
        const result = await once(action, signal);
        const content: any[] = Array.isArray(result.content) ? result.content : [];
        if (result.isError) throw new Error(text(content.find((c) => c?.type === 'text')?.text) || 'The browser gave no answer');
        return readFrame(content);
      } catch (e) {
        const no = refused as { status: number; detail: string | null } | null;
        drop();
        if (signal?.aborted || !same()) throw e;
        if (no?.status === 409) return CLOSED;
        // The server forgot the session, so it did nothing: it started anew meanwhile.
        if (reused && no?.status === 404) continue;
        if (no?.status === 403) throw new Error(no.detail ?? 'You may not look into this task’s browser.');
        if (no?.status === 404) throw new Error(no.detail ?? 'This browser is gone.');
        throw no?.detail ? new Error(no.detail) : e;
      }
    }
  };
  return { look, close: drop };
}

/** `keep` left the login with the task's server; this makes it the one every later task starts with. */
export async function keepLogin(place: string, taskId: string, connectionId: string): Promise<void> {
  const res = await apiRequest(`${place}/connections/${encodeURIComponent(connectionId)}/files/from-task/${encodeURIComponent(taskId)}`, { method: 'POST' });
  if (res.ok) return;
  const detail = await res.json().then((b) => text(b?.detail)).catch(() => undefined);
  throw new Error(detail ?? `The login couldn’t be kept (${res.status})`);
}

/* ── Which browsers a thread's task has ──────────────────────────── */

export interface TaskBrowser {
  connectionId: string;
  name: string;
  /** an address can be opened in it, also when it doesn't run */
  opensLinks: boolean;
  /** its logins can be kept from a task: a copy runs per task, and the user may edit it */
  keepsLogin: boolean;
}

/** The path of the workspace a thread belongs to; null when that isn't known. */
export function placeOfThread(sessionId: string): string | null {
  const { away, workspaceId, workspaces } = useAppStore.getState();
  const of = away.find((a) => a.session.id === sessionId)?.workspaceId ?? workspaceId;
  const slug = workspaces.find((w) => w.id === of)?.slug;
  return slug ? inWorkspace(slug) : null;
}

/** The browsers a task can use: its agent's, and those added for this run. */
async function browsersOf(place: string, agentId: string, taskId: string): Promise<TaskBrowser[]> {
  const read = async (path: string) => {
    const res = await apiRequest(path);
    if (!res.ok) throw new Error(`GET ${path} failed (${res.status})`);
    return res.json();
  };
  const [agent, task] = await Promise.all([read(`${place}/agents/${encodeURIComponent(agentId)}`), read(`${place}/tasks/${encodeURIComponent(taskId)}`)]);
  const used = new Set<string>();
  for (const t of Array.isArray(agent?.tools) ? agent.tools : []) if (t?.type === 'connection' || t?.type === 'mcp') used.add(String(t.name));
  for (const c of Array.isArray(task?.parameters?.connections) ? task.parameters.connections : []) if (c?.id) used.add(String(c.id));
  if (!used.size) return [];
  const slug = decodeURIComponent(place.split('/').pop()!);
  return (await listConnections({ kind: 'mcp', slug })).flatMap((c: any) => {
    if (!used.has(String(c.id))) return [];
    const tools: any[] = c.tools?.length ? c.tools : Array.isArray(c.json_spec?.available_tools) ? c.json_spec.available_tools : [];
    const tool = tools.find((t) => t?.name === VIEW_TOOL);
    if (!tool) return [];
    const actions: unknown[] = (tool.inputSchema ?? tool.input_schema)?.properties?.action?.properties?.type?.enum ?? [];
    return [{ connectionId: String(c.id), name: String(c.name ?? 'Browser'), opensLinks: actions.includes('new'), keepsLogin: actions.includes('keep') && c.can_edit === true && c.json_spec?.per_task === true }];
  });
}

/* ── What is known of them ────────────────────────────── */

interface Browsers {
  /** by task id */
  known: Record<string, TaskBrowser[]>;
  /** by task id: the browser that had a page open when last looked at; null: none did */
  live: Record<string, string | null>;
  /** by `linkKey`: an address to open in a page of its own, from a link in the conversation */
  links: Record<string, string | undefined>;
  find: (session: Session) => Promise<void>;
  setLink: (taskId: string, connectionId: string, url: string | undefined) => void;
  /** Looks once which of the task's browsers has a page open. */
  check: (taskId: string) => Promise<string | null>;
  saw: (taskId: string, connectionId: string, open: boolean) => void;
}

export const linkKey = (taskId: string, connectionId: string) => `${taskId} ${connectionId}`;

const finding = new Map<string, Promise<void>>();
const NOTHING = { known: {}, live: {}, links: {} };

export const useBrowsers = create<Browsers>((set, get) => ({
  ...NOTHING,
  find: (session) => {
    const taskId = session.resumeId;
    const place = placeOfThread(session.id);
    if (!taskId || !session.agent || !place || get().known[taskId]) return Promise.resolve();
    const key = `${accountKey()}|${taskId}`;
    const same = sameAccount();
    const asked =
      finding.get(key) ??
      browsersOf(place, session.agent.id, taskId)
        .then((list) => void (same() && set((s) => ({ known: { ...s.known, [taskId]: list } }))))
        .catch((e) => console.warn('looking for the task’s browsers failed:', e))
        .finally(() => finding.delete(key));
    finding.set(key, asked);
    return asked;
  },
  setLink: (taskId, connectionId, url) => set((s) => ({ links: { ...s.links, [linkKey(taskId, connectionId)]: url } })),
  check: async (taskId) => {
    const same = sameAccount();
    const open = await Promise.all(
      (get().known[taskId] ?? []).map(async ({ connectionId }) => {
        const viewer = browserViewer(taskId, connectionId);
        try {
          return (await viewer.look()).open ? connectionId : null;
        } catch {
          return null;
        } finally {
          viewer.close();
        }
      }),
    );
    const first = open.find((id) => id !== null) ?? null;
    if (same()) set((s) => ({ live: { ...s.live, [taskId]: first } }));
    return first;
  },
  saw: (taskId, connectionId, open) => {
    const now = get().live[taskId];
    if (open ? now === connectionId : now !== connectionId) return;
    set((s) => ({ live: { ...s.live, [taskId]: open ? connectionId : null } }));
  },
}));

onAccountChange(() => {
  finding.clear();
  useBrowsers.setState(NOTHING);
});
