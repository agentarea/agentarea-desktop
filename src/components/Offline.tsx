import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAppStore } from '@/store';

/** In place of something kept in AgentArea, while signed out or offline: what it is, why it's missing and what to do. */
export function Offline({ what, icon: Icon, about }: { what: string; icon: LucideIcon; about: string }) {
  const signedIn = useAppStore((s) => !!s.auth.user);
  const connecting = useAppStore((s) => s.connection === 'connecting');
  const connect = useAppStore((s) => s.connect);
  const login = useAppStore((s) => s.login);
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <span className="flex size-12 items-center justify-center rounded-2xl bg-secondary text-muted-foreground">
        <Icon className="size-5" />
      </span>
      <p className="mt-4 max-w-sm text-compact leading-relaxed text-foreground">{about}</p>
      {signedIn && (
        <p className="mt-1 text-compact text-muted-foreground">
          {connecting ? 'Connecting…' : `Your ${what} can’t be loaded: AgentArea is out of reach.`}
        </p>
      )}
      {!(signedIn && connecting) && (
        <Button size="sm" className="mt-4 rounded-md" onClick={() => (signedIn ? void connect() : void login())}>
          {signedIn ? 'Try again' : 'Sign in'}
        </Button>
      )}
    </div>
  );
}
