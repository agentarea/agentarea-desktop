/**
 * Local half of the unified inbox: threads that need the user — an agent
 * waiting on an approval or an answer, or one that replied (or failed) since
 * they last looked. `readCount` moves when a thread is viewed; a question
 * stays (`asks`) until it is answered.
 */
import type { Runner, Session } from '../data';
import type { CloudInboxItem } from './api';
import type { Approval } from './local';
import type { AppRef } from './pinnedApps';

export interface LocalInboxItem {
  session: Session;
  /** `approval` and `question` hold the agent up; the others are news */
  kind: 'approval' | 'question' | 'reply' | 'failed';
  /** the first of them: they are decided one after another */
  approval?: Approval;
}

/** The message ends by asking something (maybe with options listed after). */
export const isQuestion = (text: string) => /[?？](?=["')*_»”\]]*(\s|$))/.test(text.trim().slice(-300));

/** The part of a reply that asks: its last question, without what leads up to it. */
export function lastAsked(text: string): string {
  const parts = text.trim().split(/\n\s*\n/);
  return parts.reverse().find((p) => /[?？]/.test(p)) ?? parts[0];
}
export function localInbox(
  sessions: Session[],
  running: Record<string, boolean>,
  approvals: Record<string, Approval[]>,
): LocalInboxItem[] {
  const asks = sessions.flatMap((s): LocalInboxItem[] => {
    const all = approvals[s.id] ?? [];
    return all.length ? [{ session: s, kind: 'approval', approval: all[0] }] : [];
  });
  const replies = sessions.flatMap((s): LocalInboxItem[] => {
    const last = s.messages[s.messages.length - 1];
    if (!last || running[s.id] || approvals[s.id]?.length) return [];
    if (s.asks === s.messages.length) return [{ session: s, kind: 'question' }];
    if (s.messages.length <= s.readCount) return [];
    if (last.role !== 'assistant' && last.role !== 'error') return [];
    return [{ session: s, kind: last.role === 'error' ? 'failed' : isQuestion(last.text) ? 'question' : 'reply' }];
  });
  return [...asks, ...replies];
}

/** Holds up an agent until the user answers. */
export const waits = (i: LocalInboxItem) => i.kind === 'approval' || i.kind === 'question';

/**
 * Local rows without the cloud threads whose task AgentArea lists itself, and,
 * once its list is `loaded`, without questions it no longer waits on (answered
 * on the web, say).
 */
export function withoutCloud(local: LocalInboxItem[], cloud: CloudInboxItem[], loaded: boolean): LocalInboxItem[] {
  const listed = new Set(cloud.map((i) => i.taskId));
  return local.filter((i) => {
    if (i.session.runner !== 'cloud' || !i.session.resumeId) return true;
    return !listed.has(i.session.resumeId) && !(loaded && i.session.messages.slice(-1)[0]?.request);
  });
}

/**
 * What the inbox shows at the side: a thread of any workspace, or an item that
 * has none here yet. The item itself is kept: it leaves the list once handled.
 */
export type InboxSelection =
  | { kind: 'thread'; sessionId: string; of: string }
  | { kind: 'cloud'; item: CloudInboxItem; of: string }
  /** a session a teammate shared (lib/shares.ts) */
  | { kind: 'shared'; key: string; of: string }
  /** an app pinned to all workspaces; `of`: the workspace a cloud app belongs to, '' for what runs here */
  | { kind: 'app'; app: AppRef; of: string }
  | { kind: 'plugin'; id: string; hash: string; of: string }
  /** an event of a stream (lib/eventStream.ts) */
  | { kind: 'event'; id: string; of: string }
  /** the start of a new task; in the events, what is given to an agent */
  | { kind: 'new'; of: '' };

/** The ones with a conversation to read and answer. */
export type InboxThread = Extract<InboxSelection, { kind: 'thread' | 'cloud' }>;

export function selectionKey(s: InboxSelection): string {
  switch (s.kind) {
    case 'thread':
      return `thread:${s.sessionId}`;
    case 'cloud':
      return `cloud:${s.item.taskId}`;
    case 'shared':
      return `shared:${s.key}`;
    case 'app':
      return `app:${s.app.key}`;
    case 'plugin':
      return `plugin:${s.id}#${s.hash}`;
    case 'event':
      return `event:${s.id}`;
    case 'new':
      return 'new';
  }
}

/** A task or a thread an agent is working on now. */
export interface WorkingItem {
  selection: InboxSelection;
  title: string;
  agent: string | null;
  agentId: string | null;
  /** the folder of a local one */
  cwd: string | null;
  runner: Runner;
  /** ms since the epoch */
  since: number;
}
