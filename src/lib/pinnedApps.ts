/**
 * MCP Apps pinned to the sidebar for one-click use. Each pin carries what is
 * needed to open the app without the Catalog: where it runs (a local server
 * or an AgentArea instance), its entry tool and its `ui://` resource.
 */
import { create } from 'zustand';

export interface AppRef {
  /** `local:<server>/<tool>` or `cloud:<instance>/<tool>` */
  key: string;
  kind: 'local' | 'cloud';
  title: string;
  /** server / instance name */
  subtitle: string;
  icons?: string[];
  seed: string;
  toolName: string;
  resourceUri: string;
  requiresInput: boolean;
  /** local apps */
  serverId?: string;
  /** cloud apps */
  instanceId?: string;
  /** cloud apps: the workspace the connection belongs to; missing on pins made before it was kept */
  workspaceId?: string;
  /** entry tool arguments: a view another app opened through an app link */
  args?: Record<string, unknown>;
}

const KEY = 'aa.pinnedApps';
const EVERYWHERE_KEY = 'aa.pinnedEverywhere';

/** Pinned to all workspaces: shown in the Inbox, which is above them. Separate from what a workspace's sidebar shows. */
export type GlobalPin = { kind: 'app'; app: AppRef } | { kind: 'plugin'; id: string };
export const pinKey = (p: GlobalPin) => (p.kind === 'app' ? `app:${p.app.key}` : `plugin:${p.id}`);

function load<T>(key: string): T[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

interface PinnedApps {
  pinned: AppRef[];
  toggle: (app: AppRef) => void;
  unpin: (key: string) => void;
  /** pinned to all workspaces */
  everywhere: GlobalPin[];
  toggleEverywhere: (pin: GlobalPin) => void;
  /** the app to show full-width (App switches to it); `app` when opened from the Catalog, pinned or not */
  opened: { key: string; at: number; app?: AppRef } | null;
  open: (key: string, app?: AppRef) => void;
}

export const usePinnedApps = create<PinnedApps>((set, get) => {
  const save = (pinned: AppRef[]) => {
    set({ pinned });
    try {
      localStorage.setItem(KEY, JSON.stringify(pinned));
    } catch {
      /* best-effort */
    }
  };
  return {
    pinned: load<AppRef>(KEY),
    toggle: (app) => {
      const { pinned } = get();
      save(pinned.some((p) => p.key === app.key) ? pinned.filter((p) => p.key !== app.key) : [...pinned, app]);
    },
    unpin: (key) => save(get().pinned.filter((p) => p.key !== key)),
    everywhere: load<GlobalPin>(EVERYWHERE_KEY),
    toggleEverywhere: (pin) => {
      const { everywhere } = get();
      const key = pinKey(pin);
      const next = everywhere.some((p) => pinKey(p) === key) ? everywhere.filter((p) => pinKey(p) !== key) : [...everywhere, pin];
      set({ everywhere: next });
      try {
        localStorage.setItem(EVERYWHERE_KEY, JSON.stringify(next));
      } catch {
        /* best-effort */
      }
    },
    opened: null,
    open: (key, app) => set({ opened: { key, at: Date.now(), app } }),
  };
});
