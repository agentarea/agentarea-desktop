/**
 * How much of what an agent asks to run the user has had on screen. The one
 * rule for the buttons of an approval and for the keys: it can be allowed once
 * it was read from its first line to its last, and not again after it changed.
 */
import { useCallback, useLayoutEffect, useState, type RefObject } from 'react';
import { create } from 'zustand';
import { requestKey } from './decisions';
import type { Approval } from './local';

const SLACK = 3;

/** The part of an element that isn't scrolled or cut away. */
export function onScreen(el: HTMLElement): { top: number; bottom: number } {
  const r = el.getBoundingClientRect();
  let { top, bottom } = r;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (!/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) continue;
    const box = p.getBoundingClientRect();
    top = Math.max(top, box.top);
    bottom = Math.min(bottom, box.bottom);
  }
  return r.width ? { top: Math.max(top, 0), bottom: Math.min(bottom, innerHeight) } : { top: 0, bottom: 0 };
}

const parts = new WeakMap<HTMLElement, number>();

/** For the keys: the part of it read so far, from its top: 0 to 1. Of what isn't there whole (`data-cut`) never all. */
export const readPart = (el: HTMLElement) => Math.min(partOf(el), el.dataset.cut === undefined ? 1 : 0.99);

/** Looks at what is on screen now. */
function partOf(el: HTMLElement): number {
  let part = parts.get(el) ?? 0;
  if (part >= 1 || document.visibilityState !== 'visible') return part;
  const v = onScreen(el);
  if (v.bottom <= v.top) return part;
  const top = el.getBoundingClientRect().top - el.scrollTop, all = el.scrollHeight;
  // Only what follows on what was seen: jumping to the end isn't reading it.
  if (v.top - top <= part * all + SLACK) part = Math.max(part, v.bottom - top >= all - SLACK ? 1 : (v.bottom - top) / all);
  parts.set(el, part);
  return part;
}

export const startOver = (el: HTMLElement) => void parts.delete(el);

/** Brings the first part of it that wasn't read on screen; the last line that was stays in sight. */
export function readOn(el: HTMLElement) {
  const at = Math.max(0, readPart(el) * el.scrollHeight - 24);
  el.scrollTop = at;
  let outer = el.parentElement;
  while (outer && !(/auto|scroll/.test(getComputedStyle(outer).overflowY) && outer.scrollHeight > outer.clientHeight)) outer = outer.parentElement;
  if (!outer) return;
  const y = el.getBoundingClientRect().top + at - el.scrollTop, box = outer.getBoundingClientRect(), v = onScreen(el);
  if (y < box.top || y + 48 > box.bottom || v.bottom - v.top < 48) outer.scrollTop += y - box.top - 8;
}

const keys = new WeakMap<Approval, string>();
/** What was read is this text of this request, in no other thread, turn or wording. */
export function readKey(a: Approval): string {
  let key = keys.get(a);
  if (!key) {
    const text = JSON.stringify([a.title, a.tool, a.server, a.detail, a.change]);
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
    keys.set(a, (key = `${requestKey(a.session_id, a.id)}\n${a.turn ?? ''}\n${text.length}:${h}`));
  }
  return key;
}

/** By request (readKey): whether all of it was read. Not in here: nothing on screen shows it whole. */
export const useWasRead = create<Record<string, boolean>>(() => ({}));
const boxes = new Map<string, Map<HTMLElement, boolean>>();
function note(id: string, el: HTMLElement, read: boolean | null) {
  const of = boxes.get(id) ?? new Map<HTMLElement, boolean>();
  if (read === null) of.delete(el);
  else of.set(el, read);
  if (of.size) boxes.set(id, of);
  else boxes.delete(id);
  const now = of.size ? [...of.values()].some(Boolean) : undefined;
  if (useWasRead.getState()[id] === now) return;
  const { [id]: _, ...rest } = useWasRead.getState();
  useWasRead.setState(now === undefined ? rest : { ...rest, [id]: now }, true);
}

/** Follows the reading of `ref`, which shows `text` for the request `id`: the lines still to read, null before the first look. */
export function useReading(ref: RefObject<HTMLElement | null>, id: string, text: string): { left: number | null; look: () => void } {
  const [left, setLeft] = useState<number | null>(null);
  const look = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const part = partOf(el);
    note(id, el, part >= 1);
    setLeft(part >= 1 ? 0 : Math.max(1, Math.round(((1 - part) * el.scrollHeight) / (parseFloat(getComputedStyle(el).lineHeight) || 18))));
  }, [ref, id]);
  useLayoutEffect(() => {
    const el = ref.current!;
    startOver(el);
    note(id, el, false);
    // After the page has settled where it scrolls to.
    let frame = 0;
    const soon = () => (frame ||= requestAnimationFrame(() => ((frame = 0), look())));
    const sizes = new ResizeObserver(soon);
    sizes.observe(el);
    const comes = new IntersectionObserver(soon, { threshold: [0, 0.25, 0.5, 0.75, 1] });
    comes.observe(el);
    window.addEventListener('scroll', soon, true);
    window.addEventListener('resize', soon);
    document.addEventListener('visibilitychange', soon);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      comes.disconnect();
      window.removeEventListener('scroll', soon, true);
      window.removeEventListener('resize', soon);
      document.removeEventListener('visibilitychange', soon);
      note(id, el, null);
    };
  }, [ref, id, text, look]);
  return { left, look };
}
