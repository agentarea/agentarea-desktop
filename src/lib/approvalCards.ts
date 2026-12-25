/**
 * The requests on screen beside the inbox, and how much of each the user has
 * seen. A key decides only the current one, and only once its command was on
 * screen from the first line to the last; until then the key brings it there.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { create } from 'zustand';
import { onScreen, readOn, readPart, startOver } from './reading';

interface Card {
  id: string;
  el: HTMLElement;
  /** what it would run is there to be read */
  ready: boolean;
  busy: boolean;
  decide: (approved: boolean) => Promise<boolean>;
  /** the part of the command seen so far, from its top: 0 to 1 */
  seen: number;
  /** since when it can be decided by a key */
  since: number | null;
}

const cards = new Map<string, Card>();
/** The one the keys act on, marked on its card. */
export const useCurrentCard = create<{ id: string | null }>(() => ({ id: null }));

const SLACK = 3;
const height = (r: { top: number; bottom: number }) => Math.max(0, r.bottom - r.top);

const command = (c: Card) => c.el.querySelector<HTMLElement>('[data-command]');
const scroller = (el: HTMLElement) => el.closest<HTMLElement>('[data-scroll-end]');
const readThrough = (c: Card) => c.seen >= 1;

/** All of the card, or its end with the buttons if it is higher than the window. */
function inView(c: Card): boolean {
  const r = c.el.getBoundingClientRect(), v = onScreen(c.el);
  const room = scroller(c.el)?.clientHeight ?? innerHeight;
  return height(v) > 0 && v.bottom >= r.bottom - SLACK && (r.height > room ? height(v) > room / 2 : v.top <= r.top + SLACK);
}

/** What is on screen now: how far each command was read, and which card is the current one. */
function look() {
  const now = Date.now();
  const shown = [...cards.values()].filter((c) => c.el.isConnected && c.el.closest('[data-beside]'));
  shown.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  for (const c of shown) {
    const el = command(c);
    if (!c.ready && el) startOver(el);
    c.seen = !c.ready ? 0 : el ? readPart(el) : 1;
  }
  const part = (c: Card) => height(onScreen(c.el)) / Math.min(c.el.offsetHeight || 1, scroller(c.el)?.clientHeight ?? innerHeight);
  const current = shown.find(inView) ?? shown.filter((c) => part(c) > 0.5).sort((a, b) => part(b) - part(a))[0] ?? null;
  for (const c of cards.values()) {
    if (c === current && c.ready && readThrough(c) && inView(c)) c.since ??= now;
    else c.since = null;
  }
  if (useCurrentCard.getState().id !== (current?.id ?? null)) useCurrentCard.setState({ id: current?.id ?? null });
  return { shown, current };
}

let frame = 0;
const lookSoon = () => (frame ||= requestAnimationFrame(() => ((frame = 0), look())));
const sizes = new ResizeObserver(lookSoon);

/** Brings the next unread part of a command on screen, or the whole card once it was read. */
function bring(c: Card) {
  const el = command(c), outer = scroller(c.el);
  if (el && c.ready && !readThrough(c)) {
    readOn(el);
    // With its title, as long as it is the beginning.
    if (!c.seen && outer && c.el.offsetHeight <= outer.clientHeight) c.el.scrollIntoView({ block: 'nearest' });
  } else if (outer && c.el.offsetHeight > outer.clientHeight) c.el.scrollIntoView({ block: 'end' });
  else c.el.scrollIntoView({ block: 'nearest' });
  look();
}

export type Verdict = { decide: Card['decide']; id: string } | { say: string } | null;

/** What a key may do now. `null`: nothing, it came too soon. `undefined`: there is no request. */
export function keyOnCard(settle: number): Verdict | undefined {
  const marked = useCurrentCard.getState().id;
  const { shown, current } = look();
  if (!shown.length) return undefined;
  const c = current ?? shown.find((x) => !readThrough(x)) ?? shown[0];
  if (c.busy) return null;
  if (!c.ready) {
    if (!inView(c)) c.el.scrollIntoView({ block: 'nearest' });
    return { say: 'What it would run isn’t on screen. Decide it with the buttons.' };
  }
  if (c.since === null) {
    bring(c);
    return { say: readThrough(c) ? 'Nothing decided yet. This is what it wants to run: press again to decide.' : 'Nothing decided yet. The command goes on: press again to read further.' };
  }
  if (marked !== c.id || Date.now() - c.since < settle) return null;
  return { decide: c.decide, id: c.id };
}

/** Other requests of the open item, once `id` was decided. */
export const othersThan = (id: string) => [...cards.values()].some((c) => c.id !== id && c.el.isConnected && !!c.el.closest('[data-beside]'));

/** Makes a card known to the keys; `current`: they act on it. */
export function useApprovalCard(id: string, value: Pick<Card, 'ready' | 'busy' | 'decide'>): { ref: RefObject<HTMLDivElement | null>; current: boolean } {
  const ref = useRef<HTMLDivElement>(null);
  const current = useCurrentCard((s) => s.id === id);
  useLayoutEffect(() => {
    const el = ref.current!;
    const card: Card = { id, el, ready: false, busy: false, decide: async () => false, seen: 0, since: null };
    cards.set(id, card);
    if (cards.size === 1) {
      window.addEventListener('scroll', lookSoon, true);
      document.addEventListener('visibilitychange', lookSoon);
      window.addEventListener('resize', lookSoon);
    }
    sizes.observe(el);
    return () => {
      sizes.unobserve(el);
      if (cards.get(id) === card) cards.delete(id);
      if (!cards.size) {
        window.removeEventListener('scroll', lookSoon, true);
        document.removeEventListener('visibilitychange', lookSoon);
        window.removeEventListener('resize', lookSoon);
      }
      lookSoon();
    };
  }, [id]);
  useLayoutEffect(() => {
    const card = cards.get(id);
    if (card?.el === ref.current) Object.assign(card, value);
    lookSoon();
  });
  return { ref, current };
}
