import { useState, type ReactNode } from 'react';
import { Popover } from 'radix-ui';
import type { Session } from '@/data';
import { useTaskCost, type TaskCost } from '@/lib/cost';
import { price, PRICE_UNKNOWN, shortCount } from '@/lib/money';
import { useThreadTools } from '@/lib/threadTools';
import { toolName } from '@/lib/toolCalls';
import { agentLabel } from '@/assets/icons';
import { cn } from '@/lib/utils';
import { ToolMark } from './ToolMark';

/** Rows of one kind shown at once. */
const ROWS = 6;

/** What the thread's cloud task has cost, "$0.42 of $5"; opens to what it went on and who pays. */
export function CostChip({ session, className }: { session: Session; className?: string }) {
  const known = useTaskCost(session);
  const unknown = session.messages.filter((m) => m.unpriced).length;
  const cost = known?.cost;
  if (!cost || (cost.total <= 0 && !unknown)) return null;
  const spent = cost.total > 0 ? price(cost.total, cost.currency) : PRICE_UNKNOWN;
  const limit = known.limit !== null && cost.total > 0 ? ` of ${price(known.limit, cost.currency)}` : '';
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={`Cost: ${spent}${limit}`}
          title="What this task cost"
          // In a pane's header a press starts moving the pane.
          onPointerDown={(e) => e.stopPropagation()}
          className={cn('h-5 shrink-0 rounded-sm px-1 text-caption whitespace-nowrap text-muted-foreground tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent', className)}
        >
          {spent}
          {limit}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={8} className="z-50 max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-md scrollbar-sleek">
          <Breakdown session={session} cost={cost} limit={known.limit} unknown={unknown} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

interface Line {
  key: string;
  mark?: ReactNode;
  name: string;
  title?: string;
  note?: string;
  amount: string;
}

function Lines({ title, lines }: { title: string; lines: Line[] }) {
  const [all, setAll] = useState(false);
  if (!lines.length) return null;
  const shown = all ? lines : lines.slice(0, ROWS);
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-meta text-muted-foreground">{title}</h3>
      {shown.map((l) => (
        <div key={l.key} className="flex min-w-0 items-baseline gap-1.5 text-caption" title={l.title}>
          {l.mark && <span className="self-center">{l.mark}</span>}
          <span className="min-w-0 truncate">{l.name}</span>
          {l.note && <span className="shrink-0 text-muted-foreground tabular-nums">{l.note}</span>}
          <span className="ml-auto shrink-0 pl-2 tabular-nums">{l.amount}</span>
        </div>
      ))}
      {lines.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="w-fit text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground">
          Show {lines.length - shown.length} more
        </button>
      )}
    </section>
  );
}

const calls = (n: number) => `${n} ${n === 1 ? 'call' : 'calls'}`;
/** Below this a difference of two sums is only how computers count. */
const NOTHING = 1e-6;

function Breakdown({ session, cost, limit, unknown }: { session: Session; cost: TaskCost; limit: number | null; unknown: number }) {
  const connections = useThreadTools(session).mcps;
  const say = (n: number) => price(n, cost.currency);
  const perCall = cost.total - cost.charged - cost.ownKeys;
  const paid = [
    { key: 'balance', name: 'AgentArea balance', n: cost.charged },
    { key: 'own', name: 'Your own keys', n: cost.ownKeys },
    { key: 'call', name: 'Paid per call', n: perCall },
  ].filter((p) => p.n > NOTHING);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between text-compact">
          <h2 className="font-medium">Cost</h2>
          <span className="tabular-nums">
            {cost.total > 0 ? say(cost.total) : PRICE_UNKNOWN}
            {limit !== null && cost.total > 0 && <span className="text-muted-foreground"> of {say(limit)}</span>}
          </span>
        </div>
        {limit !== null && limit > 0 && (
          <div aria-hidden className="h-1 overflow-hidden rounded-full bg-foreground/[0.08]">
            <div className={cn('h-full rounded-full', cost.total >= limit ? 'bg-status-danger' : 'bg-foreground/50')} style={{ width: `${Math.min(100, (100 * cost.total) / limit)}%` }} />
          </div>
        )}
      </div>
      <Lines
        title="Models"
        lines={cost.models
          .filter((m) => m.amount > 0)
          .map((m, i) => ({ key: `${i}`, name: m.name.slice(m.name.lastIndexOf('/') + 1), title: m.name, note: [calls(m.calls), m.tokens > 0 && `${shortCount(m.tokens)} tokens`].filter(Boolean).join(' · '), amount: say(m.amount) }))}
      />
      <Lines
        title="Tools"
        lines={cost.tools
          .filter((t) => t.amount > 0)
          .map((t, i) => {
            const name = toolName(t.name, { server: t.server, serverId: t.connectionId, connections });
            return { key: `${i}`, mark: <ToolMark name={name} className="size-3.5" />, name: [name.service, name.action].filter(Boolean).join(' · '), title: t.name, note: calls(t.calls), amount: say(t.amount) };
          })}
      />
      <Lines title="Other agents" lines={cost.agents.filter((a) => a.total > 0).map((a) => ({ key: a.taskId, name: a.name ? agentLabel(a.name) : 'An agent', amount: say(a.total) }))} />
      {unknown > 0 && cost.total > 0 && <p className="text-caption text-muted-foreground">The price of {calls(unknown)} isn’t known and not in the sum.</p>}
      {paid.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <Lines title="Paid from" lines={paid.map((p) => ({ key: p.key, name: p.name, amount: say(p.n) }))} />
        </div>
      )}
    </div>
  );
}
