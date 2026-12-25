import { useEffect } from 'react';
import { useInbox } from '@/components/InboxView';
import { Button } from '@/components/ui/button';
import { useHistory } from '@/lib/history';
import { allowNotifications, hasNotificationSettings, notNow, openNotificationSettings, sharedNoticeId, stoppedNoticeIds, taskNoticeId, threadNoticeId, tidyNotices, useNotify } from '@/lib/notify';
import { useUpdates } from '@/lib/updates';

const setBadge = (count: number) =>
  import('@tauri-apps/api/window')
    // No number at all rather than a zero.
    .then((w) => w.getCurrentWindow().setBadgeCount(count || undefined))
    .catch((e) => console.warn('setting the badge failed:', e));

/** The Dock's number, and notifications taken back once dealt with. */
export function NotifyWatch() {
  const { local, cloud, stopped, shared, count } = useInbox();
  useEffect(() => void setBadge(count), [count]);
  useEffect(() => () => void setBadge(0), []);
  useEffect(() => {
    const listed = new Set([
      ...local.map((x) => threadNoticeId(x.item.session)),
      ...cloud.map((x) => taskNoticeId(x.item)),
      ...stopped.filter((g) => g.fresh).flatMap(stoppedNoticeIds),
      ...shared.map((x) => sharedNoticeId(x.key)),
    ]);
    const tidy = () => tidyNotices(listed);
    tidy();
    window.addEventListener('focus', tidy);
    const stop = useHistory.subscribe(tidy);
    return () => {
      window.removeEventListener('focus', tidy);
      stop();
    };
  }, [local, cloud, stopped, shared]);
  return null;
}

/** Our own words before the system asks, and where to turn them on after a no. */
export function NotifyPrompt() {
  const card = useNotify((s) => s.card);
  // The same corner.
  const updating = useUpdates((s) => s.status === 'available' || (s.manual && s.status !== 'idle'));
  if (!card || updating) return null;
  return (
    <div role="status" className="fixed right-4 bottom-4 z-50 flex max-w-md items-center gap-3 rounded-lg border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-lg">
      <span className="min-w-0">
        {card === 'ask'
          ? 'Get a notification when an agent needs you or finishes while you’re in another app.'
          : 'Notifications are off. Turn them on for this app in the system’s notification settings.'}
      </span>
      {card === 'ask' ? (
        <Button size="sm" onClick={() => void allowNotifications()}>
          Turn on
        </Button>
      ) : (
        hasNotificationSettings() && (
          <Button size="sm" onClick={() => void openNotificationSettings()}>
            Open settings
          </Button>
        )
      )}
      <Button size="sm" variant="ghost" onClick={notNow}>
        {card === 'ask' ? 'Not now' : 'Close'}
      </Button>
    </div>
  );
}
