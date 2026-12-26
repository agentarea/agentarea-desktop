import { useState, type MouseEvent } from 'react';
import { Button } from '@/components/ui/button';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { cn } from '@/lib/utils';
import type { Message, Unsent } from '@/data';
import type { Approval, Decision } from '@/lib/local';
import { checkAgain, MAYBE, onItsWay, requestKey, sentLabel, useDecisions } from '@/lib/decisions';
import { approvalFacts } from '@/lib/approvalFacts';
import { readKey, useWasRead } from '@/lib/reading';
import { aimedAt } from '@/lib/steady';
import { useAppStore } from '@/store';
import { ApprovalBody } from './ApprovalBody';
import { FileChangeRow, isFileChange } from './FileChange';
import { Markdown } from './Markdown';

export { ToolGroup } from './ToolGroup';

/**
 * Consecutive tool calls collapse into one "Used N tools" row, as in Codex.
 * File writes/edits stay out of it: they show as their own "Edited x.ts" rows.
 */
export function groupMessages(messages: Message[]): (Message | Message[])[] {
  const out: (Message | Message[])[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    const grouped = m.role === 'tool' && !isFileChange(m);
    if (grouped && Array.isArray(last)) last.push(m);
    else out.push(grouped ? [m] : m);
  }
  return out;
}

export function MessageRow({ message: m, dense }: { message: Message; dense?: boolean }) {
  if (m.role === 'tool') return <FileChangeRow message={m} dense={dense} />;
  if (m.role === 'user' && m.unsent) return <UnsentMessage id={m.id} text={m.text} why={m.unsent.why} dense={dense} />;
  if (m.role === 'user')
    return (
      <div
        className={cn(
          'ml-auto max-w-[85%] whitespace-pre-wrap rounded-3xl bg-secondary text-foreground',
          dense ? 'px-3 py-1.5 text-compact' : 'px-4 py-2.5 text-body leading-relaxed',
        )}
      >
        <Foldable text={m.text} />
      </div>
    );
  if (m.role === 'note')
    return <div className={cn('text-muted-foreground italic', dense ? 'text-caption' : 'text-compact')}>{m.text}</div>;
  if (m.role === 'error')
    return (
      <div className={cn('whitespace-pre-wrap text-status-danger', dense ? 'text-caption' : 'text-body leading-relaxed')}>
        {m.text}
      </div>
    );
  return <Markdown text={m.text} className={cn('text-foreground/90', dense ? 'text-compact leading-normal' : 'text-body leading-relaxed')} />;
}

const WHY: Record<Unsent['why'], string> = {
  'not-started': 'Didn’t start',
  'not-arrived': 'Didn’t arrive',
  gone: 'The task was deleted',
  unclear: 'Not known if it arrived',
};

/** A message the server doesn't have, or may not have, until the user decides. */
function UnsentMessage({ id, text, why, dense }: { id: string; text: string; why: Unsent['why']; dense?: boolean }) {
  const decide = useAppStore((s) => s.decideUnsent);
  const link = 'underline underline-offset-2 hover:no-underline';
  return (
    <div className="flex flex-col">
      <MessageRow message={{ id, role: 'user', text }} dense={dense} />
      <div className="mt-1 flex justify-end gap-2 px-2 text-caption text-muted-foreground">
        <span role="status" className={cn(why !== 'unclear' && 'text-status-danger')}>
          {WHY[why]}
        </span>
        <button type="button" title={why === 'unclear' ? 'It may then run twice' : why === 'gone' ? 'Starts a new task' : undefined} className={link} onClick={() => decide(id, 'send')}>
          Send again
        </button>
        <button type="button" className={link} onClick={() => decide(id, 'remove')}>
          Remove
        </button>
      </div>
    </div>
  );
}

const FOLD_AT = 1500;

/** A long message of the user's (pasted logs, event data) shows its start until opened. */
function Foldable({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= FOLD_AT) return text;
  return (
    <>
      {open ? text : `${text.slice(0, 600).trimEnd()}…`}
      <button onClick={() => setOpen(!open)} className="mt-1 block text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground">
        {open ? 'Show less' : 'Show all'}
      </button>
    </>
  );
}

/** The reply as it streams in, before it lands as a message. */
export function DraftRow({ text, dense }: { text: string; dense?: boolean }) {
  return (
    <Markdown
      text={text}
      className={cn('aa-caret text-foreground/90', dense ? 'text-compact leading-normal' : 'text-body leading-relaxed')}
    />
  );
}

const KeyHint = ({ children }: { children: string }) => (
  <kbd aria-hidden className="font-sans text-meta font-normal opacity-60">
    {children}
  </kbd>
);

/** Once something is decided the next request may come up under the pointer: a second click must not answer it. */
const DOUBLE_MS = 500;
let decidedAt = 0;

/**
 * Allow / Deny for something the agent waits on, on its card. Allowed only once
 * what it would run was read to its end: the card's ReadBox says so.
 */
export function ApprovalActions({ approval, compact, keys, decide: by }: { approval: Approval; compact?: boolean; /** say which keys do the same */ keys?: boolean; /** decides in place of the plain answer */ decide?: (d: Decision) => void }) {
  const approve = useAppStore((s) => s.approve);
  const dropRequest = useAppStore((s) => s.dropRequest);
  const sent = useDecisions((s) => s[requestKey(approval.session_id, approval.id)]);
  const busy = onItsWay(sent) || sent?.state === 'done';
  const wasRead = useWasRead((s) => s[readKey(approval)]);
  const read = wasRead ?? !(approval.detail || approval.change);
  const decide = (d: Decision) => (e: MouseEvent<HTMLButtonElement>) => {
    if (!aimedAt(e) || (d !== 'deny' && !read)) return;
    if (Date.now() - decidedAt < DOUBLE_MS) return;
    decidedAt = Date.now();
    if (by) by(d);
    else void approve(approval.session_id, approval.id, d);
  };
  const size = compact ? 'xs' : 'sm';
  if (sent?.state === 'unknown')
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-caption" onClick={(e) => e.stopPropagation()}>
        <p role="alert" className="min-w-0 break-words text-foreground" title={sent.error}>
          {MAYBE}
        </p>
        <Button size={size} variant="outline" onClick={() => void checkAgain(approval.session_id, approval.id, () => dropRequest(approval.session_id, approval.id))}>
          Check again
        </Button>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      {sent?.state === 'failed' && (
        <p role="alert" className="max-h-[4.5rem] w-full overflow-y-auto text-caption break-words text-status-danger">
          Couldn’t send{sent.error ? `: ${sent.error}` : ''}
        </p>
      )}
      {sent?.state === 'slow' && (
        <p role="status" className="w-full text-caption text-muted-foreground">
          {sentLabel(sent)}
        </p>
      )}
      <Button size={size} disabled={busy || !read} onClick={decide('allow')}>
        Allow {keys && <KeyHint>⌘↩</KeyHint>}
      </Button>
      {/* Not on the word of a change that isn't there whole. */}
      {approval.can_session && approval.change?.text === undefined && (
        <Button size={size} variant="outline" disabled={busy || !read} onClick={decide('allow_session')}>
          Allow for session
        </Button>
      )}
      {approval.can_thread && approval.change?.text === undefined && (
        <Button size={size} variant="outline" title="Works in this thread’s folder on its own, in a sandbox; still asks to go outside it" disabled={busy || !read} onClick={decide('allow_thread')}>
          Allow in this thread
        </Button>
      )}
      <Button size={size} variant="outline" disabled={busy} onClick={decide('deny')}>
        Deny {keys && <KeyHint>⌘⌫</KeyHint>}
      </Button>
    </div>
  );
}

export function ApprovalCard({ approval, dense }: { approval: Approval; dense?: boolean }) {
  const { title } = approvalFacts(approval);
  return (
    <div className={cn('flex flex-col gap-2 rounded-2xl border border-border bg-card', dense ? 'p-2.5' : 'p-3.5')}>
      <div className={cn('flex items-center gap-1.5 font-medium text-foreground', dense ? 'text-caption' : 'text-compact')}>
        <StatusIndicator kind="attention" label="Needs action" />
        <span className="min-w-0 break-words">{title}</span>
      </div>
      <ApprovalBody approval={approval} dense={dense} />
      <ApprovalActions approval={approval} compact={dense} />
    </div>
  );
}
