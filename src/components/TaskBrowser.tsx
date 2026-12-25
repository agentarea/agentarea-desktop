/**
 * The agent's browser beside a cloud task's conversation, as in the web app:
 * the person sees its page and can click, type, sign in and open addresses.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Globe, KeyRound, LoaderCircle, RotateCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Session } from '@/data';
import { onAccountChange } from '@/lib/account';
import { closeOnScreen, openSurface, panelOf, usePanel, useSidePanels } from '@/lib/sidePanel';
import { browserViewer, commandKey, keepLogin, keyAction, linkKey, placeOfThread, takeAction, useBrowsers, type BrowserAction, type BrowserFrame, type TaskBrowser } from '@/lib/taskBrowser';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { LinkOpener } from './FileChip';
import { usePanelHolder } from './panelHolder';

/** How long the pane waits before it looks again: at an open page, and at none. */
const OPEN_EVERY_MS = 1_000;
const CLOSED_EVERY_MS = 4_000;
/** How long it goes on looking once nobody uses the browser: each look keeps its server running. */
const UNUSED_AFTER_MS = 5 * 60_000;

const NONE: TaskBrowser[] = [];
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The browsers of the thread's task; empty for threads that have none. */
export function useTaskBrowsers(session: Session): TaskBrowser[] {
  const taskId = session.runner === 'cloud' ? session.resumeId : null;
  const connected = useAppStore((s) => s.connection === 'connected');
  const find = useBrowsers((s) => s.find);
  useEffect(() => {
    if (taskId && connected) void find(session);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, taskId, connected, find]);
  return useBrowsers((s) => (taskId ? s.known[taskId] : undefined)) ?? NONE;
}

/** How often it is looked for a page while the agent works. */
const LOOK_EVERY_MS = 10_000;

/** Whether a browser of this thread is on screen. */
const useBrowserShown = (session: Session) => {
  const here = useSidePanels((s) => s.onScreen?.thread === session.id);
  return !!usePanel(session.id).active?.startsWith('browser:') && here;
};

/** The browser of the thread's task that has a page open and isn't on screen; null: none. */
export function useLiveBrowser(session: Session): TaskBrowser | null {
  const browsers = useTaskBrowsers(session);
  const shown = useBrowserShown(session);
  const live = useBrowsers((s) => (session.resumeId ? s.live[session.resumeId] : null));
  return (!shown && browsers.find((b) => b.connectionId === live)) || null;
}

/** The agent has a page open: the person may look on, or be the one to go on in it. */
export function BrowserOffer({ session, working }: { session: Session; /** on it elsewhere, not in a turn of this app */ working?: boolean }) {
  const holder = usePanelHolder(session);
  const browsers = useTaskBrowsers(session);
  const shown = useBrowserShown(session);
  const running = useAppStore((s) => !!s.running[session.id]) || !!working;
  const live = useLiveBrowser(session);
  const { check } = useBrowsers.getState();
  const taskId = session.resumeId;
  const has = browsers.length > 0;
  const looked = useRef(0);
  // Only after something new in the conversation: a look keeps the browser's server running.
  useEffect(() => {
    if (!has || !taskId || shown) return;
    const wait = running ? Math.max(1000, looked.current + LOOK_EVERY_MS - Date.now()) : 300;
    const soon = setTimeout(() => {
      looked.current = Date.now();
      void check(taskId);
    }, wait);
    return () => clearTimeout(soon);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [has, taskId, running, session.messages.length, check]);
  if (!live) return null;
  return (
    <div role="status" className="mb-2 flex items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-compact">
      <Globe className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">{running ? 'The agent has a page open in its browser.' : 'A page is open in the agent’s browser. You can go on there yourself.'}</span>
      <Button size="xs" variant="outline" onClick={() => openSurface(holder, session.id, { kind: 'browser', connectionId: live.connectionId, name: live.name })}>
        {running ? 'Look on' : 'Open browser'}
      </Button>
    </div>
  );
}

/** Web links of the conversation inside open in the browser of the thread's task, if it has one. */
export function BrowserLinks({ session, children }: { session: Session; children: ReactNode }) {
  const holder = usePanelHolder(session);
  const browsers = useTaskBrowsers(session).filter((b) => b.opensLinks);
  const { setLink, check } = useBrowsers.getState();
  const taskId = session.resumeId;
  /** In the browser on top, else in the one that runs. */
  const openLink = async (url: string) => {
    if (!taskId) return;
    const { active } = panelOf(session.id);
    let to = browsers.find((b) => active === `browser:${b.connectionId}`);
    if (!to && browsers.length > 1) {
      const live = await check(taskId);
      to = browsers.find((b) => b.connectionId === live);
    }
    to ??= browsers[0];
    setLink(taskId, to.connectionId, url);
    openSurface(holder, session.id, { kind: 'browser', connectionId: to.connectionId, name: to.name });
  };
  return <LinkOpener.Provider value={browsers.length ? (url) => void openLink(url) : null}>{children}</LinkOpener.Provider>;
}

const PLAIN_KEYS = /^[qhm]$/i;

/** The browser itself: its pages, address and picture. Looks only while it is on screen. */
export function BrowserPane({ session, taskId, browser, working, onLeave }: { session: Session; taskId: string; browser: TaskBrowser; working: boolean; /** back to the conversation */ onLeave: () => void }) {
  const { connectionId } = browser;
  const link = useBrowsers((s) => s.links[linkKey(taskId, connectionId)]);
  const { setLink, saw } = useBrowsers.getState();
  const agentWorks = useAppStore((s) => !!s.running[session.id]) || working;
  const [frame, setFrame] = useState<BrowserFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Of the person's last action: it stays until their next one.
  const [actionError, setActionError] = useState<string | null>(null);
  // What is being typed into the address bar; null follows the page.
  const [address, setAddress] = useState<string | null>(null);
  const [busy, setBusy] = useState<'new' | 'keep' | null>(null);
  const [asksKeep, setAsksKeep] = useState(false);
  const [kept, setKept] = useState(false);
  const [typing, setTyping] = useState(false);
  const keys = useRef<HTMLTextAreaElement>(null);
  const queue = useRef<BrowserAction[]>([]);
  const wake = useRef<() => void>(() => {});
  const usedAt = useRef(0);
  const works = useRef(agentWorks);
  const count = session.messages.length;
  useEffect(() => {
    works.current = agentWorks;
    usedAt.current = Date.now();
  }, [agentWorks, count]);

  const act = useCallback((action: BrowserAction) => {
    usedAt.current = Date.now();
    queue.current.push(action);
    wake.current();
  }, []);

  useEffect(() => {
    if (!link) return;
    act({ type: 'new', url: link });
    setLink(taskId, connectionId, undefined);
  }, [act, link, setLink, taskId, connectionId]);

  // One request at a time: what the person did, or a look at the page.
  useEffect(() => {
    const stop = new AbortController();
    const viewer = browserViewer(taskId, connectionId);
    const place = placeOfThread(session.id);
    const nap = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake.current = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    const follow = async () => {
      let every = OPEN_EVERY_MS;
      while (!stop.signal.aborted) {
        const action = takeAction(queue.current);
        const used = works.current || Date.now() - usedAt.current < UNUSED_AFTER_MS;
        if (action || (used && !document.hidden)) {
          try {
            setBusy(action?.type === 'new' || action?.type === 'keep' ? action.type : null);
            if (action) {
              setKept(false);
              setActionError(null);
            }
            const next = await viewer.look(action, stop.signal);
            if (stop.signal.aborted) return;
            if (action?.type === 'keep' && !next.error) {
              if (!next.kept) next.error = 'There is no login to keep yet: open a page and sign in first.';
              else if (!place) next.error = 'It isn’t known which workspace this task belongs to.';
              else {
                await keepLogin(place, taskId, connectionId);
                if (stop.signal.aborted) return;
                setKept(true);
              }
            }
            setFrame(next);
            saw(taskId, connectionId, next.open);
            setError(null);
            if (action) setActionError(next.error ?? null);
            every = next.open ? OPEN_EVERY_MS : CLOSED_EVERY_MS;
          } catch (e) {
            if (stop.signal.aborted) return;
            (action ? setActionError : setError)(errorText(e));
            every = CLOSED_EVERY_MS;
          } finally {
            if (!stop.signal.aborted) setBusy(null);
          }
        }
        if (!queue.current.length && !stop.signal.aborted) await nap(every);
      }
    };
    void follow();
    const end = () => {
      stop.abort();
      // What wasn't sent may be a password: it goes nowhere.
      queue.current = [];
      wake.current();
      viewer.close();
    };
    const off = onAccountChange(end);
    return () => {
      off();
      end();
    };
  }, [taskId, connectionId, session.id, saw]);

  /** Where on the page the pointer is: the picture is scaled to the pane. */
  const pointOf = (e: MouseEvent<HTMLImageElement>) => {
    const image = e.currentTarget;
    const r = image.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * image.naturalWidth, y: ((e.clientY - r.top) / r.height) * image.naturalHeight };
  };

  // Every key goes to the page, none to this app, but for the way back, closing
  // the pane, and what belongs to the Mac (quit, hide, minimize).
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    const command = e.metaKey || e.ctrlKey;
    const key = commandKey(e);
    if (command && (e.key === '.' || e.code === 'Period')) {
      e.preventDefault();
      return onLeave();
    }
    if (e.metaKey && PLAIN_KEYS.test(key)) return;
    if (e.metaKey && !e.shiftKey && key.toLowerCase() === 'w') {
      e.preventDefault();
      closeOnScreen();
      return;
    }
    const action = keyAction(e);
    if (!action) return;
    e.preventDefault();
    act(action);
  };

  const open = frame?.open === true;
  const pages = frame?.pages ?? [];

  return (
    <>
      {pages.length > 1 && (
        <div role="group" aria-label="Pages" className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-1.5 [scrollbar-width:none]">
          {pages.map((p) => {
            const name = p.title || p.url || 'New page';
            return (
              <div key={p.pageId} className={cn('flex shrink-0 items-center rounded-md', p.isActive && 'bg-muted dark:bg-foreground/10')}>
                <button
                  type="button"
                  aria-pressed={p.isActive}
                  title={p.url}
                  onClick={() => act({ type: 'select', pageId: p.pageId })}
                  className={cn('h-6 max-w-44 truncate rounded-md pr-1 pl-2 text-caption outline-none focus-visible:ring-2 focus-visible:ring-ring', p.isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
                >
                  {name}
                </button>
                <Button size="icon-xs" variant="ghost" className="size-5 text-muted-foreground" aria-label={`Close ${name}`} onClick={() => act({ type: 'close', pageId: p.pageId })}>
                  <X />
                </Button>
              </div>
            );
          })}
        </div>
      )}

      <form
        className="flex shrink-0 items-center gap-1 border-b border-border px-1.5 py-1"
        onSubmit={(e) => {
          e.preventDefault();
          const url = address?.trim();
          if (url) act({ type: open ? 'open' : 'new', url });
          setAddress(null);
        }}
      >
        {(
          [
            ['back', 'Page back', ArrowLeft],
            ['forward', 'Page forward', ArrowRight],
            ['reload', 'Reload', RotateCw],
          ] as const
        ).map(([type, label, Icon]) => (
          <Button key={type} type="button" size="icon-xs" variant="ghost" aria-label={label} title={label} disabled={!open} onClick={() => act({ type })}>
            <Icon />
          </Button>
        ))}
        <Input
          className="h-7 px-2 text-caption"
          aria-label="Address"
          placeholder="Address"
          autoComplete="off"
          spellCheck={false}
          disabled={!frame || (!open && !browser.opensLinks)}
          value={address ?? frame?.url ?? ''}
          onChange={(e) => setAddress(e.target.value)}
          onFocus={(e) => e.target.select()}
          onBlur={() => setAddress(null)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.blur();
          }}
        />
        {browser.keepsLogin && (
          <Button type="button" size="xs" variant="outline" title="Later tasks start signed in as you are here" disabled={!open || busy !== null || asksKeep} onClick={() => setAsksKeep(true)}>
            {busy === 'keep' ? <LoaderCircle className="motion-safe:animate-spin" /> : <KeyRound />}
            Keep login
          </Button>
        )}
      </form>

      {asksKeep && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/60 px-3 py-2 text-compact">
          <p className="min-w-48 flex-1">Every later task that uses “{browser.name}” will start signed in as you are here, whoever starts it.</p>
          <div className="flex gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setAsksKeep(false)}>
              Cancel
            </Button>
            <Button
              size="xs"
              onClick={() => {
                setAsksKeep(false);
                act({ type: 'keep' });
              }}
            >
              Keep login
            </Button>
          </div>
        </div>
      )}
      {kept && (
        <p role="status" className="border-b border-border px-3 py-1.5 text-caption text-muted-foreground">
          Kept. New tasks that use “{browser.name}” start with these logins.
        </p>
      )}
      {(actionError ?? error) && (
        <p role="alert" className="border-b border-border px-3 py-1.5 text-caption break-words text-status-danger">
          {actionError ?? error}
        </p>
      )}

      {open && frame.image ? (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
          {typing && <div aria-hidden className="pointer-events-none absolute inset-0 z-10 ring-2 ring-ring ring-inset" />}
          <div
            className="min-h-0 flex-1 overflow-auto bg-muted scrollbar-sleek"
            onPointerMove={() => {
              usedAt.current = Date.now();
            }}
          >
            {/* Takes the keys for the page: a real field, so that paste and input methods work. Nothing stays in it. */}
            <textarea
              ref={keys}
              data-browser-page
              aria-label="The page the agent has open: what you type goes there"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              rows={1}
              className="pointer-events-none fixed size-px resize-none opacity-0"
              onFocus={() => setTyping(true)}
              onBlur={() => setTyping(false)}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const pasted = e.clipboardData.getData('text/plain');
                if (pasted) act({ type: 'text', text: pasted });
              }}
              onInput={(e) => {
                // Dictation, emoji and input methods: their text comes without keys.
                if ((e.nativeEvent as InputEvent).isComposing) return;
                const typed = e.currentTarget.value;
                e.currentTarget.value = '';
                if (typed) act({ type: 'text', text: typed });
              }}
              onCompositionEnd={(e) => {
                const typed = e.currentTarget.value;
                e.currentTarget.value = '';
                if (typed) act({ type: 'text', text: typed });
              }}
            />
            <img
              src={frame.image}
              alt="The page the agent has open"
              draggable={false}
              className="block h-auto w-full select-none"
              // Keeps the focus where the keys go.
              onMouseDown={(e) => {
                e.preventDefault();
                keys.current?.focus({ preventScroll: true });
              }}
              onClick={(e) => act({ type: 'click', ...pointOf(e) })}
              onWheel={(e) => act({ type: 'scroll', ...pointOf(e), dy: e.deltaY })}
            />
          </div>
          </div>
          <div className="flex h-8 shrink-0 items-center gap-2 border-t border-border pr-1.5 pl-3 text-caption text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">{typing ? 'What you type goes to the page' : 'Click the page to use it'}</span>
            {typing && (
              <Button size="xs" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={onLeave}>
                Back to chat <span className="opacity-60">⌘.</span>
              </Button>
            )}
          </div>
        </>
      ) : (
        <p className="m-auto max-w-xs px-4 text-center text-compact text-pretty text-muted-foreground">
          {busy === 'new'
            ? 'Starting the browser…'
            : !frame
              ? error
                ? 'The browser can’t be shown.'
                : 'Opening the browser…'
              : agentWorks
                ? 'No page is open in this browser. It shows here once the agent opens one.'
                : `The agent’s browser is closed now.${browser.opensLinks ? ' Type an address above to open it again.' : ''}`}
        </p>
      )}
    </>
  );
}
