import { useState } from 'react';
import { Popover } from 'radix-ui';
import { ArrowRight, Globe, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AsciiMark } from '@/components/AsciiMark';
import { useAppStore } from '@/store';
import { parseServerUrl, SERVERS } from '@/lib/config';

/**
 * Login gate. "Continue with AgentArea" opens the system browser to Ory/Kratos
 * (the real web sign-in), then the desktop captures the OAuth loopback callback.
 */
export function LoginScreen() {
  const status = useAppStore((s) => s.auth.status);
  const error = useAppStore((s) => s.auth.error);
  const cancelled = useAppStore((s) => s.auth.cancelled);
  const login = useAppStore((s) => s.login);
  const continueWithoutSignIn = useAppStore((s) => s.continueWithoutSignIn);
  const retrySignIn = useAppStore((s) => s.retrySignIn);
  const busy = status === 'authenticating';

  return (
    <div className="relative flex h-full bg-background text-foreground">
      <div data-tauri-drag-region className="absolute inset-x-0 top-0 z-10 h-12" />
      <main className="flex min-w-0 flex-1 flex-col px-10 pt-12 pb-6">
        <div className="m-auto w-full max-w-[320px]">
          <h1 className="text-[28px] leading-tight font-semibold tracking-tight text-balance">Sign in to AgentArea</h1>
          <p className="mt-3 text-body leading-relaxed text-pretty text-muted-foreground">
            Connect this device to your workspace to run and watch your agents.
          </p>

          <Button onClick={login} disabled={busy} className="mt-8 h-11 w-full gap-2 rounded-md text-body">
            {busy ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Waiting for browser…
              </>
            ) : (
              <>
                Continue with AgentArea <ArrowRight className="size-4" />
              </>
            )}
          </Button>
          <Button variant="ghost" onClick={continueWithoutSignIn} disabled={busy} className="mt-2 h-10 w-full rounded-md text-compact text-muted-foreground">
            Continue without signing in
          </Button>

          {busy && (
            <p className="mt-3 text-center text-caption text-muted-foreground">Finish signing in in your browser, then return here.</p>
          )}
          {cancelled && !busy && (
            <p role="status" className="mt-3 text-center text-caption text-muted-foreground">
              Sign-in was cancelled. You can try again anytime.
            </p>
          )}
          {error && (
            <div className="mt-3 text-center text-caption text-status-danger">
              <p>{error}</p>
              {/Keychain/.test(error) && (
                <Button variant="outline" size="sm" onClick={retrySignIn} disabled={busy} className="mt-2 rounded-md">
                  Try again
                </Button>
              )}
            </div>
          )}
        </div>
        <ServerPicker disabled={busy} />
      </main>
      {/* The mark's own navy in both themes. */}
      <div className="w-[52%] shrink-0 p-2 pl-0">
        <div className="h-full overflow-hidden rounded-xl bg-[radial-gradient(120%_90%_at_75%_100%,#18225c_0%,#0b0e2a_45%,#070817_100%)]">
          <AsciiMark className="size-full font-mono" />
        </div>
      </div>
    </div>
  );
}

/**
 * Which AgentArea server to sign in to: agentarea.ai unless changed, another
 * known one, or a self-hosted URL. Out of the way in the corner: most people
 * never need it. Switching logs out (see store.setEnv); it is
 * not exposed once signed in.
 */
function ServerPicker({ disabled }: { disabled?: boolean }) {
  const env = useAppStore((s) => s.env);
  const setEnv = useAppStore((s) => s.setEnv);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [invalid, setInvalid] = useState(false);

  const choose = (apiBaseUrl: string) => {
    setEnv(apiBaseUrl);
    setOpen(false);
    setUrl('');
    setInvalid(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          disabled={disabled}
          aria-label={`Server: ${env.label}. Change`}
          className="-ml-2 flex items-center gap-1.5 self-start rounded-md px-2 py-1 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <Globe className="size-3.5" /> {env.label}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          className="z-50 w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
        >
          <p className="mb-2 text-caption text-muted-foreground">Server to sign in to</p>
          <div className="flex flex-wrap gap-1.5">
            {SERVERS.map((s) => (
              <button
                key={s.id}
                disabled={disabled}
                onClick={() => choose(s.apiBaseUrl)}
                className={cn(
                  'rounded-md border px-3 py-1 text-caption font-medium transition-colors disabled:opacity-60',
                  env.apiBaseUrl === s.apiBaseUrl
                    ? 'border-foreground/20 bg-secondary text-foreground'
                    : 'border-border text-muted-foreground hover:text-foreground',
                )}
              >
                {s.label}
              </button>
            ))}
          </div>
          <form
            className="mt-2.5 flex gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const apiBaseUrl = parseServerUrl(url);
              if (apiBaseUrl) choose(apiBaseUrl);
              else setInvalid(true);
            }}
          >
            <Input
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setInvalid(false);
              }}
              placeholder="Your server's API, e.g. api.example.com"
              aria-invalid={invalid || undefined}
              disabled={disabled}
              className="h-8 text-caption"
            />
            <Button type="submit" size="sm" variant="outline" disabled={disabled || !url.trim()}>
              Use
            </Button>
          </form>
          {invalid && <p className="mt-1.5 text-meta text-status-danger">Enter an https address of an AgentArea API.</p>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
