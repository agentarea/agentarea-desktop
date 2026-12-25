/** The logo or icon of a tool call. Only what the app has itself or our own API host serves: a call's text can't make it ask anyone else. */
import { createContext, useContext, type ReactNode } from 'react';
import {
  Bot,
  CircleCheck,
  CircleHelp,
  Clock,
  FilePlus2,
  FileText,
  Files,
  Globe,
  History,
  ListTodo,
  MousePointerClick,
  Pencil,
  Search,
  Sparkles,
  SquareTerminal,
  ToolCase,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { CloudMark } from '@/assets/icons';
import type { CatalogItem, Session } from '@/data';
import { config } from '@/lib/config';
import { useThreadTools } from '@/lib/threadTools';
import type { BuiltinIcon, ToolName } from '@/lib/toolCalls';
import { cn } from '@/lib/utils';
import { EntityIcon } from './EntityIcon';
import { SourceMark } from './SourceMark';

const Connections = createContext<CatalogItem[] | undefined>(undefined);
export const useConnections = () => useContext(Connections);

/** The connections of the thread's own workspace, for the names and logos of its calls. */
export function ThreadConnections({ session, children }: { session: Session; children: ReactNode }) {
  return <Connections.Provider value={useThreadTools(session).mcps}>{children}</Connections.Provider>;
}

const ICONS: Record<BuiltinIcon, LucideIcon> = {
  terminal: SquareTerminal,
  read: FileText,
  write: FilePlus2,
  edit: Pencil,
  search: Search,
  files: Files,
  web: Globe,
  browser: MousePointerClick,
  agent: Bot,
  skill: Sparkles,
  todo: ListTodo,
  wait: Clock,
  ask: CircleHelp,
  history: History,
  done: CircleCheck,
  tools: ToolCase,
  tool: Wrench,
};

export function ToolMark({ name, className }: { name: ToolName; className?: string }) {
  const { mark, markName } = name;
  const size = cn('size-4 shrink-0', className);
  if (mark.kind === 'glyph')
    return (
      <span aria-hidden className="flex shrink-0">
        <SourceMark type={mark.glyph} className={size} />
      </span>
    );
  if (mark.kind === 'agentarea') return <CloudMark className={cn(size, 'text-foreground/75')} />;
  if (mark.kind === 'builtin') {
    const Icon = ICONS[mark.icon];
    return <Icon aria-hidden className={cn(size, 'p-px text-muted-foreground')} />;
  }
  const icons = mark.kind === 'served' ? [`${config.apiBaseUrl.replace(/\/$/, '')}/static/icons/mcp/${mark.file}`] : undefined;
  return (
    <span aria-hidden className="flex shrink-0">
      <EntityIcon key={icons?.[0]} name={markName} seed={markName} icons={icons} className={cn(size, 'text-[7px]')} />
    </span>
  );
}
