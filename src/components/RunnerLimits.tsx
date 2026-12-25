/**
 * Subscription limits under the composer: what is left of the thread's runner
 * (Claude's or ChatGPT's 5-hour and weekly windows, or the AgentArea plan) at a
 * glance, every provider's details on click, and a hint per runner in the picker.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { ClaudeIcon, CloudMark, CodexIcon } from '@/assets/icons';
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import {
  formatMoney,
  formatReset,
  resetDate,
  showBalance,
  useLimits,
  type CloudLimits,
  type LimitWindow,
  type RunnerLimits,
} from '@/lib/limits';
import { cn } from '@/lib/utils';
import type { Runner } from '@/data';
import { useAppStore } from '@/store';

const REFRESH_EVERY = 5 * 60_000;

function level(used: number): 'ok' | 'warn' | 'low' {
  return used >= 90 ? 'low' : used >= 75 ? 'warn' : 'ok';
}

const TEXT = { ok: 'text-muted-foreground', warn: 'text-foreground', low: 'text-status-danger' };
const FILL = { ok: 'bg-foreground/55', warn: 'bg-status-attention', low: 'bg-destructive' };

const left = (used: number) => Math.max(0, Math.round(100 - used));

function planName(plan: string | null): string | null {
  if (!plan) return null;
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** Keeps the numbers fresh: on mount, every few minutes, on focus and after a turn ends. */
export function useLimitsRefresh() {
  const refresh = useLimits((s) => s.refresh);
  const connected = useAppStore((s) => s.connection === 'connected');
  const workspaceId = useAppStore((s) => s.workspaceId);
  const runningCount = useAppStore((s) => Object.values(s.running).filter(Boolean).length);
  const prev = useRef(runningCount);

  useEffect(() => {
    void refresh({ cloud: connected, force: true });
    const tick = () => void refresh({ cloud: connected });
    const t = setInterval(tick, REFRESH_EVERY);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', tick);
    };
  }, [refresh, connected, workspaceId]);

  useEffect(() => {
    // A turn just ended: it spent some of the limit.
    if (runningCount < prev.current) {
      const t = setTimeout(() => void refresh({ cloud: connected, force: true }), 3000);
      prev.current = runningCount;
      return () => clearTimeout(t);
    }
    prev.current = runningCount;
  }, [runningCount, refresh, connected]);
}

function WindowRow({ w }: { w: LimitWindow }) {
  const lv = level(w.used_percent);
  const reset = formatReset(resetDate(w));
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-caption">
        <span className="text-foreground/85">{w.label}</span>
        <span className={cn('tabular-nums', TEXT[lv])}>{left(w.used_percent)}% left</span>
      </div>
      <div className="relative h-1.5 overflow-hidden rounded-full bg-foreground/[0.08]">
        <div className={cn('absolute inset-y-0 left-0 rounded-full', FILL[lv])} style={{ width: `${Math.min(100, w.used_percent)}%` }} />
      </div>
      {reset && <span className="text-meta text-muted-foreground-subtle">{reset}</span>}
    </div>
  );
}

function Section({ icon, title, badge, children }: { icon: ReactNode; title: string; badge?: string | null; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2.5 px-2 py-2">
      <div className="flex items-center gap-1.5 text-compact font-medium text-foreground">
        {icon}
        {title}
        {badge && (
          <span className="ml-auto rounded-full border border-border px-1.5 text-meta font-normal text-muted-foreground">{badge}</span>
        )}
      </div>
      {children}
    </div>
  );
}

function RunnerSection({ icon, title, limits }: { icon: ReactNode; title: string; limits: RunnerLimits | null }) {
  if (!limits || limits.state === 'signed_out') return null;
  return (
    <Section icon={icon} title={title} badge={planName(limits.plan)}>
      {limits.state === 'error' ? (
        <span className="text-caption break-words text-muted-foreground">{limits.message ?? 'Couldn’t read the limits'}</span>
      ) : limits.windows.length === 0 ? (
        <span className="text-caption text-muted-foreground">No limits reported</span>
      ) : (
        limits.windows.map((w) => <WindowRow key={w.label} w={w} />)
      )}
    </Section>
  );
}

function CloudSection({ cloud, workspace }: { cloud: CloudLimits; workspace: string | null }) {
  const plan = cloud.plan;
  const used = plan && plan.allowance > 0 ? (100 * (plan.allowance - plan.remaining)) / plan.allowance : null;
  return (
    <Section icon={<CloudMark className="size-3.5" />} title={workspace ? `AgentArea · ${workspace}` : 'AgentArea'} badge={plan?.name}>
      {plan && used !== null && (
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-caption">
            <span className="text-foreground/85">Plan allowance</span>
            <span className={cn('tabular-nums', TEXT[level(used)])}>
              {formatMoney(plan.remaining, cloud.currency)} of {formatMoney(plan.allowance, cloud.currency)}
            </span>
          </div>
          <div className="relative h-1.5 overflow-hidden rounded-full bg-foreground/[0.08]">
            <div className={cn('absolute inset-y-0 left-0 rounded-full', FILL[level(used)])} style={{ width: `${Math.min(100, used)}%` }} />
          </div>
          {plan.periodEnd && (
            <span className="text-meta text-muted-foreground-subtle">
              {plan.status === 'grace' ? 'unpaid, ' : ''}renews {new Date(plan.periodEnd).toLocaleDateString()}
            </span>
          )}
        </div>
      )}
      {cloud.balance !== null && (
        <div className="flex items-baseline justify-between gap-2 text-caption">
          <span className="text-foreground/85">Balance</span>
          <span className={cn('tabular-nums', cloud.balance < 0 ? 'text-status-danger' : 'text-muted-foreground')}>
            {formatMoney(cloud.balance, cloud.currency)}
          </span>
        </div>
      )}
    </Section>
  );
}

const SHORT: Record<string, string> = { '5-hour': '5h', Weekly: 'Week' };

/** The runner's main windows (per-model extras stay in the details). */
function mainWindows(l: RunnerLimits | null): LimitWindow[] {
  return l?.state === 'ok' ? l.windows.filter((w) => !w.label.includes('·')) : [];
}

function cloudUsed(cloud: CloudLimits | null): { text: string; used: number } | null {
  if (!cloud) return null;
  const plan = cloud.plan;
  if (plan && plan.allowance > 0) {
    return { text: `${formatMoney(plan.remaining, cloud.currency)} left`, used: (100 * (plan.allowance - plan.remaining)) / plan.allowance };
  }
  if (cloud.balance !== null) return { text: formatMoney(cloud.balance, cloud.currency), used: cloud.balance < 0 ? 100 : 0 };
  return null;
}

/** Every provider's limits, opened from the composer. `of`: whose AgentArea balance. */
function LimitsDetails({ of, children }: { of: string | null; children: ReactNode }) {
  const { claude, codex, cloud: clouds, loading, refresh } = useLimits();
  const cloud = of ? clouds[of] : null;
  const connected = useAppStore((s) => s.connection === 'connected');
  const workspace = useAppStore((s) => s.workspaces.find((w) => w.id === of)?.name ?? null);
  return (
    <DropdownMenu onOpenChange={(open) => open && void refresh({ cloud: connected })}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" sideOffset={6} className="w-72">
        <div className="flex items-center justify-between px-2 pt-1.5 pb-0.5">
          <span className="text-caption font-medium text-muted-foreground">Usage limits</span>
          <button
            onClick={() => void refresh({ cloud: connected, force: true })}
            aria-label="Refresh limits"
            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn('size-3', loading && 'animate-spin')} />
          </button>
        </div>
        <RunnerSection icon={<ClaudeIcon className="size-3.5" />} title="Claude" limits={claude} />
        {[claude, codex].every((l) => l && l.state !== 'signed_out') && <DropdownMenuSeparator />}
        <RunnerSection icon={<CodexIcon className="size-3.5" />} title="ChatGPT · Codex" limits={codex} />
        {cloud && (
          <>
            <DropdownMenuSeparator />
            <CloudSection cloud={cloud} workspace={workspace} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "5h 92% · Week 99%" left of the thread's runner, under the composer; details on click. */
export function RunnerLimits({ runner, sessionId }: { runner: Runner; sessionId: string }) {
  const { claude, codex, cloud: clouds } = useLimits();
  // The thread's own workspace pays, whichever is open.
  const of = useAppStore((s) => (s.sessions.some((x) => x.id === sessionId) ? s.workspaceId : (s.away.find((a) => a.session.id === sessionId)?.workspaceId ?? null)));
  const connected = useAppStore((s) => s.connection === 'connected');
  useEffect(() => (of && connected ? showBalance(of) : undefined), [of, connected]);
  const cloud = (of && clouds[of]) || null;
  const parts: { key: string; label: string; text: string; used: number; title: string }[] =
    runner === 'cloud'
      ? (() => {
          const c = cloudUsed(cloud);
          return c ? [{ key: 'cloud', label: cloud?.plan ? 'Plan' : 'Balance', text: c.text, used: c.used, title: '' }] : [];
        })()
      : mainWindows(runner === 'claude' ? claude : codex).map((w) => ({
          key: w.label,
          label: SHORT[w.label] ?? w.label,
          text: `${left(w.used_percent)}%`,
          used: w.used_percent,
          title: `${w.label}: ${left(w.used_percent)}% left${formatReset(resetDate(w)) ? `, ${formatReset(resetDate(w))}` : ''}`,
        }));
  if (parts.length === 0) return null;
  return (
    <LimitsDetails of={of}>
      <button
        title={parts.map((p) => p.title).filter(Boolean).join('\n') || 'Usage limits'}
        className="ml-auto flex h-7 shrink-0 items-center rounded-md px-2 text-caption whitespace-nowrap tabular-nums outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent"
      >
        {parts.map((p) => (
          <span key={p.key} className="flex items-baseline gap-1 not-first:before:ml-1 not-first:before:text-muted-foreground-subtle not-first:before:content-['·']">
            <span className="text-muted-foreground-subtle">{p.label}</span>
            <span className={TEXT[level(p.used)]}>{p.text}</span>
          </span>
        ))}
      </button>
    </LimitsDetails>
  );
}

/** Short "92% · 99%" beside a runner in the picker. */
export function RunnerLimitsHint({ runner, labelled, onlyLow }: { runner: 'claude' | 'codex'; labelled?: boolean; /** nothing while there is enough */ onlyLow?: boolean }) {
  const l = useLimits((s) => (runner === 'claude' ? s.claude : s.codex));
  const ws = mainWindows(l);
  if (ws.length === 0) return null;
  const worst = Math.max(...ws.map((w) => w.used_percent));
  if (onlyLow && level(worst) === 'ok') return null;
  return (
    <span className={cn('ml-auto text-meta tabular-nums', TEXT[level(worst)])} title={ws.map((w) => `${w.label}: ${left(w.used_percent)}% left`).join('\n')}>
      {ws.map((w) => (labelled ? `${w.label}: ${left(w.used_percent)}% left` : `${left(w.used_percent)}%`)).join(' · ')}
    </span>
  );
}
