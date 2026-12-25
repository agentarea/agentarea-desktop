import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { readOn, useReading } from '@/lib/reading';
import { cn } from '@/lib/utils';

/** How high it gets on request; the rest scrolls. */
const OPEN = 0.45;

/**
 * What an agent asks to run, all of it, in a box of limited height that says
 * how much is still to be read. `text`: what it shows, so that a change counts
 * as unread. The buttons follow useWasRead(id), the keys `data-command`.
 */
export function ReadBox({ id, text, cut, dense, className = 'max-h-40', children }: { id: string; text: string; /** not all of it is there */ cut?: boolean; dense?: boolean; /** its height at first, and its look */ className?: string; children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(false);
  const { left, look } = useReading(ref, id, text);
  useLayoutEffect(() => setOpen(false), [id, text]);
  const goOn = () => {
    readOn(ref.current!);
    look();
  };
  useLayoutEffect(() => {
    if (open) goOn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const fits = (ref.current?.scrollHeight ?? 0) <= innerHeight * OPEN;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <pre
        ref={ref}
        data-command
        data-cut={cut || undefined}
        tabIndex={0}
        aria-label="What it wants to do"
        className={cn('overflow-x-hidden overflow-y-auto rounded-md bg-background px-2.5 py-1.5 font-mono break-all whitespace-pre-wrap text-foreground/85 scrollbar-sleek outline-none focus-visible:ring-2 focus-visible:ring-ring', dense ? 'text-meta' : 'text-caption', className)}
        style={open ? { maxHeight: `${OPEN * 100}vh` } : undefined}
      >
        {children || text}
      </pre>
      {!!left && (
        <p data-unread className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
          <span className="text-foreground tabular-nums">
            {left.toLocaleString('en-US')} more {left === 1 ? 'line' : 'lines'}
          </span>
          <button type="button" className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => (open ? goOn() : setOpen(true))}>
            {open ? 'Read on' : fits ? 'Show all' : 'Show more'}
          </button>
          <span>You can allow it once you’ve seen its end.</span>
        </p>
      )}
    </div>
  );
}
