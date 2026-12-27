/** Search over thread titles and messages, in the sidebar in place of its sections. */
import { useEffect, useState } from 'react';
import { Search, X } from 'lucide-react';
import { RunnerBadge } from '@/assets/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { searchThreads, type ThreadHit } from '@/lib/threads';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

const TYPING_MS = 150;

export function ThreadSearchField({ query, onChange }: { query: string; onChange: (q: string) => void }) {
  return (
    <div className="relative mt-1.5 mb-1">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !query) return;
          e.preventDefault();
          onChange('');
        }}
        aria-label="Search threads"
        placeholder="Search threads"
        className="h-8 px-8 text-[13px] md:text-[13px]"
      />
      {query && (
        <button
          onClick={() => onChange('')}
          aria-label="Clear search"
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

/** Text with its matches (U+0002 … U+0003) marked. */
function Marked({ text }: { text: string }) {
  return text.split('\u0002').map((part, i) => {
    if (i === 0) return part;
    const [hit, ...rest] = part.split('\u0003');
    return (
      <span key={i}>
        <mark className="rounded-[3px] bg-amber-500/25 text-inherit">{hit}</mark>
        {rest.join('')}
      </span>
    );
  });
}

export function ThreadResults({
  query,
  selectedId,
  onOpenThread,
}: {
  query: string;
  selectedId: string | null;
  onOpenThread: (id: string) => void;
}) {
  const sessions = useAppStore((s) => s.sessions);
  const [found, setFound] = useState<{ hits: ThreadHit[]; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      searchThreads(query)
        .then((hits) => live && setFound({ hits, error: null }))
        .catch((e) => live && setFound({ hits: [], error: String(e) }));
    }, TYPING_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  if (!found) return null;
  if (found.error) return <p className="px-5 py-2 text-xs break-words text-destructive">Search failed: {found.error}</p>;
  const rows = found.hits.flatMap((hit) => {
    const session = sessions.find((s) => s.id === hit.id);
    return session ? [{ hit, session }] : [];
  });
  if (!rows.length) return <p className="px-5 py-2 text-xs text-muted-foreground">No threads found</p>;
  return (
    <div className="flex flex-col gap-px px-2.5 pb-2">
      {rows.map(({ hit, session }) => (
        <button
          key={hit.id}
          onClick={() => onOpenThread(hit.id)}
          className={cn(
            'flex w-full items-start gap-2 rounded-lg px-2.5 py-[7px] text-left transition-colors',
            selectedId === hit.id ? 'bg-sidebar-accent' : 'hover:bg-sidebar-hover',
          )}
        >
          <RunnerBadge runner={session.runner} className="mt-px size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] leading-tight">
              <Marked text={hit.title} />
            </span>
            {hit.snippet && (
              <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug break-words text-muted-foreground">
                <Marked text={hit.snippet} />
              </span>
            )}
          </span>
        </button>
      ))}
    </div>
  );
}

/** The saved threads can't be read or written: say so, and never look like an empty list. */
export function ThreadsNotice() {
  const error = useAppStore((s) => s.threadsError);
  const retry = useAppStore((s) => s.retryThreads);
  if (!error) return null;
  return (
    <div role="alert" className="mx-2.5 my-1.5 flex flex-col items-start gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-2 text-[12px] text-destructive">
      <span className="max-h-40 w-full overflow-y-auto break-words">{error}</span>
      <Button size="xs" variant="outline" onClick={() => void retry()}>
        Try again
      </Button>
    </div>
  );
}
