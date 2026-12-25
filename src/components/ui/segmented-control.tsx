import { cn } from '@/lib/utils'

/** A quiet filter with a count on each choice, like CountSegmentedControl of the web app. */
export function SegmentedControl<T extends string>({
  label,
  items,
  value,
  onChange,
}: {
  label: string
  items: { value: T; label: React.ReactNode; count?: number }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex min-w-0 items-center gap-0.5 overflow-x-auto p-[3px] [scrollbar-width:none]">
      {items.map((x) => (
        <button
          key={x.value}
          type="button"
          aria-pressed={x.value === value}
          onClick={() => onChange(x.value)}
          className={cn(
            'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-compact outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
            x.value === value ? 'bg-muted text-foreground dark:bg-foreground/10' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {x.label}
          {x.count !== undefined && <span className="text-meta font-normal text-muted-foreground tabular-nums">{x.count}</span>}
        </button>
      ))}
    </div>
  )
}
