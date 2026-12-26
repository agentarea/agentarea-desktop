import { useEffect, useRef, useState } from 'react';
import type { CloudInboxItem } from '@/lib/api';
import { placeOf } from '@/lib/api';
import { addToLimit, askCurrency, readCost, useCosts, type CostedTask } from '@/lib/cost';
import { inTime } from '@/lib/inTime';
import { useKept } from '@/lib/kept';
import { price } from '@/lib/money';
import { useSpendLimit } from '@/lib/spendLimit';
import { aimedAt } from '@/lib/steady';
import { useAppStore } from '@/store';
import { Button } from './ui/button';
import { StatusIndicator } from './ui/status-indicator';

export const isBudgetStop = (i: Pick<CloudInboxItem, 'status' | 'failureReason'>) => i.status === 'waiting_for_continuation' && i.failureReason === 'budget_exceeded';

const taskOf = (item: CloudInboxItem, open: string | null): CostedTask => ({ of: item.workspaceId ?? open ?? '', agentId: item.agentId, taskId: item.taskId });

/** What a stopped task has cost, and the limit it stopped at. `again`: the limit too, which may have been raised elsewhere. */
export function useStopCost(item: CloudInboxItem | null, again = false) {
  const open = useAppStore((s) => s.workspaceId);
  const known = useCosts((s) => (item ? s.tasks[item.taskId] : undefined));
  const [of, agentId, taskId] = item ? [item.workspaceId ?? open, item.agentId, item.taskId] : [null, '', ''];
  useEffect(() => {
    if (of && taskId) void readCost({ of, agentId, taskId }, again);
  }, [of, agentId, taskId, again]);
  return known;
}

/** Two decimals, never more than there are. */
const cents = (n: number) => Math.floor(n * 100 + 1e-6) / 100;

/** A task that spent what it may: what it cost, and more money for it. Only a click gives it, no key. */
export function BudgetStop({ item, onDone }: { item: CloudInboxItem; onDone?: () => void }) {
  const open = useAppStore((s) => s.workspaceId);
  const loadInbox = useAppStore((s) => s.loadInbox);
  const known = useStopCost(item, true);
  const { known: asked, failed, ceiling, currency: billing } = useSpendLimit(item.workspaceId ?? open, item.agentId);
  const [typed, setTyped] = useKept<string | null>(`limit:${item.taskId}:money`, null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const since = useRef(Date.now());
  const cost = known?.cost ?? null;
  const currency = cost?.currency ?? billing;
  const noCurrency = useCosts((s) => s.currency === null) && !currency;
  const limit = known?.limit ?? null;
  const room = ceiling !== null && limit !== null ? cents(ceiling - limit) : null;
  const usual = limit === null ? null : room === null ? limit : Math.min(limit, room);
  const text = typed ?? (usual ? String(usual) : '');
  const add = /^\d+([.,]\d{1,2})?$/.test(text.trim()) ? Number(text.trim().replace(',', '.')) : 0;
  const full = room !== null && room <= 0;
  const over = room !== null && add > room;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await addToLimit(placeOf(item), taskOf(item, open), add);
      setTyped(null);
      onDone?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Its answer may have been lost after the limit was raised.
      void readCost(taskOf(item, open), true);
    }
    // Not again before it is known whether the task still waits.
    await inTime(Promise.resolve(loadInbox())).catch(() => {});
    since.current = Date.now();
    setBusy(false);
  };
  return (
    <section data-dock data-budget-stop aria-label="Asked of you" className="mb-2 flex flex-col gap-2.5 rounded-md border border-border bg-card p-3">
      <div className="flex items-start gap-1.5">
        <StatusIndicator kind="attention" label="Needs action" className="mt-0.5" />
        <p className="text-control">{limit !== null && currency ? `Stopped at its ${price(limit, currency)} limit` : 'Stopped at its spending limit'}</p>
      </div>
      {cost && cost.total > 0 && <p className="text-compact">It has cost {price(cost.total, cost.currency)} so far.</p>}
      {full && currency ? (
        <p className="text-compact text-muted-foreground">The policy allows {price(ceiling!, currency)} for one task, so it can’t go on. A workspace admin can change that in AgentArea.</p>
      ) : noCurrency ? (
        <div className="flex flex-wrap items-center gap-2 text-compact text-muted-foreground">
          Couldn’t load what it may spend.
          <Button size="sm" variant="outline" onClick={askCurrency}>
            Try again
          </Button>
        </div>
      ) : (
        currency &&
        // A policy that couldn't be read doesn't stand in the way: the server refuses more than it allows.
        (asked || failed) && (
          <div className="flex flex-wrap items-center gap-2 text-compact">
            <Button
              size="sm"
              disabled={!add || over || busy}
              // Money: not for a key held down, nor for a click meant for what was here before.
              onKeyDown={(e) => e.repeat && e.preventDefault()}
              onClick={(e) => aimedAt(e) && Date.now() - since.current > 400 && void go()}
            >
              {add ? `Add ${price(add, currency)} and go on` : 'Add and go on'}
            </Button>
            <label className="flex items-center gap-1.5 text-caption text-muted-foreground">
              Amount
              <input
                value={text}
                onChange={(e) => setTyped(e.target.value)}
                inputMode="decimal"
                aria-invalid={over || undefined}
                className="h-7 w-16 rounded-md border border-input bg-transparent px-2 text-right text-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {currency}
            </label>
            {over && <span className="text-caption text-status-danger">The policy leaves room for {price(room!, currency)} more.</span>}
          </div>
        )
      )}
      {error && (
        <p role="alert" className="text-caption text-status-danger">
          {error}
        </p>
      )}
    </section>
  );
}
