/** What isn't committed yet in the repository a local thread works in, as git tells it. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, GitBranch, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { Session } from '@/data';
import { repoPatch, repoState, type OwnPatch, type Repo } from '@/lib/share';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { DiffView, type Line } from './FileChange';
import { fileIcon } from './FileChip';

interface Changed {
  path: string;
  mark: 'New' | 'Deleted' | null;
  lines: Line[];
  /** instead of the lines */
  note?: string;
}

/** The files of a patch git made: `a/` and `b/` before the names, which aren't quoted. */
function filesOf(patch: string): Changed[] {
  return patch
    .split(/^(?=diff --git )/m)
    .filter(Boolean)
    .map((one) => {
      const at = one.search(/^@@/m);
      const head = at < 0 ? one : one.slice(0, at);
      const name = (sign: string) => new RegExp(`^${sign} [ab]/(.*?)\\t?$`, 'm').exec(head)?.[1];
      const lines = at < 0 ? [] : one.slice(at).replace(/\n$/, '').split('\n').filter((l) => !l.startsWith('\\'));
      return {
        path: name('\\+\\+\\+') ?? name('---') ?? /^diff --git a\/(.*) b\/\1$/m.exec(head)?.[1] ?? '',
        mark: /^new file/m.test(head) ? 'New' : /^deleted file/m.test(head) ? 'Deleted' : null,
        lines: lines.map((l): Line => (l.startsWith('@@') ? { kind: '@', text: l } : { kind: l[0] === '+' || l[0] === '-' ? l[0] : ' ', text: l.slice(1) })),
      };
    });
}

/** The shape of git's answer, or why there is none. */
async function read(cwd: string): Promise<{ repo: Repo | null; files: Changed[] }> {
  const repo = await repoState(cwd);
  if (!repo) return { repo, files: [] };
  let own: OwnPatch = { patch: '', leftOut: [] };
  let note = 'Its lines can’t be shown here.';
  if (repo.commit && repo.changed.length)
    try {
      own = await repoPatch(cwd, repo.commit);
    } catch (e) {
      console.warn('reading the changes failed:', e);
      note = 'The changes can’t be shown line by line: there are too many, or git couldn’t read them.';
    }
  const files = filesOf(own.patch);
  const shown = new Set(files.map((f) => f.path));
  const why = new Map(own.leftOut.map((x) => [x.path, `Its lines aren’t shown: ${x.why}.`]));
  for (const path of repo.changed) if (!shown.has(path)) files.push({ path, mark: null, lines: [], note: why.get(path) ?? note });
  for (const path of repo.untracked) files.push({ path, mark: 'New', lines: [], note: 'Git doesn’t track it yet.' });
  return { repo, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

export function ChangesView({ session }: { session: Session }) {
  const cwd = session.cwd;
  const running = useAppStore((s) => !!s.running[session.id]);
  const [state, setState] = useState<Awaited<ReturnType<typeof read>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const asked = useRef(0);

  const refresh = useCallback(() => {
    if (!cwd) return;
    const mine = ++asked.current;
    setBusy(true);
    read(cwd)
      .then(
        (next) => {
          if (mine !== asked.current) return;
          setState(next);
          setError(null);
        },
        (e) => mine === asked.current && setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => mine === asked.current && setBusy(false));
  }, [cwd]);

  // Again after each turn, and when the user comes back from their editor.
  useEffect(() => {
    if (!running) refresh();
  }, [refresh, running, session.messages.length]);
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      asked.current++;
    };
  }, [refresh]);

  const files = state?.files ?? [];
  const sum = (kind: '+' | '-') => files.reduce((n, f) => n + f.lines.filter((l) => l.kind === kind).length, 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-3 text-caption text-muted-foreground">
        {state?.repo?.branch && (
          <span className="flex min-w-0 items-center gap-1.5" title={cwd ?? undefined}>
            <GitBranch className="size-3.5 shrink-0" />
            <span className="truncate">{state.repo.branch}</span>
          </span>
        )}
        {files.length > 0 && (
          <span className="shrink-0 tabular-nums">
            {files.length} {files.length === 1 ? 'file' : 'files'} <span className="text-status-success">+{sum('+')}</span> <span className="text-status-danger">−{sum('-')}</span>
          </span>
        )}
        <span className="flex-1" />
        <Button size="icon-xs" variant="ghost" aria-label="Refresh" title="Refresh" disabled={busy} onClick={refresh}>
          <RotateCw className={cn(busy && 'motion-safe:animate-spin')} />
        </Button>
      </div>
      {error && (
        <p role="alert" className="border-b border-border px-3 py-1.5 text-caption break-words text-status-danger">
          {error}
        </p>
      )}
      {files.length > 0 ? (
        <ul data-scroll={`changes:${session.id}`} className="min-h-0 flex-1 overflow-y-auto py-1 scrollbar-sleek">
          {files.map((f) => {
            const on = open.has(f.path);
            const Icon = fileIcon(f.path);
            const slash = f.path.replace(/\/$/, '').lastIndexOf('/');
            const count = (kind: '+' | '-') => f.lines.filter((l) => l.kind === kind).length;
            return (
              <li key={f.path} className="px-2">
                  <button
                    type="button"
                    aria-expanded={on}
                    title={f.path}
                    onClick={() => {
                      const next = new Set(open);
                      if (!next.delete(f.path)) next.add(f.path);
                      setOpen(next);
                    }}
                    className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-left text-compact outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', on && 'rotate-90')} />
                    <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                    <span className="max-w-[70%] shrink-0 truncate">{f.path.slice(slash + 1)}</span>
                    <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{slash > 0 && f.path.slice(0, slash)}</span>
                    {f.mark && <span className="shrink-0 text-caption text-muted-foreground">{f.mark}</span>}
                    {f.lines.length > 0 && (
                      <span className="shrink-0 text-caption tabular-nums">
                        <span className="text-status-success">+{count('+')}</span> <span className="text-status-danger">−{count('-')}</span>
                      </span>
                    )}
                  </button>
                {on && (
                  <div className="pb-2 pl-5">
                    {f.lines.length > 0 ? <DiffView lines={f.lines} /> : <p className="py-1 pl-1.5 text-caption text-muted-foreground">{f.note ?? 'Nothing in it changed line by line.'}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        !error && (
          <p className="m-auto max-w-xs px-4 text-center text-compact text-pretty text-muted-foreground">
            {!state ? 'Reading the changes…' : !state.repo ? 'This thread’s folder isn’t a git repository.' : 'Nothing has changed since the last commit.'}
          </p>
        )
      )}
    </div>
  );
}
