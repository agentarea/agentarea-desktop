import { memo, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Message } from '@/data';
import { callArg, foldCalls, givenTo, hasFailed, usedMarks, visible, type ToolArg, type ToolName } from '@/lib/toolCalls';
import { cn } from '@/lib/utils';
import { useThreadFolder } from './FileChip';
import { ToolMark, useConnections } from './ToolMark';
import { StatusIndicator } from './ui/status-indicator';

/** logos on the closed line */
const MARKS = 4;
/** rows shown at once; the rest on request */
const ROWS = 100;

function prettyPrint(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const Chevron = ({ open, className }: { open: boolean; className?: string }) => {
  const Icon = open ? ChevronDown : ChevronRight;
  return <Icon aria-hidden className={cn('size-3 shrink-0', className)} />;
};

const Failed = ({ children }: { children: ReactNode }) => (
  <StatusIndicator kind="failed" className="gap-1 text-[length:inherit]">
    {children}
  </StatusIndicator>
);

/** The calls between two messages: one line that says what was used, opened to a row for each. */
export const ToolGroup = memo(
  function ToolGroup({ tools, dense }: { tools: Message[]; dense?: boolean }) {
    const [open, setOpen] = useState(false);
    const [all, setAll] = useState(false);
    const connections = useConnections();
    const rows = useMemo(() => foldCalls(tools, connections), [tools, connections]);
    const used = useMemo(() => usedMarks(rows), [rows]);
    const failed = tools.filter(hasFailed).length;
    const more = used.slice(MARKS).reduce((n, u) => n + u.count, 0);
    const shown = all ? rows : rows.slice(0, ROWS);
    return (
      // Its rows are cut to the column's width; without `w-0` the scroll area would grow with them.
      <div className={cn('w-0 min-w-full text-muted-foreground', dense ? 'text-meta' : 'text-compact')}>
        <button aria-expanded={open} onClick={() => setOpen(!open)} className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-left hover:text-foreground">
          <span className="flex items-center gap-1">
            <Chevron open={open} />
            Used {tools.length} {tools.length === 1 ? 'tool' : 'tools'}
          </span>
          <span className="flex items-center gap-2">
            {used.slice(0, MARKS).map(({ name, count }) => (
              <span key={name.markKey} title={`${name.markName}: ${count}`} className="flex items-center gap-1 tabular-nums">
                <ToolMark name={name} className={dense ? 'size-3.5' : undefined} />
                <span className="sr-only">{name.markName}</span>
                {count}
              </span>
            ))}
            {more > 0 && (
              <span className="tabular-nums" title={used.slice(MARKS).map((u) => `${u.name.markName}: ${u.count}`).join('\n')}>
                +{more}
              </span>
            )}
          </span>
          {failed > 0 && <Failed>{failed} failed</Failed>}
        </button>
        {open && (
          <div className="mt-1.5 flex flex-col border-l border-border pl-3">
            {shown.map(({ name, calls }) =>
              calls.length > 1 ? <FoldedRow key={calls[0].id} name={name} calls={calls} /> : <ToolRow key={calls[0].id} name={name} message={calls[0]} />,
            )}
            {rows.length > shown.length && (
              <button onClick={() => setAll(true)} className="w-fit py-0.5 underline underline-offset-2 hover:text-foreground">
                Show {rows.length - shown.length} more
              </button>
            )}
          </div>
        )}
      </div>
    );
  },
  // The list is made anew with every bit of a reply; the messages in it stay.
  (a, b) => a.dense === b.dense && a.tools.length === b.tools.length && a.tools.every((m, i) => m === b.tools[i]),
);

/** A path as short as it can be told: from the thread's folder on, and of a long one its end. */
function shortPath(path: string, folder: string | null): string {
  const inside = folder && path.startsWith(`${folder.replace(/\/$/, '')}/`) ? path.slice(folder.replace(/\/$/, '').length + 1) : path;
  return inside.length > 48 && inside.split('/').length > 3 ? `…/${inside.split('/').slice(-3).join('/')}` : inside;
}

function Row({ name, args, open, onToggle, plain, children }: { name: ToolName; args: ToolArg[]; open: boolean; onToggle: () => void; /** under a row that already says which tool it is */ plain?: boolean; children?: ReactNode }) {
  const folder = useThreadFolder();
  const text = args.map((a) => (a.path ? shortPath(a.text, folder) : a.text)).join(', ');
  return (
    <button aria-expanded={open} title={name.raw} onClick={onToggle} className="flex w-full min-w-0 items-center gap-1.5 text-left hover:text-foreground">
      {!plain && (
        <>
          <ToolMark name={name} className="size-3.5" />
          <span className="max-w-[max(60%,14rem)] min-w-0 truncate text-foreground">
            {name.service && <span className="font-medium">{name.service} · </span>}
            {name.action}
          </span>
        </>
      )}
      <span className={cn('min-w-0 flex-1 basis-0 truncate', args[0]?.mono && 'font-mono text-[0.95em]')}>{text || (plain && 'No arguments')}</span>
      <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
        {children}
        <Chevron open={open} className="opacity-60" />
      </span>
    </button>
  );
}

/** The first few different ones, and how many more there are: also of those that only look the same this short. */
const distinct = (calls: Message[]) => {
  const args: ToolArg[] = [];
  const given = new Set<string>();
  for (const m of calls) {
    const all = givenTo(m);
    if (given.has(all)) continue;
    given.add(all);
    const arg = args.length < 3 ? callArg(m) : null;
    if (arg && !args.some((a) => a.text === arg.text)) args.push(arg);
  }
  return { args, more: given.size - Math.max(args.length, 1) };
};

function FoldedRow({ name, calls }: { name: ToolName; calls: Message[] }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const { args, more } = useMemo(() => distinct(calls), [calls]);
  const failed = calls.filter(hasFailed).length;
  const shown = all ? calls : calls.slice(0, ROWS);
  return (
    <div className="min-w-0 py-0.5">
      <Row name={name} args={args} open={open} onToggle={() => setOpen(!open)}>
        {more > 0 && <span className="tabular-nums" title={`${more} more with other arguments`}>+{more} more</span>}
        {failed > 0 && <Failed>{failed === calls.length ? 'failed' : `${failed} failed`}</Failed>}
        <span className="tabular-nums">×{calls.length}</span>
      </Row>
      {open && (
        <div className="mt-0.5 ml-1.5 flex flex-col border-l border-border pl-3">
          {shown.map((m) => (
            <ToolRow key={m.id} name={name} message={m} plain />
          ))}
          {calls.length > shown.length && (
            <button onClick={() => setAll(true)} className="w-fit py-0.5 underline underline-offset-2 hover:text-foreground">
              Show {calls.length - shown.length} more
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DetailLabel({ children }: { children: ReactNode }) {
  return <div className="mb-0.5 text-meta font-medium tracking-wide text-muted-foreground/70 uppercase">{children}</div>;
}

function ToolDetail({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <DetailLabel>{label}</DetailLabel>
      <pre className="max-h-40 overflow-auto rounded-md bg-background px-2 py-1.5 font-mono text-meta whitespace-pre-wrap break-all text-foreground/85">
        {text}
      </pre>
    </div>
  );
}

/** A call opens to its name as the agent used it, its whole input and, once it arrives, its result. */
function ToolRow({ name, message: m, plain }: { name: ToolName; message: Message; plain?: boolean }) {
  const [open, setOpen] = useState(false);
  const arg = callArg(m);
  return (
    <div className="min-w-0 py-0.5">
      <Row name={name} args={arg ? [arg] : []} open={open} onToggle={() => setOpen(!open)} plain={plain}>
        {hasFailed(m) && <Failed>failed</Failed>}
      </Row>
      {open && (
        <div className="mt-1 mb-1 flex flex-col gap-1.5 rounded-lg border border-border bg-muted/50 p-2">
          <div className="font-mono text-meta break-all text-foreground/85">{visible(m.tool ?? 'tool')}</div>
          <ToolDetail label="Input" text={prettyPrint(m.text)} />
          {m.result !== undefined ? (
            <ToolDetail label="Result" text={m.result === '' || m.result === '""' ? 'No output was recorded.' : m.result} />
          ) : (
            <div>
              <DetailLabel>Result</DetailLabel>
              <div className="flex items-center gap-1.5 rounded-md bg-background px-2 py-1.5 text-meta text-muted-foreground italic">
                <span className="size-1 shrink-0 animate-pulse rounded-full bg-status-info" />
                running…
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
