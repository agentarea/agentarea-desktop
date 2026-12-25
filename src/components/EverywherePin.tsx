import { Globe } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { pinKey, usePinnedApps, type GlobalPin } from '@/lib/pinnedApps';

/** Pins to all workspaces, or takes the pin away. */
export function EverywherePin({ pin }: { pin: GlobalPin }) {
  const on = usePinnedApps((s) => s.everywhere.some((p) => pinKey(p) === pinKey(pin)));
  const label = on ? 'Unpin from all workspaces' : 'Pin to all workspaces';
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-pressed={on}
      aria-label={label}
      title={label}
      className={on ? 'bg-accent' : 'text-muted-foreground'}
      onClick={() => usePinnedApps.getState().toggleEverywhere(pin)}
    >
      <Globe />
    </Button>
  );
}
