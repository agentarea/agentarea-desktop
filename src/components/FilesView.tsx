import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { AppWindow, ArrowLeft, Code, ExternalLink, Folder, FolderSearch, Loader2, RotateCw, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { cloudListing, cloudRead, cloudRef, forgetListing, projectNames } from '@/lib/cloudFiles';
import type { Listing } from '@/lib/cloudPaths';
import { buildTree, openRows, own, parentsOf, searchRows } from '@/lib/fileTree';
import { webAppUrl } from '@/lib/config';
import { forget, goTo, goUp, usePlaceIn } from '@/lib/history';
import { usePanes } from '@/lib/panes';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { LinksOff } from './FileChip';
import { FileTree } from './FileTree';
import { HtmlPage } from './HtmlPage';
import { Offline } from './Offline';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const OPEN_KEY = 'aa.files.open';
const WIDTH_KEY = 'aa.files.width';
const CHANGED_AFTER_MS = 300;
const STUCK_AFTER_MS = 15_000;
const WIDTH = { min: 220, usual: 300, max: 560 };

/** The folders left open, by workspace. */
function loadOpen(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/** Where a tree of files comes from. */
export interface FileSource {
  /** what the open folders are kept under */
  key: string;
  /** whose they are, in words */
  of: string;
  /** `open`: the folders to look into, where not all are read at once */
  list: (open: ReadonlySet<string>) => Promise<Listing>;
  /** only the open folders are read: opening one reads it */
  byFolder?: boolean;
  read: (path: string, max?: number) => Promise<string | { image: string }>;
  /** outside the app, or with `reveal` in Finder */
  open?: (path: string, reveal: boolean) => Promise<void>;
  /** what to call folders instead of their path */
  names?: () => Promise<Record<string, string>>;
  /** the next list is a new one */
  forget?: () => void;
  /** where the file is on the web */
  web?: (path: string) => string | null;
  /** its HTML files are shown as pages, which read what this workspace has */
  pagesOf?: string;
  /** with no file open */
  about: string;
  none: string;
}

export const workspaceSource = (w: { id: string; slug?: string; name: string }, place?: string): FileSource => ({
  key: w.id,
  of: w.name,
  list: () => cloudListing(place),
  read: (path, max) => cloudRead('', path, max, place),
  names: () => projectNames(place),
  forget: forgetListing,
  web: (path) => (w.slug ? webAppUrl(`/w/${encodeURIComponent(w.slug)}/files?file=${encodeURIComponent(path)}`) : null),
  pagesOf: w.slug,
  about: `Shared by everyone in ${w.name}. Every agent can read these files, in any thread.`,
  none: 'No files yet. Add them in AgentArea and every agent here can read them.',
});

/** The workspace's files, the ones every agent can read. */
export function FilesView({ onUse }: { onUse: (ref: string) => Promise<void> }) {
  const connected = useAppStore((s) => s.connection === 'connected');
  const id = useAppStore((s) => s.workspaceId ?? '');
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.slug);
  const name = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.name ?? 'Workspace');
  const source = useMemo(() => workspaceSource({ id, slug, name }), [id, slug, name]);
  const file = usePlaceIn<string>('files');
  if (!connected) return <Offline what="files" icon={Folder} about="Files shared by your workspace. Open one, or put it into a thread for the agent to read." />;
  return (
    <FileBrowser
      source={source}
      file={file}
      onOpen={(path) => goTo('files', path)}
      onBack={() => goUp('files')}
      // Deleted since: Back passes over them. A cut list doesn't say.
      onListed={(l) => {
        const there = new Set(l.files.map((f) => f.path));
        if (!l.truncated) forget('files', (path) => !there.has(path as string));
      }}
      onUse={onUse}
    />
  );
}

/** Files as a tree on the left with the open one beside it, or one at a time where it is narrow. */
export function FileBrowser({
  source,
  file,
  onOpen,
  onBack,
  onListed,
  onUse,
  changed,
}: {
  source: FileSource;
  /** the files are listed again when it changes */
  changed?: unknown;
  file: string | null;
  onOpen: (path: string) => void;
  onBack: () => void;
  onListed?: (listing: Listing) => void;
  onUse?: (ref: string) => Promise<void>;
}) {
  const connections = useAppStore((s) => s.mcps);
  const [listing, setListing] = useState<Listing | null>(null);
  const [projects, setProjects] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [again, setAgain] = useState(0);
  const [open, setOpen] = useState(() => new Set(loadOpen()[source.key] ?? []));
  const [query, setQuery] = useState('');
  /** folders toggled while searching, forgotten with the search */
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [width, setWidth] = useState(() => {
    const w = Number(localStorage.getItem(WIDTH_KEY));
    return w >= WIDTH.min && w <= WIDTH.max ? w : WIDTH.usual;
  });

  // Those of the open file too, so that it is seen to change.
  const read = useMemo(
    () => (source.byFolder ? [...new Set([...open, ...flipped, ...(file ? parentsOf(file) : [])])].sort().join('\0') : ''),
    [source, open, flipped, file],
  );
  /** One list at a time: what is asked for meanwhile waits for it, and only the last of that is done. */
  const lists = useMemo(() => ({ live: false, busy: false, n: 0, since: 0, next: null as (() => void) | null }), [source]);
  useEffect(() => {
    lists.live = true;
    return () => {
      lists.live = false;
      lists.next = null;
    };
  }, [lists]);
  useEffect(() => {
    // The names only label folders: the files show without them.
    source.names?.().then(
      (names) => lists.live && setProjects(names),
      () => {},
    );
    const list = () => {
      const n = ++lists.n;
      lists.busy = true;
      lists.since = Date.now();
      setLoading(true);
      source
        .list(new Set(read.split('\0')))
        .then(
          (l) => {
            if (!lists.live || n !== lists.n) return;
            setListing(l);
            listed.current?.(l);
            setError(null);
          },
          (e) => lists.live && n === lists.n && setError(errorText(e)),
        )
        .finally(() => {
          if (n !== lists.n) return;
          lists.busy = false;
          const { next } = lists;
          lists.next = null;
          if (next) next();
          else if (lists.live) setLoading(false);
        });
    };
    // One that never answers doesn't hold up the rest.
    if (lists.busy && Date.now() - lists.since < STUCK_AFTER_MS) lists.next = list;
    else list();
  }, [source, lists, again, read]);

  // A burst of changes is one look; so is coming back from the editor, where a file may have been saved.
  const soon = useRef<ReturnType<typeof setTimeout>>(undefined);
  const look = useCallback(() => {
    soon.current ??= setTimeout(() => {
      soon.current = undefined;
      setAgain((n) => n + 1);
    }, CHANGED_AFTER_MS);
  }, []);
  const seen = useRef(changed);
  useEffect(() => {
    if (seen.current !== changed) look();
    seen.current = changed;
  }, [changed, look]);
  useEffect(() => {
    if (source.byFolder) window.addEventListener('focus', look);
    return () => {
      window.removeEventListener('focus', look);
      clearTimeout(soon.current);
      soon.current = undefined;
    };
  }, [source, look]);

  const listed = useRef(onListed);
  listed.current = onListed;
  const names = useMemo(() => ({ ...projects, ...Object.fromEntries(connections.map((c) => [`apps/${c.id}`, c.name])) }), [projects, connections]);
  const tree = useMemo(() => (listing ? buildTree(listing, names) : []), [listing, names]);
  const version = listing?.files.find((f) => f.path === file)?.last_modified ?? '';
  const searching = query.trim() !== '';
  const rows = useMemo(() => (searching ? searchRows(tree, query, flipped) : openRows(tree, open)), [tree, searching, query, flipped, open]);

  const keepOpen = (next: Set<string>) => {
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify({ ...loadOpen(), [source.key]: [...next] }));
    } catch {
      /* best-effort */
    }
  };
  const flip = (set: ReadonlySet<string>, id: string) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const refresh = () => {
    source.forget?.();
    setAgain((n) => n + 1);
  };
  const resize = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    let w = width;
    // Under the capture layer an HTML page's frame can't keep the pointer.
    usePanes.getState().setResizing('row');
    document.body.classList.add('pane-resizing-row');
    const move = (ev: PointerEvent) => setWidth((w = Math.min(WIDTH.max, Math.max(WIDTH.min, width + ev.clientX - x0))));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      usePanes.getState().setResizing(null);
      document.body.classList.remove('pane-resizing-row');
      localStorage.setItem(WIDTH_KEY, String(w));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return (
    <div className="@container flex min-h-0 flex-1 flex-col border-t border-border">
      <div className="flex min-h-0 flex-1">
        <div
          style={{ '--tree': `${width}px` } as CSSProperties}
          className={cn('min-h-0 w-full shrink-0 flex-col @3xl:flex @3xl:w-(--tree)', file ? 'hidden' : 'flex')}
        >
          <div className="flex shrink-0 items-center gap-1 p-2">
            <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-card px-2 focus-within:border-ring">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="search"
                aria-label="Search files"
                placeholder={source.byFolder ? 'Search open folders' : 'Search files'}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setFlipped(new Set());
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && query) setQuery('');
                  else if (e.key === 'ArrowDown') e.currentTarget.closest('.flex-col')?.querySelector<HTMLElement>('[role=tree]')?.focus();
                  else return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
                className="min-w-0 flex-1 bg-transparent text-compact outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
              />
              {query && (
                <button aria-label="Clear search" onClick={() => setQuery('')} className="shrink-0 text-muted-foreground hover:text-foreground">
                  <X className="size-3.5" />
                </button>
              )}
            </label>
            <Button size="icon-xs" variant="ghost" aria-label="Refresh" onClick={refresh}>
              <RotateCw className={cn(loading && 'motion-safe:animate-spin')} />
            </Button>
          </div>
          {error && (
            <div role="alert" className="flex items-start gap-2 px-3 pb-2 text-caption">
              <span className="min-w-0 flex-1 break-words text-status-danger">{listing ? `Not refreshed: ${error}` : error}</span>
              {!loading && (
                <Button size="xs" variant="ghost" onClick={refresh}>
                  Try again
                </Button>
              )}
            </div>
          )}
          {!listing ? (
            !error && <TreeSkeleton />
          ) : rows.length > 0 ? (
            <FileTree
              // The whole tree comes back at the open file, not where the matches were.
              key={String(searching)}
              rows={rows}
              label={`Files of ${source.of}`}
              selected={file}
              onOpen={(path) => {
                onOpen(path);
                const closed = parentsOf(path).filter((id) => !open.has(id));
                if (closed.length) keepOpen(new Set([...open, ...closed]));
              }}
              onToggle={(node) => (searching ? setFlipped(flip(flipped, node.id)) : keepOpen(flip(open, node.id)))}
            />
          ) : (
            <p className="px-6 py-10 text-center text-caption text-pretty text-muted-foreground">
              {searching ? `Nothing ${source.byFolder ? 'in the open folders ' : ''}is named “${query.trim()}”` : source.none}
            </p>
          )}
          {listing?.notes?.[''] && <p className="shrink-0 border-t border-border px-3 py-2 text-caption text-muted-foreground">{listing.notes['']}</p>}
          {listing?.truncated && (
            <p className="shrink-0 border-t border-border px-3 py-2 text-caption text-muted-foreground">
              Only the first {listing.files.length.toLocaleString('en-US')} files are listed.
            </p>
          )}
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the tree"
          title="Drag to resize · double-click to reset"
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={WIDTH.min}
          aria-valuemax={WIDTH.max}
          onKeyDown={(e) => {
            const by = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
            if (!by || e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            const w = Math.min(WIDTH.max, Math.max(WIDTH.min, width + by));
            setWidth(w);
            localStorage.setItem(WIDTH_KEY, String(w));
          }}
          onPointerDown={resize}
          onDoubleClick={() => {
            setWidth(WIDTH.usual);
            localStorage.removeItem(WIDTH_KEY);
          }}
          className="relative hidden w-px shrink-0 cursor-col-resize bg-border before:absolute before:inset-y-0 before:-left-1 before:w-2.5 hover:bg-ring focus-visible:bg-ring focus-visible:outline-2 focus-visible:outline-ring @3xl:block"
        />
        <div className={cn('min-h-0 min-w-0 flex-1 flex-col @3xl:flex', file ? 'flex' : 'hidden')}>
          {file ? (
            <OpenFile
              // Read again when a refresh finds it changed.
              key={source.byFolder ? file : `${file}|${version}`}
              version={version}
              path={file}
              source={source}
              names={names}
              onBack={onBack}
              onUse={onUse}
            />
          ) : (
            <div className="m-auto flex max-w-xs flex-col items-center px-6 text-center">
              <Folder className="size-5 text-muted-foreground" strokeWidth={1.75} />
              <p className="mt-3 text-control">No file open</p>
              <p className="mt-1 text-caption text-pretty text-muted-foreground">{source.about}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The shape of the tree while it loads. */
function TreeSkeleton() {
  return (
    <div aria-label="Loading files" role="status" className="flex flex-col px-2">
      {[0, 1, 1, 0, 0, 1].map((depth, i) => (
        <div key={i} className="flex h-7 items-center gap-2" style={{ paddingLeft: depth * 16 + 26 }}>
          <span className="size-4 rounded-sm bg-muted motion-safe:animate-pulse" />
          <span className="h-3 rounded-sm bg-muted motion-safe:animate-pulse" style={{ width: 88 + ((i * 37) % 70) }} />
        </div>
      ))}
    </div>
  );
}

function UseButton({ path, onUse }: { path: string; onUse: (ref: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="xs"
      className="shrink-0"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void onUse(cloudRef('', path)).finally(() => setBusy(false));
      }}
    >
      {busy && <Loader2 className="animate-spin" />}
      Use in thread
    </Button>
  );
}

const isPage = (path: string) => /\.html?$/i.test(path);
/** Pages carry their images and fonts inside. */
const MAX_PAGE = 8 << 20;

/** What is in the file, once it is read; read again when `version` changes, with the old shown until then. */
function useContent(source: FileSource, path: string, version: string, max?: number) {
  const [content, setContent] = useState<string | { image: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    source.read(path, max).then(
      (c) => {
        if (!live) return;
        setContent(c);
        setError(null);
      },
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [source, path, version, max]);
  return { content, error };
}

const Note = ({ children }: { children: ReactNode }) => <p className="text-compact text-muted-foreground">{children}</p>;

/** The open file: where it is, what can be done with it, and its content. An HTML file is shown as the page it is, or its source. */
function OpenFile({
  path,
  version,
  source: files,
  names,
  onBack,
  onUse,
}: {
  path: string;
  version: string;
  source: FileSource;
  names: Record<string, string>;
  onBack: () => void;
  onUse?: (ref: string) => Promise<void>;
}) {
  const slug = files.pagesOf;
  const page = !!slug && isPage(path);
  const { content, error } = useContent(files, path, version, page ? MAX_PAGE : undefined);
  const text = typeof content === 'string' ? content : null;
  // As an image an SVG runs nothing and loads nothing.
  const drawing = !!files.open && text !== null && /\.svg$/i.test(path);
  const image = content && typeof content === 'object' ? content.image : drawing ? `data:image/svg+xml,${encodeURIComponent(text)}` : null;
  const [failed, setFailed] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  const web = files.web?.(path) ?? null;
  const folders = parentsOf(path).map((id) => own(names, id.slice(0, -1)) ?? id.slice(id.lastIndexOf('/', id.length - 2) + 1, -1));
  const name = path.slice(path.lastIndexOf('/') + 1);
  const openIt = (reveal: boolean) => {
    setFailed(null);
    files.open?.(path, reveal).catch((e) => setFailed(errorText(e)));
  };
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5">
        <Button size="icon-xs" variant="ghost" aria-label="Back to files" className="@3xl:hidden" onClick={onBack}>
          <ArrowLeft />
        </Button>
        <div title={path} className="flex min-w-32 flex-1 text-compact">
          {folders.length > 0 && <span className="min-w-0 shrink-[9] truncate text-muted-foreground">{folders.join(' / ')}</span>}
          {folders.length > 0 && <span className="shrink-0 px-1 text-muted-foreground">/</span>}
          <span className="min-w-0 truncate font-medium">{name}</span>
        </div>
        {page && (
          <Button size="xs" variant="ghost" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? <AppWindow /> : <Code />} {source ? 'Page' : 'Source'}
          </Button>
        )}
        {drawing && (
          <Button size="xs" variant="ghost" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? <AppWindow /> : <Code />} {source ? 'Image' : 'Source'}
          </Button>
        )}
        {files.open && (
          <>
            <Button size="xs" variant="ghost" title="Open. Scripts, programs and unknown kinds are only shown in their folder." onClick={() => openIt(false)}>
              Open <ExternalLink />
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="Show in folder" title="Show in folder" onClick={() => openIt(true)}>
              <FolderSearch />
            </Button>
          </>
        )}
        {web && (
          <Button size="xs" variant="ghost" onClick={() => void import('@tauri-apps/plugin-opener').then((o) => o.openUrl(web))}>
            Open in AgentArea <ExternalLink />
          </Button>
        )}
        {onUse && <UseButton path={path} onUse={onUse} />}
      </div>
      {failed && (
        <p role="alert" className="shrink-0 border-b border-border px-3 py-1.5 text-caption break-words text-status-danger">
          Not opened: {failed}
        </p>
      )}
      {page && text !== null && slug && (
        // Kept while its source is looked at: the page and the answer to what it may read stay.
        <div className={cn('flex min-h-0 flex-1 flex-col', source && 'hidden')}>
          <HtmlPage html={text} title={name} slug={slug} />
        </div>
      )}
      {(!page || source || text === null) && (
        <div data-scroll={`file:${path}`} className="min-h-0 flex-1 overflow-y-auto px-6 py-4 scrollbar-sleek">
          {error ? (
            <Note>No preview: {error}</Note>
          ) : image && !source ? (
            <img src={image} alt={name} className="mx-auto max-w-full rounded-sm" />
          ) : text === null ? (
            <Note>Loading…</Note>
          ) : /\.(md|markdown|mdx)$/i.test(path) ? (
            // A folder may hold anyone's files: their links don't open things on this computer.
            <LinksOff value={!!files.open}>
              <Markdown text={text} className="max-w-3xl text-body leading-relaxed" />
            </LinksOff>
          ) : (
            <pre className="font-mono text-caption leading-relaxed break-words whitespace-pre-wrap">{text}</pre>
          )}
        </div>
      )}
    </>
  );
}
