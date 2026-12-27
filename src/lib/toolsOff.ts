/**
 * What a local thread's agent is started without: skills, built-in tools, MCP
 * servers and single MCP tools the user switched off in the Context panel.
 * Nothing switched off = nothing passed, the CLI runs with what it has.
 * Kept per thread in local storage; `runLocal` sends it with every turn and a
 * change restarts the thread's process (resumed, so the conversation stays).
 */
import { create } from 'zustand';

export interface ToolsOff {
  skills: string[];
  /** built-in tools (Claude: `WebFetch`; Codex: `web_search`, `view_image`, …) */
  tools: string[];
  /** whole MCP servers */
  servers: string[];
  /** server → its tools that are off */
  mcp: Record<string, string[]>;
}

export type OffKind = 'skills' | 'tools' | 'servers';

const KEY = 'aa.toolsOff';
const EMPTY: ToolsOff = { skills: [], tools: [], servers: [], mcp: {} };

function load(): Record<string, ToolsOff> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

const isEmpty = (o: ToolsOff) => !o.skills.length && !o.tools.length && !o.servers.length && !Object.keys(o.mcp).length;

export const useToolsOff = create<{
  byId: Record<string, ToolsOff>;
  set: (sessionId: string, kind: OffKind, names: string[], off: boolean) => void;
  setMcp: (sessionId: string, server: string, tools: string[], off: boolean) => void;
  reset: (sessionId: string) => void;
}>((set, get) => {
  const save = (sessionId: string, next: ToolsOff) => {
    const byId = { ...get().byId };
    if (isEmpty(next)) delete byId[sessionId];
    else byId[sessionId] = next;
    set({ byId });
    try {
      localStorage.setItem(KEY, JSON.stringify(byId));
    } catch {
      /* private storage: kept for this run only */
    }
  };
  const toggled = (list: string[], names: string[], off: boolean) =>
    off ? [...new Set([...list, ...names])] : list.filter((n) => !names.includes(n));
  return {
    byId: load(),
    set: (sessionId, kind, names, off) => {
      const cur = get().byId[sessionId] ?? EMPTY;
      save(sessionId, { ...cur, [kind]: toggled(cur[kind], names, off) });
    },
    setMcp: (sessionId, server, tools, off) => {
      const cur = get().byId[sessionId] ?? EMPTY;
      const mcp = { ...cur.mcp, [server]: toggled(cur.mcp[server] ?? [], tools, off) };
      if (!mcp[server].length) delete mcp[server];
      save(sessionId, { ...cur, mcp });
    },
    reset: (sessionId) => save(sessionId, EMPTY),
  };
});

/** What `sessionId` runs without, or null when nothing is off. */
export function toolsOff(sessionId: string): ToolsOff | null {
  return useToolsOff.getState().byId[sessionId] ?? null;
}

export function offCount(o: ToolsOff | undefined): number {
  if (!o) return 0;
  return o.skills.length + o.tools.length + o.servers.length + Object.values(o.mcp).reduce((n, t) => n + t.length, 0);
}
