/** Who works on a thread: its agent and, for a CLI here, the model and how much it thinks, in one button and one menu. */
import { RUNNER_LABEL } from '@/assets/icons';
import { AgentMark } from '@/components/AgentMark';
import { AgentPicker, type AgentChoice } from '@/components/AgentPicker';
import { Choice, Fixed } from '@/components/Choice';
import type { CatalogItem, Session } from '@/data';
import type { Workspace } from '@/lib/api';
import { freshenModels, hasLevel, modelOf, useModels } from '@/lib/models';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

export function AgentMenu({
  session,
  name,
  where,
  current,
  started,
  off,
  workspaces,
  agents,
  onReload,
  onOpen,
  onPick,
}: {
  session: Session;
  name: string;
  /** This Mac or the agent's workspace; null: nobody is chosen */
  where: string | null;
  current: AgentChoice | null;
  /** the agent stays, only its model can change */
  started?: boolean;
  /** why it can't be used now */
  off?: string | null;
  workspaces: Workspace[];
  agents: Record<string, CatalogItem[] | null>;
  onReload: () => void;
  onOpen?: () => void;
  onPick: (c: AgentChoice) => void;
}) {
  const setEffort = useAppStore((s) => s.setEffort);
  const runner = current && 'runner' in current ? current.runner : null;
  const model = useModels((s) => (runner && session.runner === runner ? modelOf(s[runner], session) : null));
  const effort = runner ? session.effort : null;
  const lacks = !!runner && !!effort && !hasLevel(runner, session.model, effort);
  const mark = current && <AgentMark runner={runner ?? 'cloud'} agentId={'of' in current ? current.agentId : null} name={name} size={14} />;
  const label = where ? `Agent: ${[name, where, model, effort && (lacks ? `${effort} not available` : effort), off && 'unavailable'].filter(Boolean).join(', ')}` : 'Choose an agent';
  const title = [runner ? RUNNER_LABEL[runner] : name, model, effort && (lacks ? `thinking: default, as it has no “${effort}”` : `thinking: ${effort}`), off].filter(Boolean).join(' · ');
  if (started && !runner)
    return (
      <Fixed title={title}>
        {mark}
        <span className="truncate">{name}</span>
      </Fixed>
    );
  return (
    <Choice
      label={label}
      title={title}
      mark={mark}
      value={model ?? name}
      detail={off ? <span className="-ml-0.5 shrink-0 text-status-danger">· unavailable</span> : effort && <span className={cn('-ml-0.5 shrink-0', lacks && 'line-through')}>· {effort}</span>}
      menuClassName={started ? 'w-[min(23rem,calc(100vw-1rem))]' : 'w-[min(28rem,calc(100vw-1rem))]'}
      onOpen={() => {
        void freshenModels();
        onOpen?.();
      }}
    >
      {(close) => (
        <AgentPicker
          workspaces={workspaces}
          agents={agents}
          onReload={onReload}
          current={current}
          effort={session.effort}
          only={started && runner ? runner : undefined}
          onPick={(c) => {
            onPick(c);
            close();
          }}
          onEffort={(e) => setEffort(session.id, e)}
        />
      )}
    </Choice>
  );
}
