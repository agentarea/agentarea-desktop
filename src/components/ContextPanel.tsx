import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Check as CheckIcon,
  ChevronDown,
  Cloud,
  Code2,
  FileText,
  Folder,
  FolderOpen,
  Laptop,
  Library,
  Minus,
  Paperclip,
  PanelRight,
  Pencil,
  Plug,
  Plus,
  Sparkles,
  Webhook,
  Wrench,
  X,
} from 'lucide-react';
import { create } from 'zustand';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { apiRequest, listMcpInstanceTools } from '@/lib/api';
import { offCount, useToolsOff } from '@/lib/toolsOff';
import { usePlugins } from '@/lib/plugins';
import { pluginSection, useSidebarLayout } from '@/lib/sidebarLayout';
import { RUNNER_LABEL } from '@/assets/icons';
import { isRemote, type Message, type Session } from '@/data';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { basename } from './format';
import { FileChip } from './FileChip';
import { FolderChip } from './Composer';
import { EntityIcon } from './EntityIcon';
import { MACHINE_CLI, MachineSection } from './MachineDialog';
import { PluginFrame } from './PluginFrame';

/* ── Context panel: everything a thread's agent works with, on the right ── */

const OPEN_KEY = 'aa.contextPanel';

export const useContextPanel = create<{ open: boolean; toggle: () => void; close: () => void }>((set, get) => ({
  open: (() => {
    try {
      return localStorage.getItem(OPEN_KEY) === '1';
    } catch {
      return false;
    }
  })(),
  toggle: () => {
    const open = !get().open;
    try {
      localStorage.setItem(OPEN_KEY, open ? '1' : '0');
    } catch {
      /* private storage */
    }
    set({ open });
  },
  close: () => {
    try {
      localStorage.setItem(OPEN_KEY, '0');
    } catch {
      /* private storage */
    }
    set({ open: false });
  },
}));

/* ── a cloud agent's tools (GET /v1/agents/{id}) ── */

export interface AgentTool {
  type: 'code' | 'mcp' | 'agent' | 'openapi' | string;
  name: string;
  /** mcp / openapi: the allowed subset; empty = all of the server's tools */
  allowed: string[];
  description?: string;
}
export interface AgentDetail {
  tools: AgentTool[];
  /** the tool configs as the API returned them, sent back unchanged on PATCH */
  raw: unknown[];
  skills: { id: string; name: string; description?: string }[];
  model?: string | null;
}

const agentCache = new Map<string, Promise<AgentDetail>>();

async function fetchAgent(id: string): Promise<AgentDetail> {
  const res = await apiRequest(`/v1/agents/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`GET /v1/agents/${id} failed (${res.status})`);
  const a = await res.json();
  const tools: AgentTool[] = (Array.isArray(a.tools) ? a.tools : []).map((t: any) => ({
    // The API has one kind of tool for a connection; the panel calls them all `mcp`.
    type: t.type === 'connection' ? 'mcp' : String(t.type ?? 'code'),
    name: String(t.name ?? ''),
    allowed: (t.settings?.allowed_tools ?? []).map((x: any) => (typeof x === 'string' ? x : x?.tool_name)).filter(Boolean),
    description: t.settings?.description_override ?? undefined,
  }));
  return { tools, raw: Array.isArray(a.tools) ? a.tools : [], skills: Array.isArray(a.skills) ? a.skills : [], model: a.model_id ?? null };
}

const agentListeners = new Set<(id: string) => void>();

/**
 * Add or remove one MCP server / skill on a cloud agent (PATCH /v1/agents/{id}).
 * It changes the agent itself, so every later task of that agent gets it too.
 */
export async function patchAgentMember(agentId: string, kind: 'mcp' | 'skill', id: string, add: boolean): Promise<void> {
  const cur = await (agentCache.get(agentId) ?? fetchAgent(agentId));
  const body =
    kind === 'mcp'
      ? {
          tools: add
            ? [...cur.raw, { type: 'connection', name: id, settings: { allowed_tools: null } }]
            : cur.raw.filter((t: any) => !(t?.type === 'connection' && t?.name === id)),
        }
      : { skill_ids: add ? [...cur.skills.map((x) => x.id), id] : cur.skills.map((x) => x.id).filter((x) => x !== id) };
  const res = await apiRequest(`/v1/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Couldn't update the agent (${res.status}): ${(await res.text()).slice(0, 200)}`);
  agentCache.set(agentId, fetchAgent(agentId));
  agentListeners.forEach((f) => f(agentId));
}

/** The cloud agent's tools and skills; null while loading, `error` when the API refused. */
export function useAgentDetail(agentId: string | null | undefined) {
  const [state, setState] = useState<{ detail: AgentDetail | null; error: string | null }>({ detail: null, error: null });
  const [rev, setRev] = useState(0);
  useEffect(() => {
    const f = (id: string) => id === agentId && setRev((r) => r + 1);
    agentListeners.add(f);
    return () => void agentListeners.delete(f);
  }, [agentId]);
  useEffect(() => {
    if (!agentId) return setState({ detail: null, error: null });
    let live = true;
    if (!agentCache.has(agentId)) agentCache.set(agentId, fetchAgent(agentId));
    agentCache
      .get(agentId)!
      .then((detail) => live && setState({ detail, error: null }))
      .catch((e) => {
        agentCache.delete(agentId);
        if (live) setState({ detail: null, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, [agentId, rev]);
  return state;
}

const TOOL_KIND: Record<string, { label: string; icon: typeof Wrench }> = {
  code: { label: 'Built-in', icon: Code2 },
  mcp: { label: 'MCP server', icon: Plug },
  agent: { label: 'Agent', icon: Bot },
  openapi: { label: 'API', icon: Webhook },
};

/** MCP instance / agent ids shown by name when the workspace lists them. */
function useToolName() {
  const mcps = useAppStore((s) => s.mcps);
  const agents = useAppStore((s) => s.agents);
  return (t: AgentTool) =>
    (t.type === 'mcp' ? mcps.find((m) => m.id === t.name)?.name : t.type === 'agent' ? agents.find((a) => a.id === t.name)?.name : null) ??
    t.name;
}

function ToolRows({ detail }: { detail: AgentDetail }) {
  const nameOf = useToolName();
  return (
    <>
      {detail.tools.map((t) => {
        const kind = TOOL_KIND[t.type] ?? { label: t.type, icon: Wrench };
        return (
          <div key={t.type + t.name} className="flex items-start gap-2 px-2 py-1.5 text-[13px]">
            <kind.icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="truncate">{nameOf(t)}</div>
              <div className="text-[11px] text-muted-foreground">
                {kind.label}
                {t.allowed.length ? ` · ${t.allowed.length} tool${t.allowed.length > 1 ? 's' : ''}: ${t.allowed.join(', ')}` : t.type === 'mcp' ? ' · all tools' : ''}
                {t.description ? ` · ${t.description}` : ''}
              </div>
            </div>
          </div>
        );
      })}
      {detail.skills.map((s) => (
        <div key={s.id} className="flex items-start gap-2 px-2 py-1.5 text-[13px]" title={s.description}>
          <Sparkles className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="truncate">{s.name}</div>
            <div className="truncate text-[11px] text-muted-foreground">Skill{s.description ? ` · ${s.description}` : ''}</div>
          </div>
        </div>
      ))}
    </>
  );
}

/** Composer chip for a cloud thread: "Tools · N" with the agent's tools in a dropdown. */
export function AgentToolsChip({ session }: { session: Session }) {
  const { detail, error } = useAgentDetail(session.runner === 'cloud' ? session.agent?.id : null);
  if (session.runner !== 'cloud') return null;
  const n = detail ? detail.tools.length + detail.skills.length : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="flex items-center gap-1.5 rounded-full px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
          <Wrench className="size-3.5" />
          {error ? 'Tools' : n === null ? 'Tools…' : n ? `Tools · ${n}` : 'No tools'}
          <ChevronDown className="size-3 opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[60vh] w-80 overflow-y-auto">
        <DropdownMenuLabel>{session.agent?.name ?? 'Agent'} · its own tools</DropdownMenuLabel>
        {error ? (
          <div className="px-2 py-1.5 text-[12px] text-muted-foreground">Couldn't load the agent: {error}</div>
        ) : !detail ? (
          <div className="px-2 py-1.5 text-[12px] text-muted-foreground">Loading…</div>
        ) : n ? (
          <ToolRows detail={detail} />
        ) : (
          <div className="px-2 py-1.5 text-[12px] text-muted-foreground">This agent has no tools — it only answers.</div>
        )}
        <DropdownMenuSeparator />
        <div className="px-2 py-1.5 text-[11px] text-muted-foreground">Edit them in AgentArea → Agents.</div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ── files the thread touched (from its tool calls) ── */

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'fileChange']);
const READ_TOOLS = new Set(['Read', 'NotebookRead']);

function pathsOf(m: Message): string[] {
  let input: any;
  try {
    input = JSON.parse(m.text);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const k of ['file_path', 'notebook_path', 'path']) if (typeof input?.[k] === 'string') out.push(input[k]);
  if (Array.isArray(input?.changes)) for (const c of input.changes) if (typeof c?.path === 'string') out.push(c.path);
  return out;
}

function threadFiles(messages: Message[]) {
  const changed = new Map<string, number>();
  const read = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== 'tool' || !m.tool) continue;
    const into = WRITE_TOOLS.has(m.tool) ? changed : READ_TOOLS.has(m.tool) ? read : null;
    if (!into) continue;
    for (const p of pathsOf(m)) into.set(p, (into.get(p) ?? 0) + 1);
  }
  for (const p of changed.keys()) read.delete(p);
  return { changed: [...changed.keys()], read: [...read.keys()] };
}

/* ── local data sources (same Rust list the agent gets) ── */

interface DataSource {
  name: string;
  kind: 'local' | 'cloud';
  location: string;
  description: string;
}

function useDataSources(session: Session) {
  const plugins = usePlugins((s) => s.plugins);
  const [local, setLocal] = useState<DataSource[]>([]);
  useEffect(() => {
    if (session.runner === 'cloud') return setLocal([]);
    let live = true;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<DataSource[]>('data_sources', { sessionId: session.id, cwd: session.cwd }))
      .then((list) => live && setLocal(list))
      .catch(() => live && setLocal([]));
    return () => {
      live = false;
    };
  }, [session.id, session.cwd, session.runner, plugins]);
  return local;
}

let home: Promise<string> | null = null;
function useTilde() {
  const [dir, setDir] = useState('');
  useEffect(() => {
    home ??= import('@tauri-apps/api/path').then((m) => m.homeDir()).catch(() => '');
    void home.then(setDir);
  }, []);
  return (p: string) => (dir && p.startsWith(dir) ? `~${p.slice(dir.replace(/\/+$/, '').length)}` : p);
}

/* ── the panel ── */

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="border-b border-border px-3 py-3 last:border-b-0">
      <h3 className="mb-1.5 flex items-center gap-1.5 px-2 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
        {count ? <span className="font-normal text-muted-foreground-subtle">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Row({ icon: Icon, title, detail, onClick }: { icon: typeof Cloud; title: string; detail?: string; onClick?: () => void }) {
  return (
    <div
      className={cn('flex items-start gap-2 rounded-md px-2 py-1.5 text-[13px]', onClick && 'cursor-pointer hover:bg-accent')}
      title={detail}
      onClick={onClick}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <div className="truncate">{title}</div>
        {detail && <div className="truncate text-[11px] text-muted-foreground">{detail}</div>}
      </div>
    </div>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => (
  <div className="px-2 py-1 text-[12px] text-muted-foreground">{children}</div>
);

/**
 * What the agent will use, editable in place: a local thread's MCP servers and
 * skills (this thread only), or a cloud agent's own (changes the agent).
 */
function ToolsSection({ session }: { session: Session }) {
  const mcps = useAppStore((s) => s.mcps);
  const skills = useAppStore((s) => s.skills);
  const toggleMember = useAppStore((s) => s.toggleMember);
  const connected = useAppStore((s) => s.connection === 'connected');
  const cloud = session.runner === 'cloud';
  const agentId = cloud ? session.agent?.id ?? null : null;
  const { detail, error } = useAgentDetail(agentId);
  const nameOf = useToolName();
  const [busy, setBusy] = useState<string | null>(null);
  const [fail, setFail] = useState<string | null>(null);

  const usedMcp = cloud ? (detail?.tools.filter((t) => t.type === 'mcp').map((t) => t.name) ?? []) : session.mcpIds;
  const usedSkill = cloud ? (detail?.skills.map((x) => x.id) ?? []) : session.skillIds;
  const change = async (kind: 'mcp' | 'skill', id: string, add: boolean) => {
    setBusy(id);
    setFail(null);
    try {
      if (cloud && agentId) await patchAgentMember(agentId, kind, id, add);
      else await toggleMember(session.id, kind, id);
    } catch (e) {
      setFail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const freeMcps = mcps.filter((m) => !usedMcp.includes(m.id));
  const freeSkills = skills.filter((x) => !usedSkill.includes(x.id));
  const loading = cloud && !detail && !error;
  const count = cloud ? (detail ? detail.tools.length + detail.skills.length : undefined) : usedMcp.length + usedSkill.length;

  const remove = (kind: 'mcp' | 'skill', id: string) => (
    <button
      onClick={() => void change(kind, id, false)}
      disabled={!connected || busy === id}
      aria-label="Remove"
      title={cloud ? 'Remove from the agent' : 'Remove from this thread'}
      className="rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground disabled:opacity-30"
    >
      <X className="size-3" />
    </button>
  );

  return (
    <Section title={cloud ? `${session.agent?.name ?? 'Agent'} uses` : 'Tools'} count={count}>
      {error && <Empty>Couldn't load the agent: {error}</Empty>}
      {loading && <Empty>Loading the agent's tools…</Empty>}
      {cloud &&
        detail?.tools
          .filter((t) => t.type !== 'mcp')
          .map((t) => {
            const kind = TOOL_KIND[t.type] ?? { label: t.type, icon: Wrench };
            return (
              <Row
                key={t.type + t.name}
                icon={kind.icon}
                title={nameOf(t)}
                detail={`${kind.label}${t.allowed.length ? ` · ${t.allowed.join(', ')}` : ''}${t.description ? ` · ${t.description}` : ''}`}
              />
            );
          })}
      {usedMcp.map((id) => {
        const t = detail?.tools.find((x) => x.type === 'mcp' && x.name === id);
        const m = mcps.find((x) => x.id === id);
        return (
          <div key={id} className="group flex items-start gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-accent">
            {m ? <EntityIcon name={m.name} icons={m.icons} seed={m.id} className="mt-0.5 size-3.5" /> : <Plug className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
            <div className="min-w-0 flex-1">
              <div className="truncate">{m?.name ?? id}</div>
              <div className="truncate text-[11px] text-muted-foreground">
                MCP server{t ? (t.allowed.length ? ` · ${t.allowed.join(', ')}` : ' · all tools') : ''}
              </div>
            </div>
            {remove('mcp', id)}
          </div>
        );
      })}
      {usedSkill.map((id) => {
        const k = skills.find((x) => x.id === id) ?? detail?.skills.find((x) => x.id === id);
        return (
          <div key={id} className="group flex items-start gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-accent" title={k?.description}>
            <Sparkles className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate">{k?.name ?? id}</div>
              <div className="truncate text-[11px] text-muted-foreground">Skill{k?.description ? ` · ${k.description}` : ''}</div>
            </div>
            {remove('skill', id)}
          </div>
        );
      })}
      {!loading && !error && count === 0 && <Empty>{cloud ? 'This agent has no tools yet.' : 'No MCP servers or skills yet.'}</Empty>}
      {fail && <div className="px-2 py-1 text-[11.5px] text-destructive">{fail}</div>}
      {!error && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={!connected || loading}>
            <button className="mt-1 ml-1 flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50">
              <Plus className="size-3.5" /> Add MCP or skill
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 w-72 overflow-y-auto">
            <DropdownMenuLabel>{cloud ? `Adds to ${session.agent?.name ?? 'the agent'} — all its tasks` : 'Adds to this thread'}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-[11px] text-muted-foreground">MCP servers</DropdownMenuLabel>
            {freeMcps.length === 0 && <div className="px-2 py-1 text-[12px] text-muted-foreground">All added</div>}
            {freeMcps.map((m) => (
              <DropdownMenuItem key={m.id} onSelect={() => void change('mcp', m.id, true)}>
                <EntityIcon name={m.name} icons={m.icons} seed={m.id} />
                <span className="truncate">{m.name}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-[11px] text-muted-foreground">Skills</DropdownMenuLabel>
            {freeSkills.length === 0 && <div className="px-2 py-1 text-[12px] text-muted-foreground">All added</div>}
            {freeSkills.map((k) => (
              <DropdownMenuItem key={k.id} onSelect={() => void change('skill', k.id, true)} title={k.description}>
                <Sparkles />
                <span className="truncate">{k.name}</span>
                {k.builtin && <span className="ml-auto text-[10.5px] text-muted-foreground">built-in</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {!connected && <Empty>Connect to your workspace to change tools.</Empty>}
    </Section>
  );
}

/* ── what a local runner sees: skills, subagents, MCP servers + tools, built-ins ── */

interface Named {
  name: string;
  description?: string | null;
}
interface Capabilities {
  runner: 'claude' | 'codex';
  skills: Named[];
  agents: Named[];
  mcpServers: { name: string; status: string; tools: Named[] }[];
  builtins: string[];
  /** 'live' = from the thread's last start (Claude's init); 'probe' = asked the CLI directly */
  source: 'live' | 'probe';
  model?: string;
}

const probes = new Map<string, Promise<Omit<Capabilities, 'source'>>>();
function probe(runner: string, cwd: string | null, fresh = false) {
  const key = `${runner}|${cwd ?? ''}`;
  if (fresh) probes.delete(key);
  if (!probes.has(key))
    probes.set(
      key,
      import('@tauri-apps/api/core').then(({ invoke }) => invoke<Omit<Capabilities, 'source'>>('runner_capabilities', { runner, cwd })),
    );
  const p = probes.get(key)!;
  p.catch(() => probes.delete(key));
  return p;
}

/** Claude's `system/init` per thread, caught from the runner's output. */
const liveInit = create<{ byId: Record<string, any> }>(() => ({ byId: {} }));
let listening = false;
function listenForInit() {
  if (listening) return;
  listening = true;
  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<{ session_id: string; line: string }>('agent-line', (e) => {
        const { session_id, line } = e.payload;
        if (!line.includes('"subtype":"init"')) return;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'system' && ev.subtype === 'init') liveInit.setState((s) => ({ byId: { ...s.byId, [session_id]: ev } }));
        } catch {
          /* not JSON */
        }
      }),
    )
    .catch(() => {
      listening = false;
    });
}

/** `mcp__<server>__<tool>`: server names are sanitised the way Claude Code does. */
const mcpPrefix = (server: string) => `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;

function fromInit(ev: any, probed: Omit<Capabilities, 'source'> | null): Capabilities {
  const tools: string[] = Array.isArray(ev.tools) ? ev.tools : [];
  const desc = (list: Named[] | undefined) => new Map((list ?? []).map((x) => [x.name, x.description]));
  const skillDesc = desc(probed?.skills);
  const agentDesc = desc(probed?.agents);
  return {
    runner: 'claude',
    source: 'live',
    model: ev.model,
    builtins: tools.filter((t) => !t.startsWith('mcp__')),
    mcpServers: (ev.mcp_servers ?? []).map((s: any) => ({
      name: String(s.name),
      status: String(s.status ?? ''),
      tools: tools.filter((t) => t.startsWith(mcpPrefix(String(s.name)))).map((t) => ({ name: t.slice(mcpPrefix(String(s.name)).length) })),
    })),
    skills: (ev.skills ?? []).map((n: string) => ({ name: n, description: skillDesc.get(n) })),
    agents: (ev.agents ?? []).map((n: string) => ({ name: n, description: agentDesc.get(n) })),
  };
}

/** What the thread's runner sees: Claude's last init if it ran, else a probe of the CLI in the thread's folder. */
function useCapabilities(session: Session) {
  const local = session.runner === 'claude' || session.runner === 'codex';
  const live = liveInit((s) => s.byId[session.id]);
  const [dir, setDir] = useState<string | null>(session.cwd ?? null);
  const [state, setState] = useState<{ probed: Omit<Capabilities, 'source'> | null; error: string | null; loading: boolean }>({
    probed: null,
    error: null,
    loading: false,
  });
  const [nonce, setNonce] = useState(0);
  useEffect(() => listenForInit(), []);
  useEffect(() => {
    if (session.cwd) return setDir(session.cwd);
    let live = true;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<string>('session_dir', { sessionId: session.id }))
      .then((d) => live && setDir(d))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [session.id, session.cwd]);
  useEffect(() => {
    if (!local || !dir) return;
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    probe(session.runner, dir, nonce > 0)
      .then((probed) => alive && setState({ probed, error: null, loading: false }))
      .catch((e) => alive && setState({ probed: null, error: String(e), loading: false }));
    return () => {
      alive = false;
    };
  }, [local, session.runner, dir, nonce]);
  const caps: Capabilities | null =
    session.runner === 'claude' && live ? fromInit(live, state.probed) : state.probed ? { ...state.probed, source: 'probe' } : null;
  return { caps, dir, loading: state.loading, error: state.error, refresh: () => setNonce((n) => n + 1) };
}

const STATUS_DOT: Record<string, string> = {
  connected: 'bg-status-success',
  pending: 'bg-amber-500',
  'needs-auth': 'bg-amber-500',
  failed: 'bg-destructive',
  app: 'bg-chart-2',
};

/** Codex built-ins that can't be switched off. */
const LOCKED: Record<string, string[]> = { claude: [], codex: ['shell', 'apply_patch'] };

/** A checkbox: on, off, or mixed (some of a group). */
function Check({ state, onChange, disabled, label }: { state: boolean | 'mixed'; onChange: (on: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      role="checkbox"
      aria-checked={state === 'mixed' ? 'mixed' : state}
      aria-label={label}
      title={disabled ? 'Always on' : undefined}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(state !== true);
      }}
      className={cn(
        'flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
        state ? 'border-foreground bg-foreground text-background' : 'border-muted-foreground/50 hover:border-foreground',
        disabled && 'opacity-40',
      )}
    >
      {state === 'mixed' ? <Minus className="size-2.5" strokeWidth={3} /> : state ? <CheckIcon className="size-2.5" strokeWidth={3} /> : null}
    </button>
  );
}

const groupState = (on: number, total: number): boolean | 'mixed' => (on === total ? true : on === 0 ? false : 'mixed');

/** A section of the list; its checkbox switches every (shown) item in it. */
function Group({
  title,
  on,
  total,
  onAll,
  children,
  open: initial = false,
}: {
  title: string;
  on?: number;
  total: number;
  onAll?: (on: boolean) => void;
  children: React.ReactNode;
  open?: boolean;
}) {
  const [open, setOpen] = useState(initial);
  useEffect(() => {
    if (initial) setOpen(true);
  }, [initial]);
  return (
    <section className="border-b border-border">
      <div className="flex items-center gap-2 pr-4 pl-4 hover:text-foreground">
        <button onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-1.5 py-2.5 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground">
          <ChevronDown className={cn('size-3 transition-transform', !open && '-rotate-90')} />
          {title}
          <span className="font-normal text-muted-foreground-subtle tabular-nums">{on === undefined || on === total ? total : `${on}/${total}`}</span>
        </button>
        {onAll && total > 0 && <Check state={groupState(on ?? total, total)} onChange={onAll} label={`All ${title.toLowerCase()}`} />}
      </div>
      {open && <div className="px-3 pb-2.5">{children}</div>}
    </section>
  );
}

function ToggleRow({ item, icon: Icon, on, locked, onChange }: { item: Named; icon: typeof Wrench; on: boolean; locked?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-[12.5px] hover:bg-accent" title={item.description ?? undefined}>
      <Icon className={cn('mt-0.5 size-3.5 shrink-0 text-muted-foreground', !on && 'opacity-40')} />
      <div className={cn('min-w-0 flex-1', !on && 'opacity-60')}>
        <div className={cn('truncate', !on && 'text-muted-foreground line-through decoration-muted-foreground/50')}>{item.name}</div>
        {item.description && <div className="line-clamp-2 text-[11px] text-muted-foreground">{item.description}</div>}
      </div>
      <span className="mt-0.5">
        <Check state={on} onChange={onChange} disabled={locked} label={item.name} />
      </span>
    </label>
  );
}

function NamedRows({ items, icon: Icon }: { items: Named[]; icon: typeof Wrench }) {
  if (!items.length) return <Empty>Nothing matches.</Empty>;
  return (
    <>
      {items.map((x) => (
        <div key={x.name} className="flex items-start gap-2 rounded-md px-2 py-1 text-[12.5px]" title={x.description ?? undefined}>
          <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="truncate">{x.name}</div>
            {x.description && <div className="line-clamp-2 text-[11px] text-muted-foreground">{x.description}</div>}
          </div>
        </div>
      ))}
    </>
  );
}

type Server = Capabilities['mcpServers'][number] & { note?: string };

function ServerRow({ server, q, off, offTools, onServer, onTools }: {
  server: Server;
  q: string;
  off: boolean;
  offTools: string[];
  onServer: (on: boolean) => void;
  onTools: (names: string[], on: boolean) => void;
}) {
  const [open, setOpen] = useState(!!q);
  const tools = server.tools.filter((t) => !q || t.name.toLowerCase().includes(q) || server.name.toLowerCase().includes(q));
  useEffect(() => setOpen(!!q), [q]);
  const onCount = server.tools.filter((t) => !offTools.includes(t.name)).length;
  const state = off ? false : server.tools.length ? groupState(onCount, server.tools.length) : true;
  return (
    <div>
      <div onClick={() => setOpen((v) => !v)} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px] hover:bg-accent" title={server.note}>
        <span className={cn('size-1.5 shrink-0 rounded-full', off ? 'bg-muted-foreground/40' : (STATUS_DOT[server.status] ?? 'bg-muted-foreground'))} title={off ? 'off' : server.status} />
        <span className={cn('min-w-0 shrink-0 truncate', off && 'text-muted-foreground line-through decoration-muted-foreground/50')}>{server.name}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-muted-foreground tabular-nums">
          {off ? 'off' : server.tools.length ? (onCount === server.tools.length ? `${onCount} tools` : `${onCount}/${server.tools.length} tools`) : (server.note ?? server.status)}
        </span>
        {server.tools.length > 0 && <ChevronDown className={cn('size-3 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} />}
        <Check
          state={state}
          label={server.name}
          onChange={(on) => {
            // Mixed or off → everything on; all on → the whole server off.
            if (on) {
              onServer(true);
              if (offTools.length) onTools(offTools, true);
            } else onServer(false);
          }}
        />
      </div>
      {open && tools.length > 0 && (
        <div className={cn('mb-1 ml-5 border-l border-border pl-1', off && 'pointer-events-none opacity-50')}>
          {tools.map((t) => {
            const on = !offTools.includes(t.name);
            return (
              <label key={t.name} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-0.5 text-[11.5px] hover:bg-accent" title={t.description ?? t.name}>
                <span className={cn('min-w-0 flex-1 truncate', on ? 'text-foreground/80' : 'text-muted-foreground line-through decoration-muted-foreground/50')}>{t.name}</span>
                <Check state={on} onChange={(v) => onTools([t.name], v)} label={t.name} />
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Instance name → the gateway's namespace (mcp_aggregator.py `_get_namespace`). */
const gatewayNs = (name: string) => name.toLowerCase().replace(/[ -]/g, '_');

const instanceTools = new Map<string, Promise<Named[]>>();
/** Tools the thread's `agentarea` server will offer: its picked workspace MCPs', namespaced as the gateway does. */
function useAgentareaTools(session: Session) {
  const mcps = useAppStore((s) => s.mcps);
  const signedIn = useAppStore((s) => s.auth.status === 'authenticated');
  const [tools, setTools] = useState<Named[]>([]);
  const picked = mcps.filter((m) => session.mcpIds.includes(m.id));
  const key = picked.map((m) => `${m.id}:${m.name}`).join(',');
  useEffect(() => {
    if (!signedIn || !picked.length) return setTools([]);
    let alive = true;
    Promise.all(
      picked.map((m) => {
        if (!instanceTools.has(m.id))
          instanceTools.set(
            m.id,
            listMcpInstanceTools(m.id)
              .then((raw) =>
                raw.flatMap((t: any) => (typeof t?.name === 'string' ? [{ name: `${gatewayNs(m.name)}__${t.name}`, description: t.description ?? null }] : [])),
              )
              .catch((e) => {
                instanceTools.delete(m.id);
                throw e;
              }),
          );
        return instanceTools.get(m.id)!.catch(() => [] as Named[]);
      }),
    ).then((lists) => alive && setTools(lists.flat()));
    return () => {
      alive = false;
    };
  }, [signedIn, key]);
  return tools;
}

/** `list` plus the names switched off that it no longer shows (so they can be switched back on). */
const withOff = (list: Named[], off: string[]): Named[] => [...list, ...off.filter((n) => !list.some((x) => x.name === n)).map((name) => ({ name }))];

/** Everything the thread's Claude Code / Codex can use, searchable; checkboxes switch things off for this thread. */
function SessionTools({ session }: { session: Session }) {
  const { caps, dir, loading, error, refresh } = useCapabilities(session);
  const mcps = useAppStore((s) => s.mcps);
  const signedIn = useAppStore((s) => s.auth.status === 'authenticated');
  const off = useToolsOff((s) => s.byId[session.id]) ?? { skills: [], tools: [], servers: [], mcp: {} };
  const setOff = useToolsOff((s) => s.set);
  const setMcp = useToolsOff((s) => s.setMcp);
  const reset = useToolsOff((s) => s.reset);
  const gatewayTools = useAgentareaTools(session);
  const tilde = useTilde();
  const [q, setQ] = useState('');
  const ql = q.trim().toLowerCase();
  const match = (x: Named) => !ql || x.name.toLowerCase().includes(ql) || (x.description ?? '').toLowerCase().includes(ql);
  const name = session.runner === 'codex' ? 'Codex' : 'Claude Code';
  const picked = mcps.filter((m) => session.mcpIds.includes(m.id));
  const locked = LOCKED[session.runner] ?? [];

  // Servers: the live list (Claude, after a turn) or the app's own + what the CLI has configured.
  const known: Server[] =
    caps?.source === 'live'
      ? caps.mcpServers.map((s) => (s.name === 'agentarea' && !s.tools.length ? { ...s, tools: gatewayTools } : s))
      : [
          ...(signedIn
            ? [{ name: 'agentarea', status: 'app', tools: gatewayTools, note: picked.length ? picked.map((m) => m.name).join(', ') : 'no MCP picked' }]
            : []),
          { name: 'agentarea_data', status: 'app', tools: [], note: 'folders and workspace files' },
          ...(caps?.mcpServers ?? []),
        ];
  const allServers: Server[] = [
    ...known.map((s) => ({ ...s, tools: withOff(s.tools, off.mcp[s.name] ?? []) })),
    ...[...new Set([...off.servers, ...Object.keys(off.mcp)])]
      .filter((n) => !known.some((s) => s.name === n))
      .map((n) => ({ name: n, status: 'off', tools: (off.mcp[n] ?? []).map((t) => ({ name: t })), note: 'not in the last start' })),
  ];
  const servers = allServers.filter((s) => !ql || s.name.toLowerCase().includes(ql) || s.tools.some((t) => t.name.toLowerCase().includes(ql)));
  const builtins = withOff((caps?.builtins ?? []).map((n) => ({ name: n })), off.tools).filter(match);
  const skills = withOff(caps?.skills ?? [], off.skills).filter(match);
  const agents = (caps?.agents ?? []).filter(match);
  const nOff = offCount(off);

  const onIn = (list: Named[], offList: string[]) => list.filter((x) => !offList.includes(x.name)).length;
  const toggleAll = (kind: 'skills' | 'tools', list: Named[]) => (on: boolean) =>
    setOff(session.id, kind, list.map((x) => x.name).filter((n) => !locked.includes(n)), !on);
  const serversOn = servers.filter((s) => !off.servers.includes(s.name)).length;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
      <div className="border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-2 text-[12px]">
          <span className="font-medium">{name}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={dir ?? ''}>
            {dir ? `in ${tilde(dir)}` : ''}
          </span>
          <button onClick={refresh} disabled={loading} className="shrink-0 text-[11.5px] text-muted-foreground hover:text-foreground disabled:opacity-50">
            {loading ? 'Checking…' : 'Refresh'}
          </button>
        </div>
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          {caps?.source === 'live'
            ? `As of this thread's last start${caps.model ? ` · ${caps.model}` : ''}`
            : 'Asked the CLI with this thread’s settings · full list after the first message'}
        </div>
        {nOff > 0 ? (
          <div className="mt-2 flex items-center gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-[11.5px]">
            <span className="min-w-0 flex-1">
              <span className="font-medium">{nOff} off</span> <span className="text-muted-foreground">for this thread · from the next message</span>
            </span>
            <button onClick={() => reset(session.id)} className="shrink-0 font-medium text-muted-foreground hover:text-foreground">
              Turn all on
            </button>
          </div>
        ) : (
          <div className="mt-1 text-[11px] text-muted-foreground">Untick to run this thread without a skill, tool or server.</div>
        )}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Filter tools, skills, servers…"
          className="mt-2 h-7 w-full rounded-md border border-border bg-background px-2 text-[12px] outline-none focus:border-foreground/30"
        />
      </div>
      {error && <div className="px-4 py-2 text-[12px] text-destructive">Couldn't ask {name}: {error}</div>}
      {!caps && !error && <div className="px-4 py-3 text-[12px] text-muted-foreground">Asking {name} what it has…</div>}
      {caps && (
        <>
          <Group
            title="MCP servers"
            on={serversOn}
            total={servers.length}
            onAll={(on) => setOff(session.id, 'servers', servers.map((s) => s.name), !on)}
            open
          >
            {servers.map((s) => (
              <ServerRow
                key={s.name}
                server={s}
                q={ql}
                off={off.servers.includes(s.name)}
                offTools={off.mcp[s.name] ?? []}
                onServer={(on) => setOff(session.id, 'servers', [s.name], !on)}
                onTools={(names, on) => setMcp(session.id, s.name, names, !on)}
              />
            ))}
            {!servers.length && <Empty>{ql ? 'Nothing matches.' : 'No MCP servers.'}</Empty>}
          </Group>
          <Group title="Skills" on={onIn(skills, off.skills)} total={skills.length} onAll={toggleAll('skills', skills)} open={!!ql}>
            {skills.length ? (
              skills.map((x) => (
                <ToggleRow key={x.name} item={x} icon={Sparkles} on={!off.skills.includes(x.name)} onChange={(on) => setOff(session.id, 'skills', [x.name], !on)} />
              ))
            ) : (
              <Empty>{ql ? 'Nothing matches.' : 'No skills.'}</Empty>
            )}
          </Group>
          <Group title="Built-in tools" on={onIn(builtins, off.tools)} total={builtins.length} onAll={toggleAll('tools', builtins)} open={!!ql}>
            {builtins.length ? (
              builtins.map((x) => (
                <ToggleRow
                  key={x.name}
                  item={x}
                  icon={Wrench}
                  on={!off.tools.includes(x.name)}
                  locked={locked.includes(x.name)}
                  onChange={(on) => setOff(session.id, 'tools', [x.name], !on)}
                />
              ))
            ) : (
              <Empty>{ql ? 'Nothing matches.' : 'None.'}</Empty>
            )}
          </Group>
          {caps.agents.length > 0 && (
            <Group title="Subagents" total={agents.length} open={!!ql}>
              <NamedRows items={agents} icon={Bot} />
            </Group>
          )}
        </>
      )}
    </div>
  );
}

const CONTEXT_PLUGIN = 'llm-wiki';
const TAB_KEY = 'aa.contextPanel.tab';
const MOVED_KEY = 'aa.contextPanel.treeMoved';

function TabButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'h-7 rounded-md px-2.5 text-[12.5px] font-medium transition-colors',
        on ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

/** Toggle for the panel: top-right of a thread. */
export function ContextToggle({
  session,
  className,
  open: openProp,
  onToggle,
}: {
  session: Session;
  className?: string;
  /** a pane keeps its own open state; the main view uses the shared one */
  open?: boolean;
  onToggle?: () => void;
}) {
  const shared = useContextPanel((s) => s.open);
  const sharedToggle = useContextPanel((s) => s.toggle);
  const open = openProp ?? shared;
  const toggle = onToggle ?? sharedToggle;
  const files = useMemo(() => threadFiles(session.messages), [session.messages]);
  const n = files.changed.length + session.attachments.length;
  return (
    <button
      onClick={toggle}
      aria-pressed={open}
      title={open ? 'Hide context' : 'Context: tools, folder, data and files of this thread'}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
        open && 'bg-accent text-foreground',
        className,
      )}
    >
      <PanelRight className="size-3.5" />
      <span>Context</span>
      {n > 0 && <span className="rounded-full bg-foreground/10 px-1.5 text-[10.5px] font-medium tabular-nums">{n}</span>}
    </button>
  );
}

export function ContextPanel({ session, className, onClose }: { session: Session; className?: string; onClose?: () => void }) {
  const sharedClose = useContextPanel((s) => s.close);
  const close = onClose ?? sharedClose;
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  const signedIn = useAppStore((s) => s.auth.status === 'authenticated');
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.name ?? null);
  const plugins = usePlugins((s) => s.plugins);
  const cloud = session.runner === 'cloud';
  const sources = useDataSources(session);
  const tilde = useTilde();
  const files = useMemo(() => threadFiles(session.messages), [session.messages]);
  // The Context plugin's file tree (its sidebar page) is the panel's Files tab.
  const tree = plugins.find((p) => p.id === CONTEXT_PLUGIN && p.enabled && p.sidebar);
  type Tab = 'files' | 'agent' | 'tools';
  const [tab, setTab] = useState<Tab>(() => {
    try {
      const t = localStorage.getItem(TAB_KEY);
      return t === 'files' || t === 'tools' ? t : 'agent';
    } catch {
      return 'agent';
    }
  });
  const pick = (t: Tab) => {
    setTab(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* private storage */
    }
  };
  const showFiles = tab === 'files' && !!tree;
  const showTools = tab === 'tools' && !cloud;
  const offN = offCount(useToolsOff((s) => s.byId[session.id]));
  // The tree moved here from the left sidebar: take it out of there once (the Apps screen brings it back).
  useEffect(() => {
    if (!tree) return;
    try {
      if (localStorage.getItem(MOVED_KEY)) return;
      localStorage.setItem(MOVED_KEY, '1');
    } catch {
      return;
    }
    useSidebarLayout.getState().setHidden(pluginSection(tree.id), true);
  }, [tree]);
  const hints = plugins.filter((p) => p.enabled && p.permissions.includes('cloud') && p.cloudRoot !== null);
  const reveal = (path: string) =>
    void import('@tauri-apps/plugin-opener').then((o) => o.revealItemInDir(path)).catch(() => {});

  return (
    <aside className={cn('flex w-[300px] shrink-0 flex-col border-l border-border bg-background', className)}>
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-2">
        {tree && (
          <TabButton on={showFiles} onClick={() => pick('files')}>
            Files
          </TabButton>
        )}
        <TabButton on={!showFiles && !showTools} onClick={() => pick('agent')}>
          Agent
        </TabButton>
        {!cloud && (
          <TabButton on={showTools} onClick={() => pick('tools')}>
            Tools
            {offN > 0 && <span className="ml-1 rounded-full bg-amber-500/15 px-1.5 text-[10.5px] text-amber-700 tabular-nums dark:text-amber-400">{offN} off</span>}
          </TabButton>
        )}
        <span className="ml-1 truncate text-[11.5px] text-muted-foreground">
          {session.machine
            ? `This Mac · ${MACHINE_CLI[session.machine.cli]}`
            : cloud
              ? `Cloud · ${session.agent?.name ?? 'agent'}`
              : RUNNER_LABEL[session.runner]}
        </span>
        <span className="flex-1" />
        <button onClick={close} aria-label="Close context" className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
          <X className="size-3.5" />
        </button>
      </div>
      {showFiles && tree && <PluginFrame plugin={tree} page={tree.sidebar ?? undefined} className="min-h-0 w-full flex-1 border-0 bg-background" />}
      {showTools && <SessionTools session={session} />}
      <div className={cn('min-h-0 flex-1 overflow-y-auto scrollbar-sleek', (showFiles || showTools) && 'hidden')}>
        {session.machine ? (
          <Section title="Runs through AgentArea">
            <MachineSection />
          </Section>
        ) : (
          <ToolsSection session={session} />
        )}

        {!isRemote(session) && (
          <Section title="Folder">
            <div className="flex items-center gap-2 px-2 py-1">
              <FolderChip session={session} />
              {session.cwd && (
                <button
                  onClick={() => reveal(session.cwd!)}
                  className="flex items-center gap-1 text-[11.5px] text-muted-foreground hover:text-foreground"
                  title="Reveal in Finder"
                >
                  <FolderOpen className="size-3.5" /> Reveal
                </button>
              )}
            </div>
            {session.cwd && <div className="truncate px-2 text-[11px] text-muted-foreground">{tilde(session.cwd)}</div>}
          </Section>
        )}

        {!cloud && (
          <Section title="Data the agent reads" count={sources.length + (signedIn ? 1 : 0)}>
            {sources.map((s) => (
              <Row key={s.location + s.name} icon={s.name === 'Thread folder' ? Folder : Laptop} title={s.name} detail={tilde(s.location)} onClick={() => reveal(s.location)} />
            ))}
            {signedIn ? (
              <Row
                icon={Cloud}
                title={`${workspace ?? 'Workspace'} files`}
                detail={hints.length ? hints.map((p) => `${p.title}: ${p.cloudRoot || '/'}`).join(' · ') : 'The workspace library, via agentarea_data'}
              />
            ) : (
              <Empty>Sign in to include cloud files.</Empty>
            )}
          </Section>
        )}

        <Section title="Attached" count={session.attachments.length}>
          {session.attachments.length ? (
            session.attachments.map((p) => (
              <div key={p} className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-accent">
                {p.startsWith('agentarea://files/') ? <Cloud className="size-3.5 shrink-0 text-muted-foreground" /> : <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />}
                <span className="min-w-0 flex-1 truncate" title={p}>
                  {basename(p)}
                </span>
                <button
                  onClick={() => removeAttachment(session.id, p)}
                  aria-label={`Remove ${basename(p)}`}
                  className="rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))
          ) : (
            <Empty>{cloud ? `${session.machine ? 'Threads run through AgentArea' : 'Cloud threads'} take no attachments.` : 'Drop files on the thread to attach them to the next message.'}</Empty>
          )}
        </Section>

        <Section title="Files in this thread" count={files.changed.length + files.read.length}>
          {files.changed.length + files.read.length === 0 && <Empty>The agent hasn't read or changed files yet.</Empty>}
          {files.changed.map((p) => (
            <div key={p} className="flex items-center gap-2 px-2 py-1 text-[12.5px]">
              <Pencil className="size-3.5 shrink-0 text-chart-2" aria-label="Changed" />
              <FileChip file={{ path: p }} label={basename(p)} className="min-w-0 truncate" />
            </div>
          ))}
          {files.read.map((p) => (
            <div key={p} className="flex items-center gap-2 px-2 py-1 text-[12.5px]">
              <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-label="Read" />
              <FileChip file={{ path: p }} label={basename(p)} className="min-w-0 truncate" />
            </div>
          ))}
        </Section>
        <div className="px-5 py-3 text-[11px] text-muted-foreground-subtle">
          <Library className="mr-1 inline size-3 align-[-2px]" />
          The agent sees tools, folder and data on every turn.
        </div>
      </div>
    </aside>
  );
}
