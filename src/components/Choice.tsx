/** The quiet controls around the composer: a button that says what is chosen, and the menu to choose it from. */
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { Popover } from 'radix-ui';
import { cn } from '@/lib/utils';

const LOOK = 'flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-caption whitespace-nowrap text-muted-foreground';

/** One of them. Without `menu` it only opens something, with it an arrow says that there is a choice. */
export function Quiet({ menu = true, className, children, ...props }: ComponentProps<'button'> & { menu?: boolean }) {
  return (
    <button
      type="button"
      className={cn(
        LOOK,
        'group/quiet outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-foreground',
        menu && 'pr-1.5',
        className,
      )}
      {...props}
    >
      {children}
      {menu && (
        <ChevronDown
          aria-hidden
          className="-ml-0.5 size-3 shrink-0 opacity-40 @max-[19rem]:hidden transition-opacity group-hover/quiet:opacity-70 group-focus-visible/quiet:opacity-70 group-data-[state=open]/quiet:opacity-70"
        />
      )}
    </button>
  );
}

/** The same place where nothing can be chosen any more. */
export function Fixed({ className, ...props }: ComponentProps<'span'>) {
  return <span className={cn(LOOK, className)} {...props} />;
}

/** One thing to choose: what it is now, and the menu to change it from. */
export function Choice({
  label,
  title,
  mark,
  value,
  detail,
  className,
  menuClassName = 'w-[min(24rem,calc(100vw-1rem))]',
  onOpen,
  children,
}: {
  label: string;
  title?: string;
  mark: ReactNode;
  value: ReactNode;
  /** after the name, which gives way first */
  detail?: ReactNode;
  className?: string;
  menuClassName?: string;
  onOpen?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) onOpen?.();
      }}
    >
      <Popover.Trigger asChild>
        <Quiet ref={button} aria-label={label} title={title} className={className}>
          {mark}
          <span className="min-w-0 truncate">{value}</span>
          {detail}
        </Quiet>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          // Into the text, not back to the button: Enter would open it again.
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const at = document.activeElement;
            if (!at || at === document.body || at.closest('[role=dialog]')) button.current?.closest('[data-composer]')?.querySelector('textarea')?.focus();
          }}
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={cn(
            'z-50 flex max-h-(--radix-popover-content-available-height) flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md',
            menuClassName,
          )}
        >
          {children(() => setOpen(false))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

interface PickItem {
  key: string;
  name: string;
  detail?: string;
  mark: ReactNode;
  off?: boolean;
}

/** A short list to choose from by typing, the arrows and Enter; `last` is always offered. */
export function PickList({ label, items, current, last, onPick }: { label: string; items: PickItem[]; current: string; last?: { name: string; mark: ReactNode; run: () => void }; onPick: (key: string) => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string | null>(current);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = items.filter((i) => words.every((w) => `${i.name} ${i.detail ?? ''}`.toLowerCase().includes(w)));
  const rows: (PickItem & { run: () => void })[] = [
    ...found.map((i) => ({ ...i, run: () => onPick(i.key) })),
    ...(last ? [{ key: '\n', name: last.name, mark: last.mark, run: last.run }] : []),
  ];
  const usable = rows.filter((r) => !r.off);
  const at = usable.find((r) => r.key === active) ?? usable[0];
  useEffect(() => {
    list.current?.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' });
  }, [at?.key]);
  return (
    <div role="dialog" aria-label={label}>
      <div className="flex h-10 items-center gap-2 border-b border-border px-3">
        <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(null);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
            if (step) {
              e.preventDefault();
              const next = usable[usable.indexOf(at!) + step];
              if (next) setActive(next.key);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              at?.run();
            }
          }}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={at && `${listId}-${rows.indexOf(at)}`}
          aria-label={label}
          placeholder={label}
          className="h-full min-w-0 flex-1 bg-transparent text-compact outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div ref={list} id={listId} role="listbox" aria-label={label} className="max-h-64 overflow-y-auto p-1 scrollbar-sleek">
        {rows.map((r, i) => (
          <button
            key={r.key}
            id={`${listId}-${i}`}
            type="button"
            role="option"
            tabIndex={-1}
            disabled={r.off}
            aria-selected={r.key === current}
            data-active={r === at}
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={() => !r.off && r !== at && setActive(r.key)}
            onClick={r.run}
            className={cn('flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-compact disabled:opacity-50', r === at && 'bg-accent')}
          >
            <span className="flex shrink-0 text-muted-foreground">{r.mark}</span>
            <span className="max-w-[60%] shrink-0 truncate">{r.name}</span>
            {r.detail && (
              <span className="min-w-0 truncate text-caption text-muted-foreground" title={r.detail}>
                {r.detail}
              </span>
            )}
            {r.key === current && <Check aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
          </button>
        ))}
      </div>
    </div>
  );
}
