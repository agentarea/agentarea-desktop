import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/** For the row around it: its ring, shown when the keyboard is on the title. */
export const ROW_RING = 'has-[>[data-row-link]:focus-visible]:ring-2 has-[>[data-row-link]:focus-visible]:ring-ring has-[>[data-row-link]:focus-visible]:ring-inset';
/**
 * For a row's own buttons (`group gap-2` on the row): shown on hover and while
 * the keyboard is in the row. Folded, not `hidden`: Tab can't go to a hidden one.
 */
export const ROW_ACTION =
  '-ml-2 w-0 overflow-hidden opacity-0 outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm group-hover:ml-0 group-hover:w-auto group-hover:opacity-100 group-has-[:focus-visible]:ml-0 group-has-[:focus-visible]:w-auto group-has-[:focus-visible]:opacity-100';

/**
 * The title of a row that is clicked as a whole: makes the row reachable by
 * keyboard, pressing it clicks the row. Not a `<button>`: a press on one
 * doesn't start the row's drag, and the row has buttons of its own.
 */
export function RowLink({ role = 'link', className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-row-link
      role={role}
      tabIndex={0}
      onKeyDown={(e) => {
        // With a modifier it is one of the app's shortcuts.
        if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
        if (e.key !== 'Enter' && !(role === 'button' && e.key === ' ')) return;
        e.preventDefault();
        e.currentTarget.click();
      }}
      className={cn('min-w-0 flex-1 truncate outline-none', className)}
      {...props}
    />
  );
}
