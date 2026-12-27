/** One event, opened: a card for its kind. All of it is outsiders' text, shown as text. */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowUpRight, LoaderCircle, X } from 'lucide-react';
import { EventWorkspace } from '@/components/eventsScope';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { openExternal } from '@/components/FileChip';
import { ago } from '@/components/format';
import { SourceMark } from '@/components/SourceMark';
import { Button } from '@/components/ui/button';
import { StatusIndicator } from '@/components/ui/status-indicator';
import { fullTime, hostName, isSent, kindName, readCard, safeLink, type EventCard, type Fact } from '@/lib/eventCard';
import { cn } from '@/lib/utils';
import { bodyOf, knownEvent, useEventStream, type Placed } from '@/lib/eventStream';
import { isDenied } from '@/lib/failing';

/** Opened by a click in the system's browser; `title` says where it really leads. */
function Out({ url, children }: { url: URL; children: ReactNode }) {
  return (
    <a
      href={url.href}
      title={url.href}
      dir="ltr"
      onClick={(e) => {
        e.preventDefault();
        void openExternal(url.href);
      }}
      // The middle button would open it in the app's own window.
      onAuxClick={(e) => e.preventDefault()}
      className="[overflow-wrap:anywhere] text-link underline-offset-2 [unicode-bidi:isolate] hover:underline"
    >
      {children}
    </a>
  );
}

/** One line; when there is no room the start goes: `…account.evil.example` must not pass for the bank at its beginning. */
const Host = ({ url, className }: { url: URL; className?: string }) => {
  const host = hostName(url);
  return (
    <span data-host dir="rtl" title={host} className={cn('min-w-0 truncate text-left', className)}>
      <bdi dir="ltr">{host.length > 60 ? `…${host.slice(-59)}` : host}</bdi>
    </span>
  );
};

const addressOf = (url: URL) => `${hostName(url)}${url.pathname === '/' ? '' : url.pathname}${url.search}`;

/** Paragraphs, with the addresses in them to click. An address is shown as the browser reads it. */
function Words({ text }: { text: string }) {
  return text
    .split(/\n\s*\n/)
    .filter((p) => p.trim())
    .map((p, i) => (
      <p key={i} className="text-body break-words whitespace-pre-wrap">
        {p.split(/(https?:\/\/[^\s<>"'«»]+)/i).map((part, n) => {
          if (n % 2 === 0) return part;
          const end = /[.,;:!?)\]}]+$/.exec(part)?.[0] ?? '';
          const url = safeLink(part.slice(0, part.length - end.length));
          return url ? (
            <span key={n}>
              <Out url={url}>{addressOf(url)}</Out>
              {end}
            </span>
          ) : (
            part
          );
        })}
      </p>
    ));
}

function Facts({ facts }: { facts: Fact[] }) {
  return (
    <dl className="grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-compact">
      {facts.map((f, i) => (
        <div key={i} className="contents">
          <dt className="max-w-40 truncate text-muted-foreground" title={f.label}>
            {f.label}
          </dt>
          <dd className="min-w-0 break-words">{f.link ? <Out url={f.link}>{addressOf(f.link)}</Out> : f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const Tag = ({ children }: { children: ReactNode }) => (
  <span className="max-w-full truncate rounded-sm bg-foreground/[0.06] px-1.5 text-meta leading-5 text-muted-foreground">{children}</span>
);

/** The mark of an event, with the site a feed item is from when it is known. */
export function EventMark({ event: e, card, className }: { event: Placed; card?: EventCard; className?: string }) {
  const site = useEventStream((s) => (e.sourceId ? s.sites[e.sourceId] : undefined));
  return <SourceMark type={e.sourceType} site={site ?? e.host ?? card?.site} alert={e.kind.startsWith('alert.') || card?.kind === 'alert'} className={className} />;
}

type DetailProps = { id: string; stream: (e: Placed) => string; onClose: () => void; notice?: ReactNode; /** the command under it */ children?: ReactNode };
/** A card that can't be drawn leaves its event readable as it came, and the command under it. */
export function EventDetail(props: DetailProps) {
  return (
    <ErrorBoundary
      of={props.id}
      fallback={(retry) => (
        <article className="flex min-h-0 flex-1 flex-col" aria-label="Event">
          <header className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3">
            <p role="alert" className="min-w-0 flex-1 text-compact">
              This event couldn’t be shown as a card.{' '}
              <button type="button" className="text-link underline-offset-2 hover:underline" onClick={retry}>
                Try again
              </button>
            </p>
            <Button size="icon-sm" variant="ghost" aria-label="Close" title="Close (Esc)" onClick={props.onClose}>
              <X />
            </Button>
          </header>
          {props.children}
        </article>
      )}
    >
      <Detail {...props} />
    </ErrorBoundary>
  );
}
function Detail({ id, stream, onClose, notice, children }: DetailProps) {
  // Taken away meanwhile: with the account, or its workspace.
  useEventStream((s) => s.dropped);
  const event = knownEvent(id);
  const body = useEventStream((s) => s.bodies[id]);
  const has = useEventStream((s) => id in s.bodies);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const load = useCallback(() => {
    setError(null);
    const e = knownEvent(id);
    if (e) bodyOf(e).catch((x) => setError(x instanceof Error ? x.message : String(x)));
  }, [id]);
  useEffect(load, [load]);
  if (!event) return <p className="m-auto text-control text-muted-foreground">This event is no longer available here</p>;

  const card = readCard(event, has ? body : null);
  const chat = card.kind === 'message';
  // A message has no title: who wrote it stands there.
  const heading = chat ? (card.author ?? card.chat ?? 'Message') : card.title;
  const [main, ...links] = card.links;
  return (
    <article className="flex min-h-0 flex-1 flex-col" aria-label="Event">
      <header className="flex shrink-0 items-start gap-3 px-5 pt-4 pb-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-card">
          <EventMark event={event} card={card} className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-4 text-section break-words">{heading}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
            {chat && card.author && <span>Sender</span>}
            {chat ? card.chat && card.chat !== heading && <span className="max-w-full truncate text-foreground">{card.chat}</span> : card.author && (
              <span className="max-w-full truncate">
                {isSent(card) ? 'Sender' : 'Author'} <span className="text-foreground">{card.author}</span>
              </span>
            )}
            <span className="max-w-full truncate">{stream(event)}</span>
            <EventWorkspace of={event.of} />
            <time dateTime={event.receivedAt} title={fullTime(event.at)}>
              {ago(event.at)}
            </time>
          </div>
        </div>
        <Button size="icon-sm" variant="ghost" className="-mt-0.5 -mr-1.5" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <X />
        </Button>
      </header>
      {notice}
      {/* As high as what it says: the command stands right under it, and stays in sight under a long one. */}
      <div data-event-body className="min-h-0 shrink overflow-y-auto border-t border-border px-5 py-4 scrollbar-sleek">
        <div className="max-w-3xl space-y-4">
          {(card.state || card.tags.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {card.state && (
                <StatusIndicator kind={card.state.kind} className="mr-1.5">
                  {card.state.label}
                </StatusIndicator>
              )}
              {card.tags.map((t) => (
                <Tag key={t}>{t}</Tag>
              ))}
            </div>
          )}
          {card.reply && (
            <blockquote className="border-l-2 border-border pl-3 text-compact text-muted-foreground">
              {card.reply.author && <p className="text-caption font-medium">{card.reply.author}</p>}
              <p className="line-clamp-3 break-words whitespace-pre-wrap">{card.reply.text}</p>
            </blockquote>
          )}
          {card.text && (
            <div className="space-y-3">
              <Words text={card.text} />
            </div>
          )}
          {card.facts.length > 0 && <Facts facts={card.facts} />}
          {main && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button size="sm" variant="outline" className="max-w-full min-w-0 [&>svg]:shrink-0" title={main.url.href} onClick={() => void openExternal(main.url.href)}>
                <span className="shrink-0">{main.label}</span>
                <Host url={main.url} className="font-normal text-muted-foreground" />
                <ArrowUpRight className="text-muted-foreground" />
              </Button>
              {links.map((l, i) => (
                <span key={i} className="flex max-w-full min-w-0 items-baseline gap-1.5 text-compact">
                  {l.label === 'Link' ? <Out url={l.url}>{addressOf(l.url)}</Out> : <span className="shrink-0"><Out url={l.url}>{l.label}</Out></span>}
                  {l.label !== 'Link' && <Host url={l.url} className="text-caption text-muted-foreground" />}
                </span>
              ))}
            </div>
          )}
          {error ? (
            <p className="text-caption text-status-danger">
              <span title={error}>{isDenied(error) ? 'You don’t have access to the full event' : 'The full event couldn’t be loaded'}</span>{' '}
              {!isDenied(error) && (
                <button type="button" className="text-link underline-offset-2 hover:underline" onClick={load}>
                  Try again
                </button>
              )}
            </p>
          ) : !has ? (
            <p className="flex items-center gap-2 text-caption text-muted-foreground">
              <LoaderCircle className="size-3.5 animate-spin" /> Loading the full event…
            </p>
          ) : (
            <details className="text-compact">
              <summary className="w-fit cursor-pointer text-caption text-muted-foreground hover:text-foreground">Details</summary>
              <div className="mt-3 space-y-3">
                <Facts facts={[{ label: 'Kind', value: kindName(event, stream(event) === 'Stream' ? null : stream(event), card) }, { label: 'Received', value: fullTime(event.at) }, ...card.details]} />
                <details onToggle={(e) => setRaw(e.currentTarget.open)}>
                  <summary className="w-fit cursor-pointer text-caption text-muted-foreground hover:text-foreground">Raw event</summary>
                  {raw && (
                    <pre className="mt-2 max-h-96 overflow-auto rounded-md border border-border px-3 py-2 font-mono text-caption break-all whitespace-pre-wrap scrollbar-sleek">
                      {typeof body === 'string' ? body : JSON.stringify(body, null, 2)}
                    </pre>
                  )}
                </details>
              </div>
            </details>
          )}
        </div>
      </div>
      {children}
    </article>
  );
}
