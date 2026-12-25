/**
 * What a run is called wherever it is listed: the name of its saved task, else
 * of the trigger that started it (lib/api.ts reads both; neither comes from an
 * event's data), else the first sentence of its text. The platform keeps no
 * title of a run itself.
 */
import { firstSentence, shortTitle } from '@/components/format';
import type { Session } from '../data';
import type { CloudInboxItem } from './api';
import { hideSecrets } from './redact';
import { approvalName } from './toolCalls';

/** Asked for on every render, of texts that don't change. */
const shown = new Map<string, string>();
function safe(text: string): string {
  const start = text.slice(0, 2000);
  let out = shown.get(start);
  if (out === undefined) {
    if (shown.size > 500) shown.clear();
    shown.set(start, (out = hideSecrets(start).text));
  }
  return out;
}

export const taskTitle = (i: Pick<CloudInboxItem, 'name' | 'description' | 'call'>) => (i.call ? approvalName(i.call.tool, i.call.connector).name : shortTitle(i.name || safe(i.description)) || 'Cloud task');

/** What tells the same work from other work. */
export const workOf = (i: CloudInboxItem) => i.source ?? firstSentence(i.description);

/** What was asked first, where the title is the start of it: a title is cut at any place. */
const wholeTitle = (s: Session) => {
  const asked = s.messages.find((m) => m.role === 'user')?.text;
  return s.title.length >= 60 && asked?.startsWith(s.title) ? asked : s.title;
};
export const threadTitle = (s: Session) => shortTitle(safe(wholeTitle(s))) || s.title;
