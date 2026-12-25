/** Where the scrolling elements marked `data-scroll="name"` stand, and putting them back there. */
export type Scrolls = Record<string, number>;

const marked = () => document.querySelectorAll<HTMLElement>('[data-scroll]');

export function scrollsNow(): Scrolls {
  const out: Scrolls = {};
  for (const el of marked()) {
    // At its end a conversation follows what comes; that needs no memory.
    const end = el.dataset.scrollEnd !== undefined && el.scrollHeight - el.clientHeight - el.scrollTop < 8;
    if (!end && el.offsetParent) out[el.dataset.scroll!] = el.scrollTop;
  }
  return out;
}

/** How long content that loads may take to become tall enough. */
const WAIT_MS = 2000;
let stop = () => {};

export function scrollBack(to: Scrolls) {
  stop();
  const left = new Map(Object.entries(to).filter(([, top]) => top > 0));
  if (!left.size) return;
  const until = performance.now() + WAIT_MS;
  let frame = 0;
  const look = () => {
    for (const el of marked()) {
      const top = left.get(el.dataset.scroll!);
      if (top === undefined || el.scrollHeight - el.clientHeight < top) continue;
      el.scrollTop = top;
      left.delete(el.dataset.scroll!);
    }
    if (left.size && performance.now() < until) frame = requestAnimationFrame(look);
    else stop();
  };
  // Not under the user's hands.
  const events = ['wheel', 'pointerdown', 'keydown'] as const;
  stop = () => {
    cancelAnimationFrame(frame);
    for (const e of events) window.removeEventListener(e, stop, true);
    stop = () => {};
  };
  for (const e of events) window.addEventListener(e, stop, true);
  // After the views have rendered and scrolled themselves to where they start.
  frame = requestAnimationFrame(() => (frame = requestAnimationFrame(look)));
}
