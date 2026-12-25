/**
 * Faces and colours of generated avatars, copied from the web app (lib/avatar-hue.ts,
 * lib/agent-sprite.ts and nameInitials there), so that one agent or workspace
 * looks the same in both. A change here has to be made there too.
 */
import type { CSSProperties } from 'react';

export const AVATAR_HUES = {
  azure: 252,
  indigo: 278,
  violet: 312,
  rose: 350,
  coral: 28,
  amber: 62,
  emerald: 152,
  teal: 196,
} as const;

export type AvatarHue = keyof typeof AVATAR_HUES;

export const AVATAR_HUE_NAMES = Object.keys(AVATAR_HUES) as AvatarHue[];

export function isAvatarHue(value: unknown): value is AvatarHue {
  return typeof value === 'string' && value in AVATAR_HUES;
}

/**
 * FNV-1a with a murmur3 finaliser. The avalanche step matters: the ramp is
 * eight long, so a plain djb2 would pick a swatch from three low bits alone and
 * hand sequential ids (`agent-1`, `agent-2`) the same colour.
 */
export function stableHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return h >>> 0;
}

/** Stable hue for anything with an id but no chosen colour. */
export function deterministicHue(seed: string): AvatarHue {
  return AVATAR_HUE_NAMES[stableHash(seed) % AVATAR_HUE_NAMES.length];
}

/** Hands the hue to CSS, which is the only part of the ramp that varies. */
export function avatarHueStyle(hue: AvatarHue): CSSProperties {
  return { '--avatar-hue': String(AVATAR_HUES[hue]) } as CSSProperties;
}

/* ── An agent's face: an 8×8 pixel robot head drawn from its id ──── */

export const SPRITE_CELLS = 8;

/** Rows of the left half, '#' filled: antennas take rows 0–1, the head 2–7. */
const ANTENNAS: readonly string[][] = [
  ['....', '....'],
  ['...#', '...#'],
  ['..##', '...#'],
  ['.#..', '.#..'],
  ['#...', '.#..'],
];

const HEADS: readonly string[][] = [
  ['####', '####', '####', '####', '####', '####'],
  ['.###', '####', '####', '####', '####', '.###'],
  ['.###', '.###', '####', '####', '.###', '.###'],
  ['####', '####', '####', '####', '.###', '..##'],
];

/** Cells cut out of the left half, as [row, column]. Eyes sit on row 4. */
const EYES: readonly [number, number][][] = [
  [[4, 1]],
  [[4, 2]],
  [
    [3, 1],
    [4, 1],
  ],
  [
    [4, 1],
    [4, 2],
    [4, 3],
  ],
  [
    [3, 1],
    [3, 2],
    [4, 1],
    [4, 2],
  ],
];

const MOUTHS: readonly [number, number][][] = [
  [],
  [
    [6, 2],
    [6, 3],
  ],
  [[6, 3]],
  [
    [6, 1],
    [6, 3],
  ],
];

/** mulberry32: a small seeded generator, so one id always picks the same parts. */
function seeded(seed: string): () => number {
  let a = stableHash(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(next: () => number, parts: readonly T[]): T {
  return parts[Math.floor(next() * parts.length)];
}

/** The face of `seed` (an agent's id), row by row, true where a pixel is lit. */
export function agentSprite(seed: string): boolean[][] {
  const next = seeded(`sprite:${seed}`);
  const half = [...pick(next, ANTENNAS), ...pick(next, HEADS)].map((row) =>
    row.split('').map((c) => c === '#')
  );
  for (const [row, col] of [...pick(next, EYES), ...pick(next, MOUTHS)]) {
    half[row][col] = false;
  }
  return half.map((row) => [...row, ...[...row].reverse()]);
}

/**
 * Screen pixels per sprite cell on a tile of `size`: a whole number, so every
 * edge stays sharp, with the sprite filling about 72% of the tile.
 */
export function spriteCell(size: number): number {
  return Math.max(1, Math.round((size * 0.72) / SPRITE_CELLS));
}

/** First letters of the first and last words of a name, e.g. "Julia Astapenko" → "JA". */
export function nameInitials(name?: string): string {
  const words = (name ?? '')
    .trim()
    .split(/\s+/)
    .filter((word) => /^\p{L}/u.test(word));
  if (words.length === 0) return '';
  if (words.length === 1) return words[0].charAt(0).toUpperCase();
  return (words[0].charAt(0) + words[words.length - 1].charAt(0)).toUpperCase();
}

/** The hue of its id, as on the web; the next free one when another workspace without a logo has both that and the same letters. */
export function workspaceHue(of: { id: string; name: string }, all: { id: string; name: string; logoUrl: string | null }[]): AvatarHue {
  const letters = nameInitials(of.name);
  const alike = all.filter((w) => !w.logoUrl && nameInitials(w.name) === letters).sort((a, b) => (a.id < b.id ? -1 : 1));
  const taken = new Set<AvatarHue>();
  for (const w of alike) {
    let at = AVATAR_HUE_NAMES.indexOf(deterministicHue(w.id));
    if (taken.size < AVATAR_HUE_NAMES.length) while (taken.has(AVATAR_HUE_NAMES[at])) at = (at + 1) % AVATAR_HUE_NAMES.length;
    if (w.id === of.id) return AVATAR_HUE_NAMES[at];
    taken.add(AVATAR_HUE_NAMES[at]);
  }
  return deterministicHue(of.id);
}
