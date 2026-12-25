/** What a workspace has to pick from, kept by lastKnown.ts for everyone who shows it. */
import type { CatalogItem } from '../data';
import { inWorkspace, listAgents, listMcpInstances, listSkills } from './api';
import { lastKnown, outdated, readAgain } from './lastKnown';

export interface Lists {
  mcps: CatalogItem[];
  skills: CatalogItem[];
  agents: CatalogItem[];
  /** right after a switch they may be empty, not missing */
  lists: 'loading' | 'ready' | 'failed';
}

const CONNECTORS = 'connectors';
const SKILLS = 'skills';
export const AGENTS = 'agents';

export function knownLists(of: string | null): Lists {
  const known = (name: string) => lastKnown<CatalogItem[]>(name, of ?? '');
  const [mcps, skills, agents] = [known(CONNECTORS), known(SKILLS), known(AGENTS)];
  return { mcps: mcps ?? [], skills: skills ?? [], agents: agents ?? [], lists: mcps && skills && agents ? 'ready' : 'loading' };
}

const origin = (url: string) => (URL.canParse(url) ? new URL(url).origin : undefined);
/** A connector's address may hold a key; its host is enough to find a logo. */
const withoutAddress = (list: CatalogItem[]) => list.map((c) => ({ ...c, logoFrom: c.logoFrom && origin(c.logoFrom) }));

/** `slug`: null for a server without workspaces. The place is fixed here: a switch meanwhile must not mix two workspaces. */
export const readAgents = (of: string, slug: string | null, force = false) =>
  readAgain(AGENTS, of, () => listAgents(slug ? inWorkspace(slug) : undefined), { force });

/** Each on its own: one that fails is null, and the others are used meanwhile. */
export async function readLists(of: string, slug: string | null, force = false) {
  const failed = (what: string) => (e: unknown) => (console.warn(`loading the ${what} failed:`, e), null);
  const [mcps, skills, agents] = await Promise.all([
    readAgain(CONNECTORS, of, () => listMcpInstances(slug ?? undefined), { force, saved: withoutAddress }).catch((e: unknown) => {
      failed('connectors')(e);
      return e instanceof Error ? e : new Error(String(e));
    }),
    readAgain(SKILLS, of, () => listSkills(slug ? { id: of, slug } : undefined), { force }).catch(failed('skills')),
    readAgents(of, slug, force).catch(failed('agents')),
  ]);
  if (force) outdated('catalog:', of);
  return { mcps: mcps instanceof Error ? null : mcps, skills, agents, error: mcps instanceof Error ? mcps : null };
}
