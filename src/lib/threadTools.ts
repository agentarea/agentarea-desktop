/**
 * What a thread's agent can be given: the connectors and skills of the thread's
 * own workspace, which beside the inbox needn't be the open one.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { Session } from '@/data';
import { useAppStore } from '@/store';
import { onAccountChange, sameAccount } from './account';
import { knownLists, readLists, type Lists } from './lists';

const LOADING: Lists = { mcps: [], skills: [], agents: [], lists: 'loading' };

/** By workspace id, for those that aren't open. */
const useOthers = create<Record<string, Lists>>(() => ({}));
onAccountChange(() => useOthers.setState({}, true));

/** The last list stays while it is read again, and when that fails. */
async function load(id: string, slug: string) {
  const same = sameAccount();
  if (!useOthers.getState()[id]) useOthers.setState({ [id]: knownLists(id) });
  const { mcps, skills, agents } = await readLists(id, slug);
  if (!same()) return;
  const before = useOthers.getState()[id] ?? LOADING;
  useOthers.setState({
    [id]: { mcps: mcps ?? before.mcps, skills: skills ?? before.skills, agents: agents ?? before.agents, lists: mcps && skills && agents ? 'ready' : 'failed' },
  });
}

export interface ThreadTools extends Lists {
  /** they are about to be shown: read again if that is a while ago */
  freshen: () => void;
  /** the thread's workspace, when it isn't the open one */
  other: { id: string; slug: string; name: string } | null;
}

export function useThreadTools(session: Session): ThreadTools {
  const other = useAppStore((s) => {
    const of = s.away.find((a) => a.session.id === session.id)?.workspaceId;
    return (of && of !== s.workspaceId && s.workspaces.find((w) => w.id === of)) || null;
  });
  const connected = useAppStore((s) => s.connection === 'connected');
  const mcps = useAppStore((s) => s.mcps);
  const skills = useAppStore((s) => s.skills);
  const agents = useAppStore((s) => s.agents);
  const lists = useAppStore((s) => s.lists);
  const theirs = useOthers((s) => (other ? s[other.id] : undefined));
  const id = other?.id;
  const slug = other?.slug;
  useEffect(() => {
    if (id && slug && connected) void load(id, slug);
  }, [id, slug, connected]);
  const freshenLists = useAppStore((s) => s.freshenLists);
  const freshen = () => {
    if (!id || !slug) freshenLists();
    else if (connected) void load(id, slug);
  };
  return other ? { ...(theirs ?? LOADING), freshen, other } : { mcps, skills, agents, lists, freshen, other: null };
}
