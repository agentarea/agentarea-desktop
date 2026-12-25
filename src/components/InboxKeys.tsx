import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Dialog } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { focusNewTask } from '@/components/NewTask';
import { goTo, goUp, isEvents, useHistory } from '@/lib/history';
import type { InboxSelection } from '@/lib/inbox';
import { keyOnCard, othersThan } from '@/lib/approvalCards';
import { useDecisions } from '@/lib/decisions';
import { EVENT_KEYS, flow, INBOX_KEYS, openedKey, slots, tell, useInboxNotice, wantReply } from '@/lib/inboxKeys';

/** After the next item opened by itself, a key pressed twice must not answer it. */
const SETTLE_MS = 400;
const FIELD = 'input, textarea, select, [contenteditable=true]';
/** What takes the keys for itself while it is open. */
const POPUP = '[role=dialog], [role=alertdialog], [role=menu], [role=listbox]';

const rowsOf = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLElement>('[data-inbox-row]') ?? [])];
const isCurrent = (r: HTMLElement) => r.getAttribute('aria-current') === 'true';
const nameOf = (r: HTMLElement) => r.dataset.inboxRow!;

const queueOf = (r: HTMLElement) => r.closest<HTMLElement>('[data-queue]')?.dataset.queue;

/**
 * The one to answer after `from`: what waits first, then new replies, each in
 * the order on screen; what was passed over comes last. Stopped tasks only
 * after one of them (`queue`): going through them goes on there.
 */
function following(from: string | null, queue: string | undefined, order: string[], rows: HTMLElement[]): HTMLElement | undefined {
  const at = from ? order.indexOf(from) : -1;
  const after = (r: HTMLElement) => order.indexOf(nameOf(r)) > at;
  for (const kind of queue === 'stopped' ? [queue] : ['waits', 'news']) {
    const left = rows.filter((r) => nameOf(r) !== from && queueOf(r) === kind);
    const next = left.find(after) ?? left[0];
    if (next) return next;
  }
}

/** Answering the inbox without the mouse; mounted with its list. `open`: chooses a row, as a click does. */
export function useInboxKeys({ list, open, remove }: { list: RefObject<HTMLElement | null>; open: (row: HTMLElement) => void; remove: () => boolean }) {
  const now = useRef({ open, remove });
  now.current = { open, remove };
  useEffect(() => {
    let lockedUntil = 0;
    /** answers on their way, by item */
    const sending = new Set<string>();

    const go = (row: HTMLElement, write: boolean) => {
      now.current.open(row);
      wantReply(write ? openedKey() : null);
      row.focus({ preventScroll: true });
      // Folded away the list can't have the focus, but neither may a frame in the old item.
      if (document.activeElement !== row) (document.activeElement as HTMLElement | null)?.blur?.();
      row.scrollIntoView({ block: 'nearest' });
    };
    /** By the row, not its key: a task may be open as its thread. */
    const here = () => {
      const rows = rowsOf(list.current);
      const at = rows.find(isCurrent);
      return { from: at ? nameOf(at) : openedKey(), queue: at && queueOf(at), order: rows.map(nameOf) };
    };
    /** `write`: at the end the cursor goes to a new task. */
    const advance = ({ from, queue, order }: ReturnType<typeof here>, write: boolean) => {
      lockedUntil = Date.now() + SETTLE_MS;
      const next = following(from, queue, order, rowsOf(list.current));
      if (next) return go(next, true);
      goUp('inbox');
      if (write) focusNewTask();
    };
    /** `request`: the one of the item that it decides; it may have others. */
    const answer = async (job: () => Promise<boolean>, request?: string) => {
      const item = openedKey();
      if (!item || sending.has(item)) return;
      const place = here();
      const { view, inside } = useHistory.getState();
      const selection = inside[view] as InboxSelection;
      const title = rowsOf(list.current).find(isCurrent)?.getAttribute('aria-label');
      sending.add(item);
      const ok = await job().catch((e) => (console.warn('answering from the keyboard failed:', e), false));
      sending.delete(item);
      if (openedKey() !== item || useHistory.getState().view !== view) {
        const maybe = !ok && !!request && useDecisions.getState()[request]?.state === 'unknown';
        const what = maybe ? 'has no answer yet: it may have arrived.' : 'didn’t go through.';
        if (!ok) tell({ text: title ? `Your answer to “${title}” ${what}` : `Your answer ${what}`, action: { label: 'Open', run: () => goTo(view, selection) } });
        return;
      }
      if (!ok || isEvents(view)) return;
      // The list without what was answered.
      setTimeout(() => {
        if (openedKey() !== item) return;
        if (request && othersThan(request)) lockedUntil = Date.now() + SETTLE_MS;
        else advance(place, true);
      }, 30);
    };

    /** Without the item that `job` takes out. */
    const leave = (job: () => void) => {
      const place = here();
      job();
      setTimeout(() => advance(place, false), 30);
    };
    flow.answer = answer;
    if (useHistory.getState().view === 'inbox') flow.leave = leave;

    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || !target.closest) return;
      if (target.closest('[data-browser-pane]') || target.closest(POPUP) || document.querySelector('[role=dialog], [role=alertdialog], [role=menu]')) return;
      const typing = !!target.closest(FIELD);
      const answering = !!target.closest('[data-beside]');
      const key = INBOX_KEYS.find((k) => k.on(e, typing))?.id;
      if (!key) return;
      const events = isEvents(useHistory.getState().view);
      // The events have keys of their own for going through them.
      if (events && key !== 'go' && key !== 'leave' && key !== 'help') return;
      // A new task's own box: its keys are its own, but for the way out of it.
      if (target.closest('[data-start]') && (key === 'go' || key === 'deny')) return;
      const take = () => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      const settled = Date.now() >= lockedUntil;

      if (key === 'next' || key === 'previous') {
        // Folded away, the plain arrows scroll what is open.
        if (e.code.startsWith('Arrow') && !e.altKey && list.current?.closest('[inert]')) return;
        const rows = rowsOf(list.current);
        if (!rows.length) return;
        take();
        const at = rows.findIndex(isCurrent);
        const by = key === 'next' ? 1 : -1;
        const next = at < 0 ? (by > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + by));
        if (next !== at) go(rows[next], false);
        return;
      }
      if (key === 'reply') {
        const row = target.closest<HTMLElement>('[data-inbox-row]');
        if (row && !isCurrent(row)) now.current.open(row);
        if (!openedKey()) return;
        take();
        return wantReply(openedKey(), true);
      }
      if (key === 'leave') {
        if (!answering) return;
        take();
        target.blur();
        const rows = rowsOf(list.current);
        return (rows.find(isCurrent) ?? rows[0])?.focus();
      }
      if (key === 'help') {
        take();
        return useInboxNotice.setState({ help: true });
      }
      if (key === 'pick') {
        const n = Number(e.code.slice(-1));
        if (e.repeat || !settled || !slots.choice || n > slots.choice.count) return;
        take();
        return slots.choice.pick(n - 1);
      }
      if (key === 'remove') {
        if (!openedKey()) return;
        take();
        if (e.repeat || !settled) return;
        const place = here();
        if (now.current.remove()) setTimeout(() => advance(place, false), 30);
        else tell({ text: 'This one waits for your answer, or isn’t in the inbox.' });
        return;
      }

      // Send, approve or deny: in a field of its own (a command, a search) neither.
      if (typing && !answering) return;
      if (!openedKey()) return;
      take();
      if (e.repeat || !settled) return;
      const { text: reply, choice } = slots;
      if (key === 'go' && typing && reply?.filled) return void answer(reply.send);
      const card = keyOnCard(SETTLE_MS);
      if (card === null) return;
      if (card) return 'say' in card ? tell({ text: card.say }) : void answer(() => card.decide(key === 'go'), card.id);
      if (key === 'deny') return;
      if (choice?.filled) return void answer(choice.send);
      if (reply?.filled) void answer(reply.send);
    };
    // Before the window's own keys: there ⌘↩ is for the panes.
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (flow.answer === answer) flow.answer = flow.leave = undefined;
    };
  }, [list]);
}

/** A key's name on the button that does the same. */
export const Hint = ({ children }: { children: ReactNode }) => (
  <kbd aria-hidden className="font-sans text-meta font-normal opacity-60">
    {children}
  </kbd>
);

/** What a key did, and the list of keys. */
export function InboxNotices() {
  const { notice, help } = useInboxNotice();
  const events = useHistory((s) => isEvents(s.view));
  const keys = events ? [...EVENT_KEYS, ...INBOX_KEYS.filter((k) => k.id === 'help')] : INBOX_KEYS;
  return (
    <>
      <div role="status" className="pointer-events-none absolute inset-x-0 top-16 z-30 flex justify-center px-4">
        {notice && (
          <div className="pointer-events-auto flex max-w-full items-center gap-3 rounded-md border border-border bg-popover py-1.5 pr-1.5 pl-3 text-compact text-popover-foreground shadow-md">
            <span className="min-w-0 truncate">{notice.text}</span>
            {notice.action && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  useInboxNotice.setState({ notice: null });
                  notice.action!.run();
                }}
              >
                {notice.action.label}
              </Button>
            )}
          </div>
        )}
      </div>
      <Dialog.Root open={help} onOpenChange={(o) => useInboxNotice.setState({ help: o })}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50" />
          <Dialog.Content
            aria-describedby={undefined}
            className="fixed top-1/2 left-1/2 z-50 w-[400px] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none"
          >
            <Dialog.Title className="text-control">{events ? 'Keys in the events' : 'Keys in the inbox'}</Dialog.Title>
            <dl className="mt-3 flex flex-col gap-2 text-compact">
              {keys.map((k) => (
                <div key={k.id} className="flex items-baseline gap-3">
                  <dt className="flex w-24 shrink-0 gap-1">
                    {k.keys.map((x) => (
                      <kbd key={x} className={x === '–' ? 'font-sans text-meta' : 'min-w-5 rounded-sm border border-border bg-muted px-1 text-center font-sans text-meta'}>
                        {x}
                      </kbd>
                    ))}
                  </dt>
                  <dd className="text-muted-foreground">{k.does}</dd>
                </div>
              ))}
            </dl>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
