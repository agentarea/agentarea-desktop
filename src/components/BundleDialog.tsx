/** A bundle: what is in it, what it asks for, installing it, and what to do next. */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import { Dialog } from 'radix-ui';
import { Bot, CircleCheck, ExternalLink, Loader2, Users, X } from 'lucide-react';
import { EntityIcon } from '@/components/EntityIcon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { alreadyInstalled, bundlePage, BundleBlocked, installBundle, type Bundle, type Installed } from '@/lib/bundles';
import type { BundleRules, RuleRow } from '@/lib/bundleRules';
import { webAppUrl } from '@/lib/config';
import { useAppStore } from '@/store';
import type { CatalogItem } from '@/data';
import { cn } from '@/lib/utils';

export const useBundleDialog = create<{
  bundle: Bundle | null;
  /** chosen while signed out: opened again once signed in */
  later: Bundle | null;
  show: (bundle: Bundle) => void;
  hide: () => void;
}>((set) => ({
  bundle: null,
  later: null,
  show: (bundle) => set({ bundle }),
  hide: () => set({ bundle: null }),
}));

async function openWeb(path: string) {
  const url = webAppUrl(path);
  if (url) await (await import('@tauri-apps/plugin-opener')).openUrl(url);
}

export function BundleDialog({ onAgent }: { onAgent: (agent: CatalogItem) => Promise<void> }) {
  const { bundle, later, show, hide } = useBundleDialog();
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.slug);
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connected = useAppStore((s) => s.connection === 'connected');
  // It belongs to the workspace and account it was opened in.
  useEffect(() => hide, [hide]);
  useEffect(() => {
    if (!later || (signedIn && !connected)) return;
    // Signed out still: they came back without signing in, and gave it up.
    if (signedIn) show(later);
    useBundleDialog.setState({ later: null });
  }, [later, signedIn, connected, show]);

  return (
    <Dialog.Root open={!!bundle} onOpenChange={(on) => !on && hide()}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        aria-describedby={undefined}
        onInteractOutside={(e) => e.preventDefault()}
        className="fixed top-1/2 left-1/2 z-50 flex max-h-[86vh] w-[min(600px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
      >
        {bundle && <Body key={bundle.name} bundle={bundle} slug={signedIn && connected ? slug : undefined} signedIn={signedIn} onAgent={onAgent} />}
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Body({ bundle, slug, signedIn, onAgent }: { bundle: Bundle; slug?: string; signedIn: boolean; onAgent: (agent: CatalogItem) => Promise<void> }) {
  const login = useAppStore((s) => s.login);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(bundle.setup.map((f) => [f.key, f.initial])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; web: boolean } | null>(null);
  const [taken, setTaken] = useState(false);
  const [done, setDone] = useState<Installed | null>(null);

  useEffect(() => {
    if (!slug) return;
    let live = true;
    // Only a hint before the form is filled in: installing checks again.
    alreadyInstalled(slug, bundle).then((yes) => live && setTaken(yes), (e) => console.warn('checking the bundle failed:', e));
    return () => {
      live = false;
    };
  }, [slug, bundle]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!signedIn) {
      useBundleDialog.setState({ later: bundle });
      return void login();
    }
    if (!slug || busy) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await installBundle(slug, bundle, values));
      // The new agents and apps show up around the app; the install itself is done.
      void useAppStore.getState().reloadConnectors().catch((err) => console.warn('loading what was installed failed:', err));
    } catch (err) {
      setError({ text: err instanceof Error ? err.message : String(err), web: err instanceof BundleBlocked });
    } finally {
      setBusy(false);
    }
  };

  const ready = !signedIn || (!!slug && bundle.setup.every((f) => !f.required || values[f.key]?.trim()));
  const web = () => slug && void bundlePage(slug, bundle).then(openWeb).catch((e) => setError({ text: String(e), web: false }));

  return (
    <>
      <div className="flex items-start gap-3 px-5 pt-4 pb-3">
        <div className="min-w-0 flex-1">
          <Dialog.Title className="text-[16px]/[24px] font-semibold">{done ? `${bundle.title} is installed` : bundle.title}</Dialog.Title>
          {!done && <p className="mt-1 text-[13px]/[18px] text-muted-foreground">{bundle.description}</p>}
        </div>
        <Dialog.Close asChild>
          <Button variant="ghost" size="icon-xs" aria-label="Close">
            <X />
          </Button>
        </Dialog.Close>
      </div>
      {done ? (
        <Next installed={done} slug={slug} onAgent={onAgent} />
      ) : (
        <form onSubmit={(e) => void submit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto scrollbar-sleek border-t border-border px-5 py-4">
            {signedIn && !taken && bundle.setup.length > 0 && (
              <div className="flex flex-col gap-3 border-b border-border pb-4">
                {bundle.setup.map((f) => (
                  <label key={f.key} className="flex flex-col gap-1 text-[13px]/[18px]">
                    <span>
                      {f.label}
                      {!f.required && <span className="text-muted-foreground"> (optional)</span>}
                    </span>
                    <Input
                      type={f.type === 'secret' ? 'password' : 'text'}
                      autoComplete="off"
                      value={values[f.key] ?? ''}
                      onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                    />
                    {f.help && <span className="text-[12px]/[16px] text-muted-foreground">{f.help}</span>}
                  </label>
                ))}
              </div>
            )}
            <Part title="Agents">
              <ul className="flex flex-col gap-1.5">
                {bundle.agents.map((a) => (
                  <li key={a.name} className="flex items-center gap-2">
                    <Bot className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{a.name}</span>
                    {a.apps.length > 0 && <span className="truncate text-muted-foreground">{a.apps.join(', ')}</span>}
                  </li>
                ))}
              </ul>
            </Part>
            {bundle.apps.length > 0 && (
              <Part title="Apps">
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {bundle.apps.map((a) => (
                    <span key={a.name} className="flex items-center gap-1.5">
                      <EntityIcon name={a.name} icons={a.icons} /> {a.name}
                    </span>
                  ))}
                </div>
              </Part>
            )}
            {bundle.skills.length > 0 && <Part title="Skills">{bundle.skills.join(', ')}</Part>}
            <Lines title="Schedules" items={bundle.schedules} />
            <Lines title="Channels" items={bundle.channels} />
            <Rules rules={bundle.rules} place={slug && webAppUrl('') !== null ? `/w/${encodeURIComponent(slug)}/policies` : null} />
          </div>
          <div className="flex flex-col gap-2 border-t border-border px-5 py-3">
            {error && (
              <p role="alert" className="text-[12px]/[16px] whitespace-pre-line text-status-danger">
                {error.text}
              </p>
            )}
            <div className="flex items-center gap-2">
              {taken ? (
                <span className="flex flex-1 items-center gap-1.5 text-[13px]/[18px] text-muted-foreground">
                  <CircleCheck className="size-4 text-status-success" /> Already in this workspace
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {slug && webAppUrl('') !== null && (taken || error?.web) && (
                <Button type="button" size="sm" className="text-[13px]/[18px]" variant="outline" onClick={web}>
                  Open in AgentArea <ExternalLink className="size-3.5" />
                </Button>
              )}
              {!taken && (
                <Button type="submit" size="sm" className="text-[13px]/[18px]" disabled={!ready || busy}>
                  {busy && <Loader2 className="animate-spin" />}
                  {signedIn ? (busy ? 'Installing…' : 'Install') : 'Sign in to install'}
                </Button>
              )}
            </div>
          </div>
        </form>
      )}
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="text-[13px]/[18px]">
      <h3 className="mb-1.5 text-[12px]/[16px] font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Lines({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <Part title={title}>
      <ul className="flex flex-col gap-1">
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </Part>
  );
}

/** What needs a yes, what is capped, what is never done. */
function Rules({ rules, place }: { rules: BundleRules; place?: string | null }) {
  const { asks, caps, never, others } = rules;
  if (!asks.length && !caps.length && !never.length && !others.length) return null;
  return (
    <Part title="Rules">
      <div className="flex flex-col gap-3">
        <RuleGroup title="Asks someone in the workspace first" hint="Whoever started the run, or an admin of the workspace, can approve it" rows={asks} />
        <RuleGroup title="Spending and usage" rows={caps} values />
        <RuleGroup title="Never" rows={never} />
        {others.length > 0 && (
          <ul className="flex flex-col gap-1">
            {others.map((x) => (
              <li key={x.text}>{x.text}</li>
            ))}
          </ul>
        )}
        {place && (
          <p className="text-[12px]/[16px] text-muted-foreground">
            An admin can change these after installing, in{' '}
            <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => void openWeb(place)}>
              Policies
            </button>
            .
          </p>
        )}
      </div>
    </Part>
  );
}

function RuleGroup({ title, hint, rows, values }: { title: string; hint?: string; rows: RuleRow[]; /** amounts: in a column at the right */ values?: boolean }) {
  if (!rows.length) return null;
  return (
    <div>
      <h4 title={hint} className="mb-1 text-[12px]/[16px] text-muted-foreground">
        {title}
      </h4>
      <ul className="flex flex-col gap-1">
        {rows.map((r, i) => {
          const who = r.all ? [r.all] : r.agents;
          const Mark = r.all ? Users : Bot;
          return (
            <li key={i} className="flex items-start gap-3">
              {who.length > 0 && (
                <ul className={cn('flex min-w-0 flex-col gap-1', values ? 'flex-1' : 'w-[38%] shrink-0')}>
                  {who.map((name) => (
                    <li key={name} title={name} className="flex items-center gap-2">
                      <Mark aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{name}</span>
                    </li>
                  ))}
                </ul>
              )}
              <ul className={cn('flex min-w-0 flex-col gap-1', !(values && who.length) && 'flex-1', values && who.length > 0 && 'max-w-[62%] text-right tabular-nums')}>
                {r.items.map((x) => (
                  <li key={x.text} title={x.full} className={cn(who.length > 0 && 'truncate')}>
                    {x.text}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Next({ installed, slug, onAgent }: { installed: Installed; slug?: string; onAgent: (agent: CatalogItem) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const place = slug && webAppUrl('') !== null ? `/w/${encodeURIComponent(slug)}` : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto scrollbar-sleek border-t border-border px-5 py-4">
      {installed.signIn.length > 0 && (
        <Part title="Sign in to these apps before the agents can use them">
          <ul className="flex flex-col gap-1.5">
            {installed.signIn.map((c) => (
              <li key={c.id} className="flex items-center gap-2">
                <span className="flex-1">{c.name}</span>
                {place && (
                  <Button size="xs" variant="outline" aria-label={`Sign in to ${c.name}`} onClick={() => void openWeb(`${place}/connections/${encodeURIComponent(c.id)}`)}>
                    Sign in <ExternalLink />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Part>
      )}
      <Part title="Agents">
        <ul className="flex flex-col gap-1.5">
          {installed.agents.map((a) => (
            <li key={a.id} className="flex items-center gap-2">
              <Bot className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="flex-1">{a.name}</span>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                aria-label={`Start a thread with ${a.name}`}
                onClick={() => {
                  setBusy(true);
                  void onAgent({ id: a.id, name: a.name }).finally(() => setBusy(false));
                }}
              >
                Start a thread
              </Button>
            </li>
          ))}
        </ul>
      </Part>
      {installed.off > 0 && (
        <p className="text-[13px]/[18px] text-muted-foreground">
          Schedules and channels are switched off for now.{' '}
          {place && (
            <button className="underline underline-offset-2 hover:text-foreground" onClick={() => void openWeb(`${place}/agents`)}>
              Turn them on in AgentArea
            </button>
          )}
        </p>
      )}
    </div>
  );
}
