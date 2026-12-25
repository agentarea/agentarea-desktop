/**
 * An HTML file of the workspace, shown as a page in a frame that reaches
 * neither the app nor the network. A live page also gets answers from the
 * read-only tools it declares, once the user let it. One page per mount.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ShieldQuestion } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { frameDocument, limiter, PAGE_SANDBOX, pageMessage, pageReads, pageStep, type PageAnswer, type PageConnection, type PageRead } from '@/lib/livePage';
import { pageTools, type PageTools } from '@/lib/pageTools';
import { useAppStore } from '@/store';
import { stepFromPage } from './HistoryButtons';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Reads a page may ask for before the user decided. */
const MAX_WAITING = 200;
const MAX_ARGS_LENGTH = 64 * 1024;

export function HtmlPage({ html, title, slug }: { html: string; title: string; slug: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useAppStore((s) => s.settings.theme);
  const { reads, problem } = useMemo(() => {
    try {
      return { reads: pageReads(html), problem: null };
    } catch (e) {
      return { reads: null, problem: errorText(e) };
    }
  }, [html]);
  const doc = useMemo(() => frameDocument(html, reads !== null), [html, reads]);
  /** what the declared names are to this user; null until known */
  const [found, setFound] = useState<{ connections: PageConnection[]; unknown: string | null } | null>(null);
  // Asked at every opening: the webview can't rule out that a page sends out
  // what it reads (WebRTC), as the web app does in browsers with that gap.
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const tools = useRef<PageTools | null>(null);

  useEffect(() => {
    if (!reads) return;
    const mine = pageTools(slug);
    tools.current = mine;
    let live = true;
    mine.connections(reads).then(
      (connections) => live && setFound({ connections, unknown: null }),
      (e) => live && setFound({ connections: [], unknown: errorText(e) }),
    );
    return () => {
      live = false;
      mine.close();
    };
  }, [reads, slug]);

  const answer = ({ session, id }: PageRead, body: PageAnswer) =>
    // An opaque origin can't be named as a target; the target is that one window.
    frame.current?.contentWindow?.postMessage({ method: 'agentarea/answer', session, id, ...body }, '*');
  const refuse = (asked: PageRead, error: string) => answer(asked, { ok: false, error });

  const [limited] = useState(() => limiter(8, MAX_WAITING));
  const read = async (asked: PageRead) => {
    const { connector, tool, args } = asked;
    const connection = found?.connections.find((c) => c.declared === connector);
    if (!connection)
      return refuse(asked, found?.unknown ?? `The connection ${connector} isn’t available to you: it doesn’t exist, is closed to you, waits for your sign-in or shares its name with another`);
    if (!connection.tools.includes(tool)) return refuse(asked, `${connector} has no tool ${tool} that only reads`);
    if (JSON.stringify(args).length > MAX_ARGS_LENGTH) return refuse(asked, 'The arguments are too large');
    try {
      answer(asked, await limited(() => tools.current!.read(connection.id, tool, args)));
    } catch (e) {
      refuse(asked, errorText(e));
    }
  };

  // Reads wait until it is known what they read and whether they may.
  const waiting = useRef<PageRead[]>([]);
  const nothing = found?.connections.length === 0;
  const settle = () => {
    if (!found || (allowed === null && !nothing)) return;
    for (const asked of waiting.current.splice(0)) {
      if (allowed || nothing) void read(asked);
      else refuse(asked, 'You did not let the page read this data');
    }
  };
  useEffect(settle);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const step = pageStep(event.data);
      if (step) return void (document.activeElement === frame.current && stepFromPage(step));
      if (!reads) return;
      const m = pageMessage(event.data);
      if (!m) return;
      // Another opening: whoever asked before is gone.
      if (m === 'open') waiting.current = [];
      else if (!Object.keys(reads).includes(m.connector) || !reads[m.connector].includes(m.tool))
        refuse(m, `The page does not declare ${m.connector}: ${m.tool}`);
      else if (waiting.current.length >= MAX_WAITING) refuse(m, 'The page asks for too much at once');
      else {
        waiting.current.push(m);
        settle();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {found && !nothing && allowed === null && (
        <div role="alert" className="flex items-start gap-3 border-b border-border bg-secondary/60 px-4 py-3">
          <ShieldQuestion className="mt-0.5 size-4 shrink-0 text-status-attention" />
          <div className="min-w-0 flex-1 text-compact leading-relaxed">
            <p className="font-medium">Let this page read data as you?</p>
            {found.connections.map((c) => (
              <p key={c.id} className="break-words text-muted-foreground">
                {c.name}: {c.tools.join(', ')}
              </p>
            ))}
            <p className="text-muted-foreground">It can only read, but the app can’t fully stop it from sending the data out. Allow it only if you trust its author.</p>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button size="xs" variant="ghost" onClick={() => setAllowed(false)}>
              Don’t allow
            </Button>
            <Button size="xs" onClick={() => setAllowed(true)}>
              Allow
            </Button>
          </div>
        </div>
      )}
      {(problem || found?.unknown) && (
        <p role="alert" className="border-b border-border px-4 py-2 text-compact text-status-danger">
          {problem ? `The page describes the data it needs wrongly: ${problem}` : `The page’s data can’t be reached: ${found?.unknown}`}
        </p>
      )}
      <iframe
        ref={frame}
        title={title}
        sandbox={PAGE_SANDBOX}
        srcDoc={doc}
        style={{ colorScheme: theme }}
        className="min-h-0 w-full flex-1 border-0"
      />
    </div>
  );
}
