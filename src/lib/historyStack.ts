/** Back and forward over any kind of place, as in a browser. Pure: src/lib/history.ts says what a place is here. */
export interface Stack<T> {
  /** oldest first; the last one is where Back goes */
  past: T[];
  /** the last one is where Forward goes */
  future: T[];
}

export const LIMIT = 100;

export const empty = <T>(): Stack<T> => ({ past: [], future: [] });

/** The user left `from` for somewhere new: what was ahead is no longer. */
export const leave = <T>(s: Stack<T>, from: T): Stack<T> => ({ past: [...s.past, from].slice(-LIMIT), future: [] });

/**
 * One step back or forward from `here` (null: on the way somewhere, nothing to
 * come back to). Places that are gone, and the one already on screen, are
 * passed over. Null when there is nowhere to go.
 */
export function step<T>(s: Stack<T>, dir: 'back' | 'forward', here: T | null, usable: (p: T) => boolean, same: (a: T, b: T) => boolean): { to: T; stack: Stack<T> } | null {
  const from = [...(dir === 'back' ? s.past : s.future)];
  while (from.length) {
    const to = from.pop()!;
    if (!usable(to) || (here && same(to, here))) continue;
    const other = [...(dir === 'back' ? s.future : s.past), ...(here ? [here] : [])].slice(-LIMIT);
    return { to, stack: dir === 'back' ? { past: from, future: other } : { past: other, future: from } };
  }
  return null;
}

export const without = <T>(s: Stack<T>, gone: (p: T) => boolean): Stack<T> => ({
  past: s.past.filter((p) => !gone(p)),
  future: s.future.filter((p) => !gone(p)),
});
