/** One connector, skill or recommended plugin: what it is, what it needs, and the one thing to do with it. */
import { useEffect, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { Dialog } from 'radix-ui';
import { ExternalLink, Loader2, X } from 'lucide-react';
import { EntityIcon } from '@/components/EntityIcon';
import { Button } from '@/components/ui/button';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { addSkill, browseCatalog, wayOf, type CatalogEntry, type CatalogKind } from '@/lib/catalog';
import { webAppUrl } from '@/lib/config';
import type { CatalogItem } from '@/data';
import { useLocalMcp, type LocalServerSpec } from '@/lib/localMcp';
import { useAppStore } from '@/store';
import { useConnectDialog } from './ConnectDialog';

type Shown = { kind: CatalogKind; entry: CatalogEntry } | { kind: 'server'; spec: LocalServerSpec };

export const useCatalogDetail = create<{
  shown: Shown | null;
  /** a skill chosen while signed out: opened again once signed in */
  later: CatalogEntry | null;
  show: (shown: Shown) => void;
  hide: () => void;
}>((set) => ({
  shown: null,
  later: null,
  show: (shown) => set({ shown }),
  hide: () => set({ shown: null }),
}));

/** What the workspace made from a catalog entry, in any of its ways. */
export function connectionsOf(entry: CatalogEntry, mine: CatalogItem[]): { id: string; name: string }[] {
  const ids = [entry, ...entry.variants].flatMap((e) => e.id ?? []);
  const made = mine.filter((c) => c.catalogId && ids.includes(c.catalogId));
  return [...new Map([...entry.connections, ...made].map((c) => [c.id, c])).values()];
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function openUrl(url: string) {
  await (await import('@tauri-apps/plugin-opener')).openUrl(url);
}

type Use = (id: string) => Promise<void>;

export function CatalogDetail({ onUseConnector, onUseSkill }: { onUseConnector: Use; onUseSkill: Use }) {
  const { shown, later, show, hide } = useCatalogDetail();
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connected = useAppStore((s) => s.connection === 'connected');
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.slug);
  // It belongs to the workspace and account it was opened in.
  useEffect(() => hide, [hide]);
  useEffect(() => {
    if (!later || (signedIn && !(connected && slug))) return;
    useCatalogDetail.setState({ later: null });
    // Signed out still: they came back without signing in, and gave it up.
    if (!signedIn || !slug) return;
    // The workspace's catalog knows it by an id; without one it can still be opened on the web.
    browseCatalog('skills', { slug, query: later.key, category: null, offset: 0, limit: 10 })
      .then((page) => page.items.find((x) => x.key === later.key))
      .catch(() => undefined)
      .then((entry) => show({ kind: 'skills', entry: entry ?? later }));
  }, [later, signedIn, connected, slug, show]);

  return (
    <Dialog.Root open={!!shown} onOpenChange={(on) => !on && hide()}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        aria-describedby={undefined}
        className="fixed top-1/2 left-1/2 z-50 flex max-h-[86vh] w-[min(520px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
      >
        {shown?.kind === 'server' && <Server spec={shown.spec} onDone={hide} />}
        {shown?.kind === 'connectors' && (
          <Connector entry={shown.entry} slug={signedIn && connected ? slug : undefined} signedIn={signedIn} onUse={onUseConnector} onDone={hide} />
        )}
        {shown?.kind === 'skills' && (
          <Skill entry={shown.entry} slug={signedIn && connected ? slug : undefined} signedIn={signedIn} onUse={onUseSkill} />
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** The frame: logo, name and description on top, facts in the middle, actions below. */
function Sheet({ name, icons, about, state, children, error, actions }: {
  name: string;
  icons?: string[];
  about: string;
  state?: string;
  children?: ReactNode;
  error?: string | null;
  actions: ReactNode;
}) {
  return (
    <>
      <div className="flex items-start gap-3 px-5 pt-4 pb-4">
        <EntityIcon name={name} icons={icons} seed={name} className="size-10 rounded-lg text-caption" />
        <div className="min-w-0 flex-1">
          <Dialog.Title className="text-section">{name}</Dialog.Title>
          {state && <StatusIndicator kind="active" className="text-caption">{state}</StatusIndicator>}
        </div>
        <Dialog.Close asChild>
          <Button variant="ghost" size="icon-xs" aria-label="Close">
            <X />
          </Button>
        </Dialog.Close>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto scrollbar-sleek px-5 pb-5 text-compact">
        <p className="text-muted-foreground">{about || 'No description.'}</p>
        {children}
      </div>
      <div className="flex flex-col gap-2 border-t border-border px-5 py-3">
        {error && (
          <p role="alert" className="text-caption break-words text-status-danger">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
      </div>
    </>
  );
}

function Facts({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  if (!rows.length) return null;
  return (
    <dl className="grid grid-cols-[96px_1fr] gap-x-3 gap-y-1.5">
      {rows.map((r) => (
        <div key={r.label} className="contents">
          <dt className="text-muted-foreground">{r.label}</dt>
          <dd className="min-w-0 break-words tabular-nums">{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function LinkOut({ url, children }: { url: string; children: ReactNode }) {
  return (
    <button className="inline-flex items-center gap-1 text-link hover:underline" onClick={() => void openUrl(url)}>
      {children} <ExternalLink className="size-3" />
    </button>
  );
}

const Offline = () => <span className="mr-auto text-caption text-muted-foreground">Offline: AgentArea is out of reach.</span>;

/** One action at a time, with its failure in words. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Connector({ entry: card, slug, signedIn, onUse, onDone }: { entry: CatalogEntry; slug?: string; signedIn: boolean; onUse: Use; onDone: () => void }) {
  const mcps = useAppStore((s) => s.mcps);
  const pick = useConnectDialog((s) => s.pick);
  const { busy, error, run } = useAction();
  const [way, setWay] = useState(0);
  /** the way to connect being looked at */
  const entry = card.variants[way] ?? card;
  const have = slug ? connectionsOf(card, mcps) : [];
  const place = slug ? `/w/${encodeURIComponent(slug)}/connections` : '';
  const setup = slug && entry.id && !entry.inApp ? webAppUrl(`${place}/create/${encodeURIComponent(entry.id)}`) : null;
  const manage = have[0] && webAppUrl(`${place}/${encodeURIComponent(have[0].id)}`);
  // One the user already has carries no catalog entry of its own.
  const known = entry.facts.length > 0 || !have.length;
  return (
    <Sheet
      name={card.name}
      icons={card.icons}
      about={entry.description}
      state={have.length ? (have.length > 1 ? `Connected · ${have.length}` : 'Connected') : undefined}
      error={error}
      actions={
        <>
          {signedIn && !slug && <Offline />}
          {manage && (
            <Button size="sm" variant="ghost" onClick={() => void run(() => openUrl(manage))}>
              Manage in AgentArea <ExternalLink className="size-3.5" />
            </Button>
          )}
          {known &&
            (setup ? (
              <Button size="sm" variant={have.length ? 'outline' : 'default'} onClick={() => void run(() => openUrl(setup))}>
                {have.length ? 'Add another' : 'Set up in browser'} <ExternalLink className="size-3.5" />
              </Button>
            ) : (
              <Button
                size="sm"
                variant={have.length ? 'outline' : 'default'}
                disabled={signedIn && !slug}
                onClick={() => {
                  onDone();
                  pick(entry.name);
                }}
              >
                {have.length ? 'Add another' : 'Connect'}
              </Button>
            ))}
          {have.length > 0 && (
            <Button size="sm" disabled={busy} onClick={() => void run(() => onUse(have[0].id))}>
              {busy && <Loader2 className="animate-spin" />} Use in a new thread
            </Button>
          )}
        </>
      }
    >
      {card.variants.length > 1 && (
        <fieldset>
          <legend className="mb-1.5 text-caption font-medium text-muted-foreground">Ways to connect</legend>
          <div className="overflow-hidden rounded-lg border border-border">
            {card.variants.map((v, i) => (
              <label
                key={v.id ?? v.key}
                className="flex cursor-pointer items-start gap-2.5 border-b border-border px-3 py-2 transition-colors last:border-b-0 hover:bg-muted/40 has-checked:bg-muted/60"
              >
                <input type="radio" name="way" checked={i === way} onChange={() => setWay(i)} className="mt-0.5 accent-primary" />
                <span className="min-w-0 flex-1">
                  <span className="block text-control">{v.facts.find((f) => f.label === 'Type')?.value}</span>
                  <span className="block text-caption break-all text-muted-foreground">{wayOf(v)}</span>
                </span>
                <span className="shrink-0 text-caption text-muted-foreground">{v.inApp ? 'Connects here' : 'Set up in browser'}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <Facts rows={[...entry.facts, ...(entry.link ? [{ label: 'Website', value: <LinkOut url={entry.link}>{new URL(entry.link).hostname}</LinkOut> }] : [])]} />
      {entry.needs.length > 0 && (
        <section>
          <h3 className="mb-1 text-caption font-medium text-muted-foreground">What it needs</h3>
          <ul className="flex flex-col gap-1">
            {entry.needs.map((n) => (
              <li key={n.name}>
                {n.name}
                {n.about && <span className="text-muted-foreground"> {n.about}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!have.length && (
        <p className="text-caption text-muted-foreground">
          Connect it once for the workspace, then switch it on in a thread with the Connectors button under the message box. AgentArea keeps
          the keys; the agent never sees them.
        </p>
      )}
    </Sheet>
  );
}

function Skill({ entry, slug, signedIn, onUse }: { entry: CatalogEntry; slug?: string; signedIn: boolean; onUse: Use }) {
  const skills = useAppStore((s) => s.skills);
  const login = useAppStore((s) => s.login);
  const { busy, error, run } = useAction();
  const [added, setAdded] = useState<string | null>(null);
  const own = slug ? (added ?? skills.find((s) => !s.builtin && (s.id === entry.id || (!!s.catalogId && s.catalogId === entry.id)))?.id) : undefined;
  const place = slug ? `/w/${encodeURIComponent(slug)}` : '';
  const page = slug && webAppUrl(own ? `${place}/skills/${encodeURIComponent(own)}` : `${place}/explore?type=skills&q=${encodeURIComponent(entry.name)}`);
  const add = async () => {
    if (!signedIn) {
      useCatalogDetail.setState({ later: entry });
      return login();
    }
    if (!slug || !entry.id) return;
    setAdded(await addSkill(slug, entry.id));
    await useAppStore.getState().reloadConnectors();
  };
  return (
    <Sheet
      name={entry.name}
      icons={entry.icons}
      about={entry.description}
      state={own ? 'In this workspace' : undefined}
      error={error}
      actions={
        <>
          {signedIn && !slug && <Offline />}
          {page && (own || !entry.id) && (
            <Button size="sm" variant="ghost" onClick={() => void run(() => openUrl(page))}>
              {own ? 'Manage in AgentArea' : 'Open in AgentArea'} <ExternalLink className="size-3.5" />
            </Button>
          )}
          {own ? (
            <Button size="sm" disabled={busy} onClick={() => void run(() => onUse(own))}>
              {busy && <Loader2 className="animate-spin" />} Use in a new thread
            </Button>
          ) : (
            (!signedIn || !slug || entry.id) && (
              <Button size="sm" disabled={busy || (signedIn && !slug)} onClick={() => void run(add)}>
                {busy && <Loader2 className="animate-spin" />} Add to workspace
              </Button>
            )
          )}
        </>
      }
    >
      <Facts rows={[...entry.facts, ...(entry.link ? [{ label: 'Source', value: <LinkOut url={entry.link}>SKILL.md on GitHub</LinkOut> }] : [])]} />
      {!own && (
        <p className="text-caption text-muted-foreground">
          Instructions an agent reads when a task calls for them. Once in the workspace, any thread can use it. Community skills aren’t
          reviewed by AgentArea: read the source first.
        </p>
      )}
    </Sheet>
  );
}

/** A plugin that can be installed on this device. */
function Server({ spec, onDone }: { spec: LocalServerSpec; onDone: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <Sheet
      name={spec.name}
      icons={spec.icons}
      about={spec.description ?? ''}
      error={error}
      actions={
        <Button
          size="sm"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await useLocalMcp.getState().install(spec);
              onDone();
            })
          }
        >
          {busy && <Loader2 className="animate-spin" />} Install
        </Button>
      }
    >
      <Facts
        rows={[
          { label: 'Runs', value: 'On this device, as you, without a sandbox' },
          { label: 'Command', value: <code className="font-mono text-caption break-all">{[spec.command, ...spec.args].join(' ')}</code> },
          { label: 'Needs', value: 'Node.js' },
        ]}
      />
    </Sheet>
  );
}
