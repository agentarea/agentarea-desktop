/** Who works and where, drawn the same wherever an agent is named. */
import type { ReactNode } from 'react';
import { Laptop } from 'lucide-react';
import { agentLabel, RUNNER_LABEL, RunnerBadge } from '@/assets/icons';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import type { Runner } from '@/data';
import { agentSprite, avatarHueStyle, deterministicHue, SPRITE_CELLS, spriteCell } from '@/lib/avatar';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/** A cloud agent: its robot, the same as in the web app. `size` in px. */
export function AgentAvatar({ id, name, size = 24, className }: { id?: string | null; name?: string | null; size?: number; className?: string }) {
  const seed = id || name || 'agent';
  const side = spriteCell(size) * SPRITE_CELLS;
  const path = agentSprite(seed)
    .flatMap((row, y) => row.map((lit, x) => (lit ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  return (
    <span
      aria-hidden
      data-agent={seed}
      className={cn('avatar-tile avatar-pigment overflow-hidden', className)}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.295), ...avatarHueStyle(deterministicHue(seed)) }}
    >
      {/* Sized here: a menu gives the icons in it a size of its own. */}
      <svg viewBox={`0 0 ${SPRITE_CELLS} ${SPRITE_CELLS}`} style={{ width: side, height: side }} fill="currentColor" shapeRendering="crispEdges">
        <path d={path} />
      </svg>
    </span>
  );
}

/** Who works, where only the mark says so (`alone`: with its name for the tooltip and a screen reader): a cloud agent's robot, or the logo of a CLI on this computer, on a tile where there is room for one. */
export function AgentMark({ runner, agentId, name, size = 24, alone, className }: { runner: Runner; alone?: boolean; agentId?: string | null; name?: string | null; size?: number; className?: string }) {
  if (runner === 'cloud') return <AgentAvatar id={agentId} name={name} size={size} className={className} />;
  const tile = size >= 20;
  return (
    <span
      {...(alone ? { role: 'img', 'aria-label': RUNNER_LABEL[runner], title: RUNNER_LABEL[runner] } : { 'aria-hidden': true })}
      className={cn('flex shrink-0 items-center justify-center', tile && 'border border-border bg-card', className)}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.295) }}
    >
      <RunnerBadge runner={runner} className={tile ? 'size-3.5' : 'size-full'} />
    </span>
  );
}

const Chip = ({ title, className, children }: { title: string; className?: string; children: ReactNode }) => (
  <span title={title} className={cn('pointer-events-auto flex h-5 min-w-0 items-center gap-1 rounded-sm bg-foreground/[0.06] px-1.5 text-meta font-normal text-muted-foreground', className)}>
    {children}
  </span>
);

/** The workspace, when there are several. */
export function WorkspaceChip({ of }: { of: string }) {
  const workspace = useAppStore((s) => (s.workspaces.length > 1 ? s.workspaces.find((w) => w.id === of) : undefined));
  if (!workspace) return null;
  return (
    <Chip title={`Workspace: ${workspace.name}`} className="shrink-[3]">
      <WorkspaceAvatar workspace={workspace} className="size-3.5 rounded-[4px] text-[7px]" />
      <span className="truncate">{workspace.name}</span>
    </Chip>
  );
}

/** Whose a page of the inbox is: the workspace's logo, or its letters on its colour, as in the rail. */
export function WorkspaceMark({ of }: { of: string }) {
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === of));
  return (
    workspace && (
      <span role="img" aria-label={workspace.name} title={workspace.name} className="flex size-6 shrink-0">
        <WorkspaceAvatar workspace={workspace} className="size-6 text-[10px]" />
      </span>
    )
  );
}

/** The same with its name, for a row; nothing while nobody is signed in. */
export function WorkspaceLine({ of }: { of: string }) {
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === of));
  return (
    workspace && (
      <>
        <WorkspaceAvatar workspace={workspace} className="size-4 shrink-0 rounded-[4px] text-[7px]" />
        <span className="min-w-0 truncate">{workspace.name}</span>
      </>
    )
  );
}

/** Who works: a cloud agent with its name, or a CLI, whose logo says it. As wide as the mark of a workspace, so that the names stand under each other. */
export function AgentLine({ runner, agentId, name, label }: { runner: Runner; agentId?: string | null; name?: string | null; /** instead of the name */ label?: string }) {
  return (
    <>
      <AgentMark alone={runner !== 'cloud'} runner={runner} agentId={agentId} name={name} size={14} className="pointer-events-auto mr-0.5" />
      {runner === 'cloud' && <span className="min-w-0 truncate">{label ?? agentLabel(name)}</span>}
    </>
  );
}

/** Said of local ones only: in the cloud is where the others are. */
export function ThisMac({ runner, cwd }: { runner: Runner; cwd?: string | null }) {
  if (runner === 'cloud') return null;
  const where = `Runs on this Mac${cwd ? `, in ${cwd}` : ''}`;
  return (
    <span role="img" aria-label={where} title={where} className="pointer-events-auto shrink-0">
      <Laptop aria-hidden className="size-3.5" />
    </span>
  );
}
