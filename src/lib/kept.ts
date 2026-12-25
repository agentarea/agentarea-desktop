/**
 * What the user typed and hasn't sent, kept while the app runs: leaving a view
 * unmounts it. One value per key, shared by the places that show the same thing.
 * Each account has its own.
 */
import { useCallback } from 'react';
import { create } from 'zustand';
import { accountKey, onAccountChange } from './account';

const useValues = create<Record<string, unknown>>(() => ({}));

/** Like useState, but outliving the component. Setting `initial` again forgets it. */
export function useKept<T>(key: string, initial: T): [T, (value: T) => void] {
  const value = useValues((s) => (key in s ? (s[key] as T) : initial));
  const set = useCallback(
    (next: T) => {
      const all = { ...useValues.getState() };
      if (next === initial) delete all[key];
      else all[key] = next;
      useValues.setState(all, true);
    },
    [key, initial],
  );
  return [value, set];
}

/** Text that wasn't sent after all goes back, before what was typed since. */
export function giveBack(key: string, text: string, by = accountKey()) {
  // Someone else is signed in by now: it waits for its own user.
  if (by !== whose) {
    const theirs = others.get(by);
    others.set(by, { ...theirs, [key]: [text, theirs?.[key]].filter(Boolean).join('\n') });
    return;
  }
  const since = useValues.getState()[key];
  useValues.setState({ [key]: typeof since === 'string' && since ? `${text}\n${since}` : text });
}

export const keptNow = <T,>(key: string) => useValues.getState()[key] as T | undefined;
export const putKept = (key: string, value: unknown) => useValues.setState({ [key]: value });

/** Text without a place of its own yet. */
export const putBy = giveBack;
/** …and it is somewhere now. */
export function takeUp(key: string): string | undefined {
  const { [key]: text, ...rest } = useValues.getState();
  if (text !== undefined) useValues.setState(rest, true);
  return text as string | undefined;
}

const others = new Map<string, Record<string, unknown>>();
let whose = accountKey();
onAccountChange((joined) => {
  const now = useValues.getState();
  if (!joined) others.set(whose, now);
  whose = accountKey();
  // What was typed before signing in is still the user's.
  useValues.setState({ ...others.get(whose), ...(joined && now) }, true);
  others.delete(whose);
});
