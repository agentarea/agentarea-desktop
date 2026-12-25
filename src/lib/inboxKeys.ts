/**
 * The inbox by keyboard: the table of keys, and what is on screen to answer.
 * Letters go by their place on the keyboard (`code`): the layout may be Russian.
 */
import { useLayoutEffect } from 'react';
import { create } from 'zustand';
import { isEvents, useHistory } from './history';
import { selectionKey, type InboxSelection } from './inbox';

export type InboxKey = 'next' | 'previous' | 'reply' | 'leave' | 'go' | 'deny' | 'pick' | 'remove' | 'help';

const plain = (e: KeyboardEvent) => !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
const only = (e: KeyboardEvent, mod: 'metaKey' | 'altKey') => e[mod] && [e.metaKey, e.ctrlKey, e.altKey, e.shiftKey].filter(Boolean).length === 1;
const enter = (e: KeyboardEvent) => e.code === 'Enter' || e.code === 'NumpadEnter';
const step = (arrow: string, letter: string) => (e: KeyboardEvent, typing: boolean) =>
  (only(e, 'altKey') && e.code === arrow) || (!typing && plain(e) && (e.code === arrow || e.code === letter));

/** Every key of the inbox: the handler and the list under "?" both read it here. */
export const INBOX_KEYS: { id: InboxKey; keys: string[]; does: string; on: (e: KeyboardEvent, typing: boolean) => boolean }[] = [
  { id: 'next', keys: ['J', '↓', '⌥↓'], does: 'Next row; ⌥↓ also while typing', on: step('ArrowDown', 'KeyJ') },
  { id: 'previous', keys: ['K', '↑', '⌥↑'], does: 'Previous row; ⌥↑ also while typing', on: step('ArrowUp', 'KeyK') },
  { id: 'reply', keys: ['R', '↩'], does: 'Write a reply', on: (e, typing) => !typing && plain(e) && (e.code === 'KeyR' || (enter(e) && onRow(e.target))) },
  { id: 'leave', keys: ['Esc'], does: 'Back to the list; the text stays', on: (e, typing) => typing && plain(e) && e.code === 'Escape' },
  { id: 'pick', keys: ['1', '–', '9'], does: 'Choose an answer', on: (e, typing) => !typing && plain(e) && /^(Digit|Numpad)[1-9]$/.test(e.code) },
  { id: 'go', keys: ['⌘↩'], does: 'Send or approve, and open the next one', on: (e) => only(e, 'metaKey') && enter(e) },
  { id: 'deny', keys: ['⌘⌫'], does: 'Deny, and open the next one; not while typing', on: (e, typing) => !typing && only(e, 'metaKey') && e.code === 'Backspace' },
  { id: 'remove', keys: ['E'], does: 'Dismiss: take it out of the inbox, all runs of a stopped task', on: (e, typing) => !typing && plain(e) && e.code === 'KeyE' },
  { id: 'help', keys: ['?'], does: 'Show these keys', on: (e, typing) => !typing && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === '?' || (e.shiftKey && e.code === 'Slash')) },
];

export type EventKey = 'next' | 'previous' | 'open' | 'mark' | 'unfold' | 'fold' | 'close';
const own = (id: 'next' | 'previous') => INBOX_KEYS.find((k) => k.id === id)!.on;
/** Every key of the events' table; "?", ⌘↩ and Esc out of a text are the inbox's. */
export const EVENT_KEYS: { id: EventKey; keys: string[]; does: string; on: (e: KeyboardEvent, typing: boolean) => boolean }[] = [
  { id: 'next', keys: ['J', '↓', '⌥↓'], does: 'Next event; ⌥↓ also while typing', on: own('next') },
  { id: 'previous', keys: ['K', '↑', '⌥↑'], does: 'Previous event; ⌥↑ also while typing', on: own('previous') },
  { id: 'open', keys: ['↩'], does: 'Open it beside the table', on: (e, typing) => !typing && plain(e) && enter(e) },
  { id: 'mark', keys: ['X', 'Space'], does: 'Mark it for an agent', on: (e, typing) => !typing && plain(e) && (e.code === 'KeyX' || e.code === 'Space') },
  { id: 'unfold', keys: ['→'], does: 'Show each of the repeats', on: (e, typing) => !typing && plain(e) && e.code === 'ArrowRight' },
  { id: 'fold', keys: ['←'], does: 'Fold them again', on: (e, typing) => !typing && plain(e) && e.code === 'ArrowLeft' },
  { id: 'close', keys: ['Esc'], does: 'Close what is open, then clear the marks', on: (e, typing) => !typing && plain(e) && e.code === 'Escape' },
];

const onRow = (t: EventTarget | null) => t === document.body || !!(t as HTMLElement | null)?.closest?.('[data-inbox-row]');

export const openedKey = (): string | null => {
  const { view, inside } = useHistory.getState();
  const at = inside[isEvents(view) ? view : 'inbox'] as InboxSelection | null | undefined;
  return at && at.kind !== 'new' ? selectionKey(at) : null;
};

/* ── What can be answered on screen now ──────────────────────────── */

interface Slots {
  /** the reply box */
  text: { filled: boolean; send: () => Promise<boolean> };
  choice: { count: number; filled: boolean; pick: (n: number) => void; send: () => Promise<boolean> };
}
export const slots: { [K in keyof Slots]?: Slots[K] } = {};

/** While the component is on screen, the keys act on `value`. */
export function useSlot<K extends keyof Slots>(name: K, value: Slots[K] | null) {
  useLayoutEffect(() => {
    if (!value) return;
    slots[name] = value;
    return () => {
      if (slots[name] === value) delete slots[name];
    };
  });
}

/**
 * What the list's keys do after an answer, for the buttons beside it; empty
 * while there is no list to go on in.
 */
export const flow: {
  /** answers what is open, then opens the next that waits */
  answer?: (job: () => Promise<boolean>, request?: string) => Promise<void>;
  /** takes what is open out of the list, then opens the next one */
  leave?: (job: () => void) => void;
} = {};
export const answerOpen = (job: () => Promise<boolean>, request?: string): void => void (flow.answer ? flow.answer(job, request) : job());

/* ── The cursor ──────────────────────────────────────────────────── */

/** The item whose reply box the cursor should go to once it is there. */
let wanted: string | null = null;
const box = () => [...document.querySelectorAll<HTMLTextAreaElement>('[data-beside] textarea:not([data-browser-page])')].pop();

/** `now`: the user asked for the box; else only where the answer is a text. */
export function wantReply(key: string | null, now = false) {
  wanted = key;
  if (now && key && box()) replyReady(key);
}

/** The item on screen takes a text as its answer. */
export function replyReady(key: string) {
  if (wanted !== key) return;
  const el = box();
  if (!el) return;
  wanted = null;
  // The user may have gone on to something else meanwhile.
  if (document.activeElement !== document.body && !onRow(document.activeElement)) return;
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
}

/* ── What the keys did ───────────────────────────────────────────── */

export interface InboxNotice {
  text: string;
  action?: { label: string; run: () => void };
}
export const useInboxNotice = create<{ notice: InboxNotice | null; help: boolean }>(() => ({ notice: null, help: false }));
export const NOTICE_MS = 6000;
let timer: ReturnType<typeof setTimeout>;
export function tell(notice: InboxNotice) {
  clearTimeout(timer);
  useInboxNotice.setState({ notice });
  timer = setTimeout(() => useInboxNotice.setState({ notice: null }), NOTICE_MS);
}
