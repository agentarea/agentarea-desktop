/**
 * A session a teammate shared: a row in the inbox, and the conversation at its
 * side, to read or to go on with. All of it is someone else's text: shown, never
 * run, and its links and paths open nothing.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, Folder, FolderOpen, Info, Loader2, Share2 } from 'lucide-react';
import { AgentAvatar, AgentMark } from '@/components/AgentMark';
import { agentLabel, ClaudeIcon, CodexIcon, RUNNER_LABEL } from '@/assets/icons';
import { ago, basename, sizeText } from '@/components/format';
import { LinksOff } from '@/components/FileChip';
import { groupMessages, MessageRow, ToolGroup } from '@/components/MessageView';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { StatusIndicator } from '@/components/ui/status-indicator';
import type { CatalogItem, Runner } from '@/data';
import { inWorkspace, listAgents, listTaskEvents } from '@/lib/api';
import { historyMessages } from '@/lib/cloud';
import { webAppUrl } from '@/lib/config';
import { applyPatch, asMessages, checkPatch, continuePrompt, type PatchCheck, type SharedMessage } from '@/lib/share';
import { useKept } from '@/lib/kept';
import { senderName, useShares, type SharedItem } from '@/lib/shares';
import { cn } from '@/lib/utils';
import { lastRunner, useAppStore } from '@/store';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SharedMessages({ messages, dense }: { messages: SharedMessage[]; dense?: boolean }) {
  return (
    <LinksOff.Provider value={true}>
      {groupMessages(asMessages(messages)).map((g) =>
        Array.isArray(g) ? <ToolGroup key={g[0].id} tools={g} dense={dense} /> : <MessageRow key={g.id} message={g} dense={dense} />,
      )}
    </LinksOff.Provider>
  );
}

export function Tick({ on, onChange, disabled, children }: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className={cn('flex items-start gap-2 text-control', disabled && 'opacity-60')}>
      <input type="checkbox" className="mt-0.5 size-3.5 accent-primary" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">{children}</span>
    </label>
  );
}

/** Who sent it, as far as AgentArea can tell. */
export const senderText = (item: SharedItem) =>
  !item.share
    ? 'Unknown sender'
    : item.confirmed === false
      ? `Signed “${item.share.from.name}”, but saved by someone else`
      : item.confirmed
        ? item.share.from.name
        : `Signed “${item.share.from.name}”, not confirmed`;

/** The messages: in the file, or read from the task it points to. */
function useShared(item: SharedItem) {
  const { share, found } = item;
  const [messages, setMessages] = useState<SharedMessage[] | null>(share?.task ? null : (share?.messages ?? []));
  const [error, setError] = useState<string | null>(null);
  const agentId = share?.task?.agentId;
  const taskId = share?.task?.taskId;
  useEffect(() => {
    if (!agentId || !taskId) return setMessages(share?.messages ?? []);
    let live = true;
    listTaskEvents(agentId, taskId, inWorkspace(found.slug)).then(
      (events) => live && setMessages(historyMessages(events).map(({ role, text, tool, result }) => ({ role, text, tool, result }))),
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [share, agentId, taskId, found.slug]);
  return { messages, error };
}

export function SharedThread({ item, onClose, onStarted }: { item: SharedItem; onClose: () => void; onStarted: (id: string) => void }) {
  const { share, key } = item;
  const open = useShares((s) => s.open);
  const hide = useShares((s) => s.hide);
  const { messages, error } = useShared(item);
  const [going, setGoing] = useState(false);
  const [applied, setApplied] = useState<string[]>([]);
  const onApplied = (dir: string) => setApplied((l) => [...l, dir]);
  useEffect(() => open(key), [key, open]);
  const remove = () => {
    hide(key);
    onClose();
  };
  if (!share)
    return (
      <div className="m-auto flex max-w-sm flex-col items-center px-6 text-center">
        <p className="text-control">This shared session can’t be opened</p>
        <p className="mt-1 text-caption text-pretty text-muted-foreground">{item.error}</p>
        <Button size="sm" variant="outline" className="mt-4" onClick={item.of ? remove : onClose}>
          {item.of ? 'Dismiss' : 'Close'}
        </Button>
      </div>
    );
  const web = share.task && webAppUrl(`/w/${encodeURIComponent(item.found.slug)}/tasks/${share.task.taskId}`);
  const code = share.repo && [share.repo.remote, share.repo.branch, share.repo.commit?.slice(0, 8)].filter(Boolean).join(' · ');
  return (
    <div data-shared-thread className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-start gap-3 border-b border-border px-5 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[16px]/[24px] font-semibold" title={share.title}>
            {share.title}
          </h2>
          <p className="text-caption text-muted-foreground">
            {[
              senderText(item),
              ago(share.sentAt),
              share.agent ?? RUNNER_LABEL[share.runner],
              !code && share.folder,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {code && <p className="truncate text-caption text-muted-foreground" title={code}>{code}</p>}
        </div>
        <Button size="xs" variant="ghost" className="text-muted-foreground" title="Takes it out of the inbox. The shared session itself stays where it is" onClick={remove}>
          Dismiss
        </Button>
        {web && (
          <Button size="xs" variant="outline" onClick={() => void import('@tauri-apps/plugin-opener').then((o) => o.openUrl(web))}>
            Open task
          </Button>
        )}
        {!going && (
          <Button size="xs" variant={share.purpose === 'take' ? 'default' : 'outline'} disabled={!messages} onClick={() => setGoing(true)}>
            Continue
          </Button>
        )}
      </header>
      {going && messages && <Continue item={item} messages={messages} applied={applied} onApplied={onApplied} onCancel={() => setGoing(false)} onStarted={onStarted} />}
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
        <div className="mx-auto flex max-w-[720px] flex-col gap-5 px-6 py-6">
          {share.note && (
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2">
              <p className="text-caption text-muted-foreground">{share.purpose === 'take' ? 'Left to do' : 'What to look at'}</p>
              <p className="mt-0.5 text-control whitespace-pre-wrap break-words">{share.note}</p>
            </div>
          )}
          {error ? (
            <p role="alert" className="text-control text-status-danger">
              The task can’t be read: {error}
            </p>
          ) : !messages ? (
            <p className="text-control text-muted-foreground">Loading…</p>
          ) : messages.length === 0 ? (
            <p className="text-control text-muted-foreground">There are no messages in it.</p>
          ) : (
            <SharedMessages messages={messages} />
          )}
          {!share.task && !share.results && <p className="text-caption text-muted-foreground">What tools returned was left out by the sender.</p>}
          {share.patch && <Patch item={item} applied={applied} onApplied={onApplied} />}
        </div>
      </div>
    </div>
  );
}

/** What the patch would do in `dir`, asked of git there; null until it is known. */
function useCheck(dir: string | null, patch: string | null) {
  const [found, setFound] = useState<{ dir: string; check: PatchCheck | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!dir || !patch) return setFound(null);
    let live = true;
    setFound(null);
    checkPatch(dir, patch).then(
      (check) => live && setFound({ dir, check, error: null }),
      (e) => live && setFound({ dir, check: null, error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [dir, patch]);
  const now = found?.dir === dir ? found : null;
  return { check: now?.check ?? null, error: now?.error ?? null, fits: !!now?.check && !now.check.problem };
}

/** Which files change, and whether it fits. */
function CheckResult({ dir, item, check, error }: { dir: string; item: SharedItem; check: PatchCheck | null; error: string | null }) {
  if (error)
    return (
      <p role="alert" className="text-caption text-pretty break-words">
        Can’t be applied in {basename(dir)}: {error}
      </p>
    );
  if (!check) return <p className="text-caption text-muted-foreground">Checking…</p>;
  const share = item.share!;
  const other = share.repo?.commit && check.commit !== share.repo.commit;
  const run = check.files.filter((f) => f.runs || f.executable);
  return (
    <div data-patch-check className="flex flex-col gap-1.5">
      <ul className="max-h-40 overflow-y-auto font-mono text-caption scrollbar-sleek">
        {check.files.map((f) => (
          <li key={f.path} className="flex gap-3">
            <span className="min-w-0 flex-1 break-all">{f.path}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {[f.kind === 'added' ? 'new' : f.kind === 'deleted' && 'deleted', f.executable && 'executable', `+${f.added} −${f.removed}`].filter(Boolean).join(' · ')}
            </span>
          </li>
        ))}
      </ul>
      {run.length > 0 && (
        <div data-patch-runs className="rounded-md border border-border bg-muted/40 px-3 py-2 text-caption text-pretty">
          Read {run.length === 1 ? 'this file' : 'these files'} before you apply. {run.length === 1 ? 'It' : 'They'} can run commands when you open, install, build or commit, without asking you. Tests and other code run too, once you start them.
          <span className="mt-1 block max-h-24 overflow-y-auto font-mono break-all scrollbar-sleek">{run.map((f) => f.path).join(', ')}</span>
        </div>
      )}
      {check.problem ? (
        <p role="alert" className="text-caption text-pretty">
          These changes don’t apply in {basename(dir)}.
          {other && ` It is on commit ${check.commit?.slice(0, 8) ?? 'none'}; they were made on ${share.repo!.commit!.slice(0, 8)}.`}
          <span className="mt-1 block max-h-24 overflow-y-auto font-mono whitespace-pre-wrap break-all text-muted-foreground scrollbar-sleek">{check.problem}</span>
        </p>
      ) : (
        <p className="text-caption text-pretty text-muted-foreground">
          They apply cleanly in {basename(dir)}
          {check.branch && `, on ${check.branch}`}
          {other && `, though it is on another commit than ${senderName(item) ?? 'the sender'}’s (${share.repo!.commit!.slice(0, 8)})`}. Nothing is committed.
        </p>
      )}
    </div>
  );
}

function FolderPicker({ value, none, onChange }: { value: string | null; none: { label: string; pick: boolean }; onChange: (dir: string | null) => void }) {
  const recent = useAppStore((s) => s.recentFolders);
  const pick = async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const dir = await open({ directory: true, multiple: false, title: 'Choose a folder' });
    if (typeof dir === 'string') onChange(dir);
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" aria-label="Folder">
          <Folder className="size-3.5" />
          <span className="max-w-48 truncate">{value ? basename(value) : none.label}</span>
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuItem onSelect={() => void pick()}>
          <FolderOpen /> Choose folder…
        </DropdownMenuItem>
        {none.pick && (
          <DropdownMenuItem onSelect={() => onChange(null)}>
            <Folder /> {none.label}
          </DropdownMenuItem>
        )}
        {recent.length > 0 && <DropdownMenuSeparator />}
        {recent.map((p) => (
          <DropdownMenuItem key={p} title={p} onSelect={() => onChange(p)}>
            <Folder /> <span className="truncate">{basename(p)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The uncommitted changes that came along: to read, copy, or apply in a folder the user picks. */
function Patch({ item, applied, onApplied }: { item: SharedItem; applied: string[]; onApplied: (dir: string) => void }) {
  const { leftOut, ...share } = item.share!;
  const text = share.patch!;
  const [open, setOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [dir, setDir] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const done = !!dir && applied.includes(dir);
  const { check, error, fits } = useCheck(applying && !done ? dir : null, text);
  const apply = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await applyPatch(dir!, text);
      onApplied(dir!);
    } catch (e) {
      setFailed(errorText(e));
    }
    setBusy(false);
  };
  return (
    <div data-patch className="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-control">
          Uncommitted changes <span className="text-caption text-muted-foreground tabular-nums">{sizeText(text.length)}</span>
        </p>
        <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
        </Button>
        <Button size="xs" variant="ghost" onClick={() => void navigator.clipboard.writeText(text)}>
          Copy patch
        </Button>
        {!applying && (
          <Button size="xs" variant="outline" onClick={() => setApplying(true)}>
            Apply…
          </Button>
        )}
      </div>
      {leftOut.length > 0 && (
        <p className="max-h-24 overflow-y-auto text-caption text-pretty text-muted-foreground scrollbar-sleek">
          Changed too, but not in it: <span className="font-mono break-all">{leftOut.join(', ')}</span>
        </p>
      )}
      {applying && (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <FolderPicker value={dir} none={{ label: 'Choose your copy of the repository', pick: false }} onChange={setDir} />
            {!done && (
              <Button size="sm" disabled={!fits || busy} onClick={() => void apply()}>
                {busy && <Loader2 className="animate-spin" />}
                Apply changes
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setApplying(false)}>
              Close
            </Button>
          </div>
          {done ? <StatusIndicator kind="done">Applied in {basename(dir)}. Nothing is committed.</StatusIndicator> : dir && <CheckResult dir={dir} item={item} check={check} error={error} />}
          {failed && (
            <p role="alert" className="text-caption text-pretty break-words">
              {failed}
            </p>
          )}
        </div>
      )}
      {open && <pre className="max-h-96 overflow-auto border-t border-border pt-2 font-mono text-caption scrollbar-sleek">{text}</pre>}
    </div>
  );
}

/** Going on with it: which agent, in which folder, and whether to apply the changes that came along first. */
function Continue({
  item,
  messages,
  applied,
  onApplied,
  onCancel,
  onStarted,
}: {
  item: SharedItem;
  messages: SharedMessage[];
  /** folders the changes that came along are applied in */
  applied: string[];
  onApplied: (dir: string) => void;
  onCancel: () => void;
  onStarted: (id: string) => void;
}) {
  const share = item.share!;
  const startThread = useAppStore((s) => s.startThread);
  const [runner, setRunner] = useState<Runner>(() => lastRunner(useAppStore.getState().sessions));
  const [agent, setAgent] = useState<CatalogItem | null>(null);
  const [agents, setAgents] = useState<CatalogItem[] | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [patch, setPatch] = useState(false);
  const [ask, setAsk] = useKept(`ask:${item.key}`, '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The agents of the workspace it was shared in: what was shared there stays there.
  useEffect(() => {
    let live = true;
    listAgents(inWorkspace(item.found.slug))
      .then((list) => live && setAgents(list))
      .catch(() => live && setAgents([]));
    return () => {
      live = false;
    };
  }, [item.found.slug]);

  const local = runner !== 'cloud';
  const here = !!cwd && applied.includes(cwd);
  const wanted = local && patch && !!cwd && !here;
  const { check, error: misfit, fits } = useCheck(wanted ? cwd : null, share.patch);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      if (wanted) {
        await applyPatch(cwd!, share.patch!);
        onApplied(cwd!);
      }
      const text = continuePrompt(share, messages, { ask, applied: local && (wanted || here), cloud: !local, from: senderName(item) ?? 'someone (not confirmed)' });
      const id = await startThread({ runner, agent: local ? null : agent, title: share.title.slice(0, 60), cwd: local ? cwd : null, text, access: 'ask', shared: true, of: item.of });
      setAsk('');
      onStarted(id);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <div data-continue className="flex shrink-0 flex-col gap-3 border-b border-border bg-muted/40 px-5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" aria-label="Agent">
              <AgentMark runner={runner} agentId={agent?.id} name={agent?.name} size={14} />
              {local ? RUNNER_LABEL[runner] : agentLabel(agent?.name)}
              <ChevronDown className="size-3 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
            <DropdownMenuLabel>On this computer</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => setRunner('claude')}>
              <ClaudeIcon className="size-3.5" /> Claude Code
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setRunner('codex')}>
              <CodexIcon className="size-3.5" /> Codex
            </DropdownMenuItem>
            {!!agents?.length && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Agents in the cloud</DropdownMenuLabel>
                {agents.map((a) => (
                  <DropdownMenuItem
                    key={a.id}
                    onSelect={() => {
                      setRunner('cloud');
                      setAgent(a);
                    }}
                  >
                    <AgentAvatar id={a.id} name={a.name} size={16} /> <span className="truncate">{agentLabel(a.name)}</span>
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {local && <FolderPicker value={cwd} none={{ label: 'A new, empty folder', pick: true }} onChange={setCwd} />}
      </div>
      <textarea
        rows={2}
        value={ask}
        aria-label="What should the agent do"
        placeholder="Go on from where it stopped"
        onChange={(e) => setAsk(e.target.value)}
        className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-control outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
      />
      {share.patch && local && (
        <Tick on={(patch && !!cwd) || here} onChange={setPatch} disabled={!cwd || here}>
          Apply {senderName(item) ?? 'the sender'}’s uncommitted changes in this folder first
          {!cwd && <span className="block text-caption text-muted-foreground">Choose the folder with your copy of the repository.</span>}
          {here && <span className="block text-caption text-muted-foreground">They are applied already.</span>}
        </Tick>
      )}
      {wanted && <CheckResult dir={cwd!} item={item} check={check} error={misfit} />}
      <p className="flex items-start gap-1.5 text-caption text-pretty text-muted-foreground">
        <Info className="mt-px size-3.5 shrink-0" />
        {local
          ? 'Runs on your account and asks before it changes anything.'
          : 'Runs in the workspace’s cloud, under the rules set for that agent, which is told that this conversation came from someone else.'}
      </p>
      {error && (
        <p role="alert" className="text-caption text-status-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || (wanted && !fits)} onClick={() => void start()}>
          {busy && <Loader2 className="animate-spin" />}
          {wanted ? 'Apply and start' : 'Start'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export { Share2 as SharedIcon };
