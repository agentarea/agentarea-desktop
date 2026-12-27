/**
 * "Run on this Mac through AgentArea": the runner picker's part, the context
 * panel's part, and the dialog where it is turned on and off (lib/machine.ts).
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { Dialog } from 'radix-ui';
import { Laptop, Loader2, X } from 'lucide-react';
import { ClaudeIcon, CodexIcon } from '@/assets/icons';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import type { Session } from '@/data';
import { checkMachine, removeMachine, scopeOf, turnOffMachine, turnOnMachine, useMachine, type MachineView } from '@/lib/machine';
import { machinePlace, useAppStore } from '@/store';

export const MACHINE_CLI = { claude: 'Claude Code', codex: 'Codex' } as const;
const CLI_ICON = { claude: ClaudeIcon, codex: CodexIcon };

const useMachineDialog = create<{ open: boolean; show: (open: boolean) => void }>((set) => ({
  open: false,
  show: (open) => set({ open }),
}));

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The current workspace's machine; what the server and this Mac can do is checked when shown. */
function useThisMachine() {
  const place = useAppStore(useShallow(machinePlace));
  const scope = place && scopeOf(place);
  const view = useMachine((s) => (scope ? s.views[scope] : undefined));
  const unsupported = useMachine((s) => (place ? s.unsupported[place.api] : undefined));
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!place) return;
    let live = true;
    setFailed(null);
    checkMachine(place).catch((e) => live && setFailed(errorText(e)));
    return () => {
      live = false;
    };
  }, [place]);
  /** why it can't be turned on here */
  const blocked = unsupported ?? view?.unavailable ?? failed;
  return { place, view, blocked, checking: !blocked && (unsupported === undefined || !view) };
}

function stateText(view: MachineView | undefined): string {
  if (view?.state === 'connected') return `Connected as ${view.machine?.name ?? 'this Mac'}`;
  if (view?.state === 'starting') return view.reason ?? 'Connecting…';
  if (view?.state === 'failed') return view.reason ?? 'Failed';
  return 'Off';
}

/** Runner picker: the CLIs here that take AgentArea tasks, or the way to turn that on. */
export function MachineMenu({ session }: { session: Session }) {
  const { place, view, blocked, checking } = useThisMachine();
  const setMachineRunner = useAppStore((s) => s.setMachineRunner);
  const show = useMachineDialog((s) => s.show);
  if (!place) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>On this Mac, through AgentArea</DropdownMenuLabel>
      {view?.state === 'connected' &&
        view.machine?.clis
          .filter((cli): cli is keyof typeof MACHINE_CLI => cli in MACHINE_CLI)
          .map((cli) => {
            const Icon = CLI_ICON[cli];
            return (
              <DropdownMenuItem key={cli} onSelect={() => setMachineRunner(session.id, cli)}>
                <Icon className="size-3.5" /> {MACHINE_CLI[cli]}
              </DropdownMenuItem>
            );
          })}
      <DropdownMenuItem disabled={checking || (!!blocked && !view?.on && !view?.joined)} onSelect={() => show(true)}>
        <Laptop />
        <div className="min-w-0">
          <div>{view?.on ? 'This Mac…' : 'Run on this Mac through AgentArea…'}</div>
          <div className="text-[11px] font-normal text-muted-foreground">
            {checking ? 'Checking…' : !view?.on && blocked ? blocked : stateText(view)}
          </div>
        </div>
      </DropdownMenuItem>
    </>
  );
}

/** Context panel of a thread run this way. */
export function MachineSection() {
  const { view } = useThisMachine();
  const show = useMachineDialog((s) => s.show);
  return (
    <>
      <button onClick={() => show(true)} className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-accent">
        <Laptop className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="block">This Mac</span>
          <span className="block text-[11px] text-muted-foreground">{stateText(view)}</span>
        </span>
      </button>
      <p className="px-2 pt-1 text-[11px] text-muted-foreground">
        The conversation, with the commands and their output, is visible in the workspace. Approvals follow its policies.
      </p>
    </>
  );
}

export function MachineDialog() {
  const open = useMachineDialog((s) => s.open);
  const show = useMachineDialog((s) => s.show);
  // The dialog belongs to the workspace it was opened in.
  const at = useAppStore((s) => `${s.env.id}/${s.workspaceId}/${s.auth.status}`);
  useEffect(() => () => show(false), [at, show]);
  return (
    <Dialog.Root open={open} onOpenChange={show}>
      {/* No portal: the dark theme is a class on the app wrapper, not on <body>. */}
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
      <Dialog.Content className="fixed top-1/2 left-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-background p-5 text-foreground shadow-xl">
        <DialogBody />
      </Dialog.Content>
    </Dialog.Root>
  );
}

function DialogBody() {
  const { place, view, blocked, checking } = useThisMachine();
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === s.workspaceId)?.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = !!view?.on;
  const state = view?.state ?? 'off';

  const run = (job: (p: NonNullable<typeof place>) => Promise<void>) => {
    if (!place) return;
    setBusy(true);
    setError(null);
    job(place)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <Dialog.Title className="text-[15px] font-medium">Run on this Mac through AgentArea</Dialog.Title>
        <Dialog.Close aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
          <X className="size-3.5" />
        </Dialog.Close>
      </div>
      <Dialog.Description className="mt-2 text-[13px] text-muted-foreground">
        Tasks you write in {workspace ?? 'the workspace'}, here or in the web app, are done by Claude Code or Codex on this Mac,
        in your account, while AgentArea Desktop is open. The conversation, with the commands and their output, is visible in the
        workspace.
      </Dialog.Description>
      <div className="mt-4 flex items-center gap-2 text-[13px]" role="status">
        {busy || state === 'starting' ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
        ) : (
          <Laptop className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className={state === 'failed' ? 'text-destructive' : undefined}>{stateText(view)}</span>
      </div>
      {!on && blocked && <p className="mt-2 text-xs text-muted-foreground">{blocked}</p>}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        {view?.joined && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            title="Turns it off and takes this Mac out of the workspace; past conversations stay"
            onClick={() => run(removeMachine)}
          >
            Remove this Mac
          </Button>
        )}
        {on ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => run(turnOffMachine)}>
            Turn off
          </Button>
        ) : (
          <Button size="sm" disabled={busy || checking || !!blocked} onClick={() => run(turnOnMachine)}>
            Turn on
          </Button>
        )}
      </div>
    </>
  );
}
