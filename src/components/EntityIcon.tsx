import { useState } from 'react';
import { avatarHueStyle, deterministicHue } from '@/lib/avatar';
import { cn } from '@/lib/utils';

/** The initials of up to two words, skipping short prefixes such as "aa-" (nameInitials in the web app's entity-identity.ts). */
function initials(name: string): string {
  const words = name.split(/[\s\-_.]+/).filter(Boolean);
  const meaningful = words.filter((w) => w.length > 2);
  return (meaningful.length ? meaningful : words)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

const McpMark = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" className="size-[75%] text-foreground">
    <path d="M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z" />
    <path d="M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z" />
  </svg>
);

/**
 * An entity's logo: tries each URL in `icons` in order (registry icon, then the
 * host's favicon), and when none loads falls back, as the web app does, to the
 * MCP mark for an MCP connection or to initials on a neutral tile.
 */
export function EntityIcon({
  name,
  icons,
  seed,
  fallback,
  className,
}: {
  name: string;
  icons?: string[];
  /** keeps the fallback colour stable per entity */
  seed?: string;
  /** 'mcp' for the MCP mark, else the initials to show */
  fallback?: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(0);
  const src = icons?.[failed];
  return (
    <span
      className={cn(
        'flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm text-[8.5px] font-semibold',
        src ? 'bg-white ring-1 ring-black/10 ring-inset' : fallback !== 'mcp' && 'avatar-graphite',
        className,
      )}
      style={src ? undefined : avatarHueStyle(deterministicHue(seed ?? name))}
    >
      {src ? (
        <img src={src} alt="" className="size-[75%] object-contain" onError={() => setFailed((n) => n + 1)} />
      ) : fallback === 'mcp' ? (
        <McpMark />
      ) : (
        fallback || initials(name)
      )}
    </span>
  );
}
