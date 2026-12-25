/** Logos from the catalog for connectors whose own record has none. */
import { useAppStore } from '@/store';
import { logoAt } from './catalog';

async function fill() {
  const { mcps } = useAppStore.getState();
  if (!mcps.some((m) => m.logoFrom)) return;
  const filled = await Promise.all(
    mcps.map(async (m) => {
      const logo = m.logoFrom && (await logoAt(m.logoFrom));
      return logo ? { ...m, icons: [logo, ...(m.icons ?? [])], logoFrom: undefined } : m;
    }),
  );
  // Another list may have come meanwhile: it gets a round of its own.
  if (useAppStore.getState().mcps === mcps && filled.some((m, i) => m !== mcps[i])) useAppStore.setState({ mcps: filled });
}

/** Fills them in after every load; returns what stops it. */
export function watchLogos(): () => void {
  const run = () => void fill().catch((e) => console.warn('loading connector logos failed:', e));
  run();
  return useAppStore.subscribe((s, was) => {
    if (s.mcps !== was.mcps) run();
  });
}
