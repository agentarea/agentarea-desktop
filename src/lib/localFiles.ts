/**
 * The files in a local thread's folder, read by Rust (src-tauri/src/thread_files.rs)
 * one folder at a time. Rust knows the folder from the saved thread; from here it
 * only hears which thread, and a path inside.
 */
import { accountNames } from './account';
import type { Listing } from './cloudPaths';
import { flushThreads } from './threads';

type Content = { kind: 'text'; text: string } | { kind: 'image'; mime: string; data: string } | { kind: 'binary' } | { kind: 'large'; size: number };
interface Folder {
  entries: { name: string; dir: boolean; away: boolean; ignored: boolean; size: number; modified: number }[];
  cut: boolean;
}

async function call<T>(cmd: string, sessionId: string, path: string, more: object = {}): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, { sessionId, accounts: accountNames(), path, ...more });
}

const CUT = 'More files than can be listed here';
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The top folder and, inside it, those of `open` that are still there. */
export async function localListing(sessionId: string, open: ReadonlySet<string>): Promise<Listing> {
  // Rust knows the thread once it is saved.
  await flushThreads();
  const out: Listing = { files: [], directories: [], ignored: new Set(), notes: {} };
  const add = async (path: string, entries: Folder): Promise<void> => {
    const at = path ? `${path}/` : '';
    if (entries.cut) out.notes![path] = CUT;
    const inside: string[] = [];
    for (const x of entries.entries) {
      const full = at + x.name;
      if (x.ignored || out.ignored!.has(path)) out.ignored!.add(full);
      if (!x.dir) {
        out.files.push({ path: full, size: x.size, last_modified: x.modified ? `${x.modified}/${x.size}` : null });
        continue;
      }
      out.directories.push(`${full}/`);
      if (open.has(`${full}/`)) inside.push(full);
      else out.notes![full] = 'Loading…';
    }
    await Promise.all(
      inside.map(async (full) => {
        const folder = await call<Folder>('thread_files_list', sessionId, full).catch((e) => void (out.notes![full] = reason(e)));
        if (folder) await add(full, folder);
      }),
    );
  };
  await add('', await call<Folder>('thread_files_list', sessionId, ''));
  return out;
}

/** The text, or an image to show; throws what it is instead. */
export async function localRead(sessionId: string, path: string): Promise<string | { image: string }> {
  const c = await call<Content>('thread_files_read', sessionId, path);
  if (c.kind === 'text') return c.text;
  if (c.kind === 'image') return { image: `data:${c.mime};base64,${c.data}` };
  if (c.kind === 'binary') throw new Error('it is a binary file, neither text nor an image.');
  throw new Error(`it is too large to show here (${(c.size / 2 ** 20).toFixed(1)} MB).`);
}

/** In the user's app for its kind; what could run is only shown in Finder, as with `reveal`. */
export const localOpen = (sessionId: string, path: string, reveal: boolean) => call<void>('thread_files_open', sessionId, path, { reveal });
