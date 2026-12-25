import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Clock, FolderOpen, Laptop, RotateCcw, X } from 'lucide-react';
import { agentLabel, RUNNER_LABEL } from '@/assets/icons';
import { AgentMenu } from '@/components/AgentMenu';
import { choiceKey, type AgentChoice } from '@/components/AgentPicker';
import { Choice, PickList } from '@/components/Choice';
import { Composer, InCloud } from '@/components/Composer';
import { DropOverlay, useDropOver } from '@/components/DropZone';
import { basename } from '@/components/format';
import { Button } from '@/components/ui/button';
import { WorkspaceAvatar } from '@/components/WorkspaceAvatar';
import { lastCommand, rememberCommand, useAllAgents, useKnownWorkspaces } from '@/lib/allAgents';
import type { InboxSelection } from '@/lib/inbox';
import { dropFix } from '@/lib/fix';
import { accountKey, sameAccount } from '@/lib/account';
import { giveBack, useKept } from '@/lib/kept';
import { useLimits } from '@/lib/limits';
import { whyNotReady, type NotSent } from '@/lib/notSent';
import { hideHome } from '@/lib/share';
import { threadById, useAppStore } from '@/store';

const FOCUS = 'aa:new-task';
let wanted = false;
/** The cursor back into the start's text, whatever it is about. */
const refocus = () => window.dispatchEvent(new Event(FOCUS));
/** Put the cursor in the start screen's text, also when it is only about to open. */
export function focusNewTask() {
  wanted = true;
  // The start about a stopped task makes way for an empty one, which takes the cursor when it comes.
  if (!dropFix()) refocus();
}

const WAIT = 'Still connecting. Send it again in a moment.';

/** What a command is about, sent along with it. It is from outsiders, so a CLI here asks before it acts. */
export interface CommandContext {
  /** tells one from another, where the labels are the same */
  key: string;
  label: string;
  /** what it is, when it is one thing */
  title?: string;
  note?: string;
  /** what the agent will not get of it */
  loss?: string;
  /** the workspaces it is from */
  of: string[];
  /** commands to start from: they only fill the field */
  ready: { label: string; text: string }[];
  onClear: () => void;
  /** what `onClear` does, in words */
  leave?: string;
  build: (command: string) => Promise<{ text: string; title: string }>;
  onSent: () => void;
}

/**
 * The start of a thread for any agent of any workspace, or for a CLI here: who,
 * where, and the thread's own composer. The open workspace stays open.
 * `slot`: which unsent start it is.
 */
export function NewTask({ slot, at = '', context, onStarted }: { slot: 'inbox' | 'events' | 'fix'; /** a workspace whose page this is on: its agents first */ at?: string; context?: CommandContext; onStarted: (s: InboxSelection) => void }) {
  const workspaces = useKnownWorkspaces();
  const open = useAppStore((s) => s.workspaceId);
  const connected = useAppStore((s) => s.connection === 'connected');
  const connecting = useAppStore((s) => s.connection === 'connecting');
  const signedIn = useAppStore((s) => !!s.auth.user);
  const recent = useAppStore((s) => s.recentFolders);
  const agents = useAllAgents((s) => s.agents);
  const load = useAllAgents((s) => s.load);
  const { setUp, setAccess, begin } = useAppStore.getState();
  const [kept, setId] = useKept<string | null>(`start:${slot}${at && `:${at}`}`, null);
  const [fallback] = useState(() => crypto.randomUUID());
  const id = kept ?? fallback;
  const session = useAppStore((s) => threadById(s, id));
  const [text, setText] = useKept(`reply:${id}`, '');
  // Kept, as the view may be left and opened again meanwhile.
  const [sending, setSending] = useKept(`sending:${slot}${at && `:${at}`}`, false);
  const [error, setError] = useKept<NotSent | null>(`failed:${slot}${at && `:${at}`}`, null);
  /** Counts the starts that failed: the thread is set up again. */
  const [failed, setFailed] = useState(0);

  /** A stopped task is looked into by an agent here, which asks first, if there is one: not by whoever has the usual tasks. */
  const fixing = slot === 'fix';
  const clis = useLimits((s) => (fixing ? (['claude', 'codex'] as const).filter((r) => s[r] && s[r].state !== 'signed_out').join(' ') : ''));
  const cliKnown = useLimits((s) => !!s.claude && !!s.codex);
  const localFix = (): AgentChoice | null => {
    const used = lastCommand().to;
    if (used && 'runner' in used && clis.includes(used.runner)) return used;
    const runner = clis.split(' ')[0] as '' | 'claude' | 'codex';
    return runner ? { runner, model: null } : null;
  };
  const [chosen, setChosen] = useState<AgentChoice | null>(() => (fixing ? null : lastCommand(at).to));
  /**
   * The command is there already and the cursor in it: the ⌘↩ that led here,
   * pressed again or held, must not send it. Only after the user did something here.
   */
  const [touched, setTouched] = useState(false);
  const about = context?.key;
  useEffect(() => setTouched(false), [about]);
  // undefined: the user didn't choose one yet; null: the thread's own folder.
  const [folder, setFolder] = useState<string | null | undefined>(() => lastCommand(at).folder);
  const cwd = folder === undefined ? (recent[0] ?? null) : folder;
  const [home, setHome] = useState<string | undefined>(() => lastCommand(at).home);
  /** Chosen for these events only: others may be from somewhere else. */
  const [homeFor, setHomeFor] = useState<{ key: string; of: string } | null>(null);
  const known = (of: string | null | undefined) => (of && workspaces.some((w) => w.id === of) ? of : null);
  /** Where a CLI's thread is kept: with what it is about, if that is from one workspace. */
  const here = context ? (known(homeFor?.key === context.key ? homeFor.of : null) ?? known(context.of.length === 1 ? context.of[0] : null) ?? known(at) ?? open) : (known(home) ?? open);

  const ids = workspaces.map((w) => w.id).join(' ');
  useEffect(() => {
    if (connected) void load();
  }, [connected, ids, load]);
  const reload = useCallback(() => void load(true), [load]);

  /** Cloud agents can be shown: those of the last time while the server is asked. */
  const shown = connected || (connecting && workspaces.length > 0);
  const agentOf = (c: AgentChoice) => ('of' in c && shown ? agents[c.of]?.find((a) => a.id === c.agentId) : undefined);
  const nameOf = (c: AgentChoice): { name: string; where: string } | null => {
    if ('runner' in c) return { name: RUNNER_LABEL[c.runner], where: 'This Mac' };
    const agent = agentOf(c);
    const workspace = workspaces.find((w) => w.id === c.of);
    return agent && workspace ? { name: agentLabel(agent.name), where: workspace.name } : null;
  };
  const firstOf = (of: string | null | undefined): AgentChoice | null => {
    const agent = of && shown ? agents[of]?.[0] : undefined;
    return agent ? { of: of!, agentId: agent.id } : null;
  };
  const settled = !shown ? !connecting : at ? at in agents || !known(at) : workspaces.every((w) => w.id in agents);
  // The last one used; before that, an agent of the user's own workspace, then of the open one.
  const usual = () =>
    at ? (firstOf(at) ?? { runner: 'claude' as const, model: null }) :
    firstOf(workspaces.find((w) => w.personal)?.id) ??
    firstOf(open) ??
    workspaces.map((w) => firstOf(w.id)).find(Boolean) ?? { runner: 'claude' as const, model: null };
  // Nobody chose this one. It is there before the user types and then stays; a cloud agent never becomes a CLI here.
  const [first, setFirst] = useKept<AgentChoice | null>(`first:${slot}:${fixing ? about : at}`, null);
  const untouched = !sending && (fixing ? !touched : !text.trim());
  const proposed = chosen || !untouched || (first && nameOf(first)) ? null : ((fixing && localFix()) || (settled && (!fixing || cliKnown) ? usual() : null));
  const byDefault = proposed && !(first && 'of' in first && 'runner' in proposed) ? proposed : first;
  useEffect(() => {
    if (!chosen && byDefault && byDefault !== first) setFirst(byDefault);
  });
  // What the user chose is never replaced: while it can't be used, it says why.
  const to = chosen ?? byDefault;
  const found = to && nameOf(to);
  const called = useRef(lastCommand(at).called && lastCommand(at).to ? { key: choiceKey(lastCommand(at).to!), ...lastCommand(at).called! } : null);
  useEffect(() => {
    if (to && found) called.current = { key: choiceKey(to), ...found };
  });
  const cached = (c: AgentChoice) => {
    const known = 'of' in c && agents[c.of]?.find((a) => a.id === c.agentId);
    return known ? { name: agentLabel(known.name), where: workspaces.find((w) => 'of' in c && w.id === c.of)?.name ?? 'AgentArea' } : null;
  };
  const label = to && (found ?? (called.current?.key === choiceKey(to) ? called.current : cached(to)) ?? { name: 'Cloud agent', where: 'AgentArea' });
  const loading = to ? !found && shown && (!connected || (!!known('of' in to ? to.of : null) && !('of' in to && to.of in agents))) : !settled;
  const off =
    !to || found || loading || 'runner' in to
      ? null
      : !shown && !connecting
        ? signedIn
          ? 'AgentArea can’t be reached.'
          : 'You’re signed out of AgentArea.'
        : !shown
          ? null
          : !known(to.of)
            ? `${label!.where} isn’t in this account.`
            : agents[to.of] === null
              ? `${label!.where}’s agents couldn’t be loaded.`
              : `No longer in ${label!.where}.`;
  const usable = !!found;
  const of = to && 'of' in to ? to.of : here;

  // The thread is as the selectors say; its model is also changed in the composer.
  const local = !to || 'runner' in to;
  const agent = to && 'of' in to ? (agentOf(to) ?? (session?.agent?.id === to.agentId ? session.agent : null)) : null;
  const as = JSON.stringify([to && choiceKey(to), !!agent, local && cwd, of, failed]);
  const there = !!session;
  useLayoutEffect(() => {
    if (!kept) setId(id);
    // What is on its way stays as it was started.
    if (sending) return;
    setUp(id, {
      runner: to ? ('runner' in to ? to.runner : 'cloud') : 'cloud',
      agent: agent ?? null,
      cwd: local ? cwd : null,
      of: of || null,
      ...(to && 'runner' in to && { model: to.model }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `as` is all of it
  }, [id, as, there]);
  // Full access was given for the moment, not for whatever is started here later.
  useEffect(() => {
    if (threadById(useAppStore.getState(), id)?.access === 'full') setAccess(id, 'auto');
  }, [id, setAccess]);

  const box = useRef<HTMLDivElement>(null);
  const focus = useCallback(() => {
    const field = box.current?.querySelector('textarea');
    if (!field) return;
    wanted = false;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  useEffect(() => {
    if (wanted || slot === 'fix') focus();
    window.addEventListener(FOCUS, focus);
    return () => window.removeEventListener(FOCUS, focus);
  }, [focus, there, slot]);

  /** What the text was about when last typed: said once that is something else. */
  const [typed, setTyped] = useKept<{ text: string; key: string; label: string } | null>(`about:${slot}${at && `:${at}`}`, null);
  useEffect(() => {
    if (context && text !== (typed?.text ?? '')) setTyped({ text, key: context.key, label: context.title ?? context.label });
  }, [text, typed, context, setTyped]);
  const moved = context && text.trim() && typed?.text === text && typed.key !== context.key ? typed : null;

  /** The model may have been changed in the composer. */
  const now = (): AgentChoice | null => (to && 'runner' in to && session?.runner === to.runner ? { ...to, model: session.model } : to);
  const remember = (c: Partial<ReturnType<typeof lastCommand>>) => {
    const next: ReturnType<typeof lastCommand> = { to: chosen && now(), folder, home, ...c };
    const name = next.to && (nameOf(next.to) ?? (called.current?.key === choiceKey(next.to) ? called.current : null));
    if (name) next.called = { name: name.name, where: name.where };
    // Another workspace's agent was for this once: the page goes on with its own.
    if (at && next.to && 'of' in next.to && next.to.of !== at) [next.to, next.called] = [lastCommand(at).to, lastCommand(at).called];
    // Whoever looks into this one is not who gets the next task.
    if (!fixing) rememberCommand(next, at);
  };
  const choose = (c: AgentChoice) => {
    setTouched(true);
    setError(null);
    setChosen(c);
    remember({ to: c });
  };
  const chooseFolder = (path: string | null) => {
    setFolder(path);
    remember({ folder: path });
    if (path) useAppStore.getState().rememberFolder(path);
  };
  const browse = async () => {
    const { open: dialog } = await import('@tauri-apps/plugin-dialog');
    const dir = await dialog({ directory: true, multiple: false, title: 'Folder to work in' });
    if (typeof dir === 'string') chooseFolder(dir);
    focus();
  };
  const chooseWorkspace = (w: string) => {
    if (!local) {
      const first = firstOf(w);
      return first && choose(first);
    }
    if (context) return setHomeFor({ key: context.key, of: w });
    setHome(w);
    remember({ home: w });
  };

  /** All that a start is made with, as it is now. */
  const setting = () => {
    const s = useAppStore.getState();
    const t = threadById(s, id);
    return t && JSON.stringify([t.runner, t.agent?.id ?? null, t.model, t.effort, t.access, t.cwd, s.away.find((a) => a.session.id === id)?.workspaceId ?? null]);
  };
  const send = async (command: string) => {
    if (!to || !usable || sending) return;
    const online = () => local || useAppStore.getState().connection === 'connected';
    if (!online()) return setError({ text: WAIT });
    const [c, chosenNow, same, by] = [now()!, setting(), sameAccount(), accountKey()];
    setError(null);
    setSending(true);
    // From here on the field is for what comes next.
    setText('');
    focus();
    try {
      const about: { text: string; title?: string } = context ? await context.build(command) : { text: command };
      if (!same()) throw new Error('Not sent: the account changed.');
      if (!online()) throw new Error('Not sent: AgentArea can’t be reached.');
      if (setting() !== chosenNow) throw new Error('Not sent: the choice changed meanwhile.');
      setChosen(c);
      remember({ to: c });
      await begin(id, about.text, { title: about.title, outside: !!context });
    } catch (e) {
      giveBack(`reply:${id}`, command, by);
      setFailed((n) => n + 1);
      if (same()) setError(whyNotReady(e));
      return;
    } finally {
      setSending(false);
    }
    setId(crypto.randomUUID());
    context?.onSent();
    onStarted({ kind: 'thread', sessionId: id, of: of ?? '' });
  };

  const dropping = useDropOver((s) => s.over === id);
  const nameOfWorkspace = (w: string) => workspaces.find((x) => x.id === w)?.name ?? 'another workspace';
  const leaving = context && !local && of ? context.of.filter((w) => w !== of) : [];
  const problem = error?.text === WAIT && connected ? null : error;
  const trouble = session?.messages.filter((m) => m.role === 'error').pop()?.text;
  const back = (close: () => void) => () => (close(), focus());

  const agentMenu = session && (
    <AgentMenu
      session={session}
      name={label?.name ?? (loading ? 'Loading agents…' : 'Choose an agent')}
      where={label?.where ?? null}
      current={now()}
      off={off}
      workspaces={workspaces}
      agents={agents}
      onReload={reload}
      onOpen={() => void load()}
      onPick={choose}
    />
  );
  const place = (
    <>
      {to && !local && <InCloud />}
      {to && local && (
        <Choice label={`Folder: ${cwd ?? 'the thread’s own'}`} mark={<Laptop className="size-3.5 shrink-0" />} value={cwd ? basename(cwd) : 'Thread folder'} title={cwd ? `This Mac, in ${hideHome(cwd)}` : 'This Mac, in a folder of the thread’s own'}>
          {(close) => (
            <PickList
              label="Find a folder"
              current={cwd ?? ''}
              items={[
                ...recent.map((p) => ({ key: p, name: basename(p), detail: hideHome(p), mark: <Clock className="size-3.5" /> })),
                ...(cwd && !recent.includes(cwd) ? [{ key: cwd, name: basename(cwd), detail: hideHome(cwd), mark: <Clock className="size-3.5" /> }] : []),
                { key: '', name: 'Thread folder', detail: 'A folder of its own', mark: <RotateCcw className="size-3.5" /> },
              ]}
              last={{ name: 'Choose folder…', mark: <FolderOpen className="size-3.5" />, run: back(() => (close(), void browse())) }}
              onPick={(p) => {
                chooseFolder(p || null);
                back(close)();
              }}
            />
          )}
        </Choice>
      )}
      {workspaces.length > 1 && known(of) && of && (
        <Choice
          label={`Workspace: ${nameOfWorkspace(of)}`}
          title={`${nameOfWorkspace(of)}: ${local ? 'the workspace the thread is kept in' : 'the workspace of the agent'}`}
          mark={<WorkspaceAvatar workspace={workspaces.find((w) => w.id === of)!} className="size-3.5 rounded-[4px] text-[7px]" />}
          value={<span className="@max-[19rem]:hidden">{nameOfWorkspace(of)}</span>}
        >
          {(close) => (
            <PickList
              label="Find a workspace"
              current={of}
              items={workspaces.map((w) => ({
                key: w.id,
                name: w.name,
                mark: <WorkspaceAvatar workspace={w} className="size-4 rounded-sm text-[7px]" />,
                // A cloud agent works in its own: another workspace means another agent.
                ...(!local && w.id !== of && { detail: firstOf(w.id) ? nameOf(firstOf(w.id)!)?.name : w.id in agents ? 'No agents' : 'Loading agents…', off: !firstOf(w.id) }),
              }))}
              onPick={(w) => {
                if (w !== of) chooseWorkspace(w);
                back(close)();
              }}
            />
          )}
        </Choice>
      )}
    </>
  );

  return (
    <div
      ref={box}
      data-start
      data-beside={id}
      className="relative w-full"
      // After the field took the letter: set before that, React puts the old text back.
      onChange={() => setTouched(true)}
      onPointerDownCapture={() => setTouched(true)}
      onClickCapture={() => setTouched(true)}
      onKeyDownCapture={(e) => {
        if (!fixing || touched || e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || !(e.target instanceof HTMLTextAreaElement)) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {context && (
        <div className="mb-2 text-caption text-muted-foreground" data-context>
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-control text-foreground" title={context.label}>
              {context.label}
            </span>
            {context.note && <span className="min-w-0 shrink-[2] truncate" title={context.note}>{context.note}</span>}
            <button type="button" aria-label={context.leave ?? 'Leave the events out'} title={context.leave ?? 'Leave the events out'} disabled={sending} onClick={context.onClear} className="ml-auto shrink-0 rounded-sm hover:text-foreground">
              <X className="size-3.5" />
            </button>
          </div>
          {context.loss && <p className="mt-0.5 text-foreground">{context.loss}</p>}
          {leaving.length > 0 && of && (
            <p className="mt-0.5 text-foreground">
              Data of {leaving.map(nameOfWorkspace).join(', ')} goes to an agent in {nameOfWorkspace(of)}.
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap gap-1">
            {context.ready.map((r) => (
              <Button
                key={r.label}
                size="xs"
                variant="outline"
                className="border-border"
                disabled={sending}
                onClick={() => {
                  setText(r.text);
                  focus();
                }}
              >
                {r.label}
              </Button>
            ))}
          </div>
        </div>
      )}
      {session && <Composer session={session} start={{ agent: agentMenu, place, ready: usable && !sending, busy: sending, send: (t) => void send(t), access: context ? 'ask' : undefined, about: !!context, hint: fixing && !touched && text.trim() ? 'Edit it or press Send' : fixing && to && !local && label ? `To ${label.name}, in the cloud` : undefined }} />}
      <div className="px-1 empty:hidden [&>p]:mt-1.5 [&>p]:text-caption [&>p]:break-words">
        {/* One line at most: what the user has to act on. */}
        {off ? (
          <p role="status" className="flex gap-1 text-foreground">
            <span className="truncate" title={off}>
              {problem ? 'Not sent. ' : ''}
              {off}
            </span>
            <button type="button" className="shrink-0 underline underline-offset-2 hover:no-underline" onClick={() => box.current?.querySelector<HTMLElement>('[data-composer] [aria-label^="Agent:"]')?.click()}>
              Choose another agent
            </button>
          </p>
        ) : (problem ?? trouble) ? (
          <p role="alert" title={problem?.detail} className="text-status-danger">
            {problem?.text ?? trouble}
          </p>
        ) : (
          (moved || (fixing && !local)) && (
            <p role="status" className="text-foreground">
              {moved ? `Changed since you typed: it was about “${moved.label}”.` : 'It works in the cloud: it may act without asking you.'}
            </p>
          )
        )}
      </div>
      {dropping && <DropOverlay />}
    </div>
  );
}
