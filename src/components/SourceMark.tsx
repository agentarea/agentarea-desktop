/** Where an event comes from: the marks of the web app (agentarea-platform static/icons/channels), kept here so that they need no request. */
import type { ReactNode } from 'react';
import { Mail, Rss, TriangleAlert } from 'lucide-react';
import { CloudMark } from '@/assets/icons';
import { EntityIcon } from '@/components/EntityIcon';
import { config } from '@/lib/config';
import { cn } from '@/lib/utils';

/** Keys come from outside: `constructor` is none of ours. */
const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

const PATHS: Record<string, string> = {
  telegram: 'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.009-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z',
  github: 'M12 0c6.63 0 12 5.276 12 11.79-.001 5.067-3.29 9.567-8.175 11.187-.6.118-.825-.25-.825-.56 0-.398.015-1.665.015-3.242 0-1.105-.375-1.813-.81-2.181 2.67-.295 5.475-1.297 5.475-5.822 0-1.297-.465-2.344-1.23-3.169.12-.295.54-1.503-.12-3.125 0 0-1.005-.324-3.3 1.209a11.32 11.32 0 00-3-.398c-1.02 0-2.04.133-3 .398-2.295-1.518-3.3-1.209-3.3-1.209-.66 1.622-.24 2.83-.12 3.125-.765.825-1.23 1.887-1.23 3.169 0 4.51 2.79 5.527 5.46 5.822-.345.294-.66.81-.765 1.577-.69.31-2.415.81-3.495-.973-.225-.354-.9-1.223-1.845-1.209-1.005.015-.405.56.015.781.51.28 1.095 1.327 1.23 1.666.24.663 1.02 1.93 4.035 1.385 0 .988.015 1.916.015 2.196 0 .31-.225.664-.825.56C3.303 21.374-.003 16.867 0 11.791 0 5.276 5.37 0 12 0z',
  slack: 'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z',
  discord: 'M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.078.037 13.78 13.78 0 0 0-.608 1.25 18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037 19.74 19.74 0 0 0-4.885 1.515.07.07 0 0 0-.032.028C.533 9.046-.32 13.58.099 18.058a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.077.077 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .078-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.099.246.197.373.291a.077.077 0 0 1-.007.128 12.3 12.3 0 0 1-1.873.891.077.077 0 0 0-.041.107c.36.698.772 1.363 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.003-3.03.077.077 0 0 0 .031-.055c.5-5.177-.838-9.674-3.549-13.66a.06.06 0 0 0-.031-.029zM8.02 15.331c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z',
  gmail: 'M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z',
};

const Webhook = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} className="size-full">
    <circle cx="5" cy="18" r="2.6" />
    <circle cx="19" cy="18" r="2.6" />
    <circle cx="12" cy="5" r="2.6" />
    <path d="M10.7 7.3 6.4 15.6M13.3 7.3l4.3 8.3M7.6 18h8.8" />
  </svg>
);

const HackerNews = () => (
  <svg viewBox="0 0 24 24" className="size-full">
    <rect width="24" height="24" rx="4" fill="#ff6600" />
    <path d="m7 5.5 5 8.2 5-8.2M12 13.7v5.3" fill="none" stroke="#fff" strokeWidth={2.1} />
  </svg>
);

/** Logos the platform serves itself (static/icons/mcp), by source type and by site. */
const SERVED: Record<string, string> = {
  sentry: 'sentry.png', stripe: 'stripe.ico', linear: 'linear.jpg', intercom: 'intercom.png', vercel: 'vercel.png', clerk: 'clerk.png', clickup: 'clickup.png', shopify: 'shopify-storefront.png', jira: 'atlassian.ico', bitbucket: 'atlassian.ico',
  'sentry.io': 'sentry.png', 'stripe.com': 'stripe.ico', 'linear.app': 'linear.jpg', 'vercel.com': 'vercel.png', 'cloudflare.com': 'cloudflare.ico', 'supabase.com': 'supabase.png', 'stackoverflow.com': 'stack-overflow.png', 'figma.com': 'figma.png', 'notion.so': 'notion.png', 'posthog.com': 'posthog.png', 'prisma.io': 'prisma.png', 'neon.tech': 'neon.png', 'elastic.co': 'elastic.png',
};
const served = (key: string) => (own(SERVED, key) ? `${config.apiBaseUrl.replace(/\/$/, '')}/static/icons/mcp/${SERVED[key]}` : null);

const SITES: Record<string, string> = { 'github.com': 'github', 'github.blog': 'github', 't.me': 'telegram', 'slack.com': 'slack', 'discord.com': 'discord' };
const HN = ['news.ycombinator.com', 'hnrss.org'];

const TYPE_NAMES: Record<string, string> = { rss: 'Feed', imap: 'Mail', email: 'Mail', gmail: 'Gmail', generic_webhook: 'Webhook', platform: 'AgentArea', github: 'GitHub', mcp_tool: 'MCP tool', mcp_events: 'MCP events' };
export const typeName = (type: string | null) => (type ? (TYPE_NAMES[type] ?? type[0].toUpperCase() + type.slice(1).replace(/_/g, ' ')) : 'Webhook');

export interface Source {
  type: string | null;
  /** of a feed: whose it is */
  site?: string | null;
  /** an alert, whatever it came through */
  alert?: boolean;
}

/** Logos we have or the platform serves; no site an event names is asked for one. A site without gets a tile with its initial. */
export function SourceMark({ type, site, alert, className }: Source & { className?: string }) {
  const host = type === 'rss' || type === 'mcp_tool' ? site?.replace(/^www\./, '') : null;
  const name = host ?? (alert ? 'Alert' : typeName(type));
  const glyph = (child: ReactNode) => (
    <span role="img" aria-label={name} title={name} className={cn('flex size-4 shrink-0 items-center justify-center text-foreground/75 [&>svg]:size-full', className)}>
      {child}
    </span>
  );
  const brand = (key: string) => glyph(<svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd"><path d={PATHS[key]} /></svg>);
  if (host && HN.includes(host)) return glyph(<HackerNews />);
  if (host && own(SITES, host)) return brand(SITES[host]);
  const logo = served(host ?? type ?? '');
  if (host || logo) {
    return (
      <span role="img" aria-label={name} title={name} className="flex shrink-0">
        <EntityIcon name={name} seed={host ?? type ?? ''} icons={logo ? [logo] : undefined} fallback={name[0].toUpperCase()} className={cn('size-4', className)} />
      </span>
    );
  }
  if (type === 'platform') return glyph(<CloudMark />);
  if (type && own(PATHS, type)) return brand(type);
  if (type === 'rss') return glyph(<Rss />);
  if (type === 'imap' || type === 'email' || type === 'postmark') return glyph(<Mail />);
  if (type === 'mcp_tool' || type === 'mcp_events') {
    return (
      <span role="img" aria-label={name} title={name} className="flex shrink-0">
        <EntityIcon name={name} fallback="mcp" className={cn('size-4', className)} />
      </span>
    );
  }
  if (alert) return glyph(<TriangleAlert />);
  return glyph(<Webhook />);
}
