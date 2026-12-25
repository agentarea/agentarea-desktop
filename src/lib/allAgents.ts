/** The agents of every workspace, for giving one a command from anywhere. */
import { create } from 'zustand';
import type { AgentChoice } from '@/components/AgentPicker';
import type { CatalogItem } from '@/data';
import { useAppStore } from '@/store';
import { onAccountChange, sameAccount } from './account';
import type { Workspace } from './api';
import { config } from './config';
import { lastKnown, onRead } from './lastKnown';
import { AGENTS, readAgents } from './lists';

interface AllAgents {
  /** by workspace id; null: they couldn't be loaded */
  agents: Record<string, CatalogItem[] | null>;
  /** `force`: also if that was just done */
  load: (force?: boolean) => Promise<void>;
}

const NONE: Workspace[] = [];
const knownWorkspaces = () => lastKnown<Workspace[]>('workspaces', '') ?? NONE;

/** To show: the workspaces, before the server listed them those of the last time. */
export const useKnownWorkspaces = () => useAppStore((s) => (s.workspaces.length || !s.auth.user ? s.workspaces : knownWorkspaces()));

const known = () =>
  Object.fromEntries(
    knownWorkspaces().flatMap((w) => {
      const list = lastKnown<CatalogItem[]>(AGENTS, w.id);
      return list ? [[w.id, list]] : [];
    }),
  );

export const useAllAgents = create<AllAgents>((set) => ({
  agents: known(),
  load: async (force) => {
    const { workspaces, connection } = useAppStore.getState();
    if (connection !== 'connected') return;
    const same = sameAccount();
    await Promise.all(
      workspaces.map(async (w) => {
        const list = await readAgents(w.id, w.slug, force).catch((e) => (console.warn(`loading the agents of ${w.name} failed:`, e), null));
        // Another server or account meanwhile; a failed reload keeps the last list.
        if (same()) set((s) => ({ agents: { ...s.agents, [w.id]: list ?? s.agents[w.id] ?? null } }));
      }),
    );
  },
}));

onAccountChange(() => useAllAgents.setState({ agents: known() }));
onRead((name, of, value) => {
  if (name === AGENTS && of) useAllAgents.setState((s) => ({ agents: { ...s.agents, [of]: value as CatalogItem[] } }));
});

/** What the start screen was last set to; `folder`: where local ones work (undefined: never chosen). */
export interface LastCommand {
  to: AgentChoice | null;
  /** what `to` was called, for when it can't be looked up */
  called?: { name: string; where: string };
  folder?: string | null;
  /** the workspace a local thread is kept in; undefined: the open one */
  home?: string;
}

/** `at`: a workspace whose own page it was given on; '' elsewhere. */
const lastKey = (at: string) => `aa.commandTo:${config.apiBaseUrl}${at && `:${at}`}`;

export function lastCommand(at = ''): LastCommand {
  try {
    return { to: null, ...JSON.parse(localStorage.getItem(lastKey(at)) ?? '{}') };
  } catch {
    return { to: null };
  }
}

export function rememberCommand(c: LastCommand, at = '') {
  try {
    localStorage.setItem(lastKey(at), JSON.stringify(c));
  } catch {
    /* best-effort */
  }
}
