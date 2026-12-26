/**
 * App store (Zustand) — matches Orca's `@/store` convention so copied components
 * that read `useAppStore(...)` slot in unchanged. Consolidates UI, auth and
 * control-plane connection state in one place.
 */
import { isQuestion, localInbox, type InboxThread } from './lib/inbox';
import { create } from 'zustand';
import { config, LOOPBACK_PORT, currentEnv, saveEnv, type Environment } from './lib/config';
import { discover } from './lib/oauth';
import {
  setSession,
  restoreSession,
  clearSession,
  dropSession,
  accountOf,
  NO_EMAIL,
  freshAccessToken,
  identified,
  sessionAccount,
  onSessionExpired,
  KeychainError,
} from './lib/session';
import {
  listWorkspaces,
  setWorkspaceRef,
  listInbox,
  dismissTask,
  retryTask,
  failedChanged,
  resolveEscalation,
  type CloudInboxItem,
  type Workspace,
  createClient,
  deleteClient,
  addClientMember,
  removeClientMember,
  listServerTasks,
  inWorkspace,
  workspacePath,
  listTaskEvents,
  listWorking,
  taskState,
  type ServerTask,
} from './lib/api';
import { randomToken, challengeFromVerifier, buildAuthorizeUrl } from './lib/pkce';
import {
  runLocal,
  onLocal,
  parseLine,
  approveLocal,
  stopLocal,
  closeLocal,
  liveTurns,
  seenLocal,
  type Approval,
  type LiveTurn,
  type Place,
  type Stamp,
  type Decision,
  type LocalRunner,
} from './lib/local';
import type { NotSent } from './lib/notSent';
import { ownLimit } from './lib/spendLimit';
import { caughtUp, historyMessages, findLost, type Found, READY_FOR_NEXT, Refused, runCloud, Unanswered } from './lib/cloud';
import { accountChanged, accountId, claim, claimedByOther, isMine, sameAccount, tokenSubject, unclaimed } from './lib/account';
import { giveBack } from './lib/kept';
import { fileList, renamed, unsafeFile } from './lib/attachments';
import { begin, forget, isFor, note, onItsWay, requestKey, stillAsked, useDecisions } from './lib/decisions';
import { inTime } from './lib/inTime';
import { forgetAccount, onlyWorkspaces, onRead, remember } from './lib/lastKnown';
import { titleFrom } from './lib/redact';
import { AGENTS, knownLists, readLists, type Lists } from './lib/lists';
import { backToDefault, findModel, freshenModels, hasLevel, keepEffort, useModels } from './lib/models';
import { flushThreads, onThreadsSaved, openThreads, peekThreads, threadGone, isSaved, saveAway, saveThreads } from './lib/threads';
import type { Access, CatalogItem, Lost, Message, Runner, Session, Unsent } from './data';

export { tokenSubject };


/** An ID token's payload, decoded but not verified: it came straight from the token endpoint over TLS. */
function idTokenClaims(idToken: string | undefined): { email?: string; name?: string; sub?: string } {
  const payload = idToken?.split('.')[1];
  if (!payload) return {};
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}

const WITHOUT_SIGN_IN_KEY = 'aa.withoutSignIn';

function withoutSignIn(): boolean {
  try {
    return localStorage.getItem(WITHOUT_SIGN_IN_KEY) === '1';
  } catch {
    return false;
  }
}

function setWithoutSignIn(on: boolean) {
  try {
    if (on) localStorage.setItem(WITHOUT_SIGN_IN_KEY, '1');
    else localStorage.removeItem(WITHOUT_SIGN_IN_KEY);
  } catch {
    /* best-effort */
  }
}

export type Theme = 'light' | 'dark';
export type AuthStatus = 'unauthenticated' | 'authenticating' | 'authenticated';
export type ConnectionStatus = 'offline' | 'connecting' | 'connected';
export type MemberKind = 'mcp' | 'skill';

export interface QueuedMessage {
  id: string;
  text: string;
  files: string[];
  /** the answer to this question (its id) and to no other; null: to none */
  answers?: string | null;
}

interface AppState {
  // UI
  settings: { theme: Theme };
  toggleTheme: () => void;

  // Environment (which AgentArea deployment); threads are kept per environment
  env: Environment;
  setEnv: (apiBaseUrl: string) => void;

  // Auth
  auth: { status: AuthStatus; user: { email: string; name?: string } | null; error: string | null; /** the user backed out of signing in: said, but not as an error */ cancelled?: boolean };
  login: () => Promise<void>;
  logout: () => void;
  continueWithoutSignIn: () => void;
  /** Read the saved sign-in from the keychain again (after a denied or cancelled prompt). */
  retrySignIn: () => void;

  // Control plane
  connection: ConnectionStatus;
  /** why the last connect failed, shown next to "Offline" */
  connectionError: string | null;
  mcps: CatalogItem[];
  skills: CatalogItem[];
  agents: CatalogItem[];
  /** how the three above stand: right after a switch they may be empty, not missing */
  lists: 'loading' | 'ready' | 'failed';
  connect: () => Promise<void>;
  /** pick up workspaces and tasks that appeared elsewhere (focus, poll) */
  refresh: () => Promise<void>;

  // Workspaces (orgs), switched like Slack; each keeps its own threads
  workspaces: Workspace[];
  workspaceId: string | null;
  setWorkspace: (id: string) => Promise<void>;

  /** Codex models from its cache (Claude's list is static) */

  // Inbox: cloud tasks needing attention (local ones are derived from threads)
  cloudInbox: CloudInboxItem[];
  /** workspace `cloudInbox` was last loaded for; null until the first load */
  cloudInboxOf: string | null;
  /** why the last load failed; what is listed is then from before */
  inboxError: string | null;
  loadInbox: () => Promise<void>;
  resolveCloud: (item: CloudInboxItem, approved: boolean) => Promise<void>;
  /** cloud tasks the user started that agents work on now, in every workspace; read with the inbox */
  cloudWorking: CloudInboxItem[];
  /** threads of other workspaces whose agent still works or needs the user */
  away: AwayThread[];
  /**
   * The thread a start screen sets up: made on the first call, saved and listed
   * once `begin` sends its first message. In another workspace than before it
   * leaves that one's connectors and skills behind.
   */
  setUp: (sessionId: string, as: SetUp) => void;
  begin: (sessionId: string, text: string, as?: { title?: string; outside?: boolean }) => Promise<void>;
  /** select a thread, going to its workspace first; false when it is gone or the user went elsewhere meanwhile */
  openThread: (sessionId: string) => Promise<boolean>;
  /** Opens a workspace; false when the user went elsewhere before its threads were read. */
  enterWorkspace: (id: string) => Promise<boolean>;
  /**
   * Bring a thread of any workspace, or a cloud task's, within reach (`sessions`
   * or `away`) without leaving the open workspace; its id, or null when it is
   * gone. A task without a thread gets one that is saved only once the user
   * writes in it. Each call that gave an id is followed by a `closeBeside`.
   */
  openBeside: (item: InboxThread) => Promise<string | null>;
  closeBeside: (sessionId: string) => void;
  /** read what is new in a cloud thread's task and how it stands; null while a turn of it streams here */
  followTask: (sessionId: string) => Promise<{ status: string; error: string | null } | null>;
  /** a blocked cloud task the user has dealt with */
  dismissCloud: (item: CloudInboxItem) => Promise<void>;
  /** a failed task goes on */
  retryCloud: (item: CloudInboxItem) => Promise<void>;
  /** nothing more to say in this thread: it leaves the inbox */
  settle: (sessionId: string) => void;
  /** Undoes `settle`: how far it was read before, and what it asked. */
  unsettle: (sessionId: string, was: Pick<Session, 'readCount' | 'asks'>) => void;
  /** the user has now seen everything in this thread */
  markRead: (sessionId: string) => void;

  // Sessions
  sessions: Session[];
  /** the saved threads can't be read, or changes to them can't be saved */
  threadsError: string | null;
  /** read them again, or try the failed save again */
  retryThreads: () => Promise<void>;
  /** false until the workspace's saved threads are in `sessions` */
  threadsLoaded: boolean;
  selectedId: string | null;
  running: Record<string, boolean>;
  /** local threads: the reply being streamed, before it lands as a message */
  drafts: Record<string, string>;
  /** local threads: what the agent waits on the user for */
  approvals: Record<string, Approval[]>;
  /** Whether the agent has it; what became of it is in lib/decisions.ts. */
  approve: (sessionId: string, id: string, decision: Decision) => Promise<boolean>;
  /** The agent no longer waits for this one. */
  dropRequest: (sessionId: string, id: string) => void;
  /** Stop the running local turn */
  stop: (sessionId: string) => Promise<void>;
  select: (id: string | null) => void;
  /** open a new thread; an untouched one is reused unless listed in `exclude` */
  newSession: (exclude?: string[], /** not when something got selected meanwhile */ ifNone?: boolean) => Promise<void>;
  /**
   * A new thread that starts working on `text` at once; its id. `of`: the
   * workspace it belongs to, which needn't be the open one. A local agent asks
   * before it acts unless `access` says otherwise.
   */
  startThread: (t: {
    runner: Runner;
    agent?: CatalogItem | null;
    title?: string;
    cwd?: string | null;
    /** local runners; null = the CLI's default */
    model?: string | null;
    text: string;
    access?: Access;
    /** goes on with a session someone else shared */
    shared?: boolean;
    /** the text holds what outsiders wrote */
    outside?: boolean;
    of?: string | null;
  }) => Promise<string>;
  setRunner: (sessionId: string, runner: Runner, agent?: CatalogItem) => void;
  /** model / effort for the next turns of a local thread; null = default */
  setModel: (sessionId: string, model: string | null) => void;
  setEffort: (sessionId: string, effort: string | null) => void;
  setAccess: (sessionId: string, access: Access) => void;
  /** Outsiders' text is about to go in: marked for the thread's whole life. `title`: for one that has none yet. */
  markOutside: (sessionId: string, title: string) => void;
  /** open a folder picker; null clears back to the thread's own folder */
  pickFolder: (sessionId: string, clear?: boolean) => Promise<void>;
  /** set the folder directly (e.g. from recent folders); null = thread's own */
  setFolder: (sessionId: string, path: string | null) => void;
  recentFolders: string[];
  rememberFolder: (path: string) => void;
  /** files dropped on a thread: attached to its next message */
  attachFiles: (sessionId: string, paths: string[]) => Promise<void>;
  removeAttachment: (sessionId: string, path: string) => void;
  /** attach files by path without copying; why it was refused, or null. `others`: not picked by the user on this computer (a plugin's) */
  referenceFiles: (sessionId: string, paths: string[], others?: boolean) => string | null;
  deleteSession: (id: string) => Promise<void>;
  toggleMember: (sessionId: string, kind: MemberKind, id: string) => Promise<void>;
  /** read the workspace's connectors, agents and skills again, after something was added */
  reloadConnectors: () => Promise<void>;
  /** they are about to be shown: read them again if that is a while ago */
  freshenLists: () => void;
  /** save pasted images in the thread's own folder and attach them */
  pasteImages: (sessionId: string, images: File[]) => Promise<void>;
  /**
   * Send now, or after the running turn. `answers`: the question (its id) a
   * button on screen answers; for typed text the store goes by what the thread
   * shows. False when it was refused: `refused` says why, and typed text is back
   * in the thread's composer.
   */
  send: (sessionId: string, text: string, answers?: string, /** it left: the agent has it, or it is queued */ onTaken?: () => void) => Promise<boolean>;
  /** why the last message of a thread wasn't sent */
  refused: Record<string, NotSent>;
  /** Looks whether a message nobody answered for arrived; false while that isn't known. */
  checkLost: (sessionId: string) => Promise<boolean>;
  /** What the user does with a message that didn't arrive, or may not have: send it (again), keep it in the thread as it is, or take it out. */
  decideUnsent: (messageId: string, what: 'send' | 'leave' | 'remove') => void;
  /** messages waiting for the running turn */
  queued: Record<string, QueuedMessage[]>;
  /** queues that wait for the user, after a stop, an error or a question */
  held: Record<string, boolean>;
  sendQueued: (sessionId: string) => Promise<void>;
  removeQueued: (sessionId: string, id: string) => void;
}

/** Who works on a new thread, and where; `of`: its workspace. */
export type SetUp = Pick<Session, 'runner' | 'agent' | 'cwd'> & { of: string | null; /** undefined: as it is */ model?: string | null };

/** A thread of a workspace that isn't open; `scope` is where it is saved. */
export interface AwayThread {
  scope: string;
  workspaceId: string | null;
  session: Session;
  /** a task being read, maybe of the open workspace: saved once the user writes in it */
  peek?: boolean;
}

/** Threads deleted since the start: a place in the history that showed one is gone. */
const deleted = new Set<string>();
export const wasDeleted = (id: string) => deleted.has(id);

/** A thread by id, whichever workspace it belongs to. */
export const threadById = (s: Pick<AppState, 'sessions' | 'away'>, id: string | null): Session | undefined =>
  s.sessions.find((x) => x.id === id) ?? s.away.find((a) => a.session.id === id)?.session;

/** When a thread's turn began. */
export const turnStarted = new Map<string, number>();

// Threads reference clients in one workspace of one deployment, so each keeps its own.
const workspaceKey = () => `aa.workspace:${config.apiBaseUrl}`;
function savedWorkspace(): string | null {
  try {
    return localStorage.getItem(workspaceKey());
  } catch {
    return null;
  }
}
let activeWorkspace: string | null = savedWorkspace();
/** Counts the switches: what was asked for before one is not for the workspace open now, even after coming back to it. */
let visit = 0;
/** Whether the user has stayed in the workspace since. */
const staying = () => {
  const since = visit;
  return () => since === visit;
};
const legacySessionsKey = () => `aa.sessions:${config.apiBaseUrl}`;
const scopeOf = (workspaceId: string | null) => `aa.sessions:${config.apiBaseUrl}:${workspaceId ?? 'default'}`;
const sessionsKey = () => scopeOf(activeWorkspace);
/** saved split layouts (src/lib/groups.ts) belong to the same workspace and account as the threads in them */
export const groupsKey = () =>
  `aa.groups:${config.apiBaseUrl}:${activeWorkspace ?? 'default'}${claimedByOther(sessionsKey()) ? `@${accountId() ?? ''}` : ''}`;

/** How often a running turn says what of it is saved. */
const REPORT_MS = 5000;

const QUEUE_KEY = 'aa.queue';
/** The queued messages from before the page was reloaded; they don't outlive the app. */
const savedQueue = (): Pick<AppState, 'queued' | 'held'> => {
  try {
    const { queued, held } = JSON.parse(sessionStorage.getItem(QUEUE_KEY) ?? '{}');
    return { queued: queued ?? {}, held: held ?? {} };
  } catch {
    return { queued: {}, held: {} };
  }
};

// Tasks whose thread the user deleted: the server list must not bring them back.
const hiddenTasksKey = (of = activeWorkspace) => `aa.hiddenTasks:${config.apiBaseUrl}:${of ?? 'default'}`;
function hiddenTasks(key = hiddenTasksKey()): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function hideTask(taskId: string, key = hiddenTasksKey()) {
  try {
    localStorage.setItem(key, JSON.stringify([...hiddenTasks(key), taskId]));
  } catch {
    /* best-effort */
  }
}

const newId = () => crypto.randomUUID();

function without<T>(all: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _, ...rest } = all;
  return rest;
}

/** Pasted images being saved, per thread. */
const pastes = new Map<string, Promise<void>>();

function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** `id`: the task's own, so that it can't come in twice, whoever brings it. */
function importedThread(task: ServerTask, id = task.id): Session {
  return {
    id,
    runner: 'cloud',
    agent: { id: task.agentId, name: task.agentName ?? 'Agent' },
    title: task.name || titleFrom(task.description) || 'Cloud task',
    createdAt: task.createdAt,
    clientId: null,
    mcpEndpointUrl: null,
    mcpIds: [],
    skillIds: [],
    messages: [{ id: newId(), role: 'user', text: task.description }],
    // Follow-ups go to this task as queue_message (see lib/cloud.ts).
    resumeId: task.id,
    cwd: null,
    attachments: [],
    model: null,
    effort: null,
    access: 'auto',
    readCount: 1,
    owner: accountId() ?? '',
    imported: true,
  };
}

const queues = new Map<string, Promise<void>>();
function serial(key: string, job: () => Promise<void>): Promise<void> {
  const next = (queues.get(key) ?? Promise.resolve()).then(job, job);
  queues.set(key, next);
  return next;
}

class SignInCancelled extends Error {}

/** What to tell the user when signing in fails; the details go to the console. */
function signInProblem(e: unknown): string {
  const detail = e instanceof Error ? e.message : String(e);
  if (/didn't come back/.test(detail)) return 'The browser didn’t come back to the app in two minutes. Try again.';
  if (/loopback bind/.test(detail)) return 'Another sign-in is still waiting in the browser. Finish it, or try again in two minutes.';
  if (/state mismatch/.test(detail)) return 'That was an older sign-in page. Try again and use the page that opens.';
  return `Couldn’t sign in: ${detail}. Try again.`;
}

/** What to tell the user when the keychain won't give back the saved sign-in. */
function keychainHint(detail: string): string {
  const cancelled = /cancel|denied|-128|-25293/i.test(detail);
  return cancelled
    ? 'macOS Keychain access was cancelled, so your saved sign-in could not be read. Click "Try again" and choose "Always Allow" for AgentArea Desktop.'
    : `Could not read your saved sign-in from the macOS Keychain (${detail}). Click "Try again" or sign in.`;
}

const NO_INBOX = { cloudInbox: [], cloudInboxOf: null, inboxError: null, cloudWorking: [] };
const NO_LISTS: Lists = { mcps: [], skills: [], agents: [], lists: 'loading' };

/** To show at the next start, before the server answered. */
const rememberWorkspaces = (list: Workspace[]) => {
  remember('workspaces', '', list);
  onlyWorkspaces(list.map((w) => w.id));
};

/** How long until AgentArea is tried again, longer each time it can't be reached. */
const RECONNECT_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const LISTS_AGAIN_MS = 15_000;

/**
 * The question on screen that typed text would answer. One the agent went on
 * from, or that the user answered already, isn't.
 */
function shownQuestion(s: Session): string | null {
  const at = s.messages.map((m) => !!m.request).lastIndexOf(true);
  if (at < 0) return null;
  const since = s.messages.slice(at + 1).filter((m) => m.role !== 'note' && !m.unsent);
  if (since.some((m) => m.role === 'assistant' || m.role === 'tool')) return null;
  // An answer that failed on this side leaves the question open.
  const last = since[since.length - 1];
  if (last && (last.role === 'user' || last.eventId)) return null;
  return s.messages[at].requestId ?? 'unknown';
}

/** One decision or answer in the inbox, by what it was about. */
/** An Allow or Deny without an answer from the agent's process: when that is said, and when it isn't waited for any more. */
const SLOW_MS = 15_000;
const LOST_MS = 45_000;

const decisionKey = (i: { taskId: string; escalationId: string | null }) => `${i.taskId}:${i.escalationId ?? ''}`;

/** Seen to its end; a question there still waits for its answer. */
const readTo = (messages: Message[]): Partial<Session> => {
  const last = messages[messages.length - 1];
  return { readCount: messages.length, asks: last?.role === 'assistant' && isQuestion(last.text) ? messages.length : undefined };
};

const NEW_THREAD = 'New thread';

const blankSession = (runner: Runner): Session => ({
  id: newId(),
  runner,
  agent: null,
  title: NEW_THREAD,
  createdAt: Date.now(),
  clientId: null,
  mcpEndpointUrl: null,
  mcpIds: [],
  skillIds: [],
  messages: [],
  resumeId: null,
  cwd: null,
  attachments: [],
  model: null,
  effort: null,
  access: 'auto',
  readCount: 0,
  owner: accountId() ?? '',
});

/** The CLI of the newest thread: what a new one starts with. */
export const lastRunner = (sessions: Session[]): LocalRunner => (sessions[0]?.runner === 'codex' ? 'codex' : 'claude');

/** Full access was given to one agent, not to the next. */
const fullEnds = (s: Session, runner: Runner): Partial<Session> => (runner !== s.runner && s.access === 'full' ? { access: 'auto' } : {});

export const useAppStore = create<AppState>((set, get) => {
  const before = savedQueue();
  /**
   * Threads of another account or server whose agent still works or needs its
   * user. Nothing shows them; what their agents write is saved to their own
   * workspace, and they are back in `away` with their account.
   */
  let parked: AwayThread[] = [];
  const isParked = (id: string) => parked.some((a) => a.session.id === id);
  /** One that doesn't say whose it is waits for an account that has its workspace. */
  const isKnown = (s: Session, scope: string, of: string | null) =>
    !of || !accountId() || !unclaimed(s, scope) || get().workspaces.some((w) => w.id === of);
  const sortAway = () => {
    const all = [...get().away, ...parked];
    const here = (a: AwayThread) => !!a.peek || (a.scope === scopeOf(a.workspaceId) && isMine(a.session, a.scope) && isKnown(a.session, a.scope, a.workspaceId));
    parked = all.filter((a) => !here(a));
    set({ away: all.filter(here) });
  };
  /** Threads something is under way in (a send, a paste, a connector being added): they are kept when the workspace changes. */
  const busy = new Map<string, number>();
  const during = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    busy.set(id, (busy.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = busy.get(id)! - 1;
      if (left) busy.set(id, left);
      else busy.delete(id);
    }
  };
  /** A thread of the open workspace, or one kept from another. */
  const find = (id: string) => threadById(get(), id) ?? parked.find((a) => a.session.id === id)?.session;
  const patch = (id: string, fn: (s: Session) => Partial<Session>) => {
    const apart = parked.find((a) => a.session.id === id);
    if (apart) {
      const session = { ...apart.session, ...fn(apart.session) };
      parked = parked.map((a) => (a === apart ? { ...a, session } : a));
      return saveAway(apart.scope, session);
    }
    const other = !get().sessions.some((s) => s.id === id) && get().away.find((a) => a.session.id === id);
    if (other) {
      const session = { ...other.session, ...fn(other.session) };
      set((st) => ({ away: st.away.map((a) => (a.session.id === id ? { ...a, session } : a)) }));
      if (!other.peek) saveAway(other.scope, session);
      return;
    }
    const sessions = get().sessions.map((s) => (s.id === id ? { ...s, ...fn(s) } : s));
    set({ sessions });
    saveThreads(sessions);
  };
  /** Used with an account, a thread made without one is that account's. */
  const own = (id: string) => {
    const owner = accountId();
    const session = find(id);
    if (owner && session && !session.owner && !isParked(id)) patch(id, () => ({ owner }));
  };
  const append = (id: string, msgs: Omit<Message, 'id'>[]) =>
    patch(id, (s) => ({ messages: [...s.messages, ...msgs.map((m) => ({ ...m, id: newId() }))] }));
  /**
   * The path of a thread's own workspace, also when another one is open. Never
   * another's: one the account can't open, or that isn't known, is refused.
   */
  const placeOfThread = (id: string): string => {
    const { away, workspaceId, workspaces } = get();
    const other = away.find((a) => a.session.id === id);
    const of = other ? other.workspaceId : workspaceId;
    if (isParked(id)) throw new Refused('Not sent: this thread belongs to another account.');
    // A server without workspaces, or not signed in.
    if (!of && !workspaces.length) return '/v1';
    if (!of) throw new Refused('Not sent: it isn’t known which workspace this thread belongs to. Open it in one first.');
    const workspace = workspaces.find((w) => w.id === of);
    if (workspaces.length && !workspace) throw new Refused('Not sent: you can’t open this thread’s workspace with this account.');
    return workspace ? inWorkspace(workspace.slug) : workspacePath(of);
  };
  const movedFrom = (id: string, place: string): boolean => {
    try {
      return placeOfThread(id) !== place;
    } catch {
      return true;
    }
  };
  /** Put a new thread where it belongs: next to the open ones, or to those of its workspace. */
  const place = (session: Session, of: string | null) => {
    if (of === activeWorkspace) {
      const sessions = [session, ...get().sessions];
      set({ sessions });
      return saveThreads(sessions);
    }
    set((st) => ({ away: [...st.away, { scope: scopeOf(of), workspaceId: of, session }] }));
    saveAway(scopeOf(of), session);
  };
  /** The user writes in a task they were only reading: it becomes a thread of its workspace. */
  const keep = (id: string) => {
    const read = get().away.find((a) => a.peek && a.session.id === id);
    if (!read) return;
    set((st) => ({ away: st.away.filter((a) => a !== read) }));
    // The list of the user's own tasks may have brought in the same one.
    const twins = get().sessions.filter((s) => read.scope === sessionsKey() && s.imported && s.resumeId === read.session.resumeId);
    if (twins.length) {
      const sessions = get().sessions.filter((s) => !twins.includes(s));
      set({ sessions });
      saveThreads(sessions, twins.map((s) => s.id));
    }
    // No longer a mere copy of the server's list, which drops what others started.
    place({ ...read.session, imported: undefined }, read.workspaceId);
  };
  const setRunning = (id: string, on: boolean) => {
    if (on) turnStarted.set(id, Date.now());
    else turnStarted.delete(id);
    set((st) => ({ running: { ...st.running, [id]: on } }));
    if (!on) void flushThreads();
  };

  // The current workspace's threads are being read from disk. Threads made
  // meanwhile (or while they couldn't be read) are kept and saved with them.
  /** Threads that don't say whose they are were left out: it isn't known yet whether the account has this workspace. */
  let leftOut = false;
  const readThreads = async () => {
    const key = sessionsKey();
    const here = staying();
    leftOut = false;
    try {
      const all = await openThreads(key, activeWorkspace ? legacySessionsKey() : null);
      if (!here()) return;
      const stored = all.filter((s) => isKnown(s, key, activeWorkspace));
      leftOut ||= stored.length < all.length;
      // Kept while the user was in another workspace: these are the newer ones.
      const back = new Map(get().away.flatMap((a) => (a.scope === key && !a.peek ? [[a.session.id, a.session] as const] : [])));
      // Those of the account that signed in join the ones already on screen.
      const newer = new Map([...back, ...get().sessions.map((s) => [s.id, s] as const)]);
      const ids = new Set(stored.map((s) => s.id));
      const tasks = new Set(stored.flatMap((s) => (s.runner === 'cloud' && s.resumeId ? [s.resumeId] : [])));
      const made = get().sessions.filter((s) => !ids.has(s.id) && !(s.runner === 'cloud' && s.resumeId && tasks.has(s.resumeId)));
      const unsaved = [...back.values()].filter((s) => !ids.has(s.id));
      const sessions = [...made, ...unsaved.filter((s) => !made.some((m) => m.id === s.id)), ...stored.filter((s) => !deleted.has(s.id)).map((s) => newer.get(s.id) ?? s)];
      set((st) => ({ sessions, away: st.away.filter((a) => a.peek || a.scope !== key), threadsError: null, threadsLoaded: true }));
      if (made.length || back.size) saveThreads(sessions);
      join();
      void joinElsewhere();
    } catch (e) {
      if (here())
        set({ threadsError: `Your saved threads couldn't be opened, and nothing was changed in them. New threads aren't saved until this is fixed. ${e}` });
    }
  };
  // Which agents still work comes first: a thread isn't shown as done, and sent to, while its agent works.
  let reading: Promise<void> = Promise.resolve().then(() => liveKnown).then(readThreads);
  /** Resolves once the current workspace's threads are read, or failed to. */
  const threadsRead = async () => {
    let seen;
    do await (seen = reading);
    while (seen !== reading);
  };
  /** Workspaces whose saved threads were already checked for ones that need the user. */
  const looked = new Set<string>();
  /** Workspaces opened since the start. */
  const visited = new Set<string>([sessionsKey()]);
  /** A cloud thread the user wrote in whose answer didn't arrive here yet. */
  const unfinished = (s: Session) =>
    s.runner === 'cloud' && !!s.resumeId && !s.imported && /^(user|tool)$/.test(s.messages[s.messages.length - 1]?.role ?? '');
  const lookElsewhere = async (workspaces: Workspace[]) => {
    for (const w of workspaces) {
      const scope = scopeOf(w.id);
      if (looked.has(scope) || scope === sessionsKey()) continue;
      looked.add(scope);
      const stored = await peekThreads(scope);
      // Opened meanwhile: its threads are, or were, on screen.
      if (visited.has(scope)) continue;
      const needed = new Set([...localInbox(stored, {}, {}).map((i) => i.session), ...stored.filter(unfinished)]);
      const waiting = [...needed].filter((s) => !find(s.id)).map((session) => ({ scope, workspaceId: w.id, session }));
      if (waiting.length) set((st) => ({ away: [...st.away, ...waiting] }));
    }
  };
  /** The workspace changed: its threads replace the ones shown. */
  const switchThreads = (from: { scope: string; workspaceId: string | null }) => {
    // Agents there go on working, and may need the user.
    const { sessions, running, approvals, queued, threadsLoaded } = get();
    const needed = new Set(localInbox(sessions, running, approvals).map((i) => i.session.id));
    const kept = sessions.filter((s) => running[s.id] || queued[s.id]?.length || needed.has(s.id) || busy.has(s.id) || unfinished(s));
    // Left before its threads were read: those kept from the last time are still only there.
    const replaced = (a: AwayThread) => a.scope === from.scope && (threadsLoaded || kept.some((s) => s.id === a.session.id));
    set((st) => ({ away: [...st.away.filter((a) => a.peek || !replaced(a)), ...kept.map((session) => ({ ...from, session }))] }));
    sortAway();
    looked.add(from.scope).add(sessionsKey());
    visited.add(sessionsKey());
    // Taken at once: from here on, nothing may be saved to the workspace left behind.
    set({ sessions: [], selectedId: null, threadsError: null, threadsLoaded: false });
    return (reading = readThreads());
  };
  /** Another account or server is in use from now on: what is the old one's leaves the screen, not the disk. */
  const changeAccount = (from: { scope: string; workspaceId: string | null }, next?: string | null) => {
    accountChanged(next);
    visit++;
    going++;
    clearTimeout(retry);
    clearTimeout(listsRetry);
    set({ workspaces: [], workspaceId: activeWorkspace, connection: 'offline', connectionError: null, ...NO_LISTS, ...NO_INBOX });
    // What was only being read is the old account's too.
    set((st) => ({ away: st.away.filter((a) => !a.peek) }));
    looked.clear();
    visited.clear();
    void switchThreads(from);
  };
  /** The server said which workspaces the account has: what waited for that is shown. */
  const workspacesKnown = () => {
    sortAway();
    if (leftOut && get().workspaces.some((w) => w.id === activeWorkspace)) reading = readThreads();
  };
  /** Who signed in; before anything is asked of the server for them. `before`: they were already, when the app didn't note who. */
  const signInAs = (id: string, before = false) => {
    const was = accountId();
    if (id === was) return;
    if (was) return changeAccount({ scope: sessionsKey(), workspaceId: activeWorkspace }, id);
    // From using the app without an account: what is open stays, theirs joins it.
    accountChanged(id);
    if (before && activeWorkspace) claim(sessionsKey());
    const scope = sessionsKey();
    const waits = get().sessions.filter((s) => !isKnown(s, scope, activeWorkspace));
    if (waits.length) {
      parked.push(...waits.map((session) => ({ scope, workspaceId: activeWorkspace, session })));
      set((st) => ({ sessions: st.sessions.filter((s) => !waits.includes(s)) }));
    }
    sortAway();
    looked.clear();
    reading = readThreads();
  };

  /** Raised by every connect: an earlier one that is still on its way gives up. */
  let attempt = 0;
  let failures = 0;
  let triedAt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const reconnect = () => {
    clearTimeout(retry);
    if (get().connection === 'offline' && get().auth.user) void get().connect();
  };
  const reconnectLater = () => {
    clearTimeout(retry);
    retry = setTimeout(reconnect, RECONNECT_MS[Math.min(failures++, RECONNECT_MS.length - 1)]);
  };
  // Back at the computer, or on the network: no need to wait for the next try.
  const wake = () => {
    if (Date.now() - triedAt > RECONNECT_MS[0]) reconnect();
  };
  window.addEventListener('focus', wake);
  window.addEventListener('online', reconnect);
  import.meta.hot?.dispose(() => {
    // What is still on its way isn't for this store any more.
    visit++;
    clearTimeout(retry);
    clearTimeout(listsRetry);
    window.removeEventListener('focus', wake);
    window.removeEventListener('online', reconnect);
  });

  let listsTurn = 0;
  let listsRetry: ReturnType<typeof setTimeout> | undefined;
  const slugOf = (id: string | null) => get().workspaces.find((w) => w.id === id)?.slug ?? null;
  // Another place may have read the open workspace's agents again.
  onRead((name, of, value) => {
    if (name === AGENTS && of === (activeWorkspace ?? '') && get().agents !== value) set({ agents: value as CatalogItem[] });
  });
  /** What the open workspace has to pick from. A list that fails is tried again; the others are used meanwhile. */
  const loadLists = async () => {
    clearTimeout(listsRetry);
    const turn = ++listsTurn;
    const here = staying();
    const { mcps, skills, agents } = await readLists(activeWorkspace ?? '', slugOf(activeWorkspace));
    if (!here() || turn !== listsTurn) return;
    const all = mcps && skills && agents;
    set({ ...(mcps && { mcps }), ...(skills && { skills }), ...(agents && { agents }), lists: all ? 'ready' : 'failed' });
    if (!all) listsRetry = setTimeout(() => get().connection === 'connected' && void loadLists(), LISTS_AGAIN_MS);
  };

  /** What was decided, and when: a list asked for before that still has it. */
  const decided = new Map<string, number>();
  const settleCloud = (item: { taskId: string; escalationId: string | null }) => {
    decided.set(decisionKey(item), performance.now());
    set((st) => ({ cloudInbox: st.cloudInbox.filter((i) => decisionKey(i) !== decisionKey(item)) }));
  };
  /** When the list shown was asked for: an older one that comes later is dropped. */
  let inboxAsked = 0;

  onThreadsSaved((error) => {
    const threadsError = error && `Changes to your threads aren't being saved: ${error}`;
    if (get().threadsLoaded && threadsError !== get().threadsError) set({ threadsError });
  });

  /** What a refusal told the user is open now, and how much of the thread they had then. */
  const told = new Map<string, { open: string | null; count: number }>();
  const questionFor = (s: Session) => {
    const t = told.get(s.id);
    return t && s.messages.length <= t.count ? t.open : shownQuestion(s);
  };

  /** False when it was refused: nothing was sent, and the message is out of the thread again. */
  const runTurn: Run = async (sessionId, message, onTaken) => {
    // Sent blindly after one that may have started a task, it could start a second one.
    // When that one isn't there, the user sees it first and decides what goes out.
    if (find(sessionId)?.lost && !((await settle(sessionId)) && !find(sessionId)?.messages.slice(-1)[0]?.unsent)) return false;
    return runNow(sessionId, message, onTaken);
  };
  type Run = (sessionId: string, message: Omit<QueuedMessage, 'answers'> & { answers?: string | null }, onTaken?: () => void) => Promise<boolean>;
  /** Threads with a message on its way now: its answer may still come. */
  const leaving = new Set<string>();
  /** A request can still be on its way for a while after its connection broke; a task writes down a message only when its turn comes. */
  const surely = (lost: Lost) => (lost.failedAt ?? lost.at) + (lost.taskId ? 60_000 : 15_000);
  const setUnsent = (id: string, lost: Lost, why: Unsent['why']) =>
    patch(id, (s) => ({
      lost: undefined,
      // A task that is gone can't go on.
      ...(why === 'gone' && { resumeId: null }),
      messages: s.messages.map((m) => (m.id === lost.message ? { ...m, unsent: { text: lost.text, files: lost.files, answers: lost.answers, why } } : m)),
    }));
  /** Finds out what became of a message nobody answered for; false while that isn't known. */
  const settle = async (id: string): Promise<boolean> => {
    const before = find(id);
    const { lost, agent } = before ?? {};
    if (!before || !lost || !agent) return true;
    if (leaving.has(id)) return false;
    const late = Date.now() >= surely(lost);
    let found: Found = 'unclear';
    try {
      const prompt = before.messages.find((m) => m.id === lost.message)?.text ?? lost.text;
      found = await findLost(placeOfThread(id), agent.id, prompt, lost);
    } catch (e) {
      console.warn('looking for a message without an answer failed:', e);
    }
    if (find(id)?.lost?.message !== lost.message) return !find(id)?.lost;
    if (found === 'unclear' || (found === 'absent' && !late)) {
      if (!late) lookAgain(id, lost, surely(lost) - Date.now() + 1000);
      else if (!lost.unclear) patch(id, () => ({ lost: { ...lost, unclear: true } }));
      return false;
    }
    if (found === 'gone' || found === 'absent') {
      setUnsent(id, lost, found === 'gone' ? 'gone' : lost.taskId ? 'not-arrived' : 'not-started');
      return true;
    }
    const { taskId } = found;
    // The finished task the thread went on from doesn't come back as another one.
    const from = find(id)?.resumeId;
    if (from && from !== taskId) hideTask(from, hiddenTasksKey(get().away.find((a) => a.session.id === id)?.workspaceId ?? get().workspaceId));
    patch(id, () => ({ resumeId: taskId, lost: undefined }));
    // The list of the user's own tasks may have brought it in as another thread.
    const twins = get().sessions.filter((s) => s.id !== id && s.imported && s.resumeId === taskId);
    if (twins.length) {
      const sessions = get().sessions.filter((s) => !twins.includes(s));
      set({ sessions });
      saveThreads(sessions, twins.map((s) => s.id));
    }
    await loadHistory(id).catch((e) => console.warn('loading the task history failed:', e));
    void get().loadInbox();
    return true;
  };
  const lookAgain = (id: string, lost: Lost, ms: number) => void setTimeout(() => find(id)?.lost?.message === lost.message && void settle(id), ms);
  const settleSoon = (id: string, lost: Lost) => [2000, 5 * 60_000].forEach((ms) => lookAgain(id, lost, ms));

  const runNow: Run = async (sessionId, { text, files, answers }, onTaken) => {
    const session = find(sessionId);
    if (!session) return false;
    const refuse = (text: string, detail?: string) => {
      set((st) => ({ refused: { ...st.refused, [sessionId]: { text, detail } } }));
      return false;
    };
    // The thread's own workspace, also when the user moves to another one.
    const other = get().away.find((a) => a.session.id === sessionId);
    const of = other ? other.workspaceId : get().workspaceId;
    const saved = { scope: other?.scope ?? sessionsKey(), workspace_id: other ? other.workspaceId : activeWorkspace };
    let place: string | null = null;
    try {
      place = placeOfThread(sessionId);
    } catch (e) {
      // An agent on this computer works without the workspace too, just not with what is in it.
      if (session.runner === 'cloud' || isParked(sessionId)) return refuse((e as Error).message);
    }
    const workspace = place && of ? { slug: get().workspaces.find((w) => w.id === of)?.slug ?? of, name: get().workspaces.find((w) => w.id === of)?.name ?? null } : null;
    const hidden = hiddenTasksKey(of);
    const still = sameAccount();
    const seen = answers === undefined ? questionFor(session) : answers;
    // Asked again here: the thread may have got another agent or folder since they were attached.
    const unsafe = unsafeFile(files, session);
    if (unsafe) return refuse(`Not sent: ${unsafe}`);
    const prompt = files.length ? `${text}\n\n${fileList(files, session, session.attachmentNames)}` : text;
    const mine = newId();
    own(sessionId);
    patch(sessionId, (s) => ({ messages: [...s.messages, { id: mine, role: 'user', text: prompt }] }));
    // A thread started on something (an event) already says what it is about.
    if (session.title === NEW_THREAD && !session.messages.some((m) => m.role === 'user'))
      patch(sessionId, () => ({ title: titleFrom(text) }));
    setRunning(sessionId, true);
    try {
      if (session.runner === 'cloud') {
        if (!session.agent) throw new Error('Pick a cloud agent first');
        const ended = await runCloud({
          place: place!,
          workspace: workspace?.name ?? 'This workspace',
          agentId: session.agent.id,
          taskId: session.resumeId,
          prompt,
          ref: mine,
          limit: ownLimit(of, session.agent.id),
          answers: seen,
          still,
          onLeaving: (taskId) => {
            leaving.add(sessionId);
            patch(sessionId, () => ({ lost: { message: mine, at: Date.now(), taskId, answers: taskId ? (seen ?? null) : null, text, files } }));
          },
          onTaken: () => {
            leaving.delete(sessionId);
            patch(sessionId, () => ({ lost: undefined }));
            onTaken?.();
          },
          onTaskId: (taskId) => {
            // Deleted before the task had an id: it must not come back as a new thread.
            if (wasDeleted(sessionId)) hideTask(taskId, hidden);
            // The finished task the thread went on from is this thread's: it doesn't come back as another one.
            const from = find(sessionId)?.resumeId;
            if (from && from !== taskId) hideTask(from, hidden);
            patch(sessionId, () => ({ resumeId: taskId }));
          },
          onAnswered: () => {
            const item = get().cloudInbox.find((i) => i.taskId === session.resumeId);
            if (item?.status === 'failed') failedChanged();
            if (item) settleCloud(item);
          },
          onMessages: (msgs) => {
            const shown = new Set(find(sessionId)?.messages.map((m) => m.eventId));
            append(sessionId, msgs.filter((m) => !m.eventId || !shown.has(m.eventId)));
            // An approval: the inbox is where it is decided.
            if (msgs.some((m) => m.role === 'note')) void get().loadInbox();
          },
        });
        told.delete(sessionId);
        if (ended === 'input.request') await get().loadInbox();
        if (!ended || !READY_FOR_NEXT.has(ended)) hold(sessionId);
        setRunning(sessionId, false);
        // The server closes a long stream; the task may have gone on.
        if (!ended) {
          void loadHistory(sessionId).catch((e) => console.warn('loading the task history failed:', e));
          // From here on only AgentArea's list says that it still works.
          void get().loadInbox();
        }
        void drain(sessionId);
      } else {
        // Reloaded from here on, the page finds the message its agent works on.
        await flushThreads();
        const token = place ? await freshAccessToken() : null;
        if (!still()) throw new Refused('Not sent: the account changed before the agent started.');
        const account = token && sessionAccount();
        // Local turns end on the `agent-turn-end` event.
        await runLocal({
          runner: session.runner as LocalRunner,
          sessionId,
          prompt,
          resumeId: session.resumeId,
          mcpUrl: place ? session.mcpEndpointUrl : null,
          token,
          account,
          cwd: session.cwd,
          model: session.model,
          effort: session.effort && hasLevel(session.runner as LocalRunner, session.model, session.effort) ? session.effort : null,
          access: session.access,
          shared: session.shared === true,
          outside: session.outside === true,
          // Cloud data sources: the agent reads workspace files as this user,
          // under /v1/workspaces/{slug}/ (the API selects the workspace by path).
          workspace: workspace?.slug ?? null,
          workspaceName: workspace?.name ?? null,
          apiBase: config.apiBaseUrl,
          toolsKey: [...session.mcpIds, ...session.skillIds].sort().join(','),
          turn: mine,
          place: saved,
        });
        onTaken?.();
      }
      return true;
    } catch (e) {
      leaving.delete(sessionId);
      if (e instanceof Refused) {
        patch(sessionId, (s) => {
          const messages = s.messages.filter((m) => m.id !== mine);
          return { messages, readCount: Math.min(s.readCount, messages.length), title: session.title, lost: undefined };
        });
        setRunning(sessionId, false);
        refuse(e.message, e.detail);
        if (e.open === undefined) return false;
        // What is asked now goes on screen, and off the list what no longer is.
        await loadHistory(sessionId).catch((err) => console.warn('loading the task history failed:', err));
        told.set(sessionId, { open: e.open, count: find(sessionId)?.messages.length ?? 0 });
        void get().loadInbox();
        return false;
      }
      if (e instanceof Unanswered) {
        const lost = find(sessionId)?.lost;
        if (lost) {
          const given = { ...lost, failedAt: Date.now(), detail: e.message };
          patch(sessionId, () => ({ lost: given }));
          settleSoon(sessionId, given);
        }
      } else append(sessionId, [{ role: 'error', text: String(e) }]);
      hold(sessionId);
      setRunning(sessionId, false);
      return true;
    }
  };
  /** What is queued waits for the user: the turn ended in a way that may change what they want. */
  const hold = (id: string) => {
    if (get().queued[id]?.length) set((st) => ({ held: { ...st.held, [id]: true } }));
  };
  /** Not sent: first in the queue again, which waits for the user. The question it was for is gone, unless `answers` says so. */
  const requeue = (id: string, message: QueuedMessage, answers?: string | null) =>
    set((st) => ({
      queued: { ...st.queued, [id]: [{ ...message, answers }, ...(st.queued[id] ?? [])] },
      held: { ...st.held, [id]: true },
    }));
  const drain = async (id: string) => {
    const next = get().queued[id]?.[0];
    if (!next || get().held[id] || get().running[id]) return;
    // Nobody sees how it goes: it waits for its account.
    if (isParked(id)) return hold(id);
    get().removeQueued(id, next.id);
    await during(id, async () => {
      if (!(await runTurn(id, next)) && find(id)) requeue(id, next);
    });
  };

  // The user's own tasks started outside the desktop (web, API) show up as
  // threads next to its own; other people's tasks stay in the web app.
  const syncServerTasks = async () => {
    const here = staying();
    const me = tokenSubject(await freshAccessToken());
    if (!me) return;
    // Without the saved threads every task would look new.
    await threadsRead();
    if (!get().threadsLoaded) return;
    const all = await listServerTasks();
    if (!here()) return;
    const tasks = all.filter((t) => t.createdBy === me);
    const others = new Set(all.filter((t) => t.createdBy !== me).map((t) => t.id));
    const kept = get().sessions.filter((s) => !(s.imported && s.resumeId && others.has(s.resumeId)));
    const known = new Set(kept.flatMap((s) => (s.runner === 'cloud' && s.resumeId ? [s.id, s.resumeId] : [s.id])));
    const hidden = hiddenTasks();
    // Started by a message that is still looked for: it is that thread's.
    const looked = new Set([...kept, ...get().away.map((a) => a.session)].map((s) => s.lost?.message));
    const fresh = tasks.filter((t) => !known.has(t.id) && !hidden.has(t.id) && !(t.ref && (looked.has(t.ref) || hidden.has(t.ref)))).map((t) => importedThread(t));
    if (!fresh.length && kept.length === get().sessions.length) return;
    const sessions = [...kept, ...fresh].sort((a, b) => b.createdAt - a.createdAt);
    const gone = get().sessions.filter((s) => !kept.includes(s)).map((s) => s.id);
    set({ sessions });
    saveThreads(sessions, gone);
  };

  const logs = new Map<string, any[]>();
  /** Tasks whose missing answer was already looked for. */
  const caught = new Set<string>();
  /** How many places on screen show a thread opened beside the inbox. */
  const readers = new Map<string, number>();
  /** The last `openThread`: an earlier one that is still on its way gives up. */
  let going = 0;
  // A cloud thread catches up with its task's log each time it is opened: the
  // task goes on while the app is closed, and on the web.
  // `news`: it just finished, and nobody asked for it.
  const loadHistory = async (sessionId: string, news = false) => {
    const session = find(sessionId);
    if (session?.runner !== 'cloud' || !session.agent || !session.resumeId || get().running[sessionId]) return;
    if (get().connection !== 'connected') return;
    const taskId = session.resumeId;
    const events = await listTaskEvents(session.agent.id, taskId, placeOfThread(sessionId), logs.get(taskId));
    // The last ones read are kept: following an open task then asks only for the log's end.
    logs.delete(taskId);
    logs.set(taskId, events);
    if (logs.size > 8) logs.delete(logs.keys().next().value!);
    const log = historyMessages(events);
    const now = find(sessionId);
    if (!log.length || !now || now.resumeId !== session.resumeId || get().running[sessionId]) return;
    // Only the task's title so far: the log starts with the message itself.
    const stub = now.imported && now.messages.length === 1 && log[0].role === 'user';
    const messages = caughtUp(stub ? [] : now.messages, log, newId);
    if (!messages) return;
    // What the user opened is no new reply: neither the past of a task that was
    // only a title so far, also when they have moved on before it came, nor what
    // comes while it is on screen.
    if (readers.has(sessionId) && !stub) patch(sessionId, () => ({ messages, ...readTo(messages) }));
    else patch(sessionId, () => ({ messages, ...(stub && !news && { readCount: messages.length }) }));
  };

  // One global listener pair; events carry the session id. Dropped on hot reload
  // so the old store doesn't keep writing stale sessions.
  const setDraft = (id: string, fn: (d: string) => string) =>
    set((st) => ({ drafts: { ...st.drafts, [id]: fn(st.drafts[id] ?? '') } }));
  const dropApproval = (sessionId: string, id: string) =>
    set((st) => ({ approvals: { ...st.approvals, [sessionId]: (st.approvals[sessionId] ?? []).filter((a) => a.id !== id) } }));

  /** Turns whose end is in their thread. */
  const ended = new Set<string>();
  /** What is saved of a turn needn't be kept for a reload. */
  const report = async (id: string, { turn, seq }: Stamp) => {
    await flushThreads();
    if (get().threadsLoaded && !get().threadsError && isSaved(id, turn, seq)) await seenLocal(id, turn, seq).catch(() => {});
  };
  const reports = new Set<string>();
  const reportSoon = (id: string) => {
    if (reports.has(id)) return;
    reports.add(id);
    setTimeout(() => {
      reports.delete(id);
      const at = find(id)?.at;
      if (at) void report(id, at);
    }, REPORT_MS);
  };
  /** Whether what came with `e` is in the thread already: saved before the page was reloaded. */
  const has = (s: Session | undefined, e: Stamp) => !!e.turn && s?.at?.turn === e.turn && s.at.seq >= e.seq;
  /** Said in the same change as what came with `e`, so that both are saved or neither. */
  const mark = ({ turn, seq }: Stamp): Partial<Session> => (turn ? { at: { turn, seq } } : {});

  const local: Parameters<typeof onLocal>[0] = {
    line: ({ session_id, line, ...stamp }) => {
      const thread = find(session_id);
      const runner = thread?.runner;
      if (runner !== 'claude' && runner !== 'codex') return;
      const { resumeId, model, messages, results, delta } = parseLine(runner, line);
      if (delta) setDraft(session_id, (d) => d + delta);
      // The finished text replaces what streamed in for it.
      if (messages.some((m) => m.role === 'assistant')) setDraft(session_id, () => '');
      const resumed = !!resumeId && resumeId !== thread?.resumeId;
      const other = !!model && (model !== thread?.ran?.model || thread.ran.as !== thread.model);
      if (has(thread, stamp) || !(resumed || other || messages.length || results?.length)) return;
      patch(session_id, (s) => ({
        ...(resumed && { resumeId }),
        ...(other && { ran: { as: s.model, model, of: findModel(useModels.getState()[runner], s.model)?.resolved } }),
        messages: [...s.messages, ...messages.map((m) => ({ ...m, id: newId() }))].map((m) => {
          const r = m.callId ? results?.find((x) => x.callId === m.callId) : undefined;
          return r ? { ...m, result: r.text, ...(r.failed !== undefined && { failed: r.failed }) } : m;
        }),
        ...mark(stamp),
      }));
      if (stamp.turn) reportSoon(session_id);
    },
    approval: (a) => {
      forget(requestKey(a.session_id, a.id));
      set((st) => ({
        approvals: { ...st.approvals, [a.session_id]: [...(st.approvals[a.session_id] ?? []).filter((x) => x.id !== a.id), a] },
      }));
    },
    resolved: ({ session_id, id }) => dropApproval(session_id, id),
    turnEnd: ({ session_id, error, interrupted, ...stamp }) => {
      if (stamp.turn) {
        if (ended.has(stamp.turn)) return;
        ended.add(stamp.turn);
        patch(session_id, () => mark(stamp));
      }
      // Text that streamed but never landed (e.g. Stop mid-reply) is kept.
      const draft = get().drafts[session_id]?.trim();
      if (draft) append(session_id, [{ role: 'assistant', text: draft }]);
      setDraft(session_id, () => '');
      set((st) => ({ approvals: { ...st.approvals, [session_id]: [] } }));
      // Before `running` clears: how the turn ended is the thread's last message by then (see notify.ts).
      if (error) append(session_id, [{ role: 'error', text: error }]);
      else if (interrupted) append(session_id, [{ role: 'note', text: 'Stopped' }]);
      if (error || interrupted) hold(session_id);
      setRunning(session_id, false);
      if (stamp.turn) void report(session_id, stamp);
      // Right after a reload the sign-in may still be on its way.
      void restored.then(() => drain(session_id));
    },
  };

  type Late = { id: string; stamp: Stamp; tell: () => void };
  /** Events that come before it is known which turns run; null from then on. */
  let early: Late[] | null = [];
  /**
   * Turns from before the page was reloaded, until their thread is there. `live`:
   * how they stand, null when they went on since; it is asked again then, and
   * `later` has what comes until the answer.
   */
  const unjoined = new Map<string, { place: Place | null; live: LiveTurn | null; later: Late[] | null }>();
  const tell = (e: Late) => {
    const waits = unjoined.get(e.id);
    if (early) early.push(e);
    else if (waits?.later) waits.later.push(e);
    else if (waits) waits.live = null;
    else e.tell();
  };
  const heard = <E extends Stamp & { session_id: string }>(fn: (e: E) => void) => (e: E) => tell({ id: e.session_id, stamp: e, tell: () => fn(e) });
  /** Go on with a turn: what the thread lacks of it, then what came since. */
  const goOn = (id: string, live: LiveTurn, later: Late[]) => {
    const { turn, end } = live;
    const thread = find(id);
    const over = !!end && (live.seen || has(thread, { turn, seq: end.seq }));
    if (over) ended.add(turn);
    else {
      setRunning(id, true);
      turnStarted.set(id, live.began);
      set((st) => ({ held: { ...st.held, [id]: !!before.held[id] } }));
    }
    setDraft(id, () => '');
    const say = (from: number, to: number) =>
      live.lines.filter((l) => l.seq > from && l.seq < to).forEach((l) => local.line({ session_id: id, turn, ...l }));
    const gap = live.dropped ?? 0;
    say(0, gap);
    if (gap && !has(thread, { turn, seq: gap }))
      patch(id, (s) => ({
        messages: [...s.messages, { id: newId(), role: 'note', text: 'Some of the agent’s output is missing here: there was too much to keep while it couldn’t be saved.' }],
        ...mark({ turn, seq: gap }),
      }));
    const last = end?.seq ?? Infinity;
    say(gap, last);
    if (end && !over) local.turnEnd({ session_id: id, turn, ...end });
    // An agent may go on by itself after its turn, and ask.
    say(Math.max(gap, last), Infinity);
    for (const a of live.approvals) if (!get().approvals[id]?.some((x) => x.id === a.id)) forget(requestKey(id, a.id));
    set((st) => ({ approvals: { ...st.approvals, [id]: live.approvals.map((a) => ({ ...a, session_id: id })) } }));
    if (end && over) void report(id, find(id)?.at ?? { turn, seq: end.seq });
    else reportSoon(id);
    for (const e of later) if (e.stamp.turn !== turn || e.stamp.seq > live.seq) e.tell();
  };
  const askAgain = async (id: string) => {
    const waits = unjoined.get(id)!;
    const later: Late[] = (waits.later = []);
    const turns = await liveTurns(id).catch((e) => (console.warn('asking for a running agent failed:', e), []));
    const live = turns.find((t) => t.session_id === id);
    waits.later = null;
    // Gone from the screen meanwhile, with its account.
    if (live && !find(id)) return void (waits.live = later.length ? null : live);
    unjoined.delete(id);
    if (live) goOn(id, live, later);
    else for (const e of later) e.tell();
  };
  /** Go on with the turns whose thread is there. */
  const join = () => {
    for (const [id, { live, later }] of [...unjoined]) {
      if (later || !find(id)) continue;
      if (live) {
        unjoined.delete(id);
        goOn(id, live, []);
      } else liveKnown = Promise.all([liveKnown, askAgain(id)]).then(() => {});
    }
  };
  /** Those of other workspaces; and an agent whose thread is nowhere any more is stopped. */
  const joinElsewhere = async () => {
    for (const [id, { place }] of [...unjoined]) {
      if (!place) continue;
      const { scope, workspace_id } = place;
      try {
        if (scope !== sessionsKey()) {
          const session = (await peekThreads(scope)).find((s) => s.id === id);
          // Opened meanwhile: its threads are read, or were.
          if (session && !find(id) && scope !== sessionsKey()) {
            set((st) => ({ away: [...st.away, { scope, workspaceId: workspace_id, session }] }));
            sortAway();
          }
          join();
        }
        if (unjoined.has(id) && !find(id) && (await threadGone(scope, id)) && !find(id)) {
          unjoined.delete(id);
          await closeLocal(id);
        }
      } catch (e) {
        console.warn('looking for the thread of a running agent failed:', e);
      }
    }
    // Another account's: nothing of it is kept here meanwhile.
    for (const waits of unjoined.values()) waits.live = null;
  };
  const unlisten = onLocal({
    line: heard(local.line),
    approval: heard(local.approval),
    resolved: heard(local.resolved),
    turnEnd: heard(local.turnEnd),
  }).catch(() => undefined); // not running inside Tauri (plain `vite`)
  /** Asked once the events are listened to, so that none is missed in between. */
  let liveKnown: Promise<void> = unlisten
    .then((off) => (off ? liveTurns() : []))
    .catch((e) => (console.warn('asking for the running agents failed:', e), []))
    .then((turns) => {
      for (const live of turns) unjoined.set(live.session_id, { place: live.place, live, later: null });
      const waited = early ?? [];
      early = null;
      waited.forEach(tell);
      join();
      if (get().threadsLoaded) void joinElsewhere();
    })
    // The threads are shown all the same.
    .catch((e) => console.warn('going on with the running agents failed:', e));
  // Closing waits for the last changes, but not for long.
  const unlistenClose = import('@tauri-apps/api/window')
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().onCloseRequested(() => Promise.race([flushThreads(), new Promise<void>((r) => setTimeout(r, 2000))])),
    )
    .catch(() => undefined);
  import.meta.hot?.dispose(() => void Promise.all([unlisten, unlistenClose]).then((offs) => offs.forEach((off) => off?.())));

  // Sign back in from the keychain on start (and after switching environment):
  // a refresh token outlives restarts, so the user isn't asked to log in again.
  const restore = async () => {
    if (withoutSignIn()) {
      set({ auth: { status: 'authenticated', user: null, error: null } });
      return;
    }
    set({ auth: { status: 'authenticating', user: null, error: null } });
    let saved: Awaited<ReturnType<typeof restoreSession>>;
    try {
      saved = await restoreSession();
    } catch (e) {
      const why = e instanceof KeychainError ? keychainHint(e.message) : String(e);
      set({ auth: { status: 'unauthenticated', user: null, error: why } });
      return;
    }
    if (saved) {
      signInAs(accountOf(saved), true);
    }
    if (!saved || !(await freshAccessToken())) {
      set({ auth: { status: 'unauthenticated', user: null, error: null } });
      return;
    }
    set({ auth: { status: 'authenticated', user: { email: saved.email, name: saved.name }, error: null } });
    void get().connect();
  };
  onSessionExpired(() =>
    set({
      auth: { status: 'unauthenticated', user: null, error: 'Your session expired — sign in again.' },
      connection: 'offline',
      ...NO_INBOX,
    }),
  );
  /** The first sign-in from the keychain is through, or failed. */
  const restored = Promise.resolve().then(restore).catch((e) => console.warn('restoring the sign-in failed:', e));
  setWorkspaceRef(activeWorkspace);
  void freshenModels();

  return {
    settings: { theme: 'light' },
    toggleTheme: () =>
      set((s) => ({ settings: { theme: s.settings.theme === 'dark' ? 'light' : 'dark' } })),

    env: currentEnv(),
    setEnv: (apiBaseUrl) => {
      if (get().auth.status === 'authenticating') return;
      const from = { scope: sessionsKey(), workspaceId: activeWorkspace };
      saveEnv(apiBaseUrl);
      dropSession();
      activeWorkspace = savedWorkspace();
      setWorkspaceRef(activeWorkspace);
      set({ env: currentEnv(), auth: { status: 'unauthenticated', user: null, error: null } });
      changeAccount(from);
      // Each environment keeps its own sign-in; pick it up if there is one.
      void restore();
    },

    // Starts as "authenticating" while the keychain is checked (see restore()).
    auth: { status: 'authenticating', user: null, error: null },

    login: async () => {
      set({ auth: { status: 'authenticating', user: null, error: null } });
      try {
        const verifier = randomToken();
        const challenge = await challengeFromVerifier(verifier);
        const state = randomToken();

        const { invoke } = await import('@tauri-apps/api/core');
        const { openUrl } = await import('@tauri-apps/plugin-opener');
        const { fetch } = await import('@tauri-apps/plugin-http');

        const as = await discover();
        const clientId = config.clientId;

        // Start the loopback listener, then send the browser to sign in.
        const redirectPromise = invoke<string>('await_oauth_redirect', { port: LOOPBACK_PORT });
        await openUrl(buildAuthorizeUrl({ endpoint: as.authorization_endpoint, clientId, challenge, state }));

        const query = await redirectPromise;
        const params = new URLSearchParams(query);
        if (params.get('error'))
          throw params.get('error') === 'access_denied'
            ? new SignInCancelled()
            : new Error(params.get('error_description') || params.get('error')!);
        if (params.get('state') !== state) throw new Error('state mismatch (possible CSRF)');
        const code = params.get('code');
        if (!code) throw new Error('no authorization code returned');

        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: config.redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        });
        const tokenRes = await fetch(as.token_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        });
        if (!tokenRes.ok) throw new Error(`token exchange failed (${tokenRes.status})`);
        const tok = (await tokenRes.json()) as {
          access_token: string;
          refresh_token?: string;
          id_token?: string;
          expires_in?: number;
        };

        // OIDC claims (email and profile scopes): the ID token has them, userinfo as a fallback.
        let claims: { email?: string; name?: string; sub?: string } = idTokenClaims(tok.id_token);
        if (!claims.email && as.userinfo_endpoint) {
          try {
            const ui = await fetch(as.userinfo_endpoint, {
              headers: { Authorization: `Bearer ${tok.access_token}` },
            });
            if (ui.ok) claims = { ...claims, ...((await ui.json()) as typeof claims) };
          } catch (e) {
            console.warn('userinfo failed:', e);
          }
        }
        const email = claims.email || claims.sub || NO_EMAIL;
        const name = claims.name || undefined;

        const session = identified({
          accessToken: tok.access_token,
          refreshToken: tok.refresh_token,
          idToken: tok.id_token,
          expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
          clientId,
          tokenEndpoint: as.token_endpoint,
          email,
          name,
        });
        signInAs(accountOf(session));
        await setSession(session);
        // Else the next launch would skip the sign-in just made.
        setWithoutSignIn(false);
        set({ auth: { status: 'authenticated', user: { email, name }, error: null } });
        void get().connect();
      } catch (e) {
        const cancelled = e instanceof SignInCancelled;
        if (!cancelled) console.warn('sign-in failed:', e);
        set({ auth: { status: 'unauthenticated', user: null, error: cancelled ? null : signInProblem(e), cancelled } });
      }
    },

    logout: () => {
      setWithoutSignIn(false);
      void clearSession();
      set({ auth: { status: 'unauthenticated', user: null, error: null } });
      forgetAccount();
      changeAccount({ scope: sessionsKey(), workspaceId: activeWorkspace }, null);
    },

    retrySignIn: () => void restore(),

    // Local use: runners on this machine, no workspace. Remembered across launches.
    continueWithoutSignIn: () => {
      setWithoutSignIn(true);
      set({ auth: { status: 'authenticated', user: null, error: null } });
    },

    connection: 'offline',
    ...NO_LISTS,

    connectionError: null,
    connect: async () => {
      clearTimeout(retry);
      const mine = ++attempt;
      const same = sameAccount();
      const current = () => mine === attempt && same();
      triedAt = Date.now();
      set({ connection: 'connecting' });
      try {
        // Pick the workspace first: every other call is scoped by it.
        const workspaces = await inTime(listWorkspaces());
        if (!current()) return;
        for (const w of workspaces) claim(scopeOf(w.id));
        if (!workspaces.some((w) => w.id === activeWorkspace)) await get().setWorkspace(workspaces[0]?.id ?? '');
        else setWorkspaceRef(activeWorkspace);
        if (!current()) return;
        // What was known is enough to begin with; it is read again behind it.
        set({ workspaces, workspaceId: activeWorkspace, ...(get().lists === 'loading' && knownLists(activeWorkspace)) });
        rememberWorkspaces(workspaces);
        workspacesKnown();
        // Again for another workspace picked meanwhile.
        if (get().lists !== 'loading') void loadLists();
        else for (let here = () => false; !here(); ) {
          here = staying();
          await loadLists();
          if (!current()) return;
        }
        failures = 0;
        set({ connection: 'connected', connectionError: null });
        void get().loadInbox();
        void syncServerTasks().catch((e) => console.warn('loading workspace tasks failed:', e));
        void lookElsewhere(workspaces).catch((e) => console.warn('reading other workspaces’ threads failed:', e));
        const open = get().selectedId;
        if (open) void loadHistory(open).catch((e) => console.warn('loading the task history failed:', e));
      } catch (e) {
        if (!current()) return;
        const why = e instanceof Error ? e.message : String(e);
        console.warn('connect failed:', why);
        set({ connection: 'offline', connectionError: why, ...NO_INBOX });
        if (get().auth.user) reconnectLater();
      }
    },

    refresh: async () => {
      if (get().connection !== 'connected') return;
      const same = sameAccount();
      try {
        const workspaces = await listWorkspaces();
        if (!same()) return;
        for (const w of workspaces) claim(scopeOf(w.id));
        set({ workspaces });
        rememberWorkspaces(workspaces);
        workspacesKnown();
        if (!workspaces.some((w) => w.id === activeWorkspace)) {
          await get().setWorkspace(workspaces[0]?.id ?? '');
          return;
        }
        if (get().lists === 'failed') void loadLists();
        await syncServerTasks();
      } catch (e) {
        console.warn('refresh failed:', e);
      }
    },

    workspaces: [],
    workspaceId: activeWorkspace,
    setWorkspace: async (id) => {
      const from = { scope: sessionsKey(), workspaceId: activeWorkspace };
      const moved = (id || null) !== activeWorkspace;
      if (moved) visit++;
      activeWorkspace = id || null;
      const here = staying();
      setWorkspaceRef(activeWorkspace);
      try {
        if (activeWorkspace) localStorage.setItem(workspaceKey(), activeWorkspace);
      } catch {
        /* best-effort */
      }
      // Nothing of the last one may be picked here, only what this one is known to have.
      set({ workspaceId: activeWorkspace, selectedId: null, ...(moved && knownLists(activeWorkspace)) });
      if (from.scope !== sessionsKey()) await switchThreads(from);
      if (get().connection !== 'connected' || !here()) return;
      void get().loadInbox();
      void syncServerTasks().catch((e) => console.warn('loading workspace tasks failed:', e));
      await loadLists();
    },


    cloudInbox: [],
    cloudInboxOf: null,
    inboxError: null,
    cloudWorking: [],
    loadInbox: async () => {
      if (get().connection !== 'connected') return set(NO_INBOX);
      const asked = performance.now();
      const here = staying();
      try {
        const of = activeWorkspace;
        const slug = get().workspaces.find((w) => w.id === of)?.slug ?? null;
        const [listed, working] = await Promise.all([
          listInbox(get().cloudInbox),
          listWorking().catch((e) => {
            console.warn('loading the running tasks failed:', e);
            return null;
          }),
        ]);
        if (!here() || get().connection !== 'connected') return;
        const me = tokenSubject(await freshAccessToken());
        const before = get().cloudWorking;
        const cloudWorking = working ? working.filter((t) => !me || t.createdBy === me) : before;
        if (!here() || get().connection !== 'connected' || asked < inboxAsked) return;
        inboxAsked = asked;
        const cloudInbox = listed
          .filter((i) => !(decided.get(decisionKey(i))! > asked))
          // An older server lists the open workspace only, without naming it.
          .map((i) => (i.workspaceId || !of ? i : { ...i, workspaceId: of, workspaceSlug: slug }));
        set({ cloudInbox, cloudInboxOf: of ?? '', inboxError: null, cloudWorking });
        // What finished has its answer in the log: its thread here shows it as a new reply.
        const busy = new Set([...cloudWorking, ...cloudInbox.filter((t) => t.status !== 'failed')].map((t) => t.taskId));
        const ended = new Set(before.map((t) => t.taskId).filter((id) => !busy.has(id)));
        for (const s of [...get().sessions, ...get().away.map((a) => a.session)])
          if (s.runner === 'cloud' && s.resumeId && !busy.has(s.resumeId) && (ended.has(s.resumeId) || (unfinished(s) && !caught.has(s.resumeId)))) {
            caught.add(s.resumeId);
            void loadHistory(s.id, true).catch((e) => console.warn('loading the task history failed:', e));
          }
      } catch (e) {
        // The last list stays; the next poll tries again.
        console.warn('loading the inbox failed:', e);
        if (here() && asked >= inboxAsked) set({ inboxError: e instanceof Error ? e.message : String(e) });
      }
    },
    resolveCloud: async (item, approved) => {
      // Without its id the server would take the decision for whatever waits now.
      if (!item.escalationId) throw new Error('AgentArea didn’t say which request this is. Decide it on the web.');
      try {
        await resolveEscalation(item, approved);
      } catch (e) {
        // Maybe decided elsewhere, and something else waits by now.
        void get().loadInbox();
        throw e;
      }
      settleCloud(item);
    },
    dismissCloud: async (item) => {
      await dismissTask(item);
      settleCloud(item);
    },
    retryCloud: async (item) => {
      const still = sameAccount();
      await retryTask(item);
      if (!still()) return;
      settleCloud(item);
      void get().loadInbox();
    },
    settle: (sessionId) => patch(sessionId, (s) => ({ readCount: s.messages.length, asks: undefined })),
    unsettle: (sessionId, { readCount, asks }) => patch(sessionId, () => ({ readCount, asks })),
    enterWorkspace: async (id) => {
      const turn = ++going;
      if (id !== activeWorkspace) void get().setWorkspace(id);
      await threadsRead();
      return turn === going && id === activeWorkspace;
    },
    openThread: async (id) => {
      const turn = ++going;
      keep(id);
      const other = get().away.find((a) => a.session.id === id);
      if (other?.workspaceId && other.workspaceId !== activeWorkspace) {
        // Not waiting for its connectors and agents: only the threads matter here.
        void get().setWorkspace(other.workspaceId);
        await threadsRead();
        if (turn !== going || other.workspaceId !== activeWorkspace) return false;
      } else if (other) {
        // Started before there was a workspace: it joins the open one.
        await threadsRead();
        if (turn !== going) return false;
        set((st) => ({ away: st.away.filter((a) => a.session.id !== id) }));
        if (!get().sessions.some((s) => s.id === id)) place(other.session, activeWorkspace);
      }
      if (!get().sessions.some((s) => s.id === id)) return false;
      get().select(id);
      return true;
    },
    openBeside: async (item) => {
      const of = item.of || activeWorkspace;
      const scope = scopeOf(of);
      const mine = (s: Session) => (item.kind === 'thread' ? s.id === item.sessionId : s.runner === 'cloud' && s.resumeId === item.item.taskId);
      const near = () => get().sessions.find(mine) ?? get().away.find((a) => mine(a.session))?.session;
      if (scope === sessionsKey()) await threadsRead();
      let session = near();
      if (!session && scope !== sessionsKey()) {
        const saved = (await peekThreads(scope).catch((e) => (console.warn('reading another workspace’s threads failed:', e), []))).find(mine);
        session = near();
        // The workspace was opened while its threads were read: they are in the list now.
        if (!session && scope === sessionsKey()) {
          await threadsRead();
          session = near();
        }
        if (!session && saved) {
          session = saved;
          set((st) => ({ away: [...st.away, { scope, workspaceId: of, session: saved }] }));
        }
      }
      if (!session && item.kind === 'cloud') {
        const { taskId, agentId, agentName, description, name, createdAt } = item.item;
        const read = importedThread({ id: taskId, agentId, agentName, description, name, createdAt: Date.parse(createdAt) || Date.now(), createdBy: null }, newId());
        session = read;
        set((st) => ({ away: [...st.away, { scope, workspaceId: of, session: read, peek: true }] }));
      }
      if (session) readers.set(session.id, (readers.get(session.id) ?? 0) + 1);
      return session?.id ?? null;
    },
    closeBeside: (id) => {
      const left = (readers.get(id) ?? 1) - 1;
      if (left > 0) return void readers.set(id, left);
      readers.delete(id);
      if (get().away.some((a) => a.peek && a.session.id === id)) set((st) => ({ away: st.away.filter((a) => a.session.id !== id) }));
    },
    followTask: async (id) => {
      const s = find(id);
      if (s?.runner !== 'cloud' || !s.resumeId || get().running[id] || get().connection !== 'connected') return null;
      // The state first: once it says the task ended, the log holds all of it.
      const state = await taskState(s.resumeId, placeOfThread(id));
      await loadHistory(id);
      return find(id)?.resumeId === s.resumeId && !get().running[id] ? state : null;
    },
    markRead: (sessionId) => {
      const s = find(sessionId);
      if (s && s.readCount !== s.messages.length) patch(sessionId, () => readTo(s.messages));
    },

    sessions: [],
    away: [],
    threadsError: null,
    threadsLoaded: false,
    retryThreads: () => (get().threadsLoaded ? flushThreads() : (reading = readThreads())),
    selectedId: null,
    running: {},
    drafts: {},
    approvals: {},
    approve: async (sessionId, id, decision) => {
      // Only what is on screen: answered or withdrawn meanwhile, there is nothing to decide.
      if (isParked(sessionId) || !get().approvals[sessionId]?.some((a) => a.id === id)) return false;
      const key = requestKey(sessionId, id);
      const before = useDecisions.getState()[key];
      if (onItsWay(before) || before?.state === 'unknown') return false;
      const at = begin(key, decision);
      const slow = setTimeout(() => note(key, at, 'slow'), SLOW_MS);
      let lost: ReturnType<typeof setTimeout>;
      // Late or not, what comes back is what became of it, unless something else is asked by then.
      const answer = approveLocal(sessionId, id, decision)
        .then(
          () => {
            // For this thread only, and never more than Auto.
            if (decision === 'allow_thread') patch(sessionId, (s) => (s.access === 'ask' ? { access: 'auto' as const } : {}));
            if (!isFor(key, at)) return false;
            note(key, at, 'done');
            dropApproval(sessionId, id);
            return true;
          },
          async (e) => {
            const error = e instanceof Error ? e.message : String(e);
            const asked = await stillAsked(sessionId, id);
            if (!isFor(key, at)) return false;
            note(key, at, asked === null ? 'unknown' : 'failed', error);
            // Still asked: the user can try again. Unknown: only after looking again.
            if (asked === false) {
              append(sessionId, [{ role: 'error', text: `Your answer couldn’t be sent: ${error}` }]);
              dropApproval(sessionId, id);
            }
            return false;
          },
        )
        .finally(() => (clearTimeout(slow), clearTimeout(lost)));
      const late = new Promise<false>((done) => (lost = setTimeout(() => (note(key, at, 'unknown'), done(false)), LOST_MS)));
      return Promise.race([answer, late]);
    },
    dropRequest: (sessionId, id) => {
      append(sessionId, [{ role: 'note', text: 'The agent no longer asks. It isn’t known whether it got your answer.' }]);
      dropApproval(sessionId, id);
    },
    stop: async (sessionId) => {
      try {
        await stopLocal(sessionId);
      } catch (e) {
        append(sessionId, [{ role: 'error', text: String(e) }]);
      }
    },
    select: (id) => {
      set({ selectedId: id });
      if (id) void loadHistory(id).catch((e) => console.warn('loading the task history failed:', e));
    },

    newSession: async (exclude = [], ifNone) => {
      // An untouched thread is reused instead of piling up empty ones (but not
      // one already open in another pane).
      await threadsRead();
      if (ifNone && get().selectedId) return;
      // Full access was given to that thread, not to the next new one.
      const blank = get().sessions.find(
        (s) => s.messages.length === 0 && !s.clientId && s.access !== 'full' && !exclude.includes(s.id),
      );
      if (blank) return set({ selectedId: blank.id });
      const session = blankSession(lastRunner(get().sessions));
      const sessions = [session, ...get().sessions];
      set({ sessions, selectedId: session.id });
      saveThreads(sessions);
    },

    setUp: (id, { of, model, ...as }) => {
      const at = get().away.find((a) => a.peek && a.session.id === id);
      const session = at?.session ?? { ...blankSession(as.runner), id };
      const next = { ...as, ...(as.runner !== 'cloud' && model !== undefined && (model !== session.model || as.runner !== session.runner) && { model, effort: keepEffort(as.runner, model, session.effort) }), ...fullEnds(session, as.runner) };
      if (at && at.scope === scopeOf(of)) return patch(id, () => next);
      if (at && session.clientId) {
        const { clientId } = session;
        const place = placeOfThread(id);
        void serial(id, () => deleteClient(clientId, place).catch(() => {}));
      }
      const moved: AwayThread = {
        scope: scopeOf(of),
        workspaceId: of,
        session: { ...session, ...next, clientId: null, mcpEndpointUrl: null, mcpIds: [], skillIds: [] },
        peek: true,
      };
      set((st) => ({ away: [...st.away.filter((a) => a !== at), moved] }));
    },

    begin: async (id, text, { title, outside } = {}) => {
      // Threads being read from disk would take the place of a new one.
      if (get().away.find((a) => a.session.id === id)?.workspaceId === activeWorkspace) await threadsRead();
      // What others wrote goes with it: the agent asks before it acts.
      patch(id, () => ({ ...(title && { title }), ...(outside && { outside: true, access: 'ask' as const }) }));
      void get().send(id, text);
    },

    startThread: async ({ runner, agent, title, cwd, model, text, access, shared, outside, of = activeWorkspace }) => {
      const to = of || null;
      if (to === activeWorkspace) await threadsRead();
      const session: Session = {
        ...blankSession(runner),
        agent: runner === 'cloud' ? (agent ?? null) : null,
        title: title ?? NEW_THREAD,
        cwd: cwd ?? null,
        model: model ?? null,
        // The text may carry what others sent, so the agent asks before it acts.
        access: access ?? 'ask',
        ...(shared && { shared }),
        ...(outside && { outside }),
      };
      place(session, to);
      void get().send(session.id, text);
      return session.id;
    },

    setRunner: (sessionId, runner, agent) =>
      patch(sessionId, (s) =>
        s.messages.some((m) => m.role === 'user') ? {} : { runner, agent: runner === 'cloud' ? (agent ?? null) : null, ...fullEnds(s, runner) },
      ),

    // Both CLIs accept a different model/effort when resuming, so these stay
    // changeable for the whole thread.
    setModel: (sessionId, model) => patch(sessionId, (s) => (s.runner === 'cloud' ? {} : { model: model ?? backToDefault(s), effort: keepEffort(s.runner, model, s.effort) })),
    setEffort: (sessionId, effort) => patch(sessionId, (s) => ({ effort, ...(effort === null && s.model === null && { model: backToDefault(s) }) })),
    setAccess: (sessionId, access) => patch(sessionId, () => ({ access })),
    markOutside: (sessionId, title) =>
      patch(sessionId, (s) => ({ outside: true, ...(s.title === NEW_THREAD && !s.messages.some((m) => m.role === 'user') && { title: titleFrom(title) }) })),

    pickFolder: async (sessionId, clear) => {
      if (clear) return get().setFolder(sessionId, null);
      const { open } = await import('@tauri-apps/plugin-dialog');
      const dir = await open({ directory: true, multiple: false, title: 'Folder for this thread' });
      if (typeof dir === 'string') get().setFolder(sessionId, dir);
    },

    setFolder: (sessionId, path) => {
      const session = find(sessionId);
      // The CLIs file their sessions under the working folder, so it is fixed
      // once the thread has started.
      if (!session || session.messages.some((m) => m.role === 'user')) return;
      patch(sessionId, () => ({ cwd: path }));
      if (path) get().rememberFolder(path);
    },

    rememberFolder: (path) => {
      const recentFolders = [path, ...get().recentFolders.filter((p) => p !== path)].slice(0, 6);
      set({ recentFolders });
      try {
        localStorage.setItem('aa.recentFolders', JSON.stringify(recentFolders));
      } catch {
        /* best-effort */
      }
    },

    recentFolders: (() => {
      try {
        return JSON.parse(localStorage.getItem('aa.recentFolders') ?? '[]') as string[];
      } catch {
        return [];
      }
    })(),

    attachFiles: (sessionId, paths) => during(sessionId, async () => {
      const session = find(sessionId);
      if (!session || !paths.length) return;
      try {
        let attached = paths;
        // With a picked folder the agent reads files where they are; without
        // one, they are copied into the thread's own folder so it has them.
        if (!session.cwd) {
          const { invoke } = await import('@tauri-apps/api/core');
          const dest = await invoke<string>('session_dir', { sessionId });
          attached = await invoke<string[]>('import_files', { paths, dest });
        }
        const why = unsafeFile(attached, session);
        if (why) return set((st) => ({ refused: { ...st.refused, [sessionId]: { text: why } } }));
        const names = renamed(paths, attached);
        patch(sessionId, (s) => ({
          attachments: [...new Set([...s.attachments, ...attached])],
          ...(Object.keys(names).length && { attachmentNames: { ...s.attachmentNames, ...names } }),
        }));
      } catch (e) {
        append(sessionId, [{ role: 'error', text: String(e) }]);
      }
    }),

    referenceFiles: (sessionId, paths, others = false) => {
      const session = find(sessionId);
      if (!session) return null;
      // One the user attached as well stays theirs.
      const attachmentsFromOthers = [...new Set([...(session.attachmentsFromOthers ?? []), ...(others ? paths.filter((p) => !session.attachments.includes(p)) : [])])];
      const why = unsafeFile(paths, { ...session, attachmentsFromOthers });
      if (why) set((st) => ({ refused: { ...st.refused, [sessionId]: { text: why } } }));
      else patch(sessionId, (s) => ({ attachments: [...new Set([...s.attachments, ...paths])], ...(attachmentsFromOthers.length && { attachmentsFromOthers }) }));
      return why;
    },

    removeAttachment: (sessionId, path) =>
      patch(sessionId, (s) => ({ attachments: s.attachments.filter((p) => p !== path) })),

    deleteSession: async (id) => {
      deleted.add(id);
      const session = get().sessions.find((s) => s.id === id);
      const sessions = get().sessions.filter((s) => s.id !== id);
      set((st) => ({ sessions, selectedId: st.selectedId === id ? null : st.selectedId }));
      saveThreads(sessions, [id]);
      if (session?.runner === 'cloud' && session.resumeId) hideTask(session.resumeId);
      // It may have started a task all the same, which carries the message's id.
      if (session?.lost && !session.lost.taskId) hideTask(session.lost.message);
      if (session && session.runner !== 'cloud') void closeLocal(id).catch(() => {});
      if (session?.clientId) await deleteClient(session.clientId).catch(() => {});
    },

    freshenLists: () => {
      if (get().connection === 'connected') void loadLists();
    },

    reloadConnectors: async () => {
      const here = staying();
      listsTurn++;
      // A bundle brings agents and skills along; failing to list them must not hide the connectors.
      const { mcps, agents, skills, error } = await readLists(activeWorkspace ?? '', slugOf(activeWorkspace), true);
      if (!mcps) {
        // The load this one replaced gives up: start it again.
        if (here()) void loadLists();
        throw error;
      }
      if (here()) set({ mcps, ...(agents && { agents }), ...(skills && { skills }), lists: agents && skills ? 'ready' : 'failed' });
    },

    toggleMember: async (sessionId, kind, id) => {
      const session = find(sessionId);
      if (!session || get().connection !== 'connected') return;
      // All of it happens in the thread's own workspace, wherever the user goes meanwhile.
      let place: string;
      try {
        place = placeOfThread(sessionId);
      } catch (e) {
        return void append(sessionId, [{ role: 'error', text: (e as Error).message }]);
      }
      const key = kind === 'mcp' ? 'mcpIds' : 'skillIds';
      const had = session[key].includes(id);
      const flip = (ids: string[], on: boolean) => (on ? [...ids.filter((x) => x !== id), id] : ids.filter((x) => x !== id));
      const still = sameAccount();
      const check = () => {
        if (!still()) throw new Error('Not changed: the account changed meanwhile.');
      };
      own(sessionId);
      patch(sessionId, (s) => ({ [key]: flip(s[key], !had) }));
      const member = kind === 'mcp' ? 'connections' : 'skills';
      // Server calls for one session run one at a time and read the client id
      // fresh, so quick clicks can't create two clients or reorder add/remove.
      return during(sessionId, () => serial(sessionId, async () => {
        try {
          check();
          let clientId = find(sessionId)?.clientId ?? null;
          if (!clientId) {
            // The client is created on the first pick, so empty sessions leave no trace.
            const client = await createClient(`Desktop session ${sessionId.slice(0, 8)}`, place);
            if (!find(sessionId) || (still() && movedFrom(sessionId, place))) {
              await deleteClient(client.id, place).catch(() => {});
              return;
            }
            clientId = client.id;
            patch(sessionId, () => ({ clientId: client.id, mcpEndpointUrl: client.mcpEndpointUrl }));
          }
          check();
          await (had ? removeClientMember : addClientMember)(clientId, member, id, place);
        } catch (e) {
          patch(sessionId, (s) => ({ [key]: flip(s[key], had) }));
          append(sessionId, [{ role: 'error', text: String(e) }]);
        }
      }));
    },

    pasteImages: (sessionId, images) => {
      const save = async () => {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const paths: string[] = [];
          for (const image of images)
            paths.push(await invoke<string>('save_pasted_image', { sessionId, mime: image.type, data: await base64(image) }));
          get().referenceFiles(sessionId, paths);
        } catch (e) {
          append(sessionId, [{ role: 'error', text: `Couldn't attach the pasted image: ${e}` }]);
        }
      };
      const done = during(sessionId, () => (pastes.get(sessionId) ?? Promise.resolve()).then(save));
      pastes.set(sessionId, done);
      return done;
    },

    queued: before.queued,
    // Those whose agent still works go on by themselves (see `join`).
    held: Object.fromEntries(Object.keys(before.queued).map((id) => [id, before.queued[id].length > 0])),
    removeQueued: (sessionId, id) =>
      set((st) => {
        const left = (st.queued[sessionId] ?? []).filter((q) => q.id !== id);
        return {
          queued: { ...st.queued, [sessionId]: left },
          held: { ...st.held, [sessionId]: left.length > 0 && !!st.held[sessionId] },
        };
      }),
    refused: {},
    checkLost: settle,
    decideUnsent: (messageId, what) => {
      const { sessions, away } = get();
      const s = [...sessions, ...away.map((a) => a.session)].find((x) => x.messages.some((m) => m.id === messageId));
      const lost = s?.lost?.message === messageId ? s.lost : undefined;
      const kept = lost ?? s?.messages.find((m) => m.id === messageId)?.unsent;
      if (!s || !kept || leaving.has(s.id)) return;
      if (what === 'leave') return void (lost && setUnsent(s.id, lost, 'unclear'));
      patch(s.id, (x) => {
        const messages = x.messages.filter((m) => m.id !== messageId);
        return { messages, readCount: Math.min(x.readCount, messages.length), ...(lost && { lost: undefined }) };
      });
      if (what === 'remove') return;
      // Written before whatever the agent asks by now: it is no answer to that.
      requeue(s.id, { id: newId(), text: kept.text, files: kept.files }, kept.answers ?? null);
      void get().sendQueued(s.id);
    },
    send: (sessionId, text, answers, onTaken) => during(sessionId, async () => {
      const before = find(sessionId);
      // What is on screen at this moment is what the user means.
      const seen = answers ?? (before ? questionFor(before) : null);
      set((st) => ({ refused: without(st.refused, sessionId) }));
      keep(sessionId);
      own(sessionId);
      // Its agent may be at work since before a reload.
      await liveKnown;
      // An image still being saved belongs to this message.
      await pastes.get(sessionId);
      const session = find(sessionId);
      if (!session) return false;
      const message: QueuedMessage = { id: newId(), text, files: session.attachments, ...(answers && { answers }) };
      if (message.files.length) patch(sessionId, () => ({ attachments: [] }));
      if (get().running[sessionId]) {
        set((st) => ({ queued: { ...st.queued, [sessionId]: [...(st.queued[sessionId] ?? []), message] } }));
        onTaken?.();
        return true;
      }
      // With a held queue this goes out alone: it may well be a correction.
      if (await runTurn(sessionId, { ...message, answers: seen }, onTaken)) return true;
      // Out of this account's sight: it waits with the thread.
      if (isParked(sessionId)) requeue(sessionId, message);
      else {
        if (message.files.length) patch(sessionId, (s) => ({ attachments: [...new Set([...message.files, ...s.attachments])] }));
        if (!answers) giveBack(`reply:${sessionId}`, text);
      }
      return false;
    }),
    sendQueued: async (sessionId) => {
      await liveKnown;
      set((st) => ({ held: { ...st.held, [sessionId]: false }, refused: without(st.refused, sessionId) }));
      await drain(sessionId);
    },
  };
});

// Back, or opened again: what became of the messages nobody answered for.
useAppStore.subscribe((now, was) => {
  const ready = (s: typeof now) => s.connection === 'connected' && s.threadsLoaded;
  if (!ready(now) || ready(was)) return;
  for (const s of [...now.sessions, ...now.away.map((a) => a.session)]) if (s.lost) void now.checkLost(s.id);
});

useAppStore.subscribe(({ queued, held }, was) => {
  if (queued === was.queued && held === was.held) return;
  try {
    sessionStorage.setItem(QUEUE_KEY, JSON.stringify({ queued, held }));
  } catch (e) {
    console.warn('keeping the queue for a reload failed:', e);
  }
});

// Dev builds only: reach the store from devtools / UI tests.
if (import.meta.env.DEV) (globalThis as { __aaStore?: typeof useAppStore }).__aaStore = useAppStore;

/** Sends, and says as soon as it is known whether it went out: the turn itself may take minutes. */
export const sendNow = (sessionId: string, text: string, answers?: string): Promise<boolean> =>
  new Promise((done) => {
    const failed = () => done(false);
    void useAppStore.getState().send(sessionId, text, answers, () => done(true)).then(failed, failed);
  });
