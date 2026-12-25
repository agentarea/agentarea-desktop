import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Plus, RefreshCw, Search } from 'lucide-react';
import { EntityIcon } from '@/components/EntityIcon';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { StatusIndicator, type StatusKind } from '@/components/ui/status-indicator';
import { useAppStore } from '@/store';
import { listBundles, matchesBundle, type Bundle } from '@/lib/bundles';
import { browseCatalog, mergeWays, POPULAR_ENTRIES, type CatalogEntry, type CatalogKind, type CatalogPage, skillTitle } from '@/lib/catalog';
import { goTo, usePlaceIn } from '@/lib/history';
import { inPlace, lastKnown, readAgain, useLastKnown } from '@/lib/lastKnown';
import { RECOMMENDED } from '@/lib/registry';
import { cn } from '@/lib/utils';
import type { CatalogItem } from '@/data';
import { AddAppDialog } from './AddAppDialog';
import { AppDetails, AppsSection, EntryIcon, entryAbout, entryState, NeedsReview, titleOf, useAppEntries, useAppsScreen, type AppsData } from './AppsPanel';
import { BundleDialog, useBundleDialog } from './BundleDialog';
import { CatalogDetail, connectionsOf, useCatalogDetail } from './CatalogDetail';
import { CatalogHero } from './CatalogHero';

type Section = 'bundles' | 'connectors' | 'skills' | 'plugins';
/** What is open in the catalog; null is the overview. */
type Place = { section?: Section; installed?: true };

const SECTIONS: { value: 'all' | Section; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'bundles', label: 'Bundles' },
  { value: 'connectors', label: 'Connectors' },
  { value: 'skills', label: 'Skills' },
  { value: 'plugins', label: 'Plugins' },
];

/** Cards of a section on the overview. */
const FEW = 6;
/** Cards added at a time inside a section. */
const PAGE = 24;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const matches = (query: string, ...texts: (string | null | undefined)[]) =>
  texts.join(' ').toLowerCase().includes(query.trim().toLowerCase());
/** "human-resources" → "Human resources" */
const label = (category: string) => (category === 'hr' ? 'HR' : category === 'devops' ? 'DevOps' : category.charAt(0).toUpperCase() + category.slice(1).replace(/[-_]+/g, ' '));

/**
 * Everything agents can be given: bundles, connectors, skills and plugins. All
 * is an overview; each section lists the rest. It is the same before signing
 * in: choosing something is what asks to.
 */
export function CatalogView({
  onUseConnector,
  onUseSkill,
  onAgent,
}: {
  onUseConnector: (id: string) => Promise<void>;
  onUseSkill: (id: string) => Promise<void>;
  onAgent: (agent: CatalogItem) => Promise<void>;
}) {
  const place = usePlaceIn<Place>('catalog');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [categories, setCategories] = useState<CatalogPage['categories']>([]);
  const [adding, setAdding] = useState(false);
  const section = place?.section;
  const installed = !!place?.installed;

  const connection = useAppStore((s) => s.connection);
  const signedIn = useAppStore((s) => !!s.auth.user);
  const online = signedIn && connection === 'connected';
  const reconnect = useAppStore((s) => s.connect);
  const slug = useAppStore((s) => (s.auth.user && s.connection === 'connected' ? s.workspaces.find((w) => w.id === s.workspaceId)?.slug : undefined)) ?? null;
  const allMcps = useAppStore((s) => s.mcps);
  const allSkills = useAppStore((s) => s.skills);
  const agents = useAppStore((s) => s.agents);
  const mcps = online ? allMcps : [];
  const skills = online ? allSkills.filter((s) => !s.builtin) : [];

  const apps = useAppEntries(online, section === 'plugins' || installed);
  const detail = useAppsScreen((s) => s.detail);
  const openPlugin = detail ? apps.all.find((e) => e.id === detail) : undefined;
  const bundles = useBundles();
  const hasBundle = (b: Bundle) => online && agents.some((a) => a.bundle === b.name);
  const showBundle = useBundleDialog((s) => s.show);
  const show = useCatalogDetail((s) => s.show);

  // Something set up in the browser is there on the way back.
  useEffect(() => {
    if (!online) return;
    const reload = () => void useAppStore.getState().reloadConnectors().catch((e) => console.warn('reloading the workspace failed:', e));
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [online]);

  // Back may change the section as well as a click.
  useEffect(() => {
    setCategory(null);
    setCategories([]);
  }, [section]);
  const goSection = (to: 'all' | Section, only = installed) => {
    const next: Place = { ...(to !== 'all' && { section: to }), ...(only && { installed: true }) };
    goTo('catalog', next.section || next.installed ? next : null);
  };

  const bundleCards = (list: Bundle[]) => list.map((b) => <BundleCard key={b.name} bundle={b} installed={hasBundle(b)} onClick={() => showBundle(b)} />);
  const entryCards = (kind: CatalogKind, list: CatalogEntry[]) => {
    const names = new Map<string, number>();
    for (const e of list) names.set(e.name.toLowerCase(), (names.get(e.name.toLowerCase()) ?? 0) + 1);
    return list.map((e, i) => {
      const has = kind === 'connectors' ? connectionsOf(e, mcps).length > 0 : skills.some((s) => !!e.id && (s.catalogId === e.id || s.id === e.id));
      return (
        <Card
          key={e.id ?? `${i}${e.key}`}
          name={e.name}
          about={e.description}
          origin={names.get(e.name.toLowerCase())! > 1 ? e.origin : undefined}
          logo={<EntityIcon name={e.name} icons={e.icons} seed={e.key} className="size-8 rounded-md text-meta" />}
          state={has ? { kind: 'active', text: kind === 'connectors' ? 'Connected' : 'In this workspace' } : undefined}
          onClick={() => show({ kind, entry: e })}
        />
      );
    });
  };

  // What the workspace and this device already have, by section.
  const mine: Record<Section, ReactNode[]> = {
    connectors: mcps
      .filter((c) => matches(query, c.name, c.description))
      .map((c) => (
        <Card
          key={c.id}
          name={c.name}
          about={c.description ?? ''}
          logo={<EntityIcon name={c.name} icons={c.icons} fallback={c.fallback} seed={c.id} className="size-8 rounded-md text-meta" />}
          state={{ kind: 'active', text: 'Connected' }}
          onClick={() => show({ kind: 'connectors', entry: ownEntry(c, [{ id: c.id, name: c.name }]) })}
        />
      )),
    skills: skills
      // A copied skill is stored under its catalog name, "docx--owner-repo--1f2e".
      .map((s) => ({ ...s, name: skillTitle(s.name) }))
      .filter((s) => matches(query, s.name, s.description))
      .map((s) => (
        <Card
          key={s.id}
          name={s.name}
          about={s.description ?? ''}
          logo={<EntityIcon name={s.name} seed={s.id} className="size-8 rounded-md text-meta" />}
          state={{ kind: 'active', text: 'In this workspace' }}
          onClick={() => show({ kind: 'skills', entry: { ...ownEntry(s, []), id: s.id } })}
        />
      )),
    bundles: bundleCards((bundles.list ?? []).filter((b) => hasBundle(b) && matchesBundle(b, query))),
    plugins: [...apps.apps, ...apps.toolsOnly]
      .filter((e) => matches(query, titleOf(e), entryAbout(e)))
      .map((e) => {
        const state = entryState(e, apps);
        return (
          <Card
            key={e.id}
            name={titleOf(e)}
            about={entryAbout(e) ?? ''}
            logo={<EntryIcon entry={e} className="size-8" />}
            state={state}
            onClick={() => useAppsScreen.getState().show(e.id)}
          />
        );
      }),
  };
  const mineCount = mine.connectors.length + mine.bundles.length + mine.plugins.length + mine.skills.length;
  const review = apps.review.filter((e) => matches(query, titleOf(e)));

  if (openPlugin) return <AppDetails entry={openPlugin} onStopped={apps.onStopped} />;

  const offline = signedIn && connection !== 'connected' && (
    <p className="text-caption text-muted-foreground">
      {connection === 'connecting' ? (
        'Loading what is connected…'
      ) : (
        <>
          Offline: what the workspace has isn’t shown. <TextButton onClick={() => void reconnect()}>Try again</TextButton>
        </>
      )}
    </p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mx-auto flex w-full max-w-5xl shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-6 pt-1 pb-3">
        <SegmentedControl label="Sections" items={SECTIONS} value={section ?? 'all'} onChange={(s) => goSection(s)} />
        <div className="relative min-w-40 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={section ? `Search ${section}` : 'Search the catalog'}
            aria-label="Search the catalog"
            className="h-8 pl-8 text-compact md:text-compact"
          />
        </div>
        {section === 'plugins' ? (
          <Filter
            label="Everywhere"
            value={apps.filter === 'all' ? null : apps.filter}
            items={[
              { value: 'device', label: 'This device' },
              { value: 'workspace', label: 'Workspace' },
            ]}
            onChange={(v) => useAppsScreen.getState().setFilter((v ?? 'all') as AppsData['filter'])}
          />
        ) : (
          !installed && categories.length > 0 && (
            <Filter
              label="All categories"
              value={category}
              items={categories.map((c) => ({ value: c.value, label: label(c.value), count: c.count }))}
              onChange={setCategory}
            />
          )
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={installed}
          className={cn('text-muted-foreground', installed && 'bg-muted text-foreground')}
          onClick={() => goSection(section ?? 'all', !installed)}
        >
          <Check className={cn(!installed && 'opacity-40')} /> Installed
        </Button>
        {section === 'plugins' && (
          <>
            <Button size="icon-sm" variant="ghost" aria-label="Refresh" title="Refresh" disabled={apps.loading} onClick={apps.refresh}>
              <RefreshCw className={cn(apps.loading && 'animate-spin')} />
            </Button>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus /> Add plugin
            </Button>
          </>
        )}
      </div>

      <div data-scroll="catalog" className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
        <div className="mx-auto flex max-w-5xl flex-col gap-7 px-6 pt-1 pb-10">
          {!section && !installed && !query.trim() && <CatalogHero own={mcps} />}
          {offline}
          {section !== 'plugins' && (!section || installed) && review.length > 0 && <NeedsReview entries={review} reviewOf={apps.reviewOf} />}

          {installed && section !== 'plugins' ? (
            <>
              {(section ? [section] : (['connectors', 'plugins', 'bundles', 'skills'] as const)).map(
                (s) =>
                  mine[s].length > 0 && (
                    <Cards key={s} title={SECTIONS.find((x) => x.value === s)!.label} count={mine[s].length}>
                      {mine[s]}
                    </Cards>
                  ),
              )}
              {(section ? mine[section].length : mineCount + review.length) === 0 && (
                <Empty>
                  {query.trim()
                    ? `Nothing installed matches “${query.trim()}”.`
                    : signedIn || !section
                      ? 'Nothing here yet. Turn off Installed to see what there is.'
                      : 'What your workspace has shows up here once you sign in.'}
                </Empty>
              )}
            </>
          ) : section === 'plugins' ? (
            <>
              <AppsSection data={apps} query={query} />
              {!installed && apps.filter !== 'workspace' && <RecommendedPlugins data={apps} query={query} title="Available for this device" />}
              {query.trim() &&
                ![...apps.review, ...apps.apps, ...apps.toolsOnly].some((e) => matches(query, titleOf(e), entryAbout(e))) &&
                (installed || !recommended(apps, query).length) && <Empty>No plugins match “{query.trim()}”.</Empty>}
            </>
          ) : section === 'bundles' ? (
            <BundleSection bundles={bundles} query={query} category={category} onCategories={setCategories} cards={bundleCards} />
          ) : section ? (
            <BrowseSection
              key={section}
              kind={section}
              slug={slug}
              query={query}
              category={category}
              onCategories={setCategories}
              cards={(list) => entryCards(section, list)}
            />
          ) : (
            <>
              {mineCount > 0 && (
                <Cards title="Installed" count={mineCount} onAll={mineCount > FEW ? () => goSection('all', true) : undefined}>
                  {[...mine.connectors, ...mine.plugins, ...mine.bundles, ...mine.skills].slice(0, FEW)}
                </Cards>
              )}
              <Overview
                query={query}
                slug={slug}
                bundles={bundles}
                bundleCards={bundleCards}
                entryCards={entryCards}
                fresh={(e) => !connectionsOf(e, mcps).length}
                onSection={(s) => goSection(s, false)}
                plugins={apps}
                empty={mineCount === 0}
              />
            </>
          )}
        </div>
      </div>
      <AddAppDialog open={adding} onOpenChange={setAdding} />
      <BundleDialog onAgent={onAgent} />
      <CatalogDetail onUseConnector={onUseConnector} onUseSkill={onUseSkill} />
    </div>
  );
}

const ownEntry = (c: CatalogItem, connections: CatalogEntry['connections']): CatalogEntry => ({
  id: null,
  key: c.id,
  name: c.name,
  description: c.description ?? '',
  icons: c.icons ?? [],
  category: null,
  inApp: true,
  source: c.id,
  endpoint: null,
  logo: null,
  origin: '',
  variants: [],
  connections,
  facts: [],
  needs: [],
  link: null,
});

/** The first few of each section, or of what the search finds in it. */
function Overview({ query, slug, bundles, bundleCards, entryCards, fresh, onSection, plugins, empty }: {
  query: string;
  slug: string | null;
  bundles: ReturnType<typeof useBundles>;
  bundleCards: (list: Bundle[]) => ReactNode[];
  entryCards: (kind: CatalogKind, list: CatalogEntry[]) => ReactNode[];
  /** not connected yet */
  fresh: (e: CatalogEntry) => boolean;
  onSection: (s: Section) => void;
  plugins: AppsData;
  /** nothing installed is shown above */
  empty: boolean;
}) {
  // Enough to fill the row with what isn't connected yet.
  const connectors = useBrowse('connectors', slug, query, null, PAGE);
  const skills = useBrowse('skills', slug, query, null, FEW);
  const searching = !!query.trim();
  const teams = bundles.list?.filter((b) => matchesBundle(b, query));
  const popular = connectors.items ?? (searching ? null : POPULAR_ENTRIES);
  const available = recommended(plugins, query);
  const nothing =
    searching && empty && teams?.length === 0 && connectors.items?.length === 0 && skills.items?.length === 0 && available.length === 0;
  return (
    <>
      <Block title="Bundles" about="Ready-made agents with their skills, connectors and limits" total={teams?.length} error={bundles.error} onRetry={bundles.retry} onAll={() => onSection('bundles')}>
        {teams && bundleCards(teams.slice(0, FEW))}
      </Block>
      <Block title="Connectors" about="Apps and services your agents can use" total={connectors.total} error={connectors.error} onRetry={connectors.retry} onAll={() => onSection('connectors')}>
        {popular && entryCards('connectors', (searching ? popular : popular.filter(fresh)).slice(0, FEW))}
      </Block>
      <Block title="Skills" about="Instructions agents follow for a kind of task" total={skills.total} error={skills.error} onRetry={skills.retry} onAll={() => onSection('skills')}>
        {skills.items && entryCards('skills', skills.items.slice(0, FEW))}
      </Block>
      <Block title="Plugins" about="Small apps with a window of their own" total={available.length} error={null} onRetry={() => {}} onAll={() => onSection('plugins')}>
        {available.slice(0, FEW).map((s) => (
          <PluginCard key={s.id} spec={s} />
        ))}
      </Block>
      {nothing && <Empty>Nothing matches “{query.trim()}”.</Empty>}
    </>
  );
}

function Block({ title, about, total, error, onRetry, onAll, children }: {
  title: string;
  about: string;
  total?: number;
  error: string | null;
  onRetry: () => void;
  onAll: () => void;
  /** null while loading */
  children: ReactNode[] | null | undefined;
}) {
  if (!children && error)
    return (
      <Cards title={title}>
        <Problem text={error} onRetry={onRetry} />
      </Cards>
    );
  if (children?.length === 0) return null;
  return (
    <Cards title={title} about={about} count={total} onAll={onAll}>
      {children ?? <Skeletons n={FEW} />}
    </Cards>
  );
}

function BundleSection({ bundles, query, category, onCategories, cards }: {
  bundles: ReturnType<typeof useBundles>;
  query: string;
  category: string | null;
  onCategories: (c: CatalogPage['categories']) => void;
  cards: (list: Bundle[]) => ReactNode[];
}) {
  const [shown, setShown] = useState(PAGE);
  const found = bundles.list?.filter((b) => matchesBundle(b, query));
  useEffect(() => {
    const counts = new Map<string, number>();
    for (const b of bundles.list ?? []) {
      const c = b.spec.metadata?.category;
      if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    onCategories([...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count));
  }, [bundles.list, onCategories]);
  if (bundles.error) return <Problem text={bundles.error} onRetry={bundles.retry} />;
  const list = found?.filter((b) => !category || b.spec.metadata?.category === category);
  if (!list) return <Grid><Skeletons n={PAGE / 2} /></Grid>;
  if (!list.length) return <Empty>{query.trim() ? `No bundle matches “${query.trim()}”.` : 'No bundles in this category.'}</Empty>;
  return (
    <>
      <Grid>{cards(list.slice(0, shown))}</Grid>
      <More shown={Math.min(shown, list.length)} total={list.length} onMore={() => setShown((n) => n + PAGE)} />
    </>
  );
}

function BrowseSection({ kind, slug, query, category, onCategories, cards }: {
  kind: CatalogKind;
  slug: string | null;
  query: string;
  category: string | null;
  onCategories: (c: CatalogPage['categories']) => void;
  cards: (list: CatalogEntry[]) => ReactNode[];
}) {
  const { items, loaded, total, categories, busy, error, retry, more } = useBrowse(kind, slug, query, category, PAGE);
  // The categories of the whole section stay to choose from while one is picked.
  useEffect(() => {
    if (categories && !category) onCategories(categories);
  }, [categories, category, onCategories]);
  if (!items) return error ? <Problem text={error} onRetry={retry} /> : <Grid><Skeletons n={PAGE / 2} /></Grid>;
  if (!items.length) return <Empty>{query.trim() ? `No ${kind} match “${query.trim()}”.` : `No ${kind} here.`}</Empty>;
  return (
    <>
      <Grid>{cards(items)}</Grid>
      {error && <Problem text={error} onRetry={more} />}
      {!error && <More shown={loaded} total={total ?? loaded} cards={items.length} busy={busy} onMore={more} />}
    </>
  );
}

/** A section of the catalog, a page at a time. */
function useBrowse(kind: CatalogKind, slug: string | null, query: string, category: string | null, limit: number) {
  const [page, setPage] = useState<(CatalogPage & { of: string; offset: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const of = JSON.stringify([kind, slug, query.trim(), category]);
  // What was searched for isn't kept.
  const kept = query.trim() ? null : `catalog:${JSON.stringify([kind, category, limit])}`;
  const known = useLastKnown<CatalogPage>(page?.of === of ? null : kept, slug ?? '');
  const current = useRef(of);
  current.current = of;
  useEffect(() => {
    let live = true;
    setError(null);
    setBusy(false);
    const read = () => browseCatalog(kind, { slug, query, category, offset: 0, limit });
    const before = kept ? lastKnown<CatalogPage>(kept, slug ?? '') : undefined;
    const t = setTimeout(
      () =>
        (kept ? readAgain(kept, slug ?? '', read) : read()).then(
          (got) =>
            live &&
            setPage((p) => {
              // More pages were added to what was known: that stays till the next visit.
              if (p?.of === of && p.offset > limit) return p;
              const shown = (p?.of === of ? p.items : before?.items) ?? [];
              return { ...got, of, items: inPlace(shown, got.items, (x) => x.id ?? x.key), offset: got.items.length };
            }),
          (e) => live && !before && setError(message(e)),
        ),
      query.trim() ? 200 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [of, limit, attempt]);
  const here = useMemo(() => (page?.of === of ? page : known ? { ...known, of, offset: known.items.length } : null), [page, known, of]);
  const more = useCallback(() => {
    if (!here || busy) return;
    setBusy(true);
    setError(null);
    browseCatalog(kind, { slug, query, category, offset: here.offset, limit })
      .then(
        (got) => {
          if (current.current !== of) return;
          const seen = new Set(here.items.map((x) => x.id ?? x.key));
          setPage({
            ...here,
            // An empty page is the end, whatever the count said.
            total: got.items.length ? got.total : here.items.length,
            offset: here.offset + got.items.length,
            items: [...here.items, ...got.items.filter((x) => !seen.has(x.id ?? x.key))],
          });
        },
        (e) => current.current === of && setError(message(e)),
      )
      .finally(() => current.current === of && setBusy(false));
  }, [here, busy, of, limit]);
  // Ways to connect one service may come on different pages.
  const items = useMemo(() => (here && kind === 'connectors' ? mergeWays(here.items) : (here?.items ?? null)), [here, kind]);
  return { items, loaded: here?.offset ?? 0, total: here?.total, categories: here?.categories, busy, error, retry: () => setAttempt((n) => n + 1), more };
}

function useBundles() {
  const [list, setList] = useState<Bundle[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    listBundles().then(
      (l) => live && setList(l),
      (e) => live && setError(message(e)),
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  return { list, error, retry: () => setAttempt((n) => n + 1) };
}

/** Recommended servers this device doesn't have yet. */
const recommended = (data: AppsData, query: string) =>
  RECOMMENDED.filter((s) => !data.servers.some((x) => x.id === s.id) && matches(query, s.name, s.description));

function RecommendedPlugins({ data, query, title }: { data: AppsData; query: string; title: string }) {
  const list = recommended(data, query);
  if (!list.length) return null;
  return (
    <Cards title={title} count={list.length}>
      {list.map((s) => (
        <PluginCard key={s.id} spec={s} />
      ))}
    </Cards>
  );
}

function PluginCard({ spec }: { spec: (typeof RECOMMENDED)[number] }) {
  return (
    <Card
      name={spec.name}
      about={spec.description ?? ''}
      logo={<EntityIcon name={spec.name} icons={spec.icons} seed={spec.id} className="size-8 rounded-md text-meta" />}
      onClick={() => useCatalogDetail.getState().show({ kind: 'server', spec })}
    />
  );
}

/* ── Parts ── */

function Filter({ label: all, value, items, onChange }: {
  label: string;
  value: string | null;
  items: { value: string; label: string; count?: number }[];
  onChange: (v: string | null) => void;
}) {
  const row = (v: string | null, text: string, count?: number) => (
    <DropdownMenuItem key={text} onSelect={() => onChange(v)}>
      <Check className={cn('size-3.5', v !== value && 'invisible')} />
      <span className="flex-1">{text}</span>
      {count !== undefined && <span className="text-meta text-muted-foreground tabular-nums">{count}</span>}
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" className={cn(!value && 'text-muted-foreground')}>
          {items.find((x) => x.value === value)?.label ?? (value ? label(value) : all)} <ChevronDown className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 min-w-48 overflow-y-auto">
        {row(null, all)}
        {items.map((x) => row(x.value, x.label, x.count))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className="text-link hover:underline" onClick={onClick}>
      {children}
    </button>
  );
}

function Problem({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <p role="alert" className="text-compact text-muted-foreground">
      {text}. <TextButton onClick={onRetry}>Try again</TextButton>
    </p>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="py-6 text-center text-compact text-muted-foreground">{children}</p>;

const Grid = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2.5">{children}</div>
);

const Skeletons = ({ n }: { n: number }) => (
  <>
    {Array.from({ length: n }, (_, i) => (
      <div key={i} className="h-[92px] animate-pulse rounded-lg bg-muted" />
    ))}
  </>
);

/** `cards`: what the loaded items came to, some being one card. */
function More({ shown, total, cards = total, busy, onMore }: { shown: number; total: number; cards?: number; busy?: boolean; onMore: () => void }) {
  return (
    <div className="flex items-center justify-center gap-3 text-caption text-muted-foreground tabular-nums">
      {shown < total ? `${shown} of ${total.toLocaleString('en-US')}` : `That’s all ${cards.toLocaleString('en-US')}`}
      {shown < total && (
        <Button size="sm" variant="outline" disabled={busy} onClick={onMore}>
          Show more
        </Button>
      )}
    </div>
  );
}

function Cards({ title, about, count, onAll, children }: { title: string; about?: string; count?: number; onAll?: () => void; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-2">
        <h2 className="shrink-0 text-section">{title}</h2>
        {about && <p className="min-w-0 truncate text-caption text-muted-foreground">{about}</p>}
        {onAll ? (
          <button className="ml-auto shrink-0 text-caption text-link tabular-nums hover:underline" onClick={onAll}>
            See all{count ? ` ${count.toLocaleString('en-US')}` : ''}
          </button>
        ) : (
          count !== undefined && <span className="text-caption text-muted-foreground tabular-nums">{count}</span>
        )}
      </div>
      <Grid>{children}</Grid>
    </section>
  );
}

const CARD =
  'flex min-h-[92px] cursor-pointer gap-3 rounded-lg border border-border bg-card p-3.5 text-left text-card-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring';

function Card({ name, about, origin, logo, state, onClick }: {
  name: string;
  /** tells it from another card of the same name */
  origin?: string;
  about: string;
  logo: ReactNode;
  state?: { kind: StatusKind; text: string };
  onClick: () => void;
}) {
  return (
    <button onClick={onClick} className={CARD}>
      <span aria-hidden className="contents">
        {logo}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-control">{name}</span>
        {origin && <span className="truncate text-caption">{origin}</span>}
        <span className={cn('mt-0.5 text-caption text-muted-foreground', state || origin ? 'line-clamp-1' : 'line-clamp-2')}>{about}</span>
        {state && (
          <StatusIndicator kind={state.kind} className="mt-auto pt-1.5 text-caption">
            {state.text}
          </StatusIndicator>
        )}
      </span>
    </button>
  );
}

function BundleCard({ bundle: b, installed, onClick }: { bundle: Bundle; installed: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className={cn(CARD, 'flex-col gap-0')}>
      <span className="block w-full truncate text-control">{b.title}</span>
      <span className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">{b.description}</span>
      <span className="mt-auto flex w-full items-center gap-1 pt-3 text-caption text-muted-foreground tabular-nums">
        {b.apps.map((a) => (
          <EntityIcon key={a.name} name={a.name} icons={a.icons} />
        ))}
        <span className="ml-auto">
          {installed ? <StatusIndicator kind="active">Installed</StatusIndicator> : b.agents.length === 1 ? '1 agent' : `${b.agents.length} agents`}
        </span>
      </span>
    </button>
  );
}
