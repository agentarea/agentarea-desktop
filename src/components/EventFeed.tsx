import { useRef, useState } from 'react';
import { ChevronDown, EyeOff, FolderOpen, LoaderCircle } from 'lucide-react';
import { useAppStore, lastRunner } from '@/store';
import { basename } from '@/components/format';
import { sameAccount } from '@/lib/account';
import { describe, eventBody, investigationPrompt, useEvents, type EventRow } from '@/lib/events';
import { useEventsView } from '@/components/eventsScope';
import { goTo, type ViewMode } from '@/lib/history';
import type { InboxSelection } from '@/lib/inbox';
import type { LocalRunner } from '@/lib/local';
import { ClaudeIcon, CodexIcon, RUNNER_LABEL } from '@/assets/icons';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/** An open alert and the workspace it is of. */
export interface OpenAlert extends EventRow {
  of: string;
}

interface OneStream {
  of: string;
  id: string;
  name: string;
  folder: string | undefined;
  rows: OpenAlert[];
}

/** The alerts by stream: each has a folder of its own to look into them in. */
function byStream(alerts: OpenAlert[]): OneStream[] {
  const { feeds } = useEvents.getState();
  const out = new Map<string, OneStream>();
  for (const a of alerts) {
    const id = a.event.streamId;
    const key = `${a.of}/${id}`;
    const s = out.get(key) ?? { of: a.of, id, name: feeds[a.of]?.streams.find((x) => x.id === id)?.name ?? 'Stream', folder: feeds[a.of]?.folders[id], rows: [] };
    s.rows.push(a);
    out.set(key, s);
  }
  return [...out.values()];
}

async function chooseFolder(s: OneStream): Promise<string | null> {
  const same = sameAccount();
  const { open } = await import('@tauri-apps/plugin-dialog');
  const dir = await open({ directory: true, multiple: false, title: `Folder to look into “${s.name}” events in` });
  if (typeof dir !== 'string' || !same()) return null;
  useEvents.getState().setFolder(s.of, s.id, dir);
  return dir;
}

const openThreadOf = (view: ViewMode, sessionId: string, of: string) => goTo(view, { kind: 'thread', sessionId, of } satisfies InboxSelection);

/** Starts a local agent on alerts: one thread for each stream they are of. */
export function useLook() {
  const view = useEventsView();
  const [busy, setBusy] = useState(false);
  /** `detail`: what is only for the tooltip */
  const [error, setError] = useState<{ text: string; detail: string } | null>(null);
  /** events whose text couldn't be read, and the user was told */
  const without = useRef(new Set<string>());
  const look = async (alerts: OpenAlert[], runner: LocalRunner = lastRunner(useAppStore.getState().sessions)) => {
    // Whoever clicked: what comes after a wait must not go on for someone else.
    const same = sameAccount();
    setBusy(true);
    setError(null);
    try {
      let last: { thread: string; of: string } | null = null;
      for (const s of byStream(alerts)) {
        // Asked once per stream: the agent needs the code or the config the events are about.
        const cwd = s.folder ?? (await chooseFolder(s));
        if (!same()) return;
        if (!cwd) continue;
        const failed: string[] = [];
        let why = '';
        const full = await Promise.all(
          s.rows.map(async (incident) => {
            const { id } = incident.event;
            const body = await eventBody(s.of, id).catch((e) => {
              if (!without.current.has(id)) failed.push(id);
              why = e instanceof Error ? e.message : String(e);
              return `[The text of this event could not be read: ${why}]`;
            });
            return { incident, body };
          }),
        );
        if (!same()) return;
        if (failed.length) {
          for (const id of failed) without.current.add(id);
          return setError({ text: `The text of ${failed.length === 1 ? 'an event' : `${failed.length} events`} from ${s.name} couldn’t be read. “Look into it” again goes on without it.`, detail: why });
        }
        const title = describe(s.rows[0].event, full[0].body).title;
        const thread = await useAppStore.getState().startThread({
          runner,
          cwd,
          title: (s.rows.length > 1 ? `${title} +${s.rows.length - 1}` : title).slice(0, 60),
          text: investigationPrompt(s.name, full),
          outside: true,
          of: s.of,
        });
        if (!same()) return;
        useEvents.getState().started(s.of, s.rows, thread);
        last = { thread, of: s.of };
      }
      if (last) openThreadOf(view, last.thread, last.of);
    } catch (e) {
      if (same()) setError({ text: 'The agent couldn’t be started.', detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return { look, busy, error };
}

const hide = (alerts: OpenAlert[]) => byStream(alerts).forEach((s) => useEvents.getState().hide(s.of, s.rows));

/** What can be done with one alert, on its row. */
export function AlertActions({ alert, title, busy, onLook }: { alert: OpenAlert; title: string; busy: boolean; onLook: (a: OpenAlert[]) => void }) {
  const view = useEventsView();
  return (
    <>
      <Button size="xs" variant="outline" disabled={busy} onClick={() => (alert.thread ? openThreadOf(view, alert.thread, alert.of) : onLook([alert]))}>
        {alert.thread ? 'Open thread' : 'Look into it'}
      </Button>
      <Button size="icon-xs" variant="ghost" className="text-muted-foreground" onClick={() => hide([alert])} aria-label={`Hide ${title}`} title="Hide until it happens again after being resolved">
        <EyeOff />
      </Button>
    </>
  );
}

/** What can be done with all of them. */
export function AlertsActions({ alerts, busy, onLook }: { alerts: OpenAlert[]; busy: boolean; onLook: (a: OpenAlert[], runner?: LocalRunner) => void }) {
  const waiting = alerts.filter((a) => !a.thread);
  const off = busy || !waiting.length;
  // The folders are read when the menu opens.
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center">
      <Button size="xs" variant="ghost" className="text-link hover:text-link" disabled={off} onClick={() => onLook(waiting)}>
        {busy && <LoaderCircle className="animate-spin" />}
        {waiting.length > 1 ? `Look into all ${waiting.length}` : 'Look into it'}
      </Button>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button size="icon-xs" variant="ghost" className="w-5 text-muted-foreground" aria-label="More ways to handle these events">
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          <DropdownMenuItem disabled={off} onSelect={() => onLook(waiting, 'claude')}>
            <ClaudeIcon /> With {RUNNER_LABEL.claude}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={off} onSelect={() => onLook(waiting, 'codex')}>
            <CodexIcon /> With {RUNNER_LABEL.codex}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {open &&
            byStream(alerts).map((s) => (
              <DropdownMenuItem key={`${s.of}/${s.id}`} onSelect={() => void chooseFolder(s)}>
                <FolderOpen /> <span className="truncate">{s.folder ? `${s.name}: ${basename(s.folder)}` : `Folder for ${s.name}…`}</span>
              </DropdownMenuItem>
            ))}
          <DropdownMenuItem onSelect={() => hide(alerts)}>
            <EyeOff /> Hide all
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
