import { useState } from 'react';
import type { Workspace } from '@/lib/api';
import { avatarHueStyle, nameInitials, workspaceHue } from '@/lib/avatar';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

/** The workspace's logo or its initials on its hue, as in the web app; `className` gives the size and the text size. */
export function WorkspaceAvatar({ workspace: w, className }: { workspace: Workspace; className: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  const hue = useAppStore((s) => workspaceHue(w, s.workspaces));
  const logo = w.logoUrl && w.logoUrl !== broken ? w.logoUrl : null;
  return (
    <span
      aria-hidden
      className={cn('avatar-tile overflow-hidden rounded-md leading-none font-semibold tracking-[-0.02em]', !logo && 'avatar-pigment', className)}
      style={logo ? undefined : avatarHueStyle(hue)}
    >
      {logo ? <img src={logo} alt="" className="size-full object-cover" onError={() => setBroken(logo)} /> : nameInitials(w.name)}
    </span>
  );
}
