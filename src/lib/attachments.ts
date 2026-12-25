/**
 * Attached files in a prompt. Their names may be someone else's, and the CLIs
 * act on some of what they find there before the model sees it (lib/quoted.ts):
 * a cloud file called `notes @/some/path` would make Claude Code read that path.
 * Quoting the name would break the reference, so such a name isn't sent at all.
 */
import type { Runner, Session } from '../data';
import { quoted } from './quoted';

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const CONTROL = /[\p{Cc}\u2028\u2029]/gu;
/** An @ inside a word (`icon@2x.png`) or a folder's name (`/@types`) names no file. */
const MENTION = /(^|[^\p{L}\p{N}_./+-])@/u;
const SKILL = /\$(?=[\w-])/;

type Thread = Pick<Session, 'runner' | 'cwd' | 'attachmentsFromOthers'>;

/**
 * What the agent's CLI would do with this path; null when it is just a path.
 * `own`: the user's own file. There `$id.tsx` is an ordinary name, and at worst
 * loads a skill they installed themselves.
 */
function trouble(path: string, runner: Runner, own: boolean): string | null {
  if (path.search(CONTROL) >= 0) return 'It has a line break or another invisible character in it.';
  if (runner === 'claude' && MENTION.test(path)) return 'Claude Code would take what follows the @ for another file to read.';
  if (runner === 'codex' && !own && SKILL.test(path)) return 'Codex would take what follows the $ for a skill to load.';
  return null;
}

const isOwn = (path: string, thread: Thread) => !path.startsWith('agentarea://') && !thread.attachmentsFromOthers?.includes(path);

/** The path as the prompt may name it; null when there is no safe way to. */
function reference(path: string, thread: Thread): string | null {
  const { runner, cwd } = thread;
  const own = isOwn(path, thread);
  if (!trouble(path, runner, own)) return path;
  // The trouble may be in the folder the agent works in, which needn't be named.
  const root = cwd && `${cwd.replace(/\/+$/, '')}/`;
  const inside = root && path.startsWith(root) ? `./${path.slice(root.length)}` : null;
  return inside && !trouble(inside, runner, own) ? inside : null;
}

/** Why these can't go into the thread's prompt, for the user; null when they can. */
export function unsafeFile(paths: string[], thread: Thread): string | null {
  const path = paths.find((p) => reference(p, thread) === null);
  if (path === undefined) return null;
  const own = isOwn(path, thread);
  const why = trouble(path, thread.runner, own);
  const inName = trouble(nameOf(path), thread.runner, own);
  return `“${nameOf(path).replace(CONTROL, ' ')}” can’t be attached because of ${inName ? 'its name' : 'the folder it is in'}. ${why} Rename ${inName ? 'the file' : 'the folder'}, then attach it again.`;
}

/** The files as the prompt lists them; `unsafeFile` was asked before. `names`: what copies were called. */
export function fileList(paths: string[], thread: Thread, names: Record<string, string> = {}): string {
  const line = (p: string) => `- ${reference(p, thread) ?? ''}${names[p] ? ` (a copy of a file called ${quoted(JSON.stringify(names[p]))})` : ''}`;
  return `Attached files:\n${paths.map(line).join('\n')}`;
}

/** The names of files that were copied under another one, because of what was in it. */
export function renamed(from: string[], copies: string[]): Record<string, string> {
  const odd = (name: string) => trouble(name, 'claude', false) || trouble(name, 'codex', false);
  return Object.fromEntries(copies.flatMap((c, i) => (from[i] && odd(nameOf(from[i])) && !odd(nameOf(c)) ? [[c, nameOf(from[i])]] : [])));
}
