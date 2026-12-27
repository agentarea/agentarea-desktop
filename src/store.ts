/**
 * App store (Zustand) — matches Orca's `@/store` convention so copied components
 * that read `useAppStore(...)` slot in unchanged. Consolidates UI, auth and
 * control-plane connection state in one place.
 */
import { create } from 'zustand';
import { config, LOOPBACK_PORT, currentEnv, saveEnv, type Environment } from './lib/config';
import { discover } from './lib/oauth';
import {
  setSession,
  restoreSession,
  clearSession,
  dropSession,
  freshAccessToken,
  onSessionExpired,
  KeychainError,
} from './lib/session';
import {
  listAgents,
  listWorkspaces,
  setWorkspaceRef,
  listInbox,
  resolveEscalation,
  type CloudInboxItem,
  type Workspace,
  listMcpInstances,
  listSkills,
  createClient,
  deleteClient,
  addClientMember,
  removeClientMember,
  listServerTasks,
  listTaskEvents,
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
  type Approval,
  type Decision,
  type LocalRunner,
} from './lib/local';
import { historyMessages, READY_FOR_NEXT, runCloud, stopCloud } from './lib/cloud';
import { loadCodexModels, type ModelOption } from './lib/models';
import { agentHere, folderKey, startMachines, stopMachines, type Place } from './lib/machine';
import { flushThreads, onThreadsSaved, openThreads, saveThreads } from './lib/threads';
import type { Access, CatalogItem, Message, Runner, Session } from './data';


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
}

interface AppState {
  // UI
  settings: { theme: Theme };
  toggleTheme: () => void;

  // Environment (which AgentArea deployment); threads are kept per environment
  env: Environment;
  setEnv: (apiBaseUrl: string) => void;

  // Auth
  auth: { status: AuthStatus; user: { email: string; name?: string } | null; error: string | null };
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
  connect: () => Promise<void>;
  /** pick up workspaces and tasks that appeared elsewhere (focus, poll) */
  refresh: () => Promise<void>;

  // Workspaces (orgs), switched like Slack; each keeps its own threads
  workspaces: Workspace[];
  workspaceId: string | null;
  setWorkspace: (id: string) => Promise<void>;

  /** Codex models from its cache (Claude's list is static) */
  codexModels: ModelOption[];

  // Inbox: cloud tasks needing attention (local ones are derived from threads)
  cloudInbox: CloudInboxItem[];
  /** workspace `cloudInbox` was last loaded for; null until the first load */
  cloudInboxOf: string | null;
  loadInbox: () => Promise<void>;
  resolveCloud: (item: CloudInboxItem, approved: boolean) => Promise<void>;
  /** open a thread linked to a cloud task, to follow up on it */
  openCloudTask: (item: CloudInboxItem) => void;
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
  approve: (sessionId: string, id: string, decision: Decision) => Promise<void>;
  /** Stop the running local turn */
  stop: (sessionId: string) => Promise<void>;
  select: (id: string | null) => void;
  /** open a new thread; an untouched one is reused unless listed in `exclude` */
  newSession: (exclude?: string[]) => Promise<void>;
  setRunner: (sessionId: string, runner: Runner, agent?: CatalogItem) => void;
  /** run the thread as AgentArea tasks done by a CLI on this Mac (lib/machine.ts) */
  setMachineRunner: (sessionId: string, cli: 'claude' | 'codex') => void;
  /** model / effort for the next turns of a local thread; null = default */
  setModel: (sessionId: string, model: string | null) => void;
  setEffort: (sessionId: string, effort: string | null) => void;
  setAccess: (sessionId: string, access: Access) => void;
  /** open a folder picker; null clears back to the thread's own folder */
  pickFolder: (sessionId: string, clear?: boolean) => Promise<void>;
  /** set the folder directly (e.g. from recent folders); null = thread's own */
  setFolder: (sessionId: string, path: string | null) => void;
  recentFolders: string[];
  /** files dropped on a thread: attached to its next message */
  attachFiles: (sessionId: string, paths: string[]) => Promise<void>;
  removeAttachment: (sessionId: string, path: string) => void;
  /** attach files by path without copying (e.g. from a plugin's folder) */
  referenceFiles: (sessionId: string, paths: string[]) => void;
  deleteSession: (id: string) => Promise<void>;
  toggleMember: (sessionId: string, kind: MemberKind, id: string) => Promise<void>;
  /** read the workspace's connectors again, after one was added */
  reloadConnectors: () => Promise<void>;
  /** save pasted images in the thread's own folder and attach them */
  pasteImages: (sessionId: string, images: File[]) => Promise<void>;
  /** send now, or after the running turn */
  send: (sessionId: string, text: string) => Promise<void>;
  /** messages waiting for the running turn */
  queued: Record<string, QueuedMessage[]>;
  /** queues that wait for the user, after a stop, an error or a question */
  held: Record<string, boolean>;
  sendQueued: (sessionId: string) => Promise<void>;
  removeQueued: (sessionId: string, id: string) => void;
}

/** Where this Mac can be the user's machine: a workspace of the server they are signed in to. */
export function machinePlace(st: Pick<AppState, 'connection' | 'auth' | 'workspaces' | 'workspaceId'>): Place | null {
  const w = st.workspaces.find((x) => x.id === st.workspaceId);
  if (st.connection !== 'connected' || !st.auth.user || !w) return null;
  return { api: config.apiBaseUrl, workspaceId: w.id, slug: w.slug, account: st.auth.user.email };
}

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
const legacySessionsKey = () => `aa.sessions:${config.apiBaseUrl}`;
const sessionsKey = () => `aa.sessions:${config.apiBaseUrl}:${activeWorkspace ?? 'default'}`;
/** saved split layouts (src/lib/groups.ts) belong to the same workspace as the threads in them */
export const groupsKey = () => `aa.groups:${config.apiBaseUrl}:${activeWorkspace ?? 'default'}`;

// Tasks whose thread the user deleted: the server list must not bring them back.
const hiddenTasksKey = () => `aa.hiddenTasks:${config.apiBaseUrl}:${activeWorkspace ?? 'default'}`;
function hiddenTasks(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(hiddenTasksKey()) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function hideTask(taskId: string) {
  try {
    localStorage.setItem(hiddenTasksKey(), JSON.stringify([...hiddenTasks(), taskId]));
  } catch {
    /* best-effort */
  }
}

/** The subject (user id) of a JWT access token; null for an opaque one. */
function tokenSubject(token: string | null): string | null {
  try {
    const part = token?.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    return (JSON.parse(json) as { sub?: string }).sub ?? null;
  } catch {
    return null;
  }
}

const newId = () => crypto.randomUUID();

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

function importedThread(task: ServerTask): Session {
  return {
    id: newId(),
    runner: 'cloud',
    agent: { id: task.agentId, name: task.agentName ?? 'Agent' },
    title: task.description.slice(0, 60) || 'Cloud task',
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
    imported: true,
  };
}

const queues = new Map<string, Promise<void>>();
function serial(key: string, job: () => Promise<void>): Promise<void> {
  const next = (queues.get(key) ?? Promise.resolve()).then(job, job);
  queues.set(key, next);
  return next;
}

/** What to tell the user when the keychain won't give back the saved sign-in. */
function keychainHint(detail: string): string {
  const cancelled = /cancel|denied|-128|-25293/i.test(detail);
  return cancelled
    ? 'macOS Keychain access was cancelled, so your saved sign-in could not be read. Click "Try again" and choose "Always Allow" for AgentArea Desktop.'
    : `Could not read your saved sign-in from the macOS Keychain (${detail}). Click "Try again" or sign in.`;
}

export const useAppStore = create<AppState>((set, get) => {
  const patch = (id: string, fn: (s: Session) => Partial<Session>) => {
    const sessions = get().sessions.map((s) => (s.id === id ? { ...s, ...fn(s) } : s));
    set({ sessions });
    saveThreads(sessions);
  };
  const append = (id: string, msgs: Omit<Message, 'id'>[]) =>
    patch(id, (s) => ({ messages: [...s.messages, ...msgs.map((m) => ({ ...m, id: newId() }))] }));
  const setRunning = (id: string, on: boolean) => {
    set((st) => ({ running: { ...st.running, [id]: on } }));
    if (!on) void flushThreads();
  };

  // The current workspace's threads are being read from disk. Threads made
  // meanwhile (or while they couldn't be read) are kept and saved with them.
  const readThreads = async () => {
    const key = sessionsKey();
    try {
      const stored = await openThreads(key, activeWorkspace ? legacySessionsKey() : null);
      if (key !== sessionsKey()) return;
      const ids = new Set(stored.map((s) => s.id));
      const tasks = new Set(stored.flatMap((s) => (s.runner === 'cloud' && s.resumeId ? [s.resumeId] : [])));
      const made = get().sessions.filter((s) => !ids.has(s.id) && !(s.runner === 'cloud' && s.resumeId && tasks.has(s.resumeId)));
      const sessions = [...made, ...stored];
      set({ sessions, threadsError: null, threadsLoaded: true });
      if (made.length) saveThreads(sessions);
    } catch (e) {
      if (key === sessionsKey())
        set({ threadsError: `Your saved threads couldn't be opened, and nothing was changed in them. New threads aren't saved until this is fixed. ${e}` });
    }
  };
  let reading: Promise<void> = Promise.resolve().then(readThreads);
  /** Resolves once the current workspace's threads are read, or failed to. */
  const threadsRead = async () => {
    let seen;
    do await (seen = reading);
    while (seen !== reading);
  };
  /** The workspace changed: its threads replace the ones shown. */
  const switchThreads = () => {
    // Taken at once: from here on, nothing may be saved to the workspace left behind.
    set({ sessions: [], selectedId: null, threadsError: null, threadsLoaded: false });
    return (reading = readThreads());
  };
  onThreadsSaved((error) => {
    const threadsError = error && `Changes to your threads aren't being saved: ${error}`;
    if (get().threadsLoaded && threadsError !== get().threadsError) set({ threadsError });
  });

  /** What a thread on this Mac needs before its task: the agent, and its folder's key. The path itself is never sent. */
  const prepareMachine = async (session: Session, files: string[]) => {
    if (files.length) throw new Error("Files can't be attached to a thread that runs through AgentArea");
    const place = machinePlace(get());
    if (!place) throw new Error('Connect to AgentArea first');
    const { cli, folder } = session.machine!;
    const { invoke } = await import('@tauri-apps/api/core');
    const path = session.cwd ?? (await invoke<string>('session_dir', { sessionId: session.id }));
    const key = await folderKey(place, path, folder);
    const agent = await agentHere(place, cli);
    if (get().workspaceId !== place.workspaceId || config.apiBaseUrl !== place.api)
      throw new Error('Switched to another workspace before the task was created');
    // Another agent (the Mac was removed and set up again) doesn't have the old task.
    const taskId = session.agent && session.agent.id !== agent.id ? null : session.resumeId;
    patch(session.id, () => ({ agent, resumeId: taskId, machine: { cli, folder: key } }));
    const parameters: Record<string, string> = { machine_folder: key };
    if (session.model) parameters.model = session.model;
    if (session.effort) parameters.reasoning_effort = session.effort;
    return { agentId: agent.id, taskId, parameters };
  };

  const runTurn = async (sessionId: string, { text, files }: QueuedMessage) => {
    const session = get().sessions.find((s) => s.id === sessionId);
    if (!session) return;
    const prompt = files.length ? `${text}\n\nAttached files:\n${files.map((f) => `- ${f}`).join('\n')}` : text;
    append(sessionId, [{ role: 'user', text: prompt }]);
    if (!session.messages.some((m) => m.role === 'user'))
      patch(sessionId, () => ({ title: text.slice(0, 60) }));
    setRunning(sessionId, true);
    try {
      if (session.runner === 'cloud') {
        const to = session.machine
          ? await prepareMachine(session, files)
          : session.agent && { agentId: session.agent.id, taskId: session.resumeId };
        if (!to) throw new Error('Pick a cloud agent first');
        const ended = await runCloud({
          ...to,
          prompt,
          onTaskId: (taskId) => patch(sessionId, () => ({ resumeId: taskId })),
          onMessages: (msgs) => append(sessionId, msgs),
        });
        if (!ended || !READY_FOR_NEXT.has(ended)) hold(sessionId);
        setRunning(sessionId, false);
        void drain(sessionId);
      } else {
        // Local turns end on the `agent-turn-end` event.
        await runLocal({
          runner: session.runner as LocalRunner,
          sessionId,
          prompt,
          resumeId: session.resumeId,
          mcpUrl: session.mcpEndpointUrl,
          token: await freshAccessToken(),
          cwd: session.cwd,
          model: session.model,
          effort: session.effort,
          access: session.access,
          // Cloud data sources: the agent reads workspace files as this user,
          // under /v1/workspaces/{slug}/ (the API selects the workspace by path).
          workspace: get().workspaces.find((w) => w.id === get().workspaceId)?.slug ?? null,
          workspaceName: get().workspaces.find((w) => w.id === get().workspaceId)?.name ?? null,
          apiBase: config.apiBaseUrl,
          toolsKey: [...session.mcpIds, ...session.skillIds].sort().join(','),
        });
      }
    } catch (e) {
      append(sessionId, [{ role: 'error', text: String(e) }]);
      hold(sessionId);
      setRunning(sessionId, false);
    }
  };
  /** What is queued waits for the user: the turn ended in a way that may change what they want. */
  const hold = (id: string) => {
    if (get().queued[id]?.length) set((st) => ({ held: { ...st.held, [id]: true } }));
  };
  const drain = async (id: string) => {
    const next = get().queued[id]?.[0];
    if (!next || get().held[id] || get().running[id]) return;
    get().removeQueued(id, next.id);
    await runTurn(id, next);
  };

  // The user's own tasks started outside the desktop (web, API) show up as
  // threads next to its own; other people's tasks stay in the web app.
  const syncServerTasks = async () => {
    const workspace = activeWorkspace;
    const me = tokenSubject(await freshAccessToken());
    if (!me) return;
    // Without the saved threads every task would look new.
    await threadsRead();
    if (!get().threadsLoaded) return;
    const all = await listServerTasks();
    if (workspace !== activeWorkspace) return;
    const tasks = all.filter((t) => t.createdBy === me);
    const others = new Set(all.filter((t) => t.createdBy !== me).map((t) => t.id));
    const kept = get().sessions.filter((s) => !(s.imported && s.resumeId && others.has(s.resumeId)));
    const known = new Set(kept.flatMap((s) => (s.runner === 'cloud' && s.resumeId ? [s.resumeId] : [])));
    const hidden = hiddenTasks();
    const fresh = tasks.filter((t) => !known.has(t.id) && !hidden.has(t.id)).map(importedThread);
    if (!fresh.length && kept.length === get().sessions.length) return;
    const sessions = [...kept, ...fresh].sort((a, b) => b.createdAt - a.createdAt);
    const gone = get().sessions.filter((s) => !kept.includes(s)).map((s) => s.id);
    set({ sessions });
    saveThreads(sessions, gone);
  };

  // An imported thread is read from its task's log each time it is opened.
  const loadHistory = async (sessionId: string) => {
    const session = get().sessions.find((s) => s.id === sessionId);
    if (!session?.imported || !session.agent || !session.resumeId || get().running[sessionId]) return;
    const messages = historyMessages(await listTaskEvents(session.agent.id, session.resumeId));
    if (!messages.length || get().running[sessionId]) return;
    patch(sessionId, () => ({ messages: messages.map((m) => ({ ...m, id: newId() })) }));
  };

  // One global listener pair; events carry the session id. Dropped on hot reload
  // so the old store doesn't keep writing stale sessions.
  const setDraft = (id: string, fn: (d: string) => string) =>
    set((st) => ({ drafts: { ...st.drafts, [id]: fn(st.drafts[id] ?? '') } }));
  const dropApproval = (sessionId: string, id: string) =>
    set((st) => ({ approvals: { ...st.approvals, [sessionId]: (st.approvals[sessionId] ?? []).filter((a) => a.id !== id) } }));

  const unlisten = onLocal({
    line: ({ session_id, line }) => {
      const runner = get().sessions.find((s) => s.id === session_id)?.runner;
      if (runner !== 'claude' && runner !== 'codex') return;
      const { resumeId, messages, results, delta } = parseLine(runner, line);
      if (resumeId && resumeId !== get().sessions.find((s) => s.id === session_id)?.resumeId)
        patch(session_id, () => ({ resumeId }));
      if (delta) setDraft(session_id, (d) => d + delta);
      // The finished text replaces what streamed in for it.
      if (messages.some((m) => m.role === 'assistant')) setDraft(session_id, () => '');
      if (messages.length) append(session_id, messages);
      if (results?.length)
        patch(session_id, (s) => ({
          messages: s.messages.map((m) => {
            const r = m.callId ? results.find((x) => x.callId === m.callId) : undefined;
            return r ? { ...m, result: r.text } : m;
          }),
        }));
    },
    approval: (a) =>
      set((st) => ({
        approvals: { ...st.approvals, [a.session_id]: [...(st.approvals[a.session_id] ?? []).filter((x) => x.id !== a.id), a] },
      })),
    resolved: ({ session_id, id }) => dropApproval(session_id, id),
    turnEnd: ({ session_id, error, interrupted }) => {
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
      void drain(session_id);
    },
  }).catch(() => undefined); // not running inside Tauri (plain `vite`)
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
    if (!saved || !(await freshAccessToken())) {
      set({ auth: { status: 'unauthenticated', user: null, error: null } });
      return;
    }
    set({ auth: { status: 'authenticated', user: { email: saved.email, name: saved.name }, error: null } });
    void get().connect();
  };
  onSessionExpired(() => {
    void stopMachines();
    set({
      auth: { status: 'unauthenticated', user: null, error: 'Your session expired — sign in again.' },
      connection: 'offline',
    });
  });
  queueMicrotask(() => void restore());
  setWorkspaceRef(activeWorkspace);
  void loadCodexModels().then((codexModels) => set({ codexModels }));

  return {
    settings: { theme: 'light' },
    toggleTheme: () =>
      set((s) => ({ settings: { theme: s.settings.theme === 'dark' ? 'light' : 'dark' } })),

    env: currentEnv(),
    setEnv: (apiBaseUrl) => {
      if (get().auth.status === 'authenticating') return;
      void stopMachines();
      saveEnv(apiBaseUrl);
      dropSession();
      activeWorkspace = savedWorkspace();
      setWorkspaceRef(activeWorkspace);
      set({
        workspaces: [],
        workspaceId: activeWorkspace,
        env: currentEnv(),
        auth: { status: 'unauthenticated', user: null, error: null },
        connection: 'offline',
        mcps: [],
        skills: [],
        agents: [],
      });
      void switchThreads();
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
          throw new Error(params.get('error_description') || params.get('error')!);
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
        const email = claims.email || claims.sub || 'signed in';
        const name = claims.name || undefined;

        await setSession({
          accessToken: tok.access_token,
          refreshToken: tok.refresh_token,
          idToken: tok.id_token,
          expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
          clientId,
          tokenEndpoint: as.token_endpoint,
          email,
          name,
        });
        set({ auth: { status: 'authenticated', user: { email, name }, error: null } });
        void get().connect();
      } catch (e) {
        set({
          auth: {
            status: 'unauthenticated',
            user: null,
            error: e instanceof Error ? e.message : String(e),
          },
        });
      }
    },

    logout: () => {
      setWithoutSignIn(false);
      void stopMachines();
      void clearSession();
      set({
        auth: { status: 'unauthenticated', user: null, error: null },
        connection: 'offline',
      });
    },

    retrySignIn: () => void restore(),

    // Local use: runners on this machine, no workspace. Remembered across launches.
    continueWithoutSignIn: () => {
      setWithoutSignIn(true);
      set({ auth: { status: 'authenticated', user: null, error: null } });
    },

    connection: 'offline',
    mcps: [],
    skills: [],
    agents: [],

    connectionError: null,
    connect: async () => {
      set({ connection: 'connecting' });
      try {
        // Pick the workspace first: every other call is scoped by it.
        const workspaces = await listWorkspaces();
        const keep = workspaces.find((w) => w.id === activeWorkspace) ?? workspaces[0] ?? null;
        if ((keep?.id ?? null) !== activeWorkspace) {
          await get().setWorkspace(keep?.id ?? '');
        } else {
          setWorkspaceRef(activeWorkspace);
        }
        set({ workspaces, workspaceId: keep?.id ?? null });
        const [mcps, skills, agents] = await Promise.all([listMcpInstances(), listSkills(), listAgents()]);
        set({ connection: 'connected', connectionError: null, mcps, skills, agents });
        void startMachines(workspaces.flatMap((w) => machinePlace({ ...get(), workspaceId: w.id }) ?? []));
        void get().loadInbox();
        void syncServerTasks().catch((e) => console.warn('loading workspace tasks failed:', e));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        console.warn('connect failed:', why);
        set({ connection: 'offline', connectionError: why });
      }
    },

    refresh: async () => {
      if (get().connection !== 'connected') return;
      try {
        const workspaces = await listWorkspaces();
        set({ workspaces });
        if (!workspaces.some((w) => w.id === activeWorkspace)) {
          await get().setWorkspace(workspaces[0]?.id ?? '');
          return;
        }
        await syncServerTasks();
      } catch (e) {
        console.warn('refresh failed:', e);
      }
    },

    workspaces: [],
    workspaceId: activeWorkspace,
    setWorkspace: async (id) => {
      const from = sessionsKey();
      activeWorkspace = id || null;
      setWorkspaceRef(activeWorkspace);
      try {
        if (activeWorkspace) localStorage.setItem(workspaceKey(), activeWorkspace);
      } catch {
        /* best-effort */
      }
      set({ workspaceId: activeWorkspace, selectedId: null });
      if (from !== sessionsKey()) await switchThreads();
      if (get().connection !== 'connected') return;
      try {
        const [mcps, skills, agents] = await Promise.all([listMcpInstances(), listSkills(), listAgents()]);
        set({ mcps, skills, agents, cloudInbox: [] });
        void get().loadInbox();
        void syncServerTasks().catch((e) => console.warn('loading workspace tasks failed:', e));
      } catch {
        set({ connection: 'offline' });
      }
    },

    codexModels: [],

    cloudInbox: [],
    cloudInboxOf: null,
    loadInbox: async () => {
      if (get().connection !== 'connected') return set({ cloudInbox: [] });
      try {
        const of = activeWorkspace;
        const cloudInbox = await listInbox();
        if (of === activeWorkspace) set({ cloudInbox, cloudInboxOf: of });
      } catch {
        /* keep the last list; the next poll retries */
      }
    },
    resolveCloud: async (item, approved) => {
      await resolveEscalation(item, approved);
      set((st) => ({ cloudInbox: st.cloudInbox.filter((i) => i.taskId !== item.taskId) }));
    },
    openCloudTask: (item) => {
      const existing = get().sessions.find((s) => s.runner === 'cloud' && s.resumeId === item.taskId);
      if (existing) return get().select(existing.id);
      const session: Session = {
        id: newId(),
        runner: 'cloud',
        agent: { id: item.agentId, name: item.agentName ?? 'Agent' },
        title: item.description.slice(0, 60) || 'Cloud task',
        createdAt: Date.now(),
        clientId: null,
        mcpEndpointUrl: null,
        mcpIds: [],
        skillIds: [],
        messages: [{ id: newId(), role: 'user', text: item.description }],
        // Follow-ups go to this task as queue_message (see lib/cloud.ts).
        resumeId: item.taskId,
        cwd: null,
        attachments: [],
        model: null,
        effort: null,
        access: 'auto',
        readCount: 1,
        imported: true,
      };
      const sessions = [session, ...get().sessions];
      set({ sessions, selectedId: session.id });
      saveThreads(sessions);
      void loadHistory(session.id).catch((e) => console.warn('loading the task history failed:', e));
    },
    markRead: (sessionId) => {
      const s = get().sessions.find((x) => x.id === sessionId);
      if (s && s.readCount !== s.messages.length) patch(sessionId, (x) => ({ readCount: x.messages.length }));
    },

    sessions: [],
    threadsError: null,
    threadsLoaded: false,
    retryThreads: () => (get().threadsLoaded ? flushThreads() : (reading = readThreads())),
    selectedId: null,
    running: {},
    drafts: {},
    approvals: {},
    approve: async (sessionId, id, decision) => {
      try {
        await approveLocal(sessionId, id, decision);
      } catch (e) {
        append(sessionId, [{ role: 'error', text: String(e) }]);
      }
      dropApproval(sessionId, id);
    },
    stop: async (sessionId) => {
      try {
        const s = get().sessions.find((x) => x.id === sessionId);
        if (s?.runner !== 'cloud') await stopLocal(sessionId);
        else if (s.agent && s.resumeId) await stopCloud(s.agent.id, s.resumeId);
      } catch (e) {
        append(sessionId, [{ role: 'error', text: String(e) }]);
      }
    },
    select: (id) => {
      set({ selectedId: id });
      if (id) void loadHistory(id).catch((e) => console.warn('loading the task history failed:', e));
    },

    newSession: async (exclude = []) => {
      // An untouched thread is reused instead of piling up empty ones (but not
      // one already open in another pane).
      await threadsRead();
      // Full access was given to that thread, not to the next new one.
      const blank = get().sessions.find(
        (s) => s.messages.length === 0 && !s.clientId && s.access !== 'full' && !exclude.includes(s.id),
      );
      if (blank) return set({ selectedId: blank.id });
      const session: Session = {
        id: newId(),
        runner: get().sessions[0]?.runner === 'codex' ? 'codex' : 'claude',
        agent: null,
        title: 'New thread',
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
      };
      const sessions = [session, ...get().sessions];
      set({ sessions, selectedId: session.id });
      saveThreads(sessions);
    },

    setRunner: (sessionId, runner, agent) =>
      patch(sessionId, (s) =>
        s.messages.some((m) => m.role === 'user')
          ? {}
          : { runner, agent: runner === 'cloud' ? (agent ?? null) : null, machine: undefined },
      ),
    // AgentArea's approvals decide here, not the thread's access mode, and files stay on this Mac.
    setMachineRunner: (sessionId, cli) =>
      patch(sessionId, (s) =>
        s.messages.some((m) => m.role === 'user')
          ? {}
          : { runner: 'cloud', agent: null, machine: { cli, folder: null }, access: 'auto', attachments: [], model: null, effort: null },
      ),

    // Both CLIs accept a different model/effort when resuming, so these stay
    // changeable for the whole thread.
    setModel: (sessionId, model) => patch(sessionId, () => ({ model, effort: null })),
    setEffort: (sessionId, effort) => patch(sessionId, () => ({ effort })),
    setAccess: (sessionId, access) => patch(sessionId, () => ({ access })),

    pickFolder: async (sessionId, clear) => {
      if (clear) return get().setFolder(sessionId, null);
      const { open } = await import('@tauri-apps/plugin-dialog');
      const dir = await open({ directory: true, multiple: false, title: 'Folder for this thread' });
      if (typeof dir === 'string') get().setFolder(sessionId, dir);
    },

    setFolder: (sessionId, path) => {
      const session = get().sessions.find((s) => s.id === sessionId);
      // The CLIs file their sessions under the working folder, so it is fixed
      // once the thread has started.
      if (!session || session.messages.some((m) => m.role === 'user')) return;
      patch(sessionId, () => ({ cwd: path }));
      if (!path) return;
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

    attachFiles: async (sessionId, paths) => {
      const session = get().sessions.find((s) => s.id === sessionId);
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
        patch(sessionId, (s) => ({ attachments: [...new Set([...s.attachments, ...attached])] }));
      } catch (e) {
        append(sessionId, [{ role: 'error', text: String(e) }]);
      }
    },

    referenceFiles: (sessionId, paths) =>
      patch(sessionId, (s) => ({ attachments: [...new Set([...s.attachments, ...paths])] })),

    removeAttachment: (sessionId, path) =>
      patch(sessionId, (s) => ({ attachments: s.attachments.filter((p) => p !== path) })),

    deleteSession: async (id) => {
      const session = get().sessions.find((s) => s.id === id);
      const sessions = get().sessions.filter((s) => s.id !== id);
      set((st) => ({ sessions, selectedId: st.selectedId === id ? null : st.selectedId }));
      saveThreads(sessions, [id]);
      if (session?.runner === 'cloud' && session.resumeId) hideTask(session.resumeId);
      if (session && session.runner !== 'cloud') void closeLocal(id).catch(() => {});
      if (session?.clientId) await deleteClient(session.clientId).catch(() => {});
    },

    reloadConnectors: async () => {
      const of = activeWorkspace;
      const mcps = await listMcpInstances();
      if (of === activeWorkspace) set({ mcps });
    },

    toggleMember: async (sessionId, kind, id) => {
      const session = get().sessions.find((s) => s.id === sessionId);
      if (!session || get().connection !== 'connected') return;
      const key = kind === 'mcp' ? 'mcpIds' : 'skillIds';
      const had = session[key].includes(id);
      const flip = (ids: string[], on: boolean) => (on ? [...ids.filter((x) => x !== id), id] : ids.filter((x) => x !== id));
      patch(sessionId, (s) => ({ [key]: flip(s[key], !had) }));
      const member = kind === 'mcp' ? 'connections' : 'skills';
      // Server calls for one session run one at a time and read the client id
      // fresh, so quick clicks can't create two clients or reorder add/remove.
      return serial(sessionId, async () => {
        try {
          let clientId = get().sessions.find((s) => s.id === sessionId)?.clientId ?? null;
          if (!clientId) {
            // The client is created on the first pick, so empty sessions leave no trace.
            const client = await createClient(`Desktop session ${sessionId.slice(0, 8)}`);
            if (!get().sessions.some((s) => s.id === sessionId)) {
              await deleteClient(client.id).catch(() => {});
              return;
            }
            clientId = client.id;
            patch(sessionId, () => ({ clientId: client.id, mcpEndpointUrl: client.mcpEndpointUrl }));
          }
          await (had ? removeClientMember : addClientMember)(clientId, member, id);
        } catch (e) {
          patch(sessionId, (s) => ({ [key]: flip(s[key], had) }));
          append(sessionId, [{ role: 'error', text: String(e) }]);
        }
      });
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
      const done = (pastes.get(sessionId) ?? Promise.resolve()).then(save);
      pastes.set(sessionId, done);
      return done;
    },

    queued: {},
    held: {},
    removeQueued: (sessionId, id) =>
      set((st) => {
        const left = (st.queued[sessionId] ?? []).filter((q) => q.id !== id);
        return {
          queued: { ...st.queued, [sessionId]: left },
          held: { ...st.held, [sessionId]: left.length > 0 && !!st.held[sessionId] },
        };
      }),
    send: async (sessionId, text) => {
      // An image still being saved belongs to this message.
      await pastes.get(sessionId);
      const session = get().sessions.find((s) => s.id === sessionId);
      if (!session) return;
      const message = { id: newId(), text, files: session.attachments };
      if (message.files.length) patch(sessionId, () => ({ attachments: [] }));
      // With a held queue this goes out alone: it may well be a correction.
      if (!get().running[sessionId]) return runTurn(sessionId, message);
      set((st) => ({ queued: { ...st.queued, [sessionId]: [...(st.queued[sessionId] ?? []), message] } }));
    },
    sendQueued: async (sessionId) => {
      set((st) => ({ held: { ...st.held, [sessionId]: false } }));
      await drain(sessionId);
    },
  };
});

// Dev builds only: reach the store from devtools / UI tests.
if (import.meta.env.DEV) (globalThis as { __aaStore?: typeof useAppStore }).__aaStore = useAppStore;
