import { ClaudeIcon, CodexIcon } from '@/assets/icons';
import { AsciiMark } from '@/components/AsciiMark';
import { EntityIcon } from '@/components/EntityIcon';
import { POPULAR } from '@/lib/publicCatalog';

interface Logo {
  name: string;
  icons?: string[];
}

const EXAMPLES: Logo[] = ['GitHub', 'Slack', 'Notion'].flatMap((n) => {
  const c = POPULAR.find((x) => x.name === n);
  return c ? [{ name: c.name, icons: [c.icon] }] : [];
});

/** Apps running into the agent through AgentArea: the user's own once there are some, else well-known ones. */
export function CatalogHero({ own }: { own: Logo[] }) {
  const logos = (own.length ? own : EXAMPLES).slice(0, 3);
  return (
    <div className="relative h-28 shrink-0 overflow-hidden rounded-lg bg-[#05071a] bg-[radial-gradient(90%_120%_at_85%_110%,#16205c_0%,transparent_65%)]">
      <AsciiMark sources={logos.length} className="absolute inset-0 size-full font-mono" />
      <div aria-hidden className="absolute inset-y-0 left-6 flex flex-col">
        {logos.map((c, i) => (
          <span key={`${i}${c.name}`} className="flex flex-1 items-center">
            <EntityIcon name={c.name} icons={c.icons} className="size-6 rounded-md text-meta" />
          </span>
        ))}
      </div>
      <div aria-hidden className="absolute inset-y-0 right-6 flex items-center">
        <span className="flex items-center gap-2 rounded-md bg-white px-3 py-2 text-control text-neutral-900">
          <ClaudeIcon className="size-4" />
          <CodexIcon className="size-4" />
          Your agent
        </span>
      </div>
    </div>
  );
}
