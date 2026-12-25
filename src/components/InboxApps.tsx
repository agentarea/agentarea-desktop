/** Apps pinned to all workspaces: a row of them in the inbox's column, and the one opened at the side. */
import { Maximize2, X } from 'lucide-react';
import { AppView } from '@/components/AppView';
import { EntityIcon } from '@/components/EntityIcon';
import { EverywherePin } from '@/components/EverywherePin';
import { PluginFrame } from '@/components/PluginFrame';
import { PluginIcon } from '@/components/PluginIcon';
import { Button } from '@/components/ui/button';
import { goTo, usePlaceIn } from '@/lib/history';
import type { InboxSelection } from '@/lib/inbox';
import { pinKey, usePinnedApps, type GlobalPin } from '@/lib/pinnedApps';
import { usePlugins, type Plugin } from '@/lib/plugins';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/** The pins that can be opened now: a cloud app needs its workspace, a plugin needs to be on. */
export function useGlobalPins(): GlobalPin[] {
  const everywhere = usePinnedApps((s) => s.everywhere);
  const workspaces = useAppStore((s) => s.workspaces);
  const plugins = usePlugins((s) => s.plugins);
  return everywhere.filter((p) =>
    p.kind === 'plugin' ? plugins.some((x) => x.id === p.id && x.enabled) : p.app.kind === 'local' || workspaces.some((w) => w.id === p.app.workspaceId),
  );
}

const openPin = (p: GlobalPin) =>
  goTo('inbox', (p.kind === 'app' ? { kind: 'app', app: p.app, of: p.app.workspaceId ?? '' } : { kind: 'plugin', id: p.id, hash: '', of: '' }) satisfies InboxSelection);

export function PinnedEverywhere() {
  const pins = useGlobalPins();
  const workspaces = useAppStore((s) => s.workspaces);
  const plugins = usePlugins((s) => s.plugins);
  const open = usePlaceIn<InboxSelection>('inbox');
  const openKey = open?.kind === 'app' ? pinKey({ kind: 'app', app: open.app }) : open?.kind === 'plugin' ? `plugin:${open.id}` : null;
  if (!pins.length) return null;
  return (
    <div role="group" aria-label="Pinned apps" className="flex max-h-24 shrink-0 flex-wrap gap-1 overflow-y-auto border-b border-border px-2 py-1.5 scrollbar-sleek">
      {pins.map((p) => {
        const key = pinKey(p);
        const plugin = p.kind === 'plugin' ? plugins.find((x) => x.id === p.id) : undefined;
        const title = p.kind === 'app' ? p.app.title : (plugin?.title ?? p.id);
        const where = p.kind === 'app' && p.app.kind === 'cloud' && workspaces.length > 1 ? workspaces.find((w) => w.id === p.app.workspaceId)?.name : undefined;
        return (
          <button
            key={key}
            type="button"
            aria-current={key === openKey}
            title={[title, where ?? 'On this device'].join(' · ')}
            onClick={() => openPin(p)}
            className={cn(
              'flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-compact outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
              key === openKey ? 'bg-accent' : 'hover:bg-accent/60',
            )}
          >
            {plugin ? <PluginIcon plugin={plugin} className="size-4 text-muted-foreground" /> : p.kind === 'app' && <EntityIcon name={title} icons={p.app.icons} seed={p.app.seed} className="size-4 text-[7px]" />}
            <span className="truncate">{title}</span>
            {where && <span className="shrink-0 text-caption text-muted-foreground">{where}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** What is open at the side when it is an app; the open workspace stays as it is. */
export function InboxApp({ open, onClose }: { open: Extract<InboxSelection, { kind: 'app' | 'plugin' }>; onClose: () => void }) {
  const plugin = usePlugins((s) => (open.kind === 'plugin' ? s.plugins.find((p) => p.id === open.id && p.enabled) : undefined));
  if (open.kind === 'app')
    return (
      <AppView
        key={open.app.key}
        app={open.app}
        inInbox
        onClose={onClose}
        onOpenLinked={(app) => goTo('inbox', { kind: 'app', app, of: open.of } satisfies InboxSelection)}
      />
    );
  if (!plugin) return <p className="m-auto text-control text-muted-foreground">This app is off or gone</p>;
  return <PluginPane key={plugin.id} plugin={plugin} hash={open.hash} onClose={onClose} />;
}

function PluginPane({ plugin, hash, onClose }: { plugin: Plugin; hash: string; onClose: () => void }) {
  // Threads, files and the backend a plugin asks for are the open workspace's.
  const workspace = useAppStore((s) => (s.workspaces.length > 1 ? s.workspaces.find((w) => w.id === s.workspaceId)?.name : undefined));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-control">{plugin.title}</h2>
          <p className="mt-0.5 truncate text-caption text-muted-foreground">{workspace ? `On this device · works with ${workspace}` : 'On this device'}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <EverywherePin pin={{ kind: 'plugin', id: plugin.id }} />
          <Button variant="ghost" size="icon-xs" aria-label="Open full-width" title={workspace ? `Open full-width in ${workspace}` : 'Open full-width'} onClick={() => usePlugins.getState().open(plugin.id, hash)}>
            <Maximize2 />
          </Button>
          <Button variant="ghost" size="icon-xs" aria-label="Close" onClick={onClose}>
            <X />
          </Button>
        </div>
      </header>
      <PluginFrame plugin={plugin} hash={hash} onOpen={(to) => goTo('inbox', { kind: 'plugin', id: plugin.id, hash: to, of: '' } satisfies InboxSelection)} />
    </div>
  );
}
