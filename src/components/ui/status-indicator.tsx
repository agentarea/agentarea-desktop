import {
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CirclePause,
  CircleSlash,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react'

import { cn } from '@/lib/utils'

/** The closed set of AgentArea's web app (src/lib/status.ts there): a kind fixes the glyph and its colour. */
const KINDS = {
  draft: [CircleDashed, 'text-muted-foreground'],
  queued: [Circle, 'text-muted-foreground'],
  scheduled: [Clock, 'text-muted-foreground'],
  running: [LoaderCircle, 'text-status-info'],
  /** Waiting on a person, whatever for. The label is always "Needs action"; the view says what is needed. */
  attention: [CircleAlert, 'text-status-attention'],
  paused: [CirclePause, 'text-muted-foreground'],
  active: [CircleDot, 'text-status-success'],
  off: [CircleMinus, 'text-muted-foreground'],
  done: [CircleCheck, 'text-status-info'],
  failed: [CircleX, 'text-status-danger'],
  cancelled: [CircleSlash, 'text-muted-foreground'],
} satisfies Record<string, [LucideIcon, string]>

export type StatusKind = keyof typeof KINDS

/** A coloured glyph and a neutral label. Without children it is the glyph alone, named by `label`. */
export function StatusIndicator({
  kind,
  label,
  className,
  children,
}: {
  kind: StatusKind
  label?: string
  className?: string
  children?: React.ReactNode
}) {
  const [Icon, color] = KINDS[kind]
  return (
    <span
      className={cn('inline-flex w-fit shrink-0 items-center gap-1.5 text-caption', className)}
      {...(children ? {} : { role: 'img', 'aria-label': label, title: label })}
    >
      <Icon
        aria-hidden
        strokeWidth={2.25}
        className={cn('size-3.5 shrink-0', color, kind === 'running' && 'motion-safe:animate-spin [animation-duration:2.4s]')}
      />
      {children && <span>{children}</span>}
    </span>
  )
}
