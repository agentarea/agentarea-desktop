const PATIENCE = 60_000;

/** A connection that hangs (after sleep, say) must not hold up what waits for it for good. */
export function inTime<T>(answer: Promise<T>, patience = PATIENCE): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (t = setTimeout(() => no(new Error('the server took too long to answer')), patience)));
  return Promise.race([answer, late]).finally(() => clearTimeout(t));
}
