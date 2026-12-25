import { useMemo } from 'react';
import type { Message } from '@/data';
import { approvalFacts, speaker } from '@/lib/approvalFacts';
import type { Approval } from '@/lib/local';
import { readKey } from '@/lib/reading';
import { visible, visibleText } from '@/lib/toolCalls';
import { cn } from '@/lib/utils';
import { threadById, useAppStore } from '@/store';
import { changesOf, DiffLines, type Line } from './FileChange';
import { ReadBox } from './ReadBox';

/** What the agent says a call is for: its words, marked as such, above the facts. */
export function AgentSays({ who, words, className }: { who: string; words: string | null; className?: string }) {
  if (!words) return null;
  return (
    <p className={cn('max-h-16 overflow-y-auto text-compact break-words text-muted-foreground scrollbar-sleek', className)}>
      {who} says: “{words}”
    </p>
  );
}

function input(m: Message): any {
  try {
    return JSON.parse(m.text);
  } catch {
    return null;
  }
}

const count = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/** What the lines don't tell. */
function notes(m: Message, lines: Line[]): string[] {
  const i = input(m) ?? {};
  const edits: any[] = m.tool === 'MultiEdit' && Array.isArray(i.edits) ? i.edits : [i];
  const every = edits.flatMap((e, k) => (e?.replace_all === true ? [k + 1] : []));
  return [
    ...(m.tool === 'Write' ? ['The whole content: a file that is there already is replaced.'] : []),
    ...(every.length ? [edits.length === 1 ? 'Everywhere in the file, not once.' : `Everywhere in the file: ${every.length === edits.length ? 'each edit' : `edit ${every.join(', ')}`}.`] : []),
    ...(m.tool === 'NotebookEdit' ? [[`Cell ${i.cell_id ?? '(first)'}`, i.edit_mode ?? 'replace', i.cell_type].filter(Boolean).join(' · ')] : []),
    ...(lines.length && !lines.some((l) => l.kind === '+' || l.kind === '-') ? ['Only the line break at the end changes.'] : []),
  ];
}

/** An edit before it is made: each file with its lines, all in one box that is read to its end. */
function ProposedChange({ id, cut, call, detail, dense, className }: { id: string; cut: boolean; call: Message; detail: string; dense?: boolean; className?: string }) {
  // None when the change was cut: half of it isn't JSON.
  const raw = input(call);
  const { lines, known, paths, facts } = useMemo(() => {
    const changes = changesOf(call);
    const moved = (k: number) => (call.tool === 'fileChange' ? input(call)?.[k]?.kind?.move_path : null);
    const several = changes.length > 1 || !!moved(0);
    const lines = changes.flatMap((c, k): Line[] => [...(several ? [{ kind: '@' as const, text: `${c.verb === 'Deleted' ? 'Delete ' : ''}${c.path}${moved(k) ? ` → ${moved(k)}` : ''}` }] : []), ...c.lines]);
    return {
      lines,
      known: changes.length > 0 && changes.every((c) => c.path) && changes.some((c) => c.lines.length),
      // Those are in the box.
      paths: several ? [] : detail.split('\n'),
      facts: [count(lines.length, 'line'), several ? count(changes.length, 'file') : changes[0]?.verb === 'Deleted' ? 'The file is deleted.' : '', ...notes(call, lines)].filter(Boolean).join(' · '),
    };
  }, [call, detail]);
  const n = (kind: string) => lines.filter((l) => l.kind === kind).length;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {(known ? paths : detail.split('\n')).map((p, i) => (
        <code key={i} className={cn('font-mono break-all whitespace-pre-wrap text-foreground/85', dense ? 'text-meta' : 'text-caption')}>
          {visible(p)}
        </code>
      ))}
      {known && (
        <div className="text-caption text-muted-foreground">
          <span className="text-status-success tabular-nums">+{n('+')}</span> <span className="text-status-danger tabular-nums">−{n('-')}</span> · {facts}
        </div>
      )}
      <ReadBox id={id} text={known ? call.text : visibleText(raw ? JSON.stringify(raw, null, 2) : call.text)} cut={cut} dense={dense} className={className}>
        {known && <DiffLines lines={lines} />}
      </ReadBox>
    </div>
  );
}

/** The name as the agent gave it, and what has to be known about it. */
export function RawName({ raw, warning }: { raw: string | null; warning: string | null }) {
  return (
    <>
      {raw && <code className="font-mono text-meta break-all text-foreground/85">{raw}</code>}
      {warning && <p className="text-caption break-words text-status-danger">{warning}</p>}
    </>
  );
}

/**
 * All of a local agent's request but its title and buttons: its own words, then
 * the facts. What has to be read before it can be allowed is in the ReadBox.
 */
export function ApprovalBody({ approval, dense, className = 'max-h-40' }: { approval: Approval; dense?: boolean; /** of the box with the arguments: its height */ className?: string }) {
  const runner = useAppStore((s) => threadById(s, approval.session_id)?.runner);
  const key = readKey(approval);
  const { raw, warning, says, change } = useMemo(() => approvalFacts(approval), [approval]);
  return (
    <>
      <AgentSays who={speaker(runner)} words={says} />
      <RawName raw={raw} warning={warning} />
      {change ? <ProposedChange id={key} cut={approval.change?.text !== undefined} call={change} detail={approval.detail} dense={dense} className={className} /> : approval.detail && <ReadBox id={key} text={visibleText(approval.detail)} dense={dense} className={className} />}
      {approval.reason && <p className="max-h-16 overflow-y-auto text-caption break-words text-muted-foreground">{visibleText(approval.reason)}</p>}
    </>
  );
}
