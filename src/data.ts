/**
 * Session model. A session is a chat run either by a local agent CLI (Claude
 * Code or Codex) or by a cloud AgentArea agent. Local sessions get exactly the
 * MCP servers and skills picked for them: the pick lives on the control plane as
 * an AgentArea client (one per session), which serves the whole set through a
 * single MCP endpoint. Cloud agents bring their own tools.
 */

export type Runner = 'claude' | 'codex' | 'cloud';

/** What a local agent may do without asking (runners.rs `Access`). */
export type Access = 'ask' | 'auto' | 'full';

/** An MCP server instance or a skill from the workspace catalog. */
export interface CatalogItem {
  id: string;
  name: string;
  description?: string;
  /** logo URLs to try in order (registry icon, then the host's favicon) */
  icons?: string[];
  /** connectors: what to show when none of them loads (EntityIcon) */
  fallback?: string;
  /** skills: a read-only built-in from the platform catalog, shared by every workspace */
  builtin?: boolean;
  /** skills and connectors: the catalog item it was made from */
  catalogId?: string;
  /** connectors: the address to find a logo by, while the record has none of its own */
  logoFrom?: string;
  /** agents: the bundle it came with */
  bundle?: string;
}

/** `note`: a muted status line from the app itself (e.g. "Stopped"). */
export type MessageRole = 'user' | 'assistant' | 'tool' | 'error' | 'note';

export interface Message {
  id: string;
  role: MessageRole;
  text: string;
  /** tool messages: the tool name; `text` holds its input */
  tool?: string;
  /** tool messages: id that links the call to its result */
  callId?: string;
  /** tool messages: the result, once it arrives */
  result?: string;
  /** tool messages: whether the call failed, once that is known */
  failed?: boolean;
  /** tool messages of the cloud: the connection it went through */
  server?: { id?: string; name?: string };
  /** tool messages of the cloud: it cost something, but AgentArea couldn't learn how much */
  unpriced?: boolean;
  /** cloud threads: the event of the task's log it came from */
  eventId?: string;
  /** cloud threads: a question the task itself waits on; AgentArea knows whether it still does */
  request?: boolean;
  /** the question's own id, which an answer names */
  requestId?: string;
  /** the user's, and the server doesn't have it, or it isn't known: it stays here until the user decides */
  unsent?: Unsent;
}

export interface Unsent {
  /** as typed, without the list of files */
  text: string;
  files: string[];
  /** `gone`: its task was deleted */
  why: 'not-started' | 'not-arrived' | 'gone' | 'unclear';
  /** the question it was written for; sent again, it answers no other */
  answers?: string | null;
}

export interface Session {
  id: string;
  /** fixed once the first message is sent */
  runner: Runner;
  /** cloud runner: the AgentArea agent */
  agent: CatalogItem | null;
  title: string;
  createdAt: number;
  /** AgentArea client holding this session's MCP + skills; null when offline */
  clientId: string | null;
  mcpEndpointUrl: string | null;
  mcpIds: string[];
  skillIds: string[];
  messages: Message[];
  /** what the next turn continues: a CLI session/thread id, or the cloud task id */
  resumeId: string | null;
  /** folder the local agent works in; null = the thread's own ~/AgentArea/<id> */
  cwd: string | null;
  /** files dropped into the composer, sent with the next message */
  attachments: string[];
  /** what files were called that were copied under a safer name, by the copy's path (lib/attachments.ts) */
  attachmentNames?: Record<string, string>;
  /** attached files the user didn't pick on this computer themselves: a plugin's */
  attachmentsFromOthers?: string[];
  /** local runners: model id / alias; null = the CLI's default */
  model: string | null;
  /** what the last turn ran with, as the CLI said, and the `model` it was started with */
  ran?: { as: string | null; model: string; /** what `as` stood for then */ of?: string };
  /** local runners: reasoning effort; null = the model's default */
  effort: string | null;
  /** local runners: takes effect with the next turn */
  access: Access;
  /** goes on with a session someone else shared: the folder's own agent settings and hooks aren't used */
  shared?: boolean;
  /** holds text from outsiders (events, a plugin's message): for good, it asks before reading outside its folder */
  outside?: boolean;
  /** local runners: how far into which turn (its message's id) the messages here go (LiveTurn) */
  at?: { turn: string; seq: number };
  /** how many messages the user has seen; newer agent replies make it "needs you" */
  readCount: number;
  /** the agent's last message asked something: its message count then; answered (or done with) once it differs */
  asks?: number;
  /** user id of the account it was made with, '' without one; missing in threads from before (lib/account.ts) */
  owner?: string;
  /** a cloud task started elsewhere (web, trigger, API): its messages are read from the task's log */
  imported?: boolean;
  /** cloud: a message nobody answered for; until that is known, nothing else is sent (lib/cloud.ts, findLost) */
  lost?: Lost;
}

/** Written before the message leaves, so that it is there however the app ends; gone once the server has it. */
export interface Lost {
  /** the message's id in the thread; a task it starts carries it too */
  message: string;
  /** when it left */
  at: number;
  /** when its answer was given up; not there while it is waited for */
  failedAt?: number;
  /** null: it was to start a task */
  taskId: string | null;
  /** the question it answers */
  answers: string | null;
  text: string;
  files: string[];
  detail?: string;
  /** it was looked for long enough: the user may decide without knowing */
  unclear?: boolean;
}
