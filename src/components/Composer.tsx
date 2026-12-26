import { useState, type ClipboardEvent, type ReactNode } from 'react';
import { Dialog } from 'radix-ui';
import {
  ArrowUp,
  Square,
  Cloud,
  FolderOpen,
  RotateCcw,
  Paperclip,
  X,
  Clock,
  Laptop,
  LogIn,
  Plus,
  Hand,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { AgentMenu } from '@/components/AgentMenu';
import type { AgentChoice } from '@/components/AgentPicker';
import { Fixed, Quiet } from '@/components/Choice';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAppStore, type MemberKind, sendNow } from '@/store';
import { agentLabel, CloudMark, RUNNER_LABEL } from '@/assets/icons';
import { LimitChoice } from './LimitChoice';
import { RunnerLimits } from './RunnerLimits';
import { useWorkspaceOf } from '@/lib/cost';
import { basename } from './format';
import { useKept } from '@/lib/kept';
import { useHeld } from '@/lib/lastKnown';
import { cn } from '@/lib/utils';
import type { Access, CatalogItem, Lost, Session } from '@/data';
import { hideHome } from '@/lib/share';
import { useThreadTools } from '@/lib/threadTools';
import { useSlot } from '@/lib/inboxKeys';
import { EntityIcon } from './EntityIcon';
import { AgentToolsChip } from './ContextPanel';
import { POPULAR } from '@/lib/publicCatalog';
import { useConnectDialog } from './ConnectDialog';

/** Images pasted into a local thread are attached; a paste that carries text stays text. */
export function usePasteImages(session: Session) {
  const pasteImages = useAppStore((s) => s.pasteImages);
  return (e: ClipboardEvent) => {
    if (session.runner === 'cloud' || e.clipboardData.types.includes('text/plain')) return;
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (!images.length) return;
    e.preventDefault();
    void pasteImages(session.id, images);
  };
}

/** Above the composer: why the last message wasn't sent, and those that wait. */
export function QueuedMessages({ session }: { session: Session }) {
  const refused = useAppStore((s) => s.refused[session.id]);
  return (
    <>
      {session.lost ? <LostMessage key={session.lost.message} session={session} lost={session.lost} /> : refused && (
        <p role="alert" title={refused.detail} className="mb-2 px-1 text-caption break-words text-status-danger">
          {refused.text}
        </p>
      )}
      <Queue session={session} />
    </>
  );
}

/** The last message left and nothing came back. Another one waits until it is known what became of it, or the user goes on without. */
function LostMessage({ session, lost }: { session: Session; lost: Lost }) {
  const check = useAppStore((s) => s.checkLost);
  const decide = useAppStore((s) => s.decideUnsent);
  const running = useAppStore((s) => !!s.running[session.id]);
  const [asked, setAsked] = useState<'now' | 'before' | null>(null);
  // Still on its way.
  if (running) return null;
  const did = lost.taskId ? 'arrived' : 'started';
  const link = 'shrink-0 underline underline-offset-2 hover:no-underline';
  return (
    <p role="alert" className="mb-2 flex flex-wrap gap-x-1.5 px-1 text-caption text-foreground">
      <span title={lost.detail}>
        {lost.unclear ? `Not known if it ${did}. Sent again, it may run twice` : `${asked === 'before' ? 'Still no answer' : 'No answer'}: it may have ${did}`}
      </span>
      <button type="button" disabled={asked === 'now'} className={link} onClick={() => (setAsked('now'), void check(session.id).then((known) => known || setAsked('before')))}>
        {asked === 'now' ? 'Checking…' : 'Check'}
      </button>
      {lost.unclear && (
        <>
          <button type="button" className={link} onClick={() => decide(lost.message, 'send')}>
            Send anyway
          </button>
          <button type="button" title="Leave it and write something else" className={link} onClick={() => decide(lost.message, 'leave')}>
            Leave it
          </button>
        </>
      )}
    </p>
  );
}

/** Messages written while the agent works; sent one by one as its turns end. */
function Queue({ session }: { session: Session }) {
  const queued = useAppStore((s) => s.queued[session.id]);
  const running = useAppStore((s) => !!s.running[session.id]);
  const removeQueued = useAppStore((s) => s.removeQueued);
  const sendQueued = useAppStore((s) => s.sendQueued);
  if (!queued?.length) return null;
  return (
    <div className="mb-2 flex flex-col gap-1 px-1">
      {queued.map((q) => (
        <div key={q.id} className="flex items-center gap-2 rounded-lg bg-secondary px-2.5 py-1.5 text-caption text-secondary-foreground">
          <Clock className="size-3 shrink-0 text-muted-foreground" aria-label="Queued" />
          <span className="min-w-0 flex-1 truncate">{q.text}</span>
          {q.files.length > 0 && <Paperclip className="size-3 shrink-0 text-muted-foreground" aria-label="With attachments" />}
          <button
            onClick={() => removeQueued(session.id, q.id)}
            aria-label="Remove queued message"
            className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
      {!running && (
        <Button size="xs" variant="outline" className="self-start" onClick={() => void sendQueued(session.id)}>
          Send queued
        </Button>
      )}
    </div>
  );
}

/* ── Composer: what to do, who does it and, below, where ─ */

/** On a start screen: who works and where can be anyone, anywhere, and the first message goes its own way. */
interface Start {
  /** who works, and where: in the places a thread has its own */
  agent: ReactNode;
  place: ReactNode;
  ready: boolean;
  /** on its way: what was chosen stays, only the text can go on */
  busy: boolean;
  send: (text: string) => void;
  /** fixed, whatever the thread says */
  access?: Access;
  /** the message is about something that goes with it */
  about: boolean;
  /** beside the button that sends: what is to be done first, or who it goes to */
  hint?: string;
}

export function Composer({ session, autoFocus, beside: inInbox, start }: { session: Session; autoFocus?: boolean; /** next to the inbox, without the thread's Context panel */ beside?: boolean; start?: Start }) {
  const beside = inInbox || !!start;
  const running = useAppStore((s) => !!s.running[session.id]);
  const send = useAppStore((s) => s.send);
  const stop = useAppStore((s) => s.stop);
  const [draft, setDraft] = useKept(`reply:${session.id}`, '');
  const of = useWorkspaceOf(session.id);
  /** The next message starts a cloud task. */
  const fresh = session.runner === 'cloud' && !session.resumeId && !running;
  // A local turn can be interrupted; a cloud one is managed in AgentArea.
  const canStop = running && session.runner !== 'cloud' && !draft.trim();
  const pasteImages = usePasteImages(session);
  const onPaste = start?.busy ? undefined : pasteImages;

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    // Its text stays until it is known that it can go out.
    if (start) return start.ready ? start.send(text) : undefined;
    setDraft('');
    void send(session.id, text);
  };
  // Beside the inbox ⌘↩ sends too, and opens the next item once this has left.
  useSlot('text', inInbox ? { filled: !!draft.trim(), send: () => (setDraft(''), sendNow(session.id, draft.trim())) } : null);

  return (
    <div data-composer>
      <QueuedMessages session={session} />
      <AttachmentChips session={session} />
      <div className="rounded-3xl border border-border bg-background p-2.5 shadow-[0_2px_12px_rgba(0,0,0,0.06)] transition-shadow focus-within:shadow-[0_2px_16px_rgba(0,0,0,0.09)]">
        <textarea
          value={draft}
          autoFocus={autoFocus}
          aria-label={start && 'Command for an agent'}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && (start || !e.metaKey) && !e.ctrlKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          rows={autoFocus || (start && !start.about) ? 3 : 1}
          placeholder={start?.about ? 'What should the agent do about this?' : session.runner === 'cloud' ? 'Describe a task for the agent…' : 'Ask anything…'}
          className="max-h-48 min-h-9 w-full resize-none bg-transparent px-2.5 py-2 text-body outline-none field-sizing-content placeholder:text-muted-foreground"
        />
        {/* One line: names are cut first, then labels leave only their icons. */}
        <div className="@container" inert={start?.busy}>
          <div className="flex items-center gap-0.5 pt-1">
            {session.runner === 'cloud' ? <AgentToolsChip session={session} beside={beside} /> : <AddMenu session={session} />}
            {start ? start.agent : <ThreadAgent session={session} />}
            {start?.access === 'ask' ? session.runner !== 'cloud' && <AsksFirst /> : <AccessChip session={session} />}
            {fresh && <LimitChoice of={of} agentId={session.agent?.id ?? null} />}
            <div className="flex-1" />
            {start?.hint && <span id="start-hint" className="min-w-0 truncate px-1 text-caption text-muted-foreground" title={start.hint}>{start.hint}</span>}
            {canStop ? (
              <Button size="icon" className="size-8 shrink-0 rounded-md" aria-label="Stop" onClick={() => void stop(session.id)}>
                <Square className="size-3.5 fill-current" />
              </Button>
            ) : (
              <Button
                size="icon"
                className="size-8 shrink-0 rounded-md disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                disabled={!draft.trim() || (start && !start.ready)}
                aria-label={start ? 'Start' : running ? 'Queue message' : 'Send'}
                aria-describedby={start?.hint ? 'start-hint' : undefined}
                onClick={submit}
              >
                <ArrowUp className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
      <div className="@container mt-1.5 px-1" inert={start?.busy}>
        <div className="flex items-center gap-0.5">
          {start ? start.place : <Place session={session} />}
          <div className="flex-1" />
          <RunnerLimits runner={session.runner} sessionId={session.id} />
        </div>
      </div>
    </div>
  );
}

/** A cloud agent's place. */
export const InCloud = () => (
  <Fixed title="Runs in the cloud">
    <CloudMark className="size-3.5 shrink-0" />
    Cloud
  </Fixed>
);

/** Where a thread works; the folder can be chosen until it has started. */
function Place({ session }: { session: Session }) {
  const workspace = useAppStore((s) => {
    const away = s.away.find((a) => a.session.id === session.id);
    const of = away ? away.workspaceId : s.workspaceId;
    return s.workspaces.length > 1 ? s.workspaces.find((w) => w.id === of) : undefined;
  });
  return (
    <>
      {session.runner === 'cloud' ? <InCloud /> : <FolderChip session={session} />}
      {workspace && (
        <Fixed title={`Workspace: ${workspace.name}`}>
          <WorkspaceAvatar workspace={workspace} className="size-3.5 shrink-0 rounded-[4px] text-[7px]" />
          <span className="truncate @max-[19rem]:hidden">{workspace.name}</span>
        </Fixed>
      )}
    </>
  );
}

/** Who works on a thread. It keeps its agent once it has started: the next turn resumes that one's own session. */
function ThreadAgent({ session }: { session: Session }) {
  const open = useAppStore((s) => s.workspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const agents = useAppStore((s) => s.agents);
  const loading = useAppStore((s) => s.lists === 'loading');
  const freshen = useAppStore((s) => s.freshenLists);
  const { setRunner, setModel } = useAppStore.getState();
  const started = session.resumeId !== null || session.messages.some((m) => m.role === 'user');
  const here = workspaces.filter((w) => w.id === open);
  const cloud = session.runner === 'cloud';
  const current: AgentChoice = session.runner === 'cloud' ? { of: open ?? '', agentId: session.agent?.id ?? '' } : { runner: session.runner, model: session.model };
  return (
    <AgentMenu
      session={session}
      name={session.runner === 'cloud' ? agentLabel(session.agent?.name) : RUNNER_LABEL[session.runner]}
      where={cloud ? 'Cloud' : 'This Mac'}
      current={current}
      started={started}
      workspaces={here}
      agents={open && !(loading && !agents.length) ? { [open]: agents } : {}}
      onReload={freshen}
      onOpen={started ? undefined : freshen}
      onPick={(c) => {
        if ('of' in c) return setRunner(session.id, 'cloud', agents.find((a) => a.id === c.agentId));
        if (!started) setRunner(session.id, c.runner);
        setModel(session.id, c.model);
      }}
    />
  );
}

/** Pending drops, shown above the textarea as removable chips until the next message ships them. */
export function AttachmentChips({ session }: { session: Session }) {
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  if (session.runner === 'cloud' || session.attachments.length === 0) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-1.5 px-1">
      {session.attachments.map((p) => (
        <span
          key={p}
          className="flex max-w-[220px] items-center gap-1.5 rounded-md bg-secondary py-1 pr-1.5 pl-2.5 text-caption text-secondary-foreground"
        >
          {p.startsWith('agentarea://files/') ? (
            <Cloud className="size-3 shrink-0 text-muted-foreground" aria-label="AgentArea workspace file" />
          ) : (
            <Paperclip className="size-3 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{basename(p)}</span>
          <button
            onClick={() => removeAttachment(session.id, p)}
            aria-label={`Remove ${basename(p)}`}
            className="shrink-0 rounded-md p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/** The one way on in a menu whose contents live in AgentArea, while they can't be read. */
function GetConnected() {
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connecting = useAppStore((s) => s.connection === 'connecting');
  const connect = useAppStore((s) => s.connect);
  const login = useAppStore((s) => s.login);
  if (!signedIn)
    return (
      <DropdownMenuItem onSelect={() => void login()}>
        <LogIn /> Sign in
      </DropdownMenuItem>
    );
  return (
    <DropdownMenuItem disabled={connecting} onSelect={() => void connect()}>
      <RotateCcw /> {connecting ? 'Connecting…' : 'Offline. Try again'}
    </DropdownMenuItem>
  );
}

/** Folder the local agent works in. Fixed once the thread has a user message; hidden for cloud. */
export function FolderChip({ session }: { session: Session }) {
  const pickFolder = useAppStore((s) => s.pickFolder);
  const setFolder = useAppStore((s) => s.setFolder);
  const recent = useAppStore((s) => s.recentFolders);
  if (session.runner === 'cloud') return null;
  const locked = session.messages.some((m) => m.role === 'user');
  const name = session.cwd ? basename(session.cwd) : 'Thread folder';
  const title = session.cwd ? `This Mac, in ${hideHome(session.cwd)}` : 'This Mac, in a folder of the thread’s own';
  if (locked)
    return (
      <Fixed title={title}>
        <Laptop className="size-3.5 shrink-0" />
        <span className="truncate">{name}</span>
      </Fixed>
    );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Quiet aria-label={`Folder: ${session.cwd ?? 'the thread’s own'}`} title={title}>
          <Laptop className="size-3.5 shrink-0" />
          <span className="truncate">{name}</span>
        </Quiet>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuItem onSelect={() => void pickFolder(session.id)}>
          <FolderOpen /> Choose folder…
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!session.cwd} onSelect={() => void pickFolder(session.id, true)}>
          <RotateCcw /> Use thread folder
        </DropdownMenuItem>
        {recent.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Recent</DropdownMenuLabel>
            {recent.map((p) => (
              <DropdownMenuItem key={p} onSelect={() => setFolder(session.id, p)} title={p}>
                <Clock /> <span className="truncate">{basename(p)}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ACCESS: Record<Access, { label: string; icon: typeof Hand; about: string }> = {
  ask: { label: 'Ask', icon: Hand, about: 'Asks before every command and file edit' },
  auto: { label: 'Auto', icon: ShieldCheck, about: 'Works in the thread folder on its own, asks to go outside it' },
  full: { label: 'Full access', icon: ShieldAlert, about: 'No sandbox and no approvals' },
};

/** Fixed to asking, for threads about other people's text: a label, nothing to choose. */
function AsksFirst() {
  return (
    <span
      title="Asks before it changes anything; may run simple read-only commands without asking"
      className="flex shrink-0 items-center gap-1.5 px-1.5 text-caption text-muted-foreground"
    >
      <Hand className="size-3.5 shrink-0" /> Asks first
    </span>
  );
}

/**
 * What the agent may do without asking, for this thread only. Rust turns the
 * mode into the CLI's own flags (runners.rs `Access`); full access is
 * confirmed first and stays marked while it is on.
 */
export function AccessChip({ session }: { session: Session }) {
  const setAccess = useAppStore((s) => s.setAccess);
  const [confirming, setConfirming] = useState(false);
  if (session.runner === 'cloud') return null;
  const { label, icon: Icon } = ACCESS[session.access];
  const agent = RUNNER_LABEL[session.runner];

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Quiet
            aria-label={`Access: ${label}`}
            title={`${label}: ${ACCESS[session.access].about}`}
            className={cn('shrink-0', session.access === 'full' && 'bg-destructive/10 font-medium text-status-danger hover:bg-destructive/15 hover:text-status-danger data-[state=open]:bg-destructive/15 data-[state=open]:text-status-danger')}
          >
            <Icon className="size-3.5 shrink-0" />
            <span className={cn(session.access !== 'full' && '@max-[19rem]:hidden')}>{label}</span>
          </Quiet>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel>Access in this thread</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={session.access}
            onValueChange={(v) => {
              if (v !== 'full') setAccess(session.id, v as Access);
              else if (session.access !== 'full') setConfirming(true);
            }}
          >
            {(Object.keys(ACCESS) as Access[]).map((a) => (
              <DropdownMenuRadioItem key={a} value={a}>
                <div className="min-w-0">
                  <div>{ACCESS[a].label}</div>
                  <div className="text-meta font-normal text-muted-foreground">{a === 'ask' && (session.runner === 'codex' || session.outside) ? 'Asks before file edits and commands, except maybe simple read-only ones like ls' : ACCESS[a].about}</div>
                </div>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <div className="px-2 py-1.5 text-meta text-muted-foreground">A change applies from the next message.</div>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog.Root open={confirming} onOpenChange={setConfirming}>
        {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
        <Dialog.Content
          role="alertdialog"
          className="fixed top-1/2 left-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-background p-5 text-foreground shadow-xl"
        >
          <Dialog.Title className="text-body font-medium">Give {agent} full access?</Dialog.Title>
          <Dialog.Description className="mt-2 text-compact text-muted-foreground">
            In this thread it will run any command and change or delete any file your user account can, with network access,
            without a sandbox and without asking you. A mistake, or instructions hidden in a file or web page it reads, can
            destroy or leak your data.
          </Dialog.Description>
          <div className="mt-4 flex justify-end gap-2">
            <Dialog.Close asChild>
              <Button size="sm" variant="ghost" autoFocus>
                Cancel
              </Button>
            </Dialog.Close>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                setAccess(session.id, 'full');
                setConfirming(false);
              }}
            >
              Give full access
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}

/** What the agent is given besides its own tools: connectors and skills, in one menu. */
function AddMenu({ session }: { session: Session }) {
  const [open, setOpen] = useState(false);
  const { mcps, skills, freshen } = useThreadTools(session);
  const live = useAppStore((s) => s.connection === 'connected');
  const signedIn = useAppStore((s) => !!s.auth.user);
  const picked = [...mcps.filter((m) => session.mcpIds.includes(m.id)), ...skills.filter((k) => session.skillIds.includes(k.id))];
  const n = session.mcpIds.length + session.skillIds.length;
  const known = live || mcps.length + skills.length > 0;
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) freshen();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Quiet menu={false} className="shrink-0 px-1.5" aria-label={`Connectors and skills${n ? `: ${n} on` : ''}`} title={picked.length ? picked.map((p) => p.name).join(', ') : 'Add connectors and skills'}>
          <Plus className="size-4 shrink-0" />
          {picked.length > 0 && (
            <span className="flex -space-x-1 @max-[22rem]:hidden">
              {picked.slice(0, 3).map((it) => (
                <EntityIcon key={it.id} name={it.name} icons={it.icons} fallback={it.fallback} seed={it.id} className="size-4 ring-2 ring-background" />
              ))}
            </span>
          )}
          {n > 0 && <span className={cn('tabular-nums', n <= 3 && picked.length === n && '@min-[22rem]:hidden')}>{n}</span>}
        </Quiet>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(26rem,var(--radix-dropdown-menu-content-available-height))] w-72">
        {known || !signedIn ? (
          <>
            <Members session={session} kind="mcp" label="Connectors" items={mcps} selected={session.mcpIds} open={open} />
            {signedIn && (
              <>
                <DropdownMenuSeparator />
                <Members session={session} kind="skill" label="Skills" items={skills} selected={session.skillIds} open={open} />
              </>
            )}
          </>
        ) : (
          <GetConnected />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Members({
  session,
  kind,
  label,
  items: now,
  selected,
  open: shown,
}: {
  session: Session;
  kind: MemberKind;
  label: string;
  items: CatalogItem[];
  selected: string[];
  open: boolean;
}) {
  const toggleMember = useAppStore((s) => s.toggleMember);
  const items = useHeld(now, shown);
  const { lists, other } = useThreadTools(session);
  // Picks are stored on the control plane, so they need a live connection.
  const live = useAppStore((s) => s.connection === 'connected');
  const signedIn = useAppStore((s) => !!s.auth.user);
  const pickPopular = useConnectDialog((s) => s.pick);
  const open = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.name);
  const workspace = other?.name ?? open;
  const connect = useConnectDialog((s) => s.show);
  if (!signedIn)
    return (
      <>
        <DropdownMenuLabel>Popular apps</DropdownMenuLabel>
        {POPULAR.slice(0, 7).map((c) => (
          <DropdownMenuItem key={c.name} onSelect={() => pickPopular(c.name, session.id)}>
            <EntityIcon name={c.name} icons={[c.icon]} /> {c.name}
          </DropdownMenuItem>
        ))}
      </>
    );
  // Skills: the workspace's own first, then the platform built-ins every workspace shares.
  const groups = [
    { title: `${label}${workspace ? ` in ${workspace}` : ''}`, list: items.filter((it) => !it.builtin) },
    { title: `Built-in ${label.toLowerCase()}`, list: items.filter((it) => it.builtin) },
  ].filter((g) => g.list.length > 0);

  return (
    <>
      {items.length === 0 && (
        <>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <div className="px-2.5 py-1.5 text-caption text-muted-foreground">
            {lists === 'loading' ? 'Loading…' : kind === 'mcp' ? 'Nothing connected yet' : 'No skills in the workspace yet'}
          </div>
        </>
      )}
      {groups.map((g) => (
        <DropdownMenuGroup key={g.title} aria-label={g.title}>
          <DropdownMenuLabel>{g.title}</DropdownMenuLabel>
          {g.list.map((it) => (
            <DropdownMenuCheckboxItem
              key={it.id}
              checked={selected.includes(it.id)}
              disabled={!live}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={() => void toggleMember(session.id, kind, it.id)}
            >
              <EntityIcon name={it.name} icons={it.icons} fallback={it.fallback} seed={it.id} />
              <div className="min-w-0">
                <div className="truncate">{it.name}</div>
                {it.description && <div className="truncate text-meta font-normal text-muted-foreground">{it.description}</div>}
              </div>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      ))}
      {kind === 'mcp' &&
        (other ? (
          // Connecting happens in the open workspace.
          <div className="px-2.5 py-1.5 text-caption text-muted-foreground">To connect another app, open this thread in {other.name}.</div>
        ) : (
          <DropdownMenuItem disabled={!live} onSelect={() => connect(session.id)}>
            <Plus /> Connect an app…
          </DropdownMenuItem>
        ))}
    </>
  );
}
