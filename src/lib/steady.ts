import { useEffect, useRef, useState, type RefObject } from 'react';

/** What the pointer was last moved onto. */
let aim: EventTarget | null = null;
let last = [-1, -1];
if (typeof window !== 'undefined') {
  const aimed = (e: PointerEvent) => {
    // Sent as well when the page moves under a pointer that rests; a finger has no moves before it.
    if (e.type === 'pointermove' ? e.clientX === last[0] && e.clientY === last[1] : e.pointerType === 'mouse') return;
    last = [e.clientX, e.clientY];
    aim = e.target;
  };
  window.addEventListener('pointermove', aimed, true);
  window.addEventListener('pointerdown', aimed, true);
}

/** Whether a click was meant for its button: not when that came under a pointer that rested there. Keys always are. */
export const aimedAt = (e: { detail: number; currentTarget: Element }) => e.detail === 0 || (aim instanceof Node && e.currentTarget.contains(aim));

/** How long after its last move the pointer still counts as aiming at something. */
const AIMING_MS = 1500;
/** After a click or a key the list follows at once: it is what the user did. */
const ACTED_MS = 2000;

/**
 * `next`, but while the user is aiming at a row in `list` its rows stay where
 * they are; what changed comes a moment later. `order` names the rows: as long
 * as it is the same, what is in them is always the newest. `sticks`: after a
 * click on one of these the rows stay until the pointer leaves the row or the
 * list, however long that takes: another click there must meet the same row.
 */
export function useSteady<T>(next: T, order: string, list: RefObject<HTMLElement | null>, sticks?: string): T {
  const shown = useRef({ order, value: next });
  const aimed = useRef(0);
  const acted = useRef(0);
  const at = useRef([-1, -1]);
  const held = useRef<Element | null>(null);
  const [, again] = useState(0);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const move = (e: PointerEvent) => {
      // Sent as well when the page moves under a pointer that rests.
      if (e.clientX === at.current[0] && e.clientY === at.current[1]) return;
      at.current = [e.clientX, e.clientY];
      aimed.current = Date.now();
      if (held.current && !held.current.contains(e.target as Node)) release();
    };
    const release = () => {
      aimed.current = 0;
      held.current = null;
      again((n) => n + 1);
    };
    const act = (e: Event) => {
      const row = sticks && e.type === 'click' && (e as MouseEvent).detail > 0 && (e.target as Element).closest(sticks)?.closest('[data-row]');
      if (row) return void (held.current = row);
      // Beside the buttons of a row that is held.
      if (held.current?.contains(e.target as Node)) return;
      acted.current = Date.now();
      release();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerleave', release);
    el.addEventListener('click', act, true);
    window.addEventListener('keydown', act, true);
    return () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerleave', release);
      el.removeEventListener('click', act, true);
      window.removeEventListener('keydown', act, true);
    };
  });

  const now = Date.now();
  const left = now - acted.current < ACTED_MS ? 0 : aimed.current + AIMING_MS - now;
  const wait = order !== shown.current.order && (left > 0 || !!held.current);
  if (!wait) shown.current = { order, value: next };
  useEffect(() => {
    if (!wait || left <= 0) return;
    const t = setTimeout(() => again((n) => n + 1), left);
    return () => clearTimeout(t);
  });
  return shown.current.value;
}
