/**
 * Bridge to the Rust thread processes (runners.rs): each local thread keeps
 * one `claude` or `codex app-server` process alive between turns. `run_agent`
 * starts a turn; the process answers with `agent-line` (stdout to parse),
 * `agent-approval` / `agent-approval-resolved` (things waiting on the user)
 * and `agent-turn-end`.
 */
import type { Access, Message } from '../data';
import { toolsOff } from './toolsOff';

export type LocalRunner = 'claude' | 'codex';

/** Which turn (the id of the user's message) an event is of, and its number there; '' outside a turn. */
export interface Stamp {
  turn: string;
  seq: number;
}

export interface AgentLine extends Stamp {
  session_id: string;
  line: string;
}

/** Something the agent wants to do that needs the user's yes. */
export interface Approval {
  session_id: string;
  /** the turn it is asked in; not there for one that was asked before the page was loaded */
  turn?: string;
  id: string;
  kind: 'shell' | 'edit' | 'tool' | 'permissions';
  /** e.g. "Run a command" */
  title: string;
  /** the command, the files, or the tool's input */
  detail: string;
  /** why permission is asked, as the CLI puts it */
  reason: string | null;
  /** the tool's own name and its server's, as the CLI has them; not there when it doesn't say */
  tool?: string | null;
  server?: string | null;
  /** what the agent says it is for, whole (lib/approvalFacts.ts) */
  says?: string | null;
  /** an edit: the call it is asked for; of a very long one only the beginning, as `text`, and its `length` */
  change?: { tool: string; input?: unknown; text?: string; length?: number } | null;
  /** whether "Allow for this session" is on offer */
  can_session: boolean;
  /** whether "Allow in this thread" is: from then on the thread is in Auto */
  can_thread: boolean;
}

export type Decision = 'allow' | 'allow_session' | 'allow_thread' | 'deny';

/** Where a thread is saved. */
export interface Place {
  scope: string;
  workspace_id: string | null;
}

/** A thread's last turn, for a page that didn't see it: it was reloaded (runners.rs, `Live`). */
export interface LiveTurn extends Stamp {
  session_id: string;
  place: Place | null;
  /** ms */
  began: number;
  busy: boolean;
  /** all of it so far, except streamed text whose finished text is there */
  lines: { seq: number; line: string }[];
  approvals: Omit<Approval, 'session_id'>[];
  end: { seq: number; error: string | null; interrupted: boolean } | null;
  /** the last line that was let go unsaved, there being too much */
  dropped: number | null;
  /** a page had it to the end (seenLocal) */
  seen: boolean;
}

export interface TurnEnd extends Stamp {
  session_id: string;
  /** set when the turn failed (or its process died) */
  error: string | null;
  /** the user pressed Stop */
  interrupted: boolean;
}

export async function runLocal(args: {
  runner: LocalRunner;
  sessionId: string;
  prompt: string;
  resumeId: string | null;
  mcpUrl: string | null;
  token: string | null;
  /** whose `token` it is (sessionAccount) */
  account: string | null;
  cwd: string | null;
  model: string | null;
  effort: string | null;
  access: Access;
  /** what the folder says about hooks, permissions and instructions isn't used (run_agent) */
  shared: boolean;
  /** holds text from outsiders: reading outside the folder asks (run_agent) */
  outside: boolean;
  /** cloud data sources: the workspace (slug, for `/v1/workspaces/{slug}/` paths; display name) and API base */
  workspace: string | null;
  workspaceName: string | null;
  apiBase: string;
  /** the thread's picked MCP servers + skills; a change restarts its process */
  toolsKey: string;
  /** the id of the user's message */
  turn: string;
  place: Place;
}): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  // What the user switched off for this thread (Context panel → Tools).
  await invoke('run_agent', { ...args, toolsOff: toolsOff(args.sessionId) });
}

export async function approveLocal(sessionId: string, id: string, decision: Decision): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('agent_approve', { sessionId, id, decision });
}

export async function stopLocal(sessionId: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('agent_interrupt', { sessionId });
}

export async function closeLocal(sessionId: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('agent_close', { sessionId });
}

/** Every turn this app's agents are in, or that isn't all saved; or that of one thread. */
export async function liveTurns(sessionId?: string): Promise<LiveTurn[]> {
  const { invoke } = await import('@tauri-apps/api/core');
  return (await invoke<LiveTurn[] | null>('agent_live', { sessionId: sessionId ?? null })) ?? [];
}

/** The turn is shown and saved up to `seq`: nobody needs that output again. */
export async function seenLocal(sessionId: string, turn: string, seq: number): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('agent_seen', { sessionId, turn, seq });
}

export async function onLocal(handlers: {
  line: (e: AgentLine) => void;
  approval: (e: Approval & Stamp) => void;
  resolved: (e: { session_id: string; id: string } & Stamp) => void;
  turnEnd: (e: TurnEnd) => void;
}): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event');
  const offs = await Promise.all([
    listen<AgentLine>('agent-line', (e) => handlers.line(e.payload)),
    listen<Approval & Stamp>('agent-approval', (e) => handlers.approval(e.payload)),
    listen<{ session_id: string; id: string } & Stamp>('agent-approval-resolved', (e) => handlers.resolved(e.payload)),
    listen<TurnEnd>('agent-turn-end', (e) => handlers.turnEnd(e.payload)),
  ]);
  return () => offs.forEach((off) => off());
}

type Out = Omit<Message, 'id'>;

/**
 * What one line means for the chat: a CLI session id to resume later, new
 * messages, results for tool calls shown earlier (matched by callId), and
 * streamed text for the reply being written (`delta`).
 */
export interface Parsed {
  resumeId?: string;
  /** the model the turn runs with, by its full id */
  model?: string;
  messages: Out[];
  results?: { callId: string; text: string; failed?: boolean }[];
  delta?: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? {}));

const tool = (name: string, input: unknown, callId?: string, result?: unknown): Out => ({
  role: 'tool',
  tool: name.replace(/^mcp__agentarea(_secrets|_data)?__/, ''),
  text: str(input),
  callId,
  result: result === undefined ? undefined : str(result),
});

/** Tool results come as a string or a list of content blocks. */
function resultText(content: unknown): string {
  if (Array.isArray(content))
    return content.map((c: any) => (c?.type === 'text' ? c.text : `[${c?.type ?? 'content'}]`)).join('\n');
  return str(content);
}

/** `/bin/zsh -lc 'ls -la'` → `ls -la`. */
function unwrapShell(command: string): string {
  const m = /^(?:\/bin\/)?(?:zsh|bash|sh) -l?c '([^']*)'$/.exec(command);
  return m ? m[1] : command;
}

/** Claude Code stream-json (with partial messages). Turn ends and errors come as `agent-turn-end`. */
function parseClaude(ev: any): Parsed {
  if (ev.type === 'system' && ev.subtype === 'init') return { resumeId: ev.session_id, model: typeof ev.model === 'string' ? ev.model : undefined, messages: [] };
  if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta')
    return { messages: [], delta: ev.event.delta.text };
  if (ev.type === 'assistant')
    return {
      messages: (ev.message?.content ?? []).flatMap((c: any): Out[] => {
        if (c.type === 'text' && c.text?.trim()) return [{ role: 'assistant', text: c.text }];
        if (c.type === 'tool_use') return [tool(String(c.name), c.input, c.id)];
        return [];
      }),
    };
  if (ev.type === 'user')
    return {
      messages: [],
      results: (ev.message?.content ?? [])
        .filter((c: any) => c.type === 'tool_result')
        .map((c: any) => ({ callId: c.tool_use_id, text: resultText(c.content), failed: c.is_error === true })),
    };
  return { messages: [] };
}

/** Codex app-server notifications (JSON-RPC). Turn ends and errors come as `agent-turn-end`. */
function parseCodex(ev: any): Parsed {
  const p = ev.params ?? {};
  switch (ev.method) {
    case 'thread/started':
      return { resumeId: p.thread?.id, messages: [] };
    case 'item/agentMessage/delta':
      return { messages: [], delta: p.delta ?? '' };
    case 'item/started': {
      const it = p.item ?? {};
      if (it.type === 'commandExecution') return { messages: [tool('shell', unwrapShell(it.command ?? ''), it.id)] };
      if (it.type === 'mcpToolCall') return { messages: [tool(it.server ? `mcp__${it.server}__${it.tool ?? 'tool'}` : String(it.tool ?? 'tool'), it.arguments, it.id)] };
      if (it.type === 'fileChange')
        // raw changes ({path, kind, diff}[]) — the view renders them as "Edited x" rows
        return { messages: [tool('fileChange', it.changes ?? [], it.id)] };
      if (it.type === 'webSearch') return { messages: [tool('web_search', it.query ?? '', it.id)] };
      return { messages: [] };
    }
    case 'item/completed': {
      const it = p.item ?? {};
      const failed = /^(failed|declined)$/.test(it.status) || !!it.error || !!it.exitCode || it.result?.isError === true;
      const done = (text: string): Parsed => ({ messages: [], results: [{ callId: it.id, text, failed }] });
      switch (it.type) {
        case 'agentMessage':
          return { messages: it.text?.trim() ? [{ role: 'assistant', text: it.text }] : [] };
        case 'commandExecution':
          return done(it.aggregatedOutput ?? (it.status === 'declined' ? 'Declined' : `exit ${it.exitCode ?? '?'}`));
        case 'mcpToolCall':
          return done(it.error ? str(it.error.message ?? it.error) : resultText(it.result?.content ?? it.result));
        case 'fileChange':
          return done(it.status ?? 'done');
        case 'webSearch':
          return done('done');
        default:
          return { messages: [] };
      }
    }
    default:
      return { messages: [] };
  }
}

export function parseLine(runner: LocalRunner, line: string): Parsed {
  try {
    const ev = JSON.parse(line);
    return runner === 'claude' ? parseClaude(ev) : parseCodex(ev);
  } catch {
    return { messages: [] };
  }
}
