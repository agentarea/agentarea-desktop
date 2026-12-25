/**
 * "Share session": send a thread to a teammate, to look at or to go on with.
 * Says who will be able to read it and shows exactly what goes out; nothing
 * does before the button is pressed. See lib/share.ts for what a share is.
 */
import { Fragment, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { create } from 'zustand';
import { Dialog } from 'radix-ui';
import { Check, ChevronDown, Copy, Loader2, Share, X } from 'lucide-react';
import { agentLabel } from '@/assets/icons';
import { ago, basename, plainTitle, sizeText } from '@/components/format';
import { SharedMessages, Tick } from '@/components/SharedThread';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { Session } from '@/data';
import { config, webAppUrl } from '@/lib/config';
import {
  folderReaders,
  hideHome,
  listFolders,
  listMembers,
  MAX_SHARE,
  parseShareLink,
  prepare,
  repoPatch,
  repoState,
  shareLink,
  sharePath,
  statusOf,
  toHtml,
  upload,
  type Member,
  type OwnPatch,
  type Person,
  type Place,
  type Purpose,
  type Repo,
  type Share as SharedSession,
  type ShareFolder,
} from '@/lib/share';
import { goTo } from '@/lib/history';
import { sameAccount } from '@/lib/account';
import { me as myId, useShares, type Sent } from '@/lib/shares';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { Offline } from './Offline';

const useShareDialog = create<{ session: Session | null }>(() => ({ session: null }));
const hide = () => useShareDialog.setState({ session: null });

/** In a thread's header. */
export function ShareButton({ session, className, iconOnly }: { session: Session; className?: string; iconOnly?: boolean }) {
  // A cloud thread is shared as its task: before that there is nothing to share.
  if (!session.messages.length || (session.runner === 'cloud' && !session.resumeId)) return null;
  return (
    <button
      type="button"
      onClick={() => useShareDialog.setState({ session })}
      title="Share this session with a teammate"
      aria-label="Share"
      className={cn(
        'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
        className,
      )}
    >
      <Share className="size-3.5" />
      {!iconOnly && <span>Share</span>}
    </button>
  );
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Lives at the app root, so it stays when the thread it was opened from is left. */
export function ShareDialog() {
  const session = useShareDialog((s) => s.session);
  const place = useAppStore((s) => `${s.env.id}/${s.auth.status}`);
  useEffect(() => hide, [place]);
  const connected = useAppStore((s) => s.connection === 'connected');
  return (
    <Dialog.Root open={!!session} onOpenChange={(on) => !on && hide()}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        aria-describedby={undefined}
        // A click past the edge must not lose the note.
        onInteractOutside={(e) => e.preventDefault()}
        className="fixed top-1/2 left-1/2 z-50 flex max-h-[88vh] w-[min(560px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3">
          <Dialog.Title className="flex-1 text-[16px]/[24px] font-semibold">Share session</Dialog.Title>
          <Dialog.Close asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Close">
              <X />
            </Button>
          </Dialog.Close>
        </div>
        {session &&
          (connected ? (
            <Form key={session.id} session={session} />
          ) : (
            <div className="flex min-h-64 flex-col pb-6">
              <Offline what="teammates" icon={Share} about="Send this session to someone in your workspace, to look at or to go on with." />
            </div>
          ))}
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-caption text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function Picker({ label, value, children }: { label: string; value: ReactNode; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" aria-label={label} className="w-full justify-between text-control font-normal">
          <span className="min-w-0 truncate">{value}</span>
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 w-(--radix-dropdown-menu-trigger-width) overflow-y-auto">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const AREA =
  'w-full resize-none rounded-md border border-input bg-transparent px-3 py-2 text-control outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring';

/** "Ann, Misha and 3 more" */
function names(people: Person[]): string {
  const all = people.map((p) => p.name);
  if (all.length <= 5) return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : (all[0] ?? '');
  return `${all.slice(0, 4).join(', ')} and ${all.length - 4} more`;
}

interface SharedCode {
  repo: Repo;
  /** read when the user asks to include it */
  own: OwnPatch | null;
}

interface Team {
  me: Person;
  /** null: the user may not see the list */
  members: Member[] | null;
  folders: ShareFolder[];
}

function Form({ session }: { session: Session }) {
  // A thread of another workspace, open in the inbox, is shared there.
  const workspace = useAppStore((s) => {
    const of = s.away.find((a) => a.session.id === session.id)?.workspaceId ?? s.workspaceId;
    return s.workspaces.find((w) => w.id === of) ?? null;
  });
  const user = useAppStore((s) => s.auth.user);
  const slug = workspace?.slug;
  const isTask = session.runner === 'cloud';

  const [team, setTeam] = useState<Team | null>(null);
  const [purpose, setPurpose] = useState<Purpose>('look');
  const [to, setTo] = useState<Member | null>(null);
  const [everyone, setEveryone] = useState(false);
  const [note, setNote] = useState('');
  const [folder, setFolder] = useState<ShareFolder | null>(null);
  const [readers, setReaders] = useState<{ of: string; people: Person[] | null } | null>(null);
  const [results, setResults] = useState(true);
  const [code, setCode] = useState<SharedCode | null>(null);
  const [withPatch, setWithPatch] = useState(false);
  const [preview, setPreview] = useState(false);
  const [ready, setReady] = useState<{ key: unknown; share: SharedSession; html: string; size: number; hidden: number; patchChanged: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Sent | null>(null);
  const id = useRef(crypto.randomUUID());

  useEffect(() => {
    if (!slug) return;
    let live = true;
    const denied = (e: unknown) => {
      if (statusOf(e) === 403) return null;
      throw e;
    };
    Promise.all([myId(), listMembers(slug).catch(denied), listFolders(slug)]).then(
      ([mine, members, folders]) => {
        if (!live) return;
        if (!mine) return setError('Sign in again to share.');
        const writable = folders.filter((f) => f.canWrite);
        const self = members?.find((m) => m.id === mine);
        setTeam({ me: { id: mine, name: self?.name ?? user?.name ?? user?.email ?? 'A teammate' }, members: members?.filter((m) => m.id !== mine) ?? null, folders: writable });
        if (!members) {
          setEveryone(true);
          setFolder(writable[0] ?? null);
        }
      },
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [slug, user?.email, user?.name]);

  const project = isTask ? null : (folder?.id ?? null);
  useEffect(() => {
    if (!slug || !project) return;
    let live = true;
    folderReaders(slug, project).then(
      (people) => live && setReaders({ of: project, people }),
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [slug, project]);

  // What goes out is made ahead, so that what is shown is what is sent.
  const take = purpose === 'take';
  const key = useMemo(() => ({ team, purpose, to, everyone, note, results, code, withPatch }), [team, purpose, to, everyone, note, results, code, withPatch]);
  const chosen = everyone || !!to;
  useEffect(() => {
    if (!team || !slug) return;
    let live = true;
    const t = setTimeout(() => {
      const task = isTask && session.agent && session.resumeId ? { agentId: session.agent.id, taskId: session.resumeId } : null;
      prepare({
        id: id.current,
        purpose,
        title: plainTitle(session.title) || session.title,
        note,
        sentAt: Date.now(),
        from: team.me,
        to: to && !everyone ? { id: to.id, name: to.name } : null,
        runner: session.runner,
        agent: session.agent ? agentLabel(session.agent.name) : null,
        folder: session.cwd ? basename(hideHome(session.cwd)) : null,
        repo: take ? (code?.repo ?? null) : null,
        patch: take && withPatch ? code?.own?.patch || null : null,
        leftOut: take && withPatch && code?.own?.patch ? code.own.leftOut.map((f) => f.path) : [],
        task,
        results,
        messages: session.messages,
      }).then(
        ({ share, hidden, patchChanged }) => {
          if (!live) return;
          const html = toHtml(share, task && webAppUrl(`/w/${encodeURIComponent(slug)}/tasks/${task.taskId}`));
          setReady({ key, share, html, size: bytes(html), hidden, patchChanged });
          setError(null);
        },
        (e) => live && setError(`Secrets can’t be hidden, so nothing can be sent: ${errorText(e)}`),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key, team, slug, session, isTask, purpose, take, note, to, everyone, results, code, withPatch]);

  const resultsSize = useMemo(() => session.messages.reduce((n, m) => n + (m.result?.length ?? 0), 0), [session.messages]);
  const sent = useShares((s) => s.sent).filter((s) => s.sessionId === session.id && s.id !== done?.id);

  if (!workspace || !slug) return <p className="px-5 pb-6 text-control text-muted-foreground">You aren’t in a workspace yet, so there is nobody to share with.</p>;
  if (done) return <Done sent={done} task={isTask ? session.resumeId : null} workspace={workspace.name} />;
  if (!team) return <p className="px-5 pb-6 text-control text-muted-foreground">{error ?? 'Loading your team…'}</p>;

  const place: Place = { slug, project };
  const known = project && readers?.of === project ? readers.people : null;
  const full = team.members?.filter((m) => m.everything) ?? [];
  const others = known?.filter((p) => p.id !== team.me.id) ?? null;
  // Who can't open it from here.
  const outside =
    to && !everyone && !to.everything
      ? isTask
        ? `${to.name} only has selected folders, and tasks can’t be opened from those.`
        : !project
          ? `${to.name} only has selected folders. Choose one of them under “Save in”.`
          : known && !known.some((p) => p.id === to.id)
            ? `${to.name} can’t open this folder. Choose one that is shared with them.`
            : null
      : null;
  const noPlace = !team.members && !project;
  const tooBig = !!ready && ready.size > MAX_SHARE;
  const readingPatch = take && withPatch && !code?.own;
  const current = ready?.key === key;

  const send = async () => {
    if (!ready || !current) return;
    setBusy(true);
    setError(null);
    const still = sameAccount();
    try {
      const path = sharePath(ready.share);
      await upload(place, path, ready.html);
      const record: Sent = { ...place, id: ready.share.id, path, sessionId: session.id, title: ready.share.title, to: ready.share.to, at: ready.share.sentAt };
      if (still()) useShares.getState().addSent(record);
      setDone(record);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pb-4 scrollbar-sleek">
        {sent.length > 0 && (
          <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2">
            {sent.map((s) => (
              <SentRow key={s.id} sent={s} />
            ))}
          </div>
        )}
        <div className="-ml-[3px]">
          <SegmentedControl
            label="What for"
            value={purpose}
            onChange={setPurpose}
            items={[
              { value: 'look', label: 'Take a look' },
              { value: 'take', label: 'Take over' },
            ]}
          />
          <p className="mt-1 pl-[3px] text-caption text-pretty text-muted-foreground">
            {take ? 'They read the conversation and go on with their own agent, on their own account.' : 'They read the whole conversation. Your session stays yours.'}
          </p>
        </div>
        <div className={cn('grid gap-4', !isTask && 'sm:grid-cols-2')}>
          <Field label="To">
            <Picker label="To" value={everyone ? `Everyone in ${workspace.name}` : (to?.name ?? 'Choose a teammate')}>
              {team.members?.map((m) => (
                <DropdownMenuItem
                  key={m.id}
                  onSelect={() => {
                    setTo(m);
                    setEveryone(false);
                  }}
                >
                  <span className="min-w-0 truncate">{m.name}</span>
                  {m.email && m.email !== m.name && <span className="ml-auto truncate pl-3 text-caption text-muted-foreground">{m.email}</span>}
                </DropdownMenuItem>
              ))}
              {!!team.members?.length && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => setEveryone(true)}>Everyone in {workspace.name}</DropdownMenuItem>
            </Picker>
          </Field>
          {!isTask && (
            <Field label="Save in">
              <Picker label="Save in" value={folder?.name ?? (noPlace ? 'No folder to save in' : 'Workspace files')}>
                {team.members && <DropdownMenuItem onSelect={() => setFolder(null)}>Workspace files</DropdownMenuItem>}
                {team.folders.map((f) => (
                  <DropdownMenuItem key={f.id} onSelect={() => setFolder(f)}>
                    <span className="truncate">{f.name}</span>
                  </DropdownMenuItem>
                ))}
              </Picker>
            </Field>
          )}
        </div>
        <Field label={take ? 'What is left to do' : 'What to look at'}>
          <textarea
            rows={3}
            value={note}
            maxLength={10_000}
            onChange={(e) => setNote(e.target.value)}
            aria-label={take ? 'What is left to do' : 'What to look at'}
            placeholder={take ? 'The migration works, the tests for it are missing…' : 'Is the retry in the second half right?'}
            className={AREA}
          />
        </Field>
        {take && !isTask && session.cwd && (
          <Code cwd={session.cwd} code={code} onCode={setCode} withPatch={withPatch} onPatch={setWithPatch} changed={current && !!ready?.patchChanged} to={to && !everyone ? to.name : 'others'} />
        )}
        <Field label="What is sent">
          {isTask ? (
            <p className="text-control text-pretty">A link to this task and your note. The conversation is read from the task itself.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {resultsSize > 0 && (
                <Tick on={results} onChange={setResults}>
                  Include what tools returned: file contents, command output{' '}
                  <span className="text-muted-foreground tabular-nums">({sizeText(resultsSize)})</span>
                </Tick>
              )}
              <p className="text-caption text-pretty text-muted-foreground">
                {ready?.hidden ? `${ready.hidden} ${ready.hidden === 1 ? 'secret is' : 'secrets are'} hidden. ` : ''}
                Secrets from your vault, and text that looks like a key or a password, are replaced. Others may remain, so look it through. Attached files,
                connectors and approvals aren’t sent.
              </p>
            </div>
          )}
          <button type="button" aria-expanded={preview} className="w-fit text-caption text-link underline-offset-2 hover:underline" onClick={() => setPreview(!preview)}>
            {preview ? 'Hide' : 'See exactly what is sent'}
          </button>
          {preview && ready && (
            <div data-share-preview className="max-h-72 overflow-y-auto rounded-md border border-border p-3 scrollbar-sleek">
              <p className="text-control font-medium">{ready.share.title}</p>
              <Details share={ready.share} />
              {ready.share.note && <p className="mt-1 text-control whitespace-pre-wrap">{ready.share.note}</p>}
              <div className="mt-3 flex flex-col gap-2.5">
                <SharedMessages messages={ready.share.messages} dense />
              </div>
              {ready.share.patch && <pre className="mt-3 overflow-x-auto border-t border-border pt-3 font-mono text-caption">{ready.share.patch}</pre>}
            </div>
          )}
        </Field>
        <Field label="Who can read it">
          <div data-share-readers className="flex flex-col gap-1 text-control text-pretty">
            {isTask ? (
              <p>Everyone with full access to {workspace.name} can already open this task{full.length > 0 && `: you, ${names(full)}`}.</p>
            ) : !project ? (
              <p>
                Everyone with full access to {workspace.name}
                {full.length > 0 ? `: you, ${names(full)}` : ''}.
              </p>
            ) : others ? (
              <p>{others.length ? `You, ${names(others)}: everyone who can open ${folder?.name}.` : `Only you: nobody else can open ${folder?.name}.`}</p>
            ) : (
              <p>
                Everyone {folder?.name} is shared with, and everyone with full access to {workspace.name}. Only the folder’s managers can see the exact list.
              </p>
            )}
            <p className="text-caption text-muted-foreground">
              {to && !everyone && !(others?.length === 1 && others[0].id === to.id) ? `It is addressed to ${to.name}, but not private to them. ` : ''}
              The workspace’s agents can read it too.
            </p>
          </div>
        </Field>
      </div>
      <div className="flex items-center gap-3 border-t border-border px-5 py-3">
        <p role={error || outside || tooBig ? 'alert' : undefined} className="min-w-0 flex-1 text-caption text-pretty text-muted-foreground tabular-nums">
          {error ??
            outside ??
            (noPlace
              ? 'You have no folder you can save files in.'
              : tooBig
                ? `${sizeText(ready!.size)} is more than the ${sizeText(MAX_SHARE)} that can be shared.${results ? ' Leave out what tools returned.' : ''}`
                : ready
                  ? sizeText(ready.size)
                  : 'Preparing…')}
        </p>
        <Button size="sm" disabled={busy || !chosen || !current || !!outside || noPlace || tooBig || readingPatch} onClick={() => void send()}>
          {busy && <Loader2 className="animate-spin" />}
          {everyone || !to ? 'Share' : `Share with ${to.name.split(' ')[0]}`}
        </Button>
      </div>
    </>
  );
}

/** The fields of the file that aren't text of the conversation. */
function Details({ share }: { share: SharedSession }) {
  const { repo, task } = share;
  const rows: [string, string | false | null | undefined][] = [
    ['For', share.purpose === 'take' ? 'Take over' : 'Take a look'],
    ['From', `${share.from.name} (${share.from.id})`],
    ['To', share.to ? `${share.to.name} (${share.to.id})` : 'Everyone'],
    ['Time', new Date(share.sentAt).toLocaleString()],
    ['Id', share.id],
    ['Agent', [share.runner, share.agent].filter(Boolean).join(', ')],
    ['Folder', share.folder],
    ['Task', task && `${task.taskId}, agent ${task.agentId}`],
    ['Remote', repo?.remote],
    ['Branch', repo?.branch],
    ['Commit', repo?.commit && `${repo.commit}${repo.pushed === null ? '' : repo.pushed ? ', on the remote' : ', not on the remote'}`],
    ['Changed', repo?.changed.join(', ')],
    ['Untracked', repo?.untracked.join(', ')],
    ['Left out', share.leftOut.join(', ')],
  ];
  return (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 text-caption text-muted-foreground">
      {rows.map(
        ([name, value]) =>
          value && (
            <Fragment key={name}>
              <dt>{name}</dt>
              <dd className="min-w-0 break-words">{value}</dd>
            </Fragment>
          ),
      )}
    </dl>
  );
}

function CopyButton({ text, label, variant = 'outline' }: { text: string; label: string; variant?: 'outline' | 'default' }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="xs"
      variant={variant}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? <Check /> : <Copy />} {copied ? 'Copied' : label}
    </Button>
  );
}

/** Which code the session was about: read from the thread's folder. */
function Code({
  cwd,
  code,
  onCode,
  withPatch,
  onPatch,
  changed,
  to,
}: {
  cwd: string;
  code: SharedCode | null;
  onCode: Dispatch<SetStateAction<SharedCode | null>>;
  withPatch: boolean;
  onPatch: (on: boolean) => void;
  changed: boolean;
  to: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    let live = true;
    onPatch(false);
    repoState(cwd).then(
      (repo) => live && onCode(repo?.commit ? { repo, own: null } : null),
      (e) => live && setError(`The repository can’t be read, so only the folder’s name is sent: ${errorText(e)}`),
    );
    return () => {
      live = false;
    };
  }, [cwd, onCode, onPatch]);
  if (!code)
    return error ? (
      <Field label="Code">
        <p className="text-caption text-pretty text-muted-foreground">{error}</p>
      </Field>
    ) : null;

  const { repo, own } = code;
  const include = async (on: boolean) => {
    onPatch(on);
    setError(null);
    if (!on) return onCode({ repo, own: null });
    setReading(true);
    try {
      const own = await repoPatch(cwd, repo.commit!);
      onCode((c) => c && { ...c, own });
      if (!own.patch) onPatch(false);
    } catch (e) {
      onPatch(false);
      setError(`The changes can’t be included: ${errorText(e)}`);
    }
    setReading(false);
  };
  return (
    <Field label="Code">
      <p className="text-control break-words">{[repo.remote ?? basename(cwd), repo.branch, repo.commit?.slice(0, 8)].filter(Boolean).join(' · ')}</p>
      {repo.pushed === false && (
        <p className="text-caption text-pretty text-muted-foreground">This commit isn’t on the remote yet. Push it, or {to} can’t get it.</p>
      )}
      {repo.changed.length > 0 && (
        <>
          <Tick on={withPatch} onChange={(on) => void include(on)} disabled={reading}>
            Include uncommitted changes to {repo.changed.length} {repo.changed.length === 1 ? 'file' : 'files'}
            {withPatch && own && <span className="text-muted-foreground tabular-nums"> ({sizeText(own.patch.length)})</span>}
          </Tick>
          {!!own?.leftOut.length && (
            <div data-left-out className="max-h-28 overflow-y-auto pl-5.5 text-caption text-pretty scrollbar-sleek">
              {own.patch ? 'Left out:' : 'None of them can be included:'}
              <ul>
                {own.leftOut.map((f) => (
                  <li key={f.path}>
                    <span className="font-mono break-all">{f.path}</span>: {f.why}
                  </li>
                ))}
              </ul>
              Push a branch to share those.
            </div>
          )}
          <ul className="max-h-28 overflow-y-auto pl-5.5 font-mono text-caption text-muted-foreground scrollbar-sleek">
            {repo.changed.map((f) => (
              <li key={f} className="break-all">
                {f}
              </li>
            ))}
          </ul>
        </>
      )}
      {repo.untracked.length > 0 && (
        <p className="max-h-28 overflow-y-auto text-caption text-pretty text-muted-foreground scrollbar-sleek">
          Not included, because git doesn’t track them yet: <span className="font-mono break-all">{repo.untracked.join(', ')}</span>
        </p>
      )}
      {withPatch && changed && <p className="text-caption text-pretty text-muted-foreground">A secret in these changes is hidden, so the patch may not apply as it is.</p>}
      {error && (
        <p role="alert" className="text-caption text-pretty text-muted-foreground">
          {error}
        </p>
      )}
    </Field>
  );
}

function useWithdraw(sent: Sent) {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setState('busy');
    setError(null);
    try {
      await useShares.getState().withdraw(sent);
      setState('done');
    } catch (e) {
      setError(errorText(e));
      setState('idle');
    }
  };
  return { state, error, run };
}

function SentRow({ sent }: { sent: Sent }) {
  const { state, error, run } = useWithdraw(sent);
  return (
    <div className="flex min-h-6 items-center gap-2 text-caption">
      <span className="min-w-0 flex-1 truncate">
        Shared with {sent.to?.name ?? 'everyone'} <span className="text-muted-foreground">{error ?? ago(sent.at)}</span>
      </span>
      <Button size="xs" variant="ghost" disabled={state === 'busy'} onClick={() => void run()}>
        Withdraw
      </Button>
    </div>
  );
}

function Done({ sent, task, workspace }: { sent: Sent; task: string | null; workspace: string }) {
  const { state, error, run } = useWithdraw(sent);
  const w = encodeURIComponent(sent.slug);
  const link = webAppUrl(
    task
      ? `/w/${w}/tasks/${task}`
      : sent.project
        ? `/w/${w}/projects/${sent.project}/files?file=${encodeURIComponent(sent.path)}`
        : `/w/${w}/files?file=${encodeURIComponent(sent.path)}`,
  );
  const who = sent.to?.name ?? `everyone in ${workspace}`;
  return (
    <div className="flex flex-col gap-3 px-5 pb-5">
      {state === 'done' ? (
        <p className="text-control text-pretty">
          Withdrawn. The shared {task ? 'note' : 'copy'} can no longer be opened{task ? '; the task itself stays where it was' : ''}. Whoever already continued it keeps what they have.
        </p>
      ) : (
        <>
          <p className="text-control font-medium">Shared with {who}</p>
          <p className="text-control text-pretty text-muted-foreground">
            It is in {sent.to ? 'their' : 'everyone’s'} inbox in this app. AgentArea sends no message about it, so {sent.to ? 'tell them' : 'tell people'}
            {link ? ', or send a link: to the page in the browser, or to the app on a Mac.' : ', or send the link: it opens the app on a Mac.'}
          </p>
        </>
      )}
      {error && (
        <p role="alert" className="text-caption text-status-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        {state !== 'done' && link && <CopyButton text={link} label="Copy link" variant="default" />}
        {state !== 'done' && <CopyButton text={shareLink(config.apiBaseUrl, sent, sent.path)} label="Copy app link" />}
        {state !== 'done' && (
          <Button size="xs" variant="outline" disabled={state === 'busy'} onClick={() => void run()}>
            Withdraw
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={hide}>
          Close
        </Button>
      </div>
    </div>
  );
}

/** A share link was opened, maybe by a web page: nothing is read or shown before the user agrees. */
export function ShareLinkPrompt() {
  const link = useShares((s) => s.link);
  const workspaces = useAppStore((s) => s.workspaces);
  // One that comes before the connection waits for it.
  const ready = useAppStore((s) => s.auth.status === 'authenticated' && (!s.auth.user || (s.connection === 'connected' && s.workspaces.length > 0)));
  const open = () => {
    goTo('inbox');
    void useShares.getState().openLink();
  };
  const drop = () => useShares.setState({ link: null });
  const to = link ? parseShareLink(link) : null;
  const where = to && (workspaces.find((w) => w.slug === to.place.slug)?.name ?? to.place.slug);
  return (
    <Dialog.Root open={!!link && ready} onOpenChange={(on) => !on && drop()}>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        data-share-link
        className="fixed top-1/2 left-1/2 z-50 flex w-[min(400px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg border border-border bg-popover p-5 text-popover-foreground shadow-xl"
      >
        <Dialog.Title className="text-[16px]/[24px] font-semibold">Open a shared session?</Dialog.Title>
        <Dialog.Description className="text-control text-pretty break-words text-muted-foreground">
          {where ? `A link leads to a session shared in ${where}. Opening it only shows it.` : 'The link isn’t complete, or isn’t to a shared session.'}
        </Dialog.Description>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={drop}>
            {where ? 'Cancel' : 'Close'}
          </Button>
          {where && (
            <Button size="sm" onClick={open}>
              Open
            </Button>
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
