import { useState } from 'react';
import { CircleDollarSign } from 'lucide-react';
import { price } from '@/lib/money';
import { useSpendLimit } from '@/lib/spendLimit';
import { Choice } from './Choice';
import { Button } from './ui/button';

/** What the next task of this cloud agent may cost: the policy's limit, or less. */
export function LimitChoice({ of, agentId }: { /** the workspace's id */ of: string | null; agentId: string | null }) {
  const { known, ceiling, own, currency, setOwn } = useSpendLimit(of, agentId);
  if (!known || !currency) return null;
  const now = own ?? ceiling;
  return (
    <Choice
      key={`${of}/${agentId}`}
      label={now === null ? 'Limit: none' : `Limit: ${price(now, currency)} for a task`}
      title={now === null ? 'What a task may cost at most' : `A task stops at ${price(now, currency)} and asks you${own === null ? '. Set by the policy' : ''}`}
      mark={<CircleDollarSign className="size-3.5 shrink-0" />}
      value={<span className="tabular-nums @max-[19rem]:hidden">{now === null ? 'Limit' : `${price(now, currency)} limit`}</span>}
      className="shrink-0"
      menuClassName="w-64"
    >
      {(close) => <LimitForm ceiling={ceiling} own={own} currency={currency} onSet={(n) => (setOwn(n), close())} />}
    </Choice>
  );
}

function LimitForm({ ceiling, own, currency, onSet }: { ceiling: number | null; own: number | null; currency: string; onSet: (n: number | null) => void }) {
  const [text, setText] = useState(own === null ? '' : String(own));
  const n = Number(text.trim().replace(',', '.'));
  // Money has two decimals: what is typed is what is meant.
  const fine = /^\d+([.,]\d{1,2})?$/.test(text.trim()) && n > 0;
  const over = fine && ceiling !== null && n > ceiling;
  return (
    <form
      className="flex flex-col gap-2 p-3 text-compact"
      onSubmit={(e) => {
        e.preventDefault();
        if (fine && !over) onSet(n === ceiling ? null : n);
      }}
    >
      <label className="flex items-center justify-between gap-2">
        Stop a task at
        <span className="flex items-center gap-1.5">
          <input
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            inputMode="decimal"
            placeholder={ceiling === null ? '' : String(ceiling)}
            aria-label={`Limit in ${currency}`}
            aria-invalid={over || undefined}
            className="h-7 w-20 rounded-md border border-input bg-transparent px-2 text-right tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <span className="text-caption text-muted-foreground">{currency}</span>
        </span>
      </label>
      <p className={over ? 'text-caption text-status-danger' : 'text-caption text-muted-foreground'}>
        {ceiling === null ? 'For the tasks you start with this agent.' : over ? `The policy allows ${price(ceiling, currency)} at most.` : `The policy allows ${price(ceiling, currency)}. You can set less.`}
      </p>
      <div className="flex justify-end gap-1.5">
        {own !== null && (
          <Button type="button" size="xs" variant="ghost" onClick={() => onSet(null)}>
            {ceiling === null ? 'No limit' : `Back to ${price(ceiling, currency)}`}
          </Button>
        )}
        <Button type="submit" size="xs" disabled={!fine || over}>
          Set limit
        </Button>
      </div>
    </form>
  );
}
