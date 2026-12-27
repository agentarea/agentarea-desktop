/**
 * "Connect an app": add a connector to the workspace without leaving the
 * thread. A catalog API is signed in to (in the browser) or given its keys
 * here, then switched on in the thread. An MCP server has settings of its own,
 * so it opens in the web app; who may use a connector is managed there too.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { create } from 'zustand';
import { Dialog } from 'radix-ui';
import { ExternalLink, Loader2, Search, X } from 'lucide-react';
import { EntityIcon } from '@/components/EntityIcon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  browseConnectors,
  connectorForm,
  connectorSignedIn,
  connectWithKeys,
  deleteConnection,
  startConnectorSignIn,
  type ConnectorForm,
  type ConnectorItem,
} from '@/lib/api';
import { config, webAppUrl } from '@/lib/config';
import { useAppStore } from '@/store';

/** The thread the dialog is open for; it lives at the app root, outside the panes. */
export const useConnectDialog = create<{ sessionId: string | null; show: (sessionId: string | null) => void }>((set) => ({
  sessionId: null,
  show: (sessionId) => set({ sessionId }),
}));

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SIGN_IN_POLL_MS = 2000;
/** As long as the platform keeps a started sign-in. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

async function openUrl(url: string) {
  const opener = await import('@tauri-apps/plugin-opener');
  await opener.openUrl(url);
}

export function ConnectDialog() {
  const sessionId = useConnectDialog((s) => s.sessionId);
  const show = useConnectDialog((s) => s.show);
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.slug);
  // The dialog belongs to the workspace it was opened in.
  const place = useAppStore((s) => `${s.env.id}/${s.workspaceId}/${s.auth.status}`);
  useEffect(() => () => show(null), [place, show]);
  return (
    <Dialog.Root open={!!sessionId} onOpenChange={(open) => !open && show(null)}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        aria-describedby={undefined}
        // Coming back from the browser with a click must not drop a sign-in under way.
        onInteractOutside={(e) => e.preventDefault()}
        className="fixed top-1/2 left-1/2 z-50 flex h-[min(560px,86vh)] w-[min(600px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-xl"
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3">
          <Dialog.Title className="flex-1 text-[15px] font-medium">Connect an app</Dialog.Title>
          <Dialog.Close asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Close">
              <X />
            </Button>
          </Dialog.Close>
        </div>
        {sessionId && slug && <Catalog slug={slug} sessionId={sessionId} onDone={() => show(null)} />}
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Catalog({ slug, sessionId, onDone }: { slug: string; sessionId: string; onDone: () => void }) {
  const [query, setQuery] = useState('');
  const [list, setList] = useState<ConnectorItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      browseConnectors(slug, query).then(
        (found) => {
          if (!live) return;
          setList(found);
          setError(null);
        },
        (e) => live && setError(errorText(e)),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [slug, query]);

  return (
    <>
      <div className="relative px-5 pb-3">
        <Search className="pointer-events-none absolute top-2.5 left-7.5 size-3.5 text-muted-foreground" />
        <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search apps" className="pl-8" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek border-t border-border">
        {error && <p className="px-5 py-3 text-xs text-destructive">{error}</p>}
        {!list && !error && <p className="px-5 py-3 text-xs text-muted-foreground">Loading…</p>}
        {list?.length === 0 && <p className="px-5 py-3 text-xs text-muted-foreground">No apps found</p>}
        {list?.map((item) => (
          <ConnectorRow
            key={item.id}
            slug={slug}
            item={item}
            sessionId={sessionId}
            open={active === item.id}
            disabled={active !== null && active !== item.id}
            onOpen={(on) => setActive(on ? item.id : null)}
            onDone={onDone}
          />
        ))}
      </div>
    </>
  );
}

function ConnectorRow({
  slug,
  item,
  sessionId,
  open,
  disabled,
  onOpen,
  onDone,
}: {
  slug: string;
  item: ConnectorItem;
  sessionId: string;
  open: boolean;
  disabled: boolean;
  onOpen: (open: boolean) => void;
  onDone: () => void;
}) {
  const webPage = webAppUrl(
    `/w/${encodeURIComponent(slug)}/connections/${item.inApp ? 'catalog' : 'create'}/${encodeURIComponent(item.id)}`,
  );
  return (
    <div className="border-b border-border px-5 py-3 last:border-b-0">
      <div className="flex items-start gap-3">
        <EntityIcon name={item.name} icons={item.icons} seed={item.id} className="mt-0.5 size-7 rounded-lg text-[10px]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{item.name}</span>
            {item.connected > 0 && <span className="shrink-0 text-[11px] text-muted-foreground">Connected · {item.connected}</span>}
          </div>
          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{item.description}</p>
        </div>
        {!open &&
          (item.inApp ? (
            <Button size="xs" variant="outline" disabled={disabled} onClick={() => onOpen(true)}>
              {item.connected ? 'Add another' : 'Connect'}
            </Button>
          ) : (
            webPage && (
              <Button size="xs" variant="ghost" onClick={() => void openUrl(webPage)}>
                Set up in browser <ExternalLink />
              </Button>
            )
          ))}
      </div>
      {open && <ConnectForm slug={slug} item={item} sessionId={sessionId} webPage={webPage} onCancel={() => onOpen(false)} onDone={onDone} />}
    </div>
  );
}

function ConnectForm({
  slug,
  item,
  sessionId,
  webPage,
  onCancel,
  onDone,
}: {
  slug: string;
  item: ConnectorItem;
  sessionId: string;
  webPage: string | null;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [form, setForm] = useState<ConnectorForm | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const created = useRef<string | null>(null);
  const [server] = useState(config.apiBaseUrl);

  useEffect(() => {
    live.current = true;
    connectorForm(slug, item.id).then(
      (f) => live.current && setForm(f),
      (e) => live.current && setError(errorText(e)),
    );
    return () => {
      live.current = false;
    };
  }, [slug, item.id]);

  /** The new connection is in the workspace: show it and switch it on in this thread. */
  const finish = async (connectionId: string) => {
    created.current = connectionId;
    if (!live.current) return;
    await useAppStore.getState().reloadConnectors();
    if (!live.current) return;
    const { sessions, toggleMember } = useAppStore.getState();
    const session = sessions.find((s) => s.id === sessionId);
    if (session && !session.mcpIds.includes(connectionId)) await toggleMember(sessionId, 'mcp', connectionId);
    onDone();
  };

  /** Starting a sign-in creates the connection; one that surely never got its credential is of no use. */
  const discard = async (connectionId: string) => {
    // Another server or account by now: the connection is out of reach.
    if (config.apiBaseUrl !== server) return;
    try {
      if (!(await connectorSignedIn(slug, connectionId))) await deleteConnection(slug, connectionId);
    } catch (e) {
      console.warn('removing the unfinished connection failed:', e);
    }
  };

  const signIn = async () => {
    const { url, connectionId } = await startConnectorSignIn(slug, item.id);
    let signedIn = false;
    try {
      if (!live.current) return;
      if (new URL(url).protocol !== 'https:') throw new Error('The sign-in page address is not https');
      await openUrl(url);
      const until = Date.now() + SIGN_IN_TIMEOUT_MS;
      while (live.current && !signedIn && Date.now() < until) {
        await new Promise((r) => setTimeout(r, SIGN_IN_POLL_MS));
        if (!live.current) return;
        // A failed check (offline for a moment) is not a failed sign-in.
        signedIn = await connectorSignedIn(slug, connectionId).catch(() => false);
      }
      if (!signedIn) throw new Error('The sign-in was not completed in time');
    } finally {
      if (!signedIn) await discard(connectionId);
    }
    await finish(connectionId);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Connected already, only switching it on failed: don't connect twice.
      if (created.current) await finish(created.current);
      else if (form.auth === 'oauth') await signIn();
      else await finish(await connectWithKeys(slug, item.id, form.fields.map((f) => ({ name: f.name, value: (values[f.name] ?? '').trim() }))));
    } catch (err) {
      if (live.current) setError(errorText(err));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const ready = form && (form.auth === 'oauth' || form.fields.every((f) => values[f.name]?.trim()));
  return (
    <form onSubmit={(e) => void submit(e)} className="mt-3 flex flex-col gap-2.5 pl-10">
      {!form && !error && <p className="text-xs text-muted-foreground">Loading…</p>}
      {form?.auth === 'api_key' &&
        form.fields.map((f) => (
          <label key={f.name} className="flex flex-col gap-1 text-xs">
            {f.label}
            <Input
              type="password"
              autoComplete="off"
              value={values[f.name] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
            />
            {f.description && <span className="text-[11px] text-muted-foreground">{f.description}</span>}
          </label>
        ))}
      {busy && form?.auth === 'oauth' && <p className="text-xs text-muted-foreground">Finish signing in in your browser.</p>}
      {error && (
        <p className="text-xs text-destructive">
          {error}{' '}
          {webPage && (
            <button type="button" className="underline" onClick={() => void openUrl(webPage)}>
              Set up in browser
            </button>
          )}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="xs" disabled={!ready || busy}>
          {busy && <Loader2 className="animate-spin" />}
          {form?.auth === 'oauth' ? 'Sign in' : 'Connect'}
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
