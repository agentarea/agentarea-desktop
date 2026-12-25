import type { SVGProps } from 'react';
import type { Runner } from '@/data';

export const RUNNER_LABEL = { claude: 'Claude', codex: 'Codex', cloud: 'Cloud' } as const;

/** An agent's name to read: "telegram-bot-harness" → "Telegram bot harness". A name written for people stays as it is. */
export function agentLabel(name: string | null | undefined): string {
  if (!name) return 'Agent';
  if (!/^[a-z0-9]+([-_][a-z0-9]+)*$/.test(name)) return name;
  const words = name.replace(/[-_]+/g, ' ');
  return words[0].toUpperCase() + words.slice(1);
}

/**
 * Simplified Claude "spark" mark: an eight-point sunburst radiating from a
 * shared center, in the brand's terracotta. Redrawn from memory in the
 * spirit of Simple Icons' `claude` glyph (CC0), not copied path data.
 */
export function ClaudeIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  const spokes = [0, 45, 90, 135, 180, 225, 270, 315];
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden {...props}>
      <g fill="#D97757">
        {spokes.map((deg) => (
          <path key={deg} d="M12 12 C10.6 9.2 10.1 5.7 12 2 C13.9 5.7 13.4 9.2 12 12 Z" transform={`rotate(${deg} 12 12)`} />
        ))}
      </g>
    </svg>
  );
}

/** The OpenAI mark (Simple Icons `openai`, CC0) for Codex. Uses currentColor. */
export function CodexIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden {...props}>
      <path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
    </svg>
  );
}

/** AgentArea's mark (logo-icon.svg without its tile, which blurs when small): what runs in the cloud. */
export function CloudMark({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="17 17 92 92" className={className} aria-hidden {...props}>
      <path fill="currentColor" d="M55.6 26.7C56.4 26.7 57.3 26.7 58 26.7C62.3 26.7 66.6 26.6 70.9 26.7C71 27.2 71.5 28.2 71.8 28.7C72.2 29.6 72.7 30.6 73.1 31.5L80.8 47.9C81.2 48.7 81.6 49.5 82.1 50.4C87.6 62.6 93.2 74.8 98.9 86.9L102.9 95.2C103.5 96.7 104.4 98.8 105.2 100C103.4 100.1 101.6 100 99.7 100L86.6 100C86.2 99.4 85.8 98.4 85.5 97.8C84.7 96 83.9 94.2 83.1 92.4C82.9 91.9 82.4 90.7 82.1 90.3C81.5 90.2 80.5 90.2 79.9 90.2L76.2 90.2L63.5 90.3L60.4 90.3C60 90.3 59 90.3 58.6 90.2C58.5 89.9 59.1 88.5 59.3 88.2C60.3 86.1 61.2 83.8 62.3 81.7C62.9 80.4 63.6 78.4 64.4 77.2C65.4 77.2 67.4 77.2 68.4 77.2C71 77.2 73.5 77.2 76 77.2C75.7 76.1 74.6 74.2 74.1 73.1C73.2 71.1 72.3 69 71.3 67C70.9 66 70.4 64.9 69.9 64L67.4 58.7C66 55.7 64.7 52.6 63.2 49.7C63 50.5 62.2 51.8 61.8 52.6L58.2 60.5L46.3 86.3C44.8 89.4 43.2 92.6 41.8 95.7C41.2 97.1 40.5 98.6 39.9 100C38.3 100.1 36.5 100 34.8 100C32.4 100 30.1 100 27.7 100L23.3 100C23.1 100 21.7 100.1 21.5 100L21.5 99.9C21.6 99.4 23.5 95.4 23.9 94.6L32.8 75.7L38 64.6L50.6 37.4L54 30.2C54.2 29.7 55.4 26.9 55.6 26.7Z" />
    </svg>
  );
}

/** Runner mark for chips, pickers and thread rows: brand logo for local CLIs, AgentArea's mark for the cloud. */
export function RunnerBadge({ runner, className }: { runner: Runner; className?: string }) {
  if (runner === 'claude') return <ClaudeIcon className={className} />;
  if (runner === 'codex') return <CodexIcon className={className} />;
  return <CloudMark className={className} />;
}
