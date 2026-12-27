/**
 * What is read again and again fails now and then and works the next time.
 * Nobody needs to hear of that: only of what keeps failing.
 */
const PATIENCE = 2 * 60_000;
/** Also this often: before and after sleep are two failures, hours apart. */
const TIMES = 3;

export interface Failing {
  /** why the last read failed; null when it didn't */
  error: string | null;
  fails: number;
  /** when the first of these failures was */
  failingSince: number;
  /** worth telling the user */
  stuck: boolean;
}
export const WORKS: Failing = { error: null, fails: 0, failingSince: 0, stuck: false };

/** Refused, and asking again won't help. The text itself is technical: for a tooltip only. */
export const isDenied = (error: string | null | undefined) => !!error && /\((403|404)\)$/.test(error);

export function failedAgain(was: Failing | undefined, error: string): Failing {
  const fails = (was?.fails ?? 0) + 1;
  const failingSince = was?.fails ? was.failingSince : Date.now();
  return { error, fails, failingSince, stuck: isDenied(error) || !!was?.stuck || (fails >= TIMES && Date.now() - failingSince >= PATIENCE) };
}
