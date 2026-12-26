import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ListX, X } from 'lucide-react';
import { AgentLine, ThisMac, WorkspaceMark } from '@/components/AgentMark';
import { AgentSays, ApprovalBody, RawName } from '@/components/ApprovalBody';
import { ReadBox } from '@/components/ReadBox';
import { day, exactTime } from '@/components/format';
import { BudgetStop, isBudgetStop } from '@/components/BudgetStop';
import { Composer } from '@/components/Composer';
import { CostChip } from '@/components/CostChip';
import { Hint } from '@/components/InboxKeys';
import { DropOverlay, useDropOver } from '@/components/DropZone';
import { openExternal } from '@/components/FileChip';
import { Markdown } from '@/components/Markdown';
import { ApprovalActions } from '@/components/MessageView';
import { SaveTaskButton } from '@/components/SaveTask';
import { ShareButton } from '@/components/ShareDialog';
import { PanelToggle, SidePanelDock } from '@/components/SidePanel';
import { BrowserLinks, BrowserOffer } from '@/components/TaskBrowser';
import { Conversation } from '@/components/SplitView';
import { Button } from '@/components/ui/button';
import { Dialog } from 'radix-ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { StatusIndicator, type StatusKind } from '@/components/ui/status-indicator';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { Session } from '@/data';
import { continueTask, GRANTS, openQuestion, pendingArguments, pendingWords, placeOf, reachedLimit, type CloudInboxItem, type Limit } from '@/lib/api';
import { isForm, type Asked } from '@/lib/cloud';
import { webAppUrl } from '@/lib/config';
import { selectionKey, lastAsked, type InboxSelection, type InboxThread } from '@/lib/inbox';
import { onItsWay, requestKey, useDecisions } from '@/lib/decisions';
import { openFix } from '@/lib/fix';
import { causeNow, causeOf, isFailed, untilText } from '@/lib/failed';
import { sameAccount } from '@/lib/account';
import { taskTitle, threadTitle } from '@/lib/names';
import { useApprovalCard } from '@/lib/approvalCards';
import { approvalFacts, cloudSays, speaker } from '@/lib/approvalFacts';
import { stayAt, useHistory } from '@/lib/history';
import { answerOpen, flow, replyReady, slots, tell, useSlot } from '@/lib/inboxKeys';
import { giveBack, takeUp, useKept } from '@/lib/kept';
import type { Approval, Decision } from '@/lib/local';
import type { TasksPlace } from '@/lib/tasks';
import { howOften, isStopped, markSeen, removeStopped, runsLike, useRemoving } from '@/lib/stopped';
import { useWasRead } from '@/lib/reading';
import { appOf, heading, whatHappened, type App } from '@/lib/whatHappened';
import { aimedAt } from '@/lib/steady';
import { approvalName, visible, visibleText } from '@/lib/toolCalls';
import { cn } from '@/lib/utils';
import { sendNow, threadById, useAppStore } from '@/store';

type Beside = InboxThread;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * What is chosen in the inbox, read and answered there: the open workspace, its
 * panes and its list of threads stay as they are. Rendered with a key per item.
 */
export function InboxDetail({ item, onClose, onOpenFull }: { item: Beside; onClose: () => void; onOpenFull: (threadId: string) => void }) {
  if (item.kind === 'cloud' && item.item.kind === 'tool_call') return <HeldCall item={item.item} of={item.of} onClose={onClose} />;
  return <Thread item={item} onClose={onClose} onOpenFull={onOpenFull} />;
}

/** In the order of the item's row: the workspace, the title, who works. */
function Header({ title, full, of, who, status, actions, onClose }: { title: string; full?: string; /** the workspace */ of: string; who?: ReactNode; status?: ReactNode; actions?: ReactNode; onClose: () => void }) {
  return (
    <header className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-2">
      <WorkspaceMark of={of} />
      <div className="@container min-w-0 flex-1">
        <h2 className="truncate text-control" title={full ?? title}>
          {title}
        </h2>
        <div className="mt-0.5 flex h-5 min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          {who}
          {status}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <Button variant="ghost" size="icon-xs" aria-label="Close" onClick={onClose}>
          <X />
        </Button>
      </div>
    </header>
  );
}

export const STATUS: Record<string, [StatusKind, string]> = {
  completed: ['done', 'Completed'],
  failed: ['failed', 'Failed'],
  blocked: ['failed', 'Stopped'],
  cancelled: ['cancelled', 'Cancelled'],
  waiting_for_infrastructure: ['paused', 'Waiting for a service'],
  submitted: ['queued', 'Pending'],
  pending: ['queued', 'Pending'],
  preparing: ['queued', 'Pending'],
  scheduled: ['scheduled', 'Scheduled'],
  running: ['running', 'Running'],
  working: ['running', 'Running'],
};
const NEEDS_USER = /^(waiting_for_(approval|input|continuation)|blocked|failed)$/;
/** How often an open task is looked at again: while it works, and once it rests (it may go on from the web). */
const FOLLOW_MS = 3000;
const REST_MS = 20_000;

/** Follows the thread's task while it is on screen; how the task stands, null while that isn't known. */
function useTask(session: Session | undefined) {
  const followTask = useAppStore((s) => s.followTask);
  const connected = useAppStore((s) => s.connection === 'connected');
  const running = useAppStore((s) => !!(session && s.running[session.id]));
  const [state, setState] = useState<{ of: string; status: string; error: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const id = session?.id;
  const task = session?.runner === 'cloud' ? session.resumeId : null;
  useEffect(() => {
    if (!id || !task || !connected || running) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async (first: boolean) => {
      let next = FOLLOW_MS;
      if (first || !document.hidden) {
        try {
          const now = await followTask(id);
          if (!live) return;
          setFailed(false);
          if (now) {
            setState({ of: task, ...now });
            if (!STATUS[now.status] || /^(completed|failed|cancelled)$/.test(now.status)) next = REST_MS;
          }
        } catch (e) {
          console.warn('reading an open task failed:', e);
          if (!live) return;
          setFailed(true);
        }
      }
      timer = setTimeout(() => void look(false), next);
    };
    void look(true);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, task, connected, running, round, followTask]);
  return { state: state?.of === task && !running ? state : null, failed, lookAgain: () => setRound((n) => n + 1) };
}

function Thread({ item, onClose, onOpenFull }: { item: Beside; onClose: () => void; onOpenFull: (threadId: string) => void }) {
  const openBeside = useAppStore((s) => s.openBeside);
  const closeBeside = useAppStore((s) => s.closeBeside);
  const markRead = useAppStore((s) => s.markRead);
  const [id, setId] = useState<string | null | undefined>(undefined);
  // The item is one and the same for as long as this is on screen (the key).
  useEffect(() => {
    let live = true;
    let got: string | null = null;
    void openBeside(item).then((x) => {
      if (!live) return void (x && closeBeside(x));
      got = x;
      setId(x);
    });
    return () => {
      live = false;
      if (got) closeBeside(got);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const session = useAppStore((s) => (id ? threadById(s, id) : undefined));
  const running = useAppStore((s) => !!(id && s.running[id]));
  const approvals = useAppStore((s) => (id && s.approvals[id]) || NO_APPROVALS);
  const approving = approvals.length > 0;
  const turn = useTurn(approvals.map((a) => a.id));
  // An answer typed in a notification while the thread couldn't be opened.
  const unsentKey = `unsent:${selectionKey(item)}`;
  const [unsent] = useKept(unsentKey, '');
  const there = session?.id;
  useEffect(() => {
    if (there && unsent) giveBack(`reply:${there}`, takeUp(unsentKey) ?? '');
  }, [there, unsent, unsentKey]);
  const dropping = useDropOver((s) => !!id && s.over === id);
  const { state, failed, lookAgain } = useTask(session);
  // While it is listed it waits for the user; the inbox knows for what.
  const waiting = useAppStore((s) => (session?.runner === 'cloud' && session.resumeId ? s.cloudInbox.find((i) => i.kind === 'task' && i.taskId === session.resumeId) : undefined));
  const loadInbox = useAppStore((s) => s.loadInbox);
  const settle = useAppStore((s) => s.settle);
  const unsettle = useAppStore((s) => s.unsettle);
  const leaving = useRemoving((s) => !!waiting && isStopped(waiting) && s.leaving.includes(waiting.taskId));
  const stopped = waiting && isStopped(waiting) ? waiting : null;
  const all = useAppStore((s) => s.cloudInbox);
  const runs = stopped ? runsLike(stopped, all) : [];
  const stoppedId = stopped?.taskId;
  // One look at the last run is a look at all of them.
  useEffect(() => {
    if (stopped) markSeen(runs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stoppedId]);

  const count = session?.messages.length;
  useEffect(() => {
    if (id && count !== undefined) markRead(id);
  }, [id, count, markRead]);

  // A question of a task knows itself whether it takes a text.
  const textual = !!session && !approving && !waiting;
  useEffect(() => {
    if (textual) replyReady(selectionKey(item));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textual]);

  // The task came to need the user, or no longer does: the list on the left should say so too.
  const status = state?.status;
  const listed = !!waiting;
  useEffect(() => {
    if (status && NEEDS_USER.test(status) !== listed) void loadInbox();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, loadInbox]);

  if (!session)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Header title={item.kind === 'cloud' ? taskTitle(item.item) : 'Thread'} of={item.of} who={item.kind === 'cloud' && <AgentLine runner="cloud" agentId={item.item.agentId} name={item.item.agentName} />} onClose={onClose} />
        {id !== undefined && (
          <div className="m-auto flex max-w-[480px] flex-col gap-3 px-6 text-compact">
            <p className="text-center text-muted-foreground">This thread is gone.</p>
            {unsent && (
              <div className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-3">
                <p className="text-control">Your answer wasn’t sent</p>
                <p className="break-words whitespace-pre-wrap select-text">{unsent}</p>
              </div>
            )}
          </div>
        )}
      </div>
    );

  const last = session.messages[session.messages.length - 1];
  const asked = session.messages.find((m) => m.role === 'user')?.text;
  const [kind, label]: [StatusKind, string] = stopped
    ? STATUS.blocked
    : waiting || approving
      ? ['attention', 'Needs action']
      : running
        ? ['running', 'Running']
        : status
          ? (STATUS[status] ?? ['attention', 'Needs action'])
          : last?.role === 'error'
            ? ['failed', 'Failed']
            : session.asks === session.messages.length
              ? ['attention', 'Needs action']
              : ['done', 'Replied'];
  const known = waiting || approving || running || status || session.runner !== 'cloud';
  // What is asked stands above the reply box, not here as well.
  const docked = (m: Session['messages'][number]) => m === last && ((stopped && !leaving && m.role === 'error') || (waiting?.status === 'waiting_for_input' && m.request));
  const reason = state?.error ?? (last?.role === 'error' ? last.text : null);
  // The end of a long reply is the question; a short one is all in sight.
  const asks = !waiting && !approving && !running && session.asks === session.messages.length && last && last.text.length > 600 ? lastAsked(last.text) : null;
  const remove = () => {
    if (stopped) return removeStopped(runs);
    const { id: thread, readCount, asks } = session;
    settle(thread);
    tell({ text: 'Dismissed', action: { label: 'Undo', run: () => unsettle(thread, { readCount, asks }) } });
  };
  const removable = stopped ? !leaving : !waiting && !approving && !running && session.asks === session.messages.length;
  const leave = () => (flow.leave ? flow.leave(remove) : (remove(), onClose()));
  // What the note asks for is decided right here.
  const shown = waiting ? { ...session, messages: session.messages.filter((m) => m.role !== 'note' || !m.text.endsWith('Decide in the Inbox.')) } : session;
  const web = session.runner === 'cloud' && session.resumeId ? webPage(item.of, session.resumeId) : null;

  return (
    <div data-beside={session.id} className="relative flex min-h-0 flex-1 flex-col">
      <Header
        title={waiting ? taskTitle(waiting) : threadTitle(session)}
        full={waiting?.description || asked || session.title}
        of={item.of}
        who={
          <>
            <AgentLine runner={session.runner} agentId={session.agent?.id} name={session.agent?.name} />
            <ThisMac runner={session.runner} cwd={session.cwd} />
          </>
        }
        status={
          <>
            {known && <StatusIndicator kind={kind}>{label}</StatusIndicator>}
            <CostChip session={session} />
          </>
        }
        actions={
          <>
            {removable && !stopped && <Tool icon={ListX} name="Dismiss: takes it out of the inbox (E)" onClick={leave} />}
            {web && <Tool icon={ArrowUpRight} name="Open in AgentArea" onClick={() => void openExternal(web)} />}
            <SaveTaskButton session={session} of={item.of} />
            <ShareButton session={shown} iconOnly className="h-6 px-1.5" />
            <Button variant="outline" size="xs" onClick={() => onOpenFull(session.id)}>
              Open in workspace
            </Button>
            <PanelToggle session={session} small />
          </>
        }
        onClose={onClose}
      />
      <SidePanelDock session={session} working={!waiting && kind === 'running'}>
      <BrowserLinks session={session}>
      <Conversation session={{ ...shown, messages: shown.messages.filter((m) => !docked(m)) }} busy={!waiting && kind === 'running'} apart>
        {!waiting && status === 'failed' && state?.error && last?.role !== 'error' && <p className="text-compact break-words text-status-danger">{state.error}</p>}
      </Conversation>
      <div className="mx-auto w-full max-w-[720px] shrink-0 px-6 pb-5">
        {failed && <p className="mb-1.5 text-caption text-muted-foreground">AgentArea can’t be reached right now: this may be out of date.</p>}
        <BrowserOffer session={session} working={!waiting && kind === 'running'} />
        {approving ? (
          <LocalRequest key={approvals[0].id} approval={approvals[0]} turn={turn} />
        ) : waiting && !leaving ? (
          <Waiting key={`${waiting.taskId}:${waiting.status}:${waiting.escalationId}`} item={waiting} of={selectionKey(item)} workspace={item.of} session={session} reason={reason} web={web} runs={runs} onRemove={leave} onDone={lookAgain} />
        ) : (
          asks && (
            <Dock title="Asks a question">
              <Words>{asks}</Words>
            </Dock>
          )
        )}
        <Composer session={session} beside />
      </div>
      </BrowserLinks>
      </SidePanelDock>
      {dropping && <DropOverlay />}
    </div>
  );
}

function webPage(of: string, taskId: string): string | null {
  const slug = useAppStore.getState().workspaces.find((w) => w.id === of)?.slug;
  return slug ? webAppUrl(`/w/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}`) : null;
}

const NO_APPROVALS: Approval[] = [];

/** An action of the header: its name shows on hover and on focus. */
function Tool({ icon: Icon, name, onClick }: { icon: typeof X; name: string; onClick: () => void }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={name} onClick={onClick}>
            <Icon />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{name}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Which run of a repeated task is open, and the way to the others. */
/** How often it stopped; the other runs are in the list. */
function Runs({ runs, open, of }: { runs: CloudInboxItem[]; open: string; of: string }) {
  const at = runs.findIndex((r) => r.taskId === open);
  const { did, times, when } = howOften(runs);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button title={when} className="flex h-5 shrink-0 items-center gap-0.5 rounded-sm px-1 text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
          {at === 0 ? `${did === 'failed' ? 'Failed' : 'Stopped'} ${times} since ${day(runs[runs.length - 1].createdAt)}` : `Run of ${exactTime(runs[at]?.createdAt ?? '')}, ${runs.length} in all`} <ChevronDown aria-hidden className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
        {runs.map((r, i) => (
          <DropdownMenuItem key={r.taskId} aria-current={r.taskId === open || undefined} className={cn(r.taskId === open && 'font-medium')} onSelect={() => stayAtRun(r, of)}>
            {exactTime(r.createdAt)}
            {i === 0 && <span className="text-muted-foreground">latest</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Which of several requests comes now, counted from the first that was open together with it. */
function useTurn(ids: string[]): string | null {
  const known = useRef(new Set<string>());
  if (!ids.length) known.current.clear();
  for (const id of ids) known.current.add(id);
  const all = known.current.size;
  return all > 1 && ids.length ? `${all - ids.length + 1} of ${all}` : null;
}

/** One job at a time, with what went wrong. */
function useJob() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Whether it went through. */
  const run = async (job: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    let ok = true;
    try {
      await job();
    } catch (e) {
      setError(errorText(e));
      ok = false;
    }
    setBusy(false);
    return ok;
  };
  return { busy, error, run };
}

/** After the next request came up in the same place, a second click must not answer it. */
const DOUBLE_MS = 400;

/** What is asked of the user, above the reply box: it stays while the conversation scrolls. */
function Dock({ of, title, raw, warning, turn, icon = 'attention', actions, error, card, children }: { /** what exactly is asked, when that changes in place */ of?: string; title: string; /** the tool's name as the agent gave it, where the title has a readable one */ raw?: string | null; /** what is odd about that name */ warning?: string | null; turn?: string | null; icon?: StatusKind; /** the main one first */ actions?: ReactNode; error?: string | null; card?: ReturnType<typeof useApprovalCard>; children?: ReactNode }) {
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = Date.now();
  }, [of, !!actions]);
  return (
    <section
      ref={card?.ref as React.RefObject<HTMLElement | null> | undefined}
      data-dock
      data-current-request={card?.current || undefined}
      aria-label="Asked of you"
      className="mb-2 flex flex-col gap-2.5 rounded-md border border-border bg-card p-3"
      onClickCapture={(e) => {
        if (Date.now() - since.current >= DOUBLE_MS) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <StatusIndicator kind={icon} label={icon === 'failed' ? 'Stopped' : 'Needs action'} className="mt-0.5" />
        <p className="max-h-[4.5rem] min-w-0 flex-1 overflow-y-auto text-control break-words scrollbar-sleek">{title}</p>
        {turn && <span className="shrink-0 text-caption text-muted-foreground tabular-nums">{turn}</span>}
      </div>
      {(raw || warning) && (
        <div className="-mt-1.5">
          <RawName raw={raw ?? null} warning={warning ?? null} />
        </div>
      )}
      {children}
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
      {error && (
        <p role="alert" className="text-caption break-words text-status-danger">
          {error}
        </p>
      )}
    </section>
  );
}

/** What someone wrote, as long as it may be. */
const Words = ({ children }: { children: string }) => (
  <div className="max-h-[28vh] overflow-y-auto text-compact select-text scrollbar-sleek">
    <Markdown text={children} />
  </div>
);

/** What a CLI on this computer wants to do. */
function LocalRequest({ approval, turn }: { approval: Approval; turn: string | null }) {
  const approve = useAppStore((s) => s.approve);
  const key = requestKey(approval.session_id, approval.id);
  const sent = useDecisions((s) => s[key]);
  const decide = (d: Decision) => approve(approval.session_id, approval.id, d);
  const card = useApprovalCard(key, { ready: sent?.state !== 'unknown', busy: onItsWay(sent), decide: (yes) => decide(yes ? 'allow' : 'deny') });
  return (
    <Dock title={approvalFacts(approval).title} turn={turn} card={card} actions={<ApprovalActions approval={approval} keys={card.current} decide={(d) => answerOpen(() => decide(d), key)} />}>
      <ApprovalBody approval={approval} className="max-h-[28vh]" />
    </Dock>
  );
}

/** What the task waits for, with the way to give it. */
function Waiting({ item, of, workspace, session, reason, web, runs, onRemove, onDone }: { /** a stopped one: all runs of the same work */ runs: CloudInboxItem[]; onRemove: () => void; item: CloudInboxItem; /** its key in the inbox */ of: string; workspace: string; session: Session; reason: string | null; web: string | null; onDone: () => void }) {
  const [shows, setShows] = useState<Shows>('loading');
  if (item.status === 'waiting_for_approval')
    return (
      <Decide item={item} shows={shows} onDone={onDone} {...wants(item)}>
        <TaskArguments item={item} onShown={setShows} />
      </Decide>
    );
  if (item.status === 'waiting_for_input') return <Question item={item} of={of} session={session} web={web} />;
  if (isBudgetStop(item)) return <BudgetStop item={item} onDone={onDone} />;
  if (item.status === 'waiting_for_continuation') return <LimitReached item={item} reason={reason} onDone={onDone} />;
  return <Stopped item={item} of={workspace} reason={reason} web={web} runs={runs} onRemove={onRemove} onDone={onDone} />;
}

/**
 * A blocked run can't be resumed: the platform retries only failed ones and
 * continues only those at a limit. So: what stopped it, and the way to mend that.
 */
function Stopped({ item, of, reason: heard, web, runs, onRemove, onDone }: { onDone: () => void; item: CloudInboxItem; of: string; reason: string | null; web: string | null; runs: CloudInboxItem[]; onRemove: () => void }) {
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === of));
  const slug = workspace?.slug;
  const [app, setApp] = useState<App | null>(null);
  const failed = isFailed(item);
  const reason = (failed && item.error) || heard;
  const failedFor = causeOf(item);
  const cause = causeNow(item);
  const agent = cause?.model && slug && item.agentId ? webAppUrl(`/w/${encodeURIComponent(slug)}/agents/${encodeURIComponent(item.agentId)}/settings`) : null;
  // Only waiting or another model helps there: nothing for an agent to look into.
  const open = agent && (() => void openExternal(agent));
  const mend = cause?.id !== 'limit' || !open;
  const what = failedFor ? undefined : whatHappened(reason)?.kind;
  const known = !!what && what !== 'credit';
  const connection = app && slug && (what === 'sign-in' || what === 'access') ? webAppUrl(`/w/${encodeURIComponent(slug)}/connections/${encodeURIComponent(app.id)}`) : null;
  useEffect(() => {
    if (!known || !reason) return;
    let live = true;
    appOf(item, reason).then(
      (x) => live && setApp(x),
      (e) => console.warn('loading which app stopped a task failed:', e),
    );
    return () => {
      live = false;
    };
    // The card has a key per run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, reason]);
  const fix = () => openFix({ taskId: item.taskId, of, name: taskTitle(item), reason, agent: item.agentName, workspace: workspace?.name ?? null, url: web, runs: runs.length || 1, at: item.createdAt });
  useSlot('choice', {
    count: 0,
    // A reply that is written goes first.
    get filled() {
      return !slots.text?.filled;
    },
    pick: () => {},
    // It leads away from here.
    send: async () => ((mend ? fix : open!)(), true),
  });
  return (
    <Dock
      icon="failed"
      title={cause ? [cause.title, untilText(cause)].filter(Boolean).join(' ') : (failedFor?.title ?? heading(reason, app?.name, failed) ?? 'Stopped before it finished')}
      actions={
        <>
          {mend && (
            <Button size="sm" title="Opens a new task about this. You send it. ⌘↩" onClick={fix}>
              Fix with agent
            </Button>
          )}
          {open && (
            <Button size="sm" variant={mend ? 'outline' : 'default'} title={`Its settings, to pick another model${mend ? '' : '. ⌘↩'}`} onClick={open}>
              Open agent <ArrowUpRight />
            </Button>
          )}
          {failed && <RunAgain item={item} note={untilText(cause)} onDone={onDone} />}
          {connection && (
            <Button size="sm" variant="outline" onClick={() => void openExternal(connection)}>
              Open {visible(app!.name)} <ArrowUpRight />
            </Button>
          )}
          <Button size="sm" variant="ghost" className="text-muted-foreground" title={runs.length > 1 ? `Takes all ${runs.length} runs out of the inbox. E` : 'Takes it out of the inbox. E'} onClick={onRemove}>
            Dismiss
          </Button>
        </>
      }
    >
      {reason && failedFor?.id !== 'limit' && <Reason>{failed ? <p className="break-words whitespace-pre-wrap">{reason}</p> : <Markdown text={reason} />}</Reason>}
      {cause?.model && <p className="text-compact text-muted-foreground">{cause.until ? (untilText(cause) ? 'Pick another model for the agent, or wait until then.' : `The limit was reset ${exactTime(cause.until)}: a new run may go through.`) : 'Pick another model for the agent, or put it right with the provider.'}</p>}
      {failedFor && !cause && <p className="text-compact text-muted-foreground">The agent’s model has worked since: a new run may go through.</p>}
      {cause && runs.length > 1 && <FailedRuns runs={runs} open={item.taskId} of={of} />}
      {!cause && runs.length > 1 && (
        <div className="-mt-1 -ml-1 text-caption">
          <Runs runs={runs} open={item.taskId} of={of} />
        </div>
      )}
    </Dock>
  );
}

/** The start of a long text, all of it on request. */
function Reason({ children }: { children: ReactNode }) {
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || all) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 2);
    const sizes = new ResizeObserver(measure);
    measure();
    sizes.observe(el);
    return () => sizes.disconnect();
  }, [all, children]);
  return (
    <div>
      <div ref={box} data-reason className={cn('text-compact select-text', all ? 'max-h-[40vh] overflow-y-auto scrollbar-sleek' : 'line-clamp-4 max-h-[5.75rem]')}>
        {children}
      </div>
      {(long || all) && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="mt-1 rounded-sm text-caption text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring">
          {all ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

/** Another run, on the page this one is open on. */
const stayAtRun = (run: CloudInboxItem, of: string) =>
  useHistory.getState().view === 'tasks' ? stayAt('tasks', { tab: 'runs', run } satisfies TasksPlace) : stayAt('inbox', { kind: 'cloud', item: run, of } satisfies InboxSelection);

/** What failed for one and the same cause; one of them is open. */
function FailedRuns({ runs, open, of }: { runs: CloudInboxItem[]; open: string; of: string }) {
  const { times, when } = howOften(runs);
  return (
    <div>
      <p title={when} className="text-caption text-muted-foreground">
        Failed {times} since {day(runs[runs.length - 1].createdAt)}
      </p>
      <ul aria-label="Runs that failed for it" className="-mx-1.5 mt-1 max-h-40 overflow-y-auto scrollbar-sleek">
        {runs.map((r) => (
          <li key={r.taskId}>
            <button
              type="button"
              aria-current={r.taskId === open || undefined}
              title={r.description.slice(0, 600)}
              onClick={() => r.taskId !== open && stayAtRun(r, of)}
              className={cn('flex h-7 w-full items-center gap-2 rounded-sm px-1.5 text-left text-compact outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset', r.taskId === open && 'bg-accent')}
            >
              <span className="min-w-0 flex-1 truncate">{taskTitle(r)}</span>
              <span className="shrink-0 text-caption text-muted-foreground tabular-nums">{exactTime(r.createdAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** This one failed task, after a question: it works again, and that costs. */
function RunAgain({ item, note, onDone }: { item: CloudInboxItem; /** when what it failed for is over */ note: string | null; onDone: () => void }) {
  const retry = useAppStore((s) => s.retryCloud);
  const { busy, error, run } = useJob();
  /** the account it was asked for */
  const [asked, setAsked] = useState<(() => boolean) | null>(null);
  const go = async () => {
    if (!asked?.()) return setAsked(null);
    if (await run(() => retry(item))) {
      setAsked(null);
      onDone();
    }
  };
  return (
    <Dialog.Root
      open={!!asked}
      onOpenChange={(o) => {
        if (busy) return;
        const still = sameAccount();
        setAsked(() => (o ? still : null));
      }}
    >
      <Dialog.Trigger asChild>
        <Button size="sm" variant="outline">
          Run again…
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50" />
        <Dialog.Content role="alertdialog" className="fixed top-1/2 left-1/2 z-50 w-[400px] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
          <Dialog.Title className="text-control break-words">Run “{taskTitle(item)}” again?</Dialog.Title>
          <Dialog.Description className="mt-1.5 text-compact text-muted-foreground">
            Only this run of {exactTime(item.createdAt)}. It goes on from where it failed.
            {note && ` The limit holds ${note}: with the same model it will fail again.`}
          </Dialog.Description>
          {error && (
            <p role="alert" className="mt-2 text-caption break-words text-status-danger">
              {error}
            </p>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Dialog.Close asChild>
              <Button size="sm" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </Dialog.Close>
            <Button size="sm" disabled={busy} onClick={() => void go()}>
              Run again
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** What a cloud agent wants to run: readable, and as it is really called. */
function wants(item: CloudInboxItem): { title: string; raw: string | null; warning: string | null } {
  const tool = item.call?.tool ?? item.escalationTool;
  if (!tool) return { title: 'Wants to run a tool', raw: null, warning: null };
  const { name, raw, warning } = approvalName(tool, item.call?.connector);
  return { title: `Wants to run ${name}`, raw: name === raw ? null : raw, warning };
}

/** What is known of what it would run: it is there to be read, there is nothing to it, or it couldn't be loaded. */
type Shows = 'loading' | 'box' | 'nothing' | 'missing';
const showsOf = (args: unknown): Shows => (args && typeof args === 'object' && !Object.keys(args).length ? 'nothing' : 'box');
const decisionId = (item: CloudInboxItem) => `${item.taskId}:${item.escalationId}`;

/** What it would run (`children`) with the buttons; approved once that was read to its end, and the keys need both on screen. */
function Decide({ item, shows, onDone, title, raw, warning, children }: { raw?: string | null; warning?: string | null; item: CloudInboxItem; shows: Shows; onDone?: () => void; title: string; children: ReactNode }) {
  const resolveCloud = useAppStore((s) => s.resolveCloud);
  const { busy, error, run } = useJob();
  const id = decisionId(item);
  const read = useWasRead((s) => s[id]);
  // Not loaded, that is said above the buttons: then the user may still decide.
  const can = shows === 'box' ? !!read : shows !== 'loading';
  const ready = shows === 'box' || shows === 'nothing';
  const decide = (approved: boolean) =>
    run(async () => {
      await resolveCloud(item, approved);
      onDone?.();
    });
  const card = useApprovalCard(id, { ready, busy, decide });
  return (
    <Dock
      title={title}
      raw={raw}
      warning={warning}
      card={card}
      error={error}
      actions={
        <>
          <Button size="sm" disabled={busy || !can} onClick={(e) => aimedAt(e) && answerOpen(() => decide(true), id)}>
            Approve {card.current && <Hint>⌘↩</Hint>}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={(e) => aimedAt(e) && answerOpen(() => decide(false), id)}>
            Deny {card.current && <Hint>⌘⌫</Hint>}
          </Button>
        </>
      }
    >
      {children}
    </Dock>
  );
}

/** A shell command as it is, everything else as JSON. */
function Arguments({ id, value }: { /** the decision they are for */ id: string; value: unknown }) {
  const args = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (showsOf(value) === 'nothing') return <p className="text-caption text-muted-foreground">Without arguments</p>;
  const command = args && Object.keys(args).length === 1 && typeof args.command === 'string' ? args.command : null;
  return (
    <ReadBox id={id} text={visibleText(command ?? (typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '')))} className="max-h-[28vh]" />
  );
}

function TaskArguments({ item, onShown }: { item: CloudInboxItem; onShown: (shows: Shows) => void }) {
  const [args, setArgs] = useState<unknown>(undefined);
  const [failed, setFailed] = useState(false);
  const [words, setWords] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    pendingArguments(item).then(
      (a) => {
        if (!live) return;
        setArgs(a);
        // They explain, nothing waits for them.
        pendingWords(item, a).then(
          (w) => live && setWords(w),
          (e) => console.warn('loading what the agent said of its request failed:', e),
        );
      },
      (e) => {
        console.warn('loading what waits for approval failed:', e);
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
    // The card has a key per approval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // When they couldn't be loaded it is decided with the buttons only.
  const shows = failed || args === null ? 'missing' : args === undefined ? 'loading' : showsOf(args);
  useEffect(() => onShown(shows), [shows, onShown]);
  if (failed || args === null) return <p className="text-caption text-status-danger">What exactly it would run couldn’t be loaded.</p>;
  if (args === undefined) return <p className="text-caption text-muted-foreground">Loading what it would run…</p>;
  return (
    <>
      <AgentSays who={speaker('cloud', item.agentName)} words={words} />
      <Arguments id={decisionId(item)} value={args} />
    </>
  );
}

const NONE: string[] = [];

/** The question, and the ways to answer that aren't typing. */
function Question({ item, of, session, web }: { item: CloudInboxItem; of: string; session: Session; web: string | null }) {
  const running = useAppStore((s) => !!s.running[session.id]);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useKept(`picked:${item.taskId}:${asked?.text}`, NONE);
  // Asked again when the thread moves: a task can ask one question after another.
  const count = session.messages.length;
  useEffect(() => {
    if (running) return;
    let live = true;
    openQuestion(item.agentId, item.taskId, placeOf(item)).then(
      (q) => {
        if (!live) return;
        setAsked(q);
        setError(null);
      },
      (e) => live && setError(`The question couldn’t be loaded. ${errorText(e)}`),
    );
    return () => {
      live = false;
    };
  }, [item.agentId, item.taskId, item.workspaceSlug, count, running]);

  const q = asked && !isForm(asked) ? asked.questions[0] : null;
  const choices = q ? (q.type === 'boolean' ? ['Yes', 'No'] : (q.options ?? [])) : [];
  const many = q?.type === 'multiselect';
  const on = picked.filter((x) => choices.includes(x));
  const pick = (o: string) => setPicked(on.includes(o) ? on.filter((x) => x !== o) : many ? [...on, o] : [o]);
  // By key: chosen first, then sent; and still chosen if it didn't go through.
  const answerNow = async () => {
    const ok = await sendNow(session.id, on.join('\n'), asked!.id);
    if (ok) setPicked(NONE);
    return ok;
  };
  useSlot('choice', choices.length && !running ? { count: Math.min(9, choices.length), filled: on.length > 0, pick: (n) => pick(choices[n]), send: answerNow } : null);
  const textual = !!q && !choices.length;
  useEffect(() => {
    if (textual) replyReady(of);
  }, [textual, of]);

  if (running) return null;
  // What the thread has of it is there at once.
  const words = asked?.text || session.messages.filter((m) => m.request).pop()?.text || '';
  if (asked && isForm(asked))
    return (
      <Dock
        title="Asks for a form or a secret"
        actions={
          web && (
            <Button size="sm" onClick={() => void openExternal(web)}>
              Fill it in on the web <ArrowUpRight />
            </Button>
          )
        }
      >
        <Words>{words}</Words>
      </Dock>
    );
  // To this question and no other: if the agent asks something else by now, that comes up instead.
  const answer = (o: string) => {
    setPicked([o]);
    answerOpen(async () => {
      const ok = await sendNow(session.id, o, asked!.id);
      if (ok) setPicked(NONE);
      return ok;
    });
  };
  return (
    <Dock
      of={asked?.id}
      title="Asks a question"
      error={error}
      actions={
        choices.length > 0 && (
          <>
            {choices.map((o, i) => (
              <Choice key={o} n={i + 1} on={on.includes(o)} onClick={() => (many ? pick(o) : answer(o))}>
                {o}
              </Choice>
            ))}
            {many && (
              <Button size="sm" disabled={!on.length} onClick={() => answerOpen(answerNow)}>
                Send <Hint>⌘↩</Hint>
              </Button>
            )}
          </>
        )
      }
    >
      <Words>{words}</Words>
    </Dock>
  );
}

const Choice = ({ n, on, onClick, children }: { n: number; on: boolean; onClick: () => void; children: string }) => (
  <Button size="sm" variant="outline" aria-pressed={on} className={cn('h-auto min-h-8 py-1 text-left whitespace-normal', on && 'border-primary bg-accent')} onClick={onClick}>
    {n < 10 && <Hint>{n}</Hint>} {children}
  </Button>
);

const LIMIT_TEXT: Record<Limit, string> = {
  iteration_limit: 'It used all the steps it may take.',
  token_limit: 'It used all the tokens it may use.',
  tool_call_limit: 'It made all the tool calls it may make.',
  budget_exceeded: 'It spent its budget.',
};

function LimitReached({ item, reason, onDone }: { item: CloudInboxItem; reason: string | null; onDone: () => void }) {
  const loadInbox = useAppStore((s) => s.loadInbox);
  const { busy, error, run } = useJob();
  const [limit, setLimit] = useState<Limit | null>(null);
  const [typed, setAmount] = useKept<string | null>(`limit:${item.taskId}`, null);
  const amount = typed ?? (limit ? String(GRANTS[limit].amount ?? '') : '');
  useEffect(() => {
    let live = true;
    reachedLimit(item)
      .catch((): Limit => 'iteration_limit')
      .then((l) => {
        if (!live) return;
        setLimit(l);
      });
    return () => {
      live = false;
    };
    // The card has a key per stop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const n = Number(amount.replace(',', '.'));
  const valid = n > 0 && (limit === 'budget_exceeded' || Number.isInteger(n));
  const go = () =>
    run(async () => {
      await continueTask(item, limit!, n);
      setAmount(null);
      await loadInbox();
      onDone();
    });
  useSlot('choice', { count: 0, filled: valid && !busy, pick: () => {}, send: go });
  return (
    <Dock title="Stopped at its limit" error={error}>
      <Words>{reason ?? (limit ? LIMIT_TEXT[limit] : '')}</Words>
      {limit && (
        <form
          className="flex flex-wrap items-center gap-1.5 text-compact"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && !busy) answerOpen(go);
          }}
        >
          <label className="flex items-center gap-1.5">
            Allow
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              className="h-8 w-24 rounded-md border border-input bg-transparent px-2 tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            more {GRANTS[limit].unit}
          </label>
          <Button type="submit" size="sm" disabled={!valid || busy}>
            Continue <Hint>⌘↩</Hint>
          </Button>
        </form>
      )}
    </Dock>
  );
}

/** A call an agent outside AgentArea wants to make: there is no conversation to read, only the call. */
function HeldCall({ item, of, onClose }: { item: CloudInboxItem; of: string; onClose: () => void }) {
  const open = useAppStore((s) => s.cloudInbox.some((i) => i.taskId === item.taskId));
  const { call } = item;
  return (
    <div data-beside className="flex min-h-0 flex-1 flex-col">
      <Header
        title={taskTitle(item)}
        of={of}
        who={<AgentLine runner="cloud" name={item.agentName} label={item.agentName ? visible(item.agentName) : 'An agent outside AgentArea'} />}
        status={open ? <StatusIndicator kind="attention">Needs action</StatusIndicator> : <StatusIndicator kind="done">Handled</StatusIndicator>}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
        <div className="mx-auto flex max-w-[720px] flex-col gap-4 px-6 py-6">
          <p className="text-compact">
            {item.agentName ? visible(item.agentName) : 'An agent'} {wants(item).title.replace(/^W/, 'w')}.
          </p>
          {(call?.reason || call?.policy) && (
            <p className="text-compact text-muted-foreground">
              {[call.reason, call.policy && `Held by the policy “${call.policy}”.`].filter(Boolean).join(' ')}
            </p>
          )}
          {call?.expiresAt && open && <p className="text-caption text-muted-foreground">Waits until {new Date(call.expiresAt).toLocaleString()}</p>}
          {!open && <p className="text-compact text-muted-foreground">Nothing more to decide here.</p>}
        </div>
      </div>
      {open && (
        <div className="mx-auto w-full max-w-[720px] shrink-0 px-6 pb-5">
          <Decide item={item} shows={call ? showsOf(call.arguments) : 'missing'} {...wants(item)}>
            {call && (
              <>
                <AgentSays who={speaker('cloud', item.agentName)} words={cloudSays(call.arguments)} />
                <Arguments id={decisionId(item)} value={call.arguments} />
              </>
            )}
          </Decide>
        </div>
      )}
    </div>
  );
}
