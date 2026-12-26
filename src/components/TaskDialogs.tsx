/** Run now, Edit and Save as task. They live at the app's root: the thread or page they came from may go. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ExternalLink, Loader2, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { agentLabel } from '@/assets/icons';
import { AgentAvatar } from '@/components/AgentMark';
import { openExternal } from '@/components/FileChip';
import { shortTitle } from '@/components/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { CatalogItem } from '@/data';
import { sameAccount } from '@/lib/account';
import { cleanText } from '@/lib/clean';
import { webAppUrl } from '@/lib/config';
import { navigate, stayAt } from '@/lib/history';
import { useLastKnown } from '@/lib/lastKnown';
import { AGENTS, readAgents } from '@/lib/lists';
import { formatMoney, useCurrency } from '@/lib/taskMoney';
import { cronOf, cronWords, localZone, simpleOf, zoneNote, type Simple } from '@/lib/schedule';
import { closeTaskDialog, useTaskDialog, type TaskDialog } from '@/lib/taskDialog';
import { addSchedule, changeSaved, changeSchedule, draftOf, inputsOf, noteRefused, Problem, runSaved, runTrigger, saveTask, startOnce, startProblem, tasksChanged, useRefused, useRunLimit, useStarts, type Draft, type SavedTask, type TasksPlace, type Where } from '@/lib/tasks';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

export function TaskDialogs() {
  const open = useTaskDialog((s) => s.open);
  const place = useAppStore((s) => `${s.env.id}/${s.auth.user?.email ?? s.auth.status}`);
  useEffect(() => closeTaskDialog, [place]);
  const body = useRef<HTMLDivElement>(null);
  const slug = useAppStore((s) => s.workspaces.find((w) => w.id === open?.of)?.slug ?? null);
  const w: Where = { id: open?.of ?? '', slug };
  return (
    <Dialog.Root open={!!open} onOpenChange={(on) => !on && closeTaskDialog()}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content
        ref={body}
        tabIndex={-1}
        aria-describedby={undefined}
        onInteractOutside={(e) => e.preventDefault()}
        // Not on a button: the Enter that opened this must not press it.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          body.current?.focus();
        }}
        className="fixed top-1/2 left-1/2 z-50 flex max-h-[86vh] w-[min(560px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl outline-none"
      >
        {open?.kind === 'run' && <RunNow w={w} {...open} />}
        {open?.kind === 'edit' && <Edit w={w} {...open} />}
        {open?.kind === 'save' && <SaveAs w={w} {...open} />}
      </Dialog.Content>
    </Dialog.Root>
  );
}

type Of<K extends TaskDialog['kind']> = Extract<TaskDialog, { kind: K }> & { w: Where };

function Frame({ title, children, note, error, actions }: { title: string; children: ReactNode; note?: ReactNode; error?: string | null; actions: ReactNode }) {
  return (
    <>
      <div className="flex items-center gap-3 px-5 pt-4 pb-3">
        <Dialog.Title className="min-w-0 flex-1 truncate text-[16px]/[24px] font-semibold">{title}</Dialog.Title>
        <Dialog.Close asChild>
          <Button variant="ghost" size="icon-xs" aria-label="Close">
            <X />
          </Button>
        </Dialog.Close>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto scrollbar-sleek border-t border-border px-5 py-4 text-compact">{children}</div>
      <div className="flex flex-col gap-2 border-t border-border px-5 py-3">
        {error && (
          <p role="alert" className="text-caption break-words text-status-danger">
            {error}
          </p>
        )}
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-caption text-muted-foreground">{note}</span>
          {actions}
        </div>
      </div>
    </>
  );
}

const Label = ({ text, hint, children }: { text: string; hint?: ReactNode; children: ReactNode }) => (
  <label className="flex flex-col gap-1">
    <span className="text-control">{text}</span>
    {children}
    {hint && <span className="text-caption text-muted-foreground">{hint}</span>}
  </label>
);
const Cancel = () => (
  <Dialog.Close asChild>
    <Button variant="outline" size="sm">
      Cancel
    </Button>
  </Dialog.Close>
);
const FIELD = 'rounded-md border border-input bg-transparent text-compact outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60';
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const useAgentsOf = (w: Where): CatalogItem[] | undefined => {
  const connected = useAppStore((s) => s.connection === 'connected');
  useEffect(() => {
    if (w.id && connected) readAgents(w.id, w.slug).catch((e) => console.warn('loading the agents failed:', e));
  }, [w.id, w.slug, connected]);
  return useLastKnown<CatalogItem[]>(AGENTS, w.id);
};

/** Opens a place of the Tasks page, in its workspace. */
const show = (of: string, at: TasksPlace) =>
  navigate(async () => {
    // The user went elsewhere meanwhile.
    if (useAppStore.getState().workspaceId !== of && !(await useAppStore.getState().enterWorkspace(of))) return;
    stayAt('tasks', at);
  });

/* ── Run now ─────────────────────────────────────────────────────── */

function RunNow({ w, of, saved, trigger, usual }: Of<'run'>) {
  const it = (saved ?? trigger)!;
  const agent = useAgentsOf(w)?.find((a) => a.id === it.agentId);
  const connected = useAppStore((s) => s.connection === 'connected');
  const inputs = saved ? inputsOf(saved) : [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [wrong, setWrong] = useState<string | null>(null);
  const key = `run:${it.id}`;
  const { busy, problem } = useStarts((s) => s.by[key]) ?? { busy: false, problem: null };
  // Known when this was opened: the user has had time to look at Runs. One that came up here blocks the button.
  const [before] = useState(problem);
  const again = !!problem?.unsure && problem === before;

  const start = async () => {
    const changed: Record<string, unknown> = {};
    for (const i of inputs) {
      const value = values[i.key];
      if (value === undefined || value === i.value) continue;
      try {
        changed[i.key] = i.json ? JSON.parse(value) : value;
      } catch {
        return setWrong(i.key);
      }
    }
    setWrong(null);
    const mine = useTaskDialog.getState().open;
    const run = await startOnce(w, key, () => (saved ? runSaved(w, saved, changed) : runTrigger(w, trigger!)));
    // Closed meanwhile: it runs, and the user is elsewhere.
    if (!run || useTaskDialog.getState().open !== mine) return;
    closeTaskDialog();
    show(of, { tab: 'runs', run });
  };

  return (
    <Frame
      title={`Run “${shortTitle(it.name)}”`}
      note={connected ? 'It starts at once, on your behalf.' : 'Offline: nothing can be started.'}
      error={problem && startProblem(problem)}
      actions={
        <>
          <Cancel />
          <Button type="button" size="sm" disabled={busy || !connected || problem?.status === 403 || (problem?.unsure && !again)} onClick={() => void start()}>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? 'Starting…' : again ? 'Run again' : 'Run now'}
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-2">
        <AgentAvatar id={it.agentId} name={agent?.name} size={18} />
        <span className="min-w-0 truncate">{agentLabel(agent?.name)}</span>
      </div>
      <p className="max-h-32 overflow-y-auto scrollbar-sleek rounded-md bg-muted/60 px-3 py-2 break-words whitespace-pre-wrap select-text">{cleanText(it.text) || 'No instruction'}</p>
      {inputs.length > 0 && <h3 className="-mb-2 text-caption text-muted-foreground">Parameters</h3>}
      {inputs.map((i) =>
        i.hidden ? (
          <Label key={i.key} text={i.key}>
            <span className="text-muted-foreground">Looks like a secret: used as saved, not shown</span>
          </Label>
        ) : (
          <Label key={i.key} text={i.key} hint={wrong === i.key ? <span className="text-status-danger">This one has to stay valid JSON</span> : undefined}>
            <textarea
              rows={(values[i.key] ?? i.value).length > 70 || (values[i.key] ?? i.value).includes('\n') ? 3 : 1}
              value={values[i.key] ?? i.value}
              aria-invalid={wrong === i.key}
              onChange={(e) => setValues((v) => ({ ...v, [i.key]: e.target.value }))}
              className={cn(FIELD, 'resize-none px-3 py-1.5')}
            />
          </Label>
        ),
      )}
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Limit</dt>
        <dd>
          <RunLimit w={w} agentId={it.agentId} />
        </dd>
        <dt className="text-muted-foreground">Usual cost</dt>
        <dd>{usual}</dd>
      </dl>
    </Frame>
  );
}

/** What stops a run of this agent, as the server says it. */
export function RunLimit({ w, agentId }: { w: Where; agentId: string }) {
  const { value, problem } = useRunLimit(w, agentId);
  const connected = useAppStore((s) => s.connection === 'connected');
  const currency = useCurrency(connected);
  if (value) return <>{value.amount === null ? 'The server names none for this agent' : `Stops at ${formatMoney(value.amount, currency)} per run`}</>;
  return <span className="text-muted-foreground">{problem ? (problem.status === 403 ? 'You have no access to the limits' : 'Couldn’t be read') : connected ? 'Loading…' : 'Not known while offline'}</span>;
}

/* ── The form ────────────────────────────────────────────────────── */

interface Fields {
  name: string;
  text: string;
  agentId: string;
  /** null: by hand */
  when: Simple | null;
}
const FIRST: Simple = { every: 'week', day: 1, time: '09:00' };
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** A new agent is only offered from the list; the present one stays even if it isn't in it. */
function TaskFields({ w, value, onChange, agentFixed }: { w: Where; value: Fields; onChange: (v: Partial<Fields>) => void; agentFixed?: string }) {
  const agents = useAgentsOf(w) ?? [];
  return (
    <>
      <Label text="Name">
        <Input maxLength={255} value={value.name} onChange={(e) => onChange({ name: e.target.value })} className="h-8 text-compact" />
      </Label>
      <Label text="What it does">
        <textarea rows={7} maxLength={20000} value={value.text} onChange={(e) => onChange({ text: e.target.value })} className={cn(FIELD, 'resize-y px-3 py-2')} />
      </Label>
      <Label text="Agent" hint={agentFixed}>
        <select disabled={!!agentFixed} value={value.agentId} onChange={(e) => onChange({ agentId: e.target.value })} className={cn(FIELD, 'h-8 px-2')}>
          {!agents.some((a) => a.id === value.agentId) && <option value={value.agentId}>The same agent</option>}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {agentLabel(a.name)}
            </option>
          ))}
        </select>
      </Label>
    </>
  );
}

function WhenFields({ value, zone, optional, onChange }: { value: Simple | null; zone: string; /** it may also be run by hand only */ optional: boolean; onChange: (v: Simple | null) => void }) {
  return (
    <div role="group" aria-label="When it runs" className="flex flex-col gap-1">
      <span className="text-control">When it runs</span>
      <div className="flex flex-wrap gap-2">
        <select
          aria-label="How often"
          value={value?.every ?? ''}
          onChange={(e) => onChange(e.target.value ? { ...(value ?? FIRST), every: e.target.value as Simple['every'], day: 1 } : null)}
          className={cn(FIELD, 'h-8 px-2')}
        >
          {optional && <option value="">By hand</option>}
          <option value="day">Every day</option>
          <option value="weekdays">Weekdays</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
        </select>
        {value?.every === 'week' && (
          <select aria-label="Day of the week" value={value.day} onChange={(e) => onChange({ ...value, day: +e.target.value })} className={cn(FIELD, 'h-8 px-2')}>
            {WEEK.map((d, i) => (
              <option key={d} value={(i + 1) % 7}>
                {d}
              </option>
            ))}
          </select>
        )}
        {value?.every === 'month' && (
          <select aria-label="Day of the month" value={value.day} onChange={(e) => onChange({ ...value, day: +e.target.value })} className={cn(FIELD, 'h-8 px-2')}>
            {Array.from({ length: 31 }, (_, i) => (
              <option key={i} value={i + 1}>
                day {i + 1}
              </option>
            ))}
          </select>
        )}
        {value && <input type="time" aria-label="Time" value={value.time} onChange={(e) => e.target.value && onChange({ ...value, time: e.target.value })} className={cn(FIELD, 'h-8 px-2 tabular-nums')} />}
      </div>
      {value && (
        <span className="text-caption text-muted-foreground">
          {zoneNote(zone) ? `The time is${zoneNote(zone)}.` : 'Your local time.'}
          {value.every === 'month' && value.day > 28 && ` Months without a day ${value.day} are skipped.`}
        </span>
      )}
    </div>
  );
}

const sameWhen = (a: Simple | null, b: Simple | null) => (a && b ? cronOf(a) === cronOf(b) : a === b);
const complete = (f: Fields) => !!f.name.trim() && !!f.text.trim();

function Edit({ w, of, saved, triggers }: Of<'edit'>) {
  const own = triggers ?? [];
  const crons = own.filter((t) => t.type === 'cron');
  const cron = crons.length === 1 ? crons[0] : null;
  const was = cron?.cron ? simpleOf(cron.cron) : null;
  const first: Fields = { name: saved?.name ?? cron?.name ?? '', text: saved?.text ?? '', agentId: saved?.agentId ?? cron?.agentId ?? '', when: was };
  // What is saved already counts as the start: a second try sends only the rest.
  const [base, setBase] = useState(first);
  const [now, setNow] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stuck, setStuck] = useState(false);
  const connected = useAppStore((s) => s.connection === 'connected');
  const refused = useRefused((s) => s.refused);
  const whenKey = cron ? `edit:${cron.id}` : `schedule:${of}`;
  // An earlier try to add one got no answer.
  const lost = useStarts((s) => !cron && !!s.by[`add:${saved?.id}`]);
  const zone = cron ? (cron.zone ?? 'UTC') : localZone();
  // Null: it can be changed here.
  const whyNotWhen = refused[whenKey] ? 'Your role in this workspace doesn’t let you change when it runs.' : !triggers ? 'The schedule couldn’t be read, so it can’t be changed now.' : crons.length > 1 ? 'It has several schedules: change them in AgentArea.' : cron && !was ? `${cronWords(cron.cron ?? '')}: change it in AgentArea.` : null;
  const patch = saved && {
    ...(now.name.trim() !== base.name.trim() && { name: now.name.trim() }),
    ...(now.text !== base.text && { description: now.text }),
    ...(now.agentId !== base.agentId && { agent_id: now.agentId }),
  };
  const about = !!patch && Object.keys(patch).length > 0;
  const when = !whyNotWhen && !!now.when && !sameWhen(now.when, base.when);

  const save = async () => {
    setBusy(true);
    setError(null);
    const same = sameAccount();
    const mine = useTaskDialog.getState().open;
    let step: 'about' | 'when' = 'about';
    let done = false;
    try {
      if (saved && about) {
        await changeSaved(w, saved.id, patch!);
        if (!same()) return;
        setBase((b) => ({ ...now, when: b.when }));
        done = true;
      }
      step = 'when';
      if (when) {
        if (cron) await changeSchedule(w, cron.id, cronOf(now.when!));
        else await addSchedule(w, { ...saved!, name: now.name.trim(), agentId: now.agentId }, cronOf(now.when!), zone);
        if (!same()) return;
        useStarts.setState((s) => ({ by: Object.fromEntries(Object.entries(s.by).filter(([k]) => k !== `add:${saved?.id}`)) }));
      }
      if (useTaskDialog.getState().open === mine) closeTaskDialog();
    } catch (e) {
      if (!same()) return;
      const what = step === 'about' ? 'this task' : 'when it runs';
      const unsure = e instanceof Problem && e.unsure;
      const no = e instanceof Problem && e.status === 403;
      noteRefused(step === 'about' ? `edit:${saved!.id}` : whenKey, e);
      if (unsure || (no && step === 'about')) setStuck(true);
      if (unsure && step === 'when' && !cron) useStarts.setState((s) => ({ by: { ...s.by, [`add:${saved!.id}`]: { busy: false, problem: e } } }));
      setError(
        `${done ? `The task is saved, ${unsure ? 'but it isn’t known whether its schedule is' : 'its schedule isn’t'}. ` : ''}${no ? `You can’t change ${what}: your role in this workspace doesn’t allow it.` : errorText(e)}${
          unsure ? ' It may have been saved all the same: close this and look before you try again.' : ''
        }`,
      );
    } finally {
      setBusy(false);
      if (same()) tasksChanged(w);
    }
  };
  const url = w.slug && webAppUrl(`/w/${encodeURIComponent(w.slug)}${cron ? `/triggers/${encodeURIComponent(cron.id)}` : '/tasks/saved'}`);

  return (
    <Frame
      title={saved ? 'Edit saved task' : `Edit the schedule of “${shortTitle(cron?.name ?? '')}”`}
      note={connected ? null : 'Offline: nothing can be saved.'}
      error={error}
      actions={
        <>
          <Cancel />
          <Button size="sm" disabled={busy || stuck || !connected || !(about || when) || (!!saved && !complete(now))} onClick={() => void save()}>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      {saved && (
        <TaskFields
          w={w}
          value={now}
          onChange={(v) => setNow((x) => ({ ...x, ...v }))}
          agentFixed={own.length ? 'What starts this task belongs to this agent, so the agent can’t be changed.' : undefined}
        />
      )}
      {whyNotWhen ? (
        <div className="flex flex-col items-start gap-1">
          <span className="text-control">When it runs</span>
          <span className="text-muted-foreground">{whyNotWhen}</span>
          {url && triggers && (
            <Button variant="outline" size="xs" onClick={() => void openExternal(url)}>
              Open in AgentArea <ExternalLink />
            </Button>
          )}
        </div>
      ) : (
        <>
        {lost && now.when && <Note>An earlier try to add a schedule got no answer. Check in AgentArea that it isn’t there already: with two, the task runs twice.</Note>}
        <WhenFields key={of} value={now.when} zone={zone} optional={!cron} onChange={(when) => setNow((x) => ({ ...x, when }))} />
        </>
      )}
    </Frame>
  );
}

/* ── Save as task ────────────────────────────────────────────────── */

function SaveAs({ w, of, taskId, title }: Of<'save'>) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [now, setNow] = useState<Fields>({ name: title, text: '', agentId: '', when: null });
  const [made, setMade] = useState<SavedTask | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; final?: boolean } | null>(null);
  const [round, setRound] = useState(0);
  const connected = useAppStore((s) => s.connection === 'connected');
  useEffect(() => {
    let live = true;
    setError(null);
    draftOf(w, taskId).then(
      (d) => {
        if (!live) return;
        setDraft(d);
        setNow((x) => ({ ...x, text: cleanText(d.text), agentId: d.agentId }));
      },
      (e) => live && setError({ text: `What was asked couldn’t be read. ${errorText(e)}` }),
    );
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [of, taskId, round]);

  const save = async () => {
    if (!draft) return setRound((n) => n + 1);
    setBusy(true);
    setError(null);
    const same = sameAccount();
    const mine = useTaskDialog.getState().open;
    let task = made;
    try {
      task ??= await saveTask(w, { name: now.name.trim(), text: now.text, agentId: now.agentId, parameters: draft.parameters });
      if (!same()) return;
      setMade(task);
      if (now.when) await addSchedule(w, task, cronOf(now.when), localZone());
      if (!same()) return;
      const id = task.id;
      if (useTaskDialog.getState().open !== mine) return;
      closeTaskDialog();
      show(of, { tab: 'saved', saved: `task:${id}` });
    } catch (e) {
      if (!same()) return;
      const refused = e instanceof Problem && e.status === 403;
      const unsure = e instanceof Problem && e.unsure;
      noteRefused(task ? `schedule:${of}` : `save:${now.agentId}`, e);
      if (unsure && task) {
        const id = task.id;
        useStarts.setState((s) => ({ by: { ...s.by, [`add:${id}`]: { busy: false, problem: e } } }));
      }
      setError({
        text: task
          ? `The task is saved, ${unsure ? 'but it isn’t known whether its schedule is: look at Tasks, Saved, before you add one' : 'its schedule isn’t'}. ${refused ? 'You can’t add schedules in this workspace.' : errorText(e)}`
          : `${refused ? 'You can’t save tasks for this agent: your role in this workspace doesn’t allow it.' : errorText(e)}${unsure ? ' It may have been saved all the same: look at Tasks, Saved, before you try again.' : ''}`,
        final: refused || unsure,
      });
    } finally {
      setBusy(false);
      if (same()) tasksChanged(w);
    }
  };

  return (
    <Frame
      title="Save as task"
      note={connected ? 'Nothing runs now.' : 'Offline: nothing can be saved.'}
      error={error?.text}
      actions={
        <>
          <Cancel />
          <Button size="sm" disabled={busy || !connected || error?.final || (draft ? !complete(now) : !error)} onClick={() => void save()}>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? 'Saving…' : !draft && error ? 'Try again' : made ? 'Add the schedule' : 'Save'}
          </Button>
        </>
      }
    >
      {draft ? (
        <>
          {draft.outside && <Note>This text came with an event, not from you. Read it: the agent will follow it on every run.</Note>}
          {draft.savedId && <Note>This run already comes from a saved task. Saving makes another one, from this text alone: steps, checks and parameters don’t come along.</Note>}
          {cleanText(draft.text) !== draft.text && <Note>What looked like a secret was left out of the text.</Note>}
          <fieldset disabled={!!made} className="contents">
            <TaskFields w={w} value={now} onChange={(v) => setNow((x) => ({ ...x, ...v }))} />
          </fieldset>
          <WhenFields value={now.when} zone={localZone()} optional={!made} onChange={(when) => setNow((x) => ({ ...x, when }))} />
        </>
      ) : (
        !error && <p className="text-muted-foreground">{connected ? 'Loading what was asked…' : 'Offline'}</p>
      )}
    </Frame>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="rounded-md bg-muted px-3 py-2 text-caption">{children}</p>;
