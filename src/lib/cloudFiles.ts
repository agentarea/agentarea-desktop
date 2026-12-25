/**
 * The workspace library (AgentArea "cloud" files) for plugins that declared the
 * "cloud" permission. Requests go through apiRequest — bearer and workspace are
 * added there — so a plugin never sees a token. A plugin's paths are relative
 * to its cloud root (`wiki/` by default) and can't leave it.
 */
import { apiRequest, getWorkspaceRef } from './api';
import { accountKey } from './account';
import { getAccessToken } from './session';
import { cleanRel, encodePath, isText, listLevel, type CloudEntry, type Listing } from './cloudPaths';

export const SIGN_IN = 'Not signed in to AgentArea';
const MAX_READ = 1 << 20;
/** One `/v1/files` listing serves a plugin's clicks for this long. */
const LISTING_TTL = 15_000;

let cache: { key: string; at: number; listing: Promise<Listing> } | null = null;

/** The next look at the files asks the server again. */
export function forgetListing() {
  cache = null;
}

function requireSignIn() {
  if (!getAccessToken()) throw new Error(SIGN_IN);
}

/** The open workspace, for the `place` of the calls below; else `/v1/workspaces/{slug}`. */
const HERE = '/v1';

/** Every file and folder of the workspace: the server has no listing by folder. */
export async function cloudListing(place = HERE): Promise<Listing> {
  requireSignIn();
  const key = `${accountKey()}|${place === HERE ? (getWorkspaceRef() ?? '') : place}`;
  if (!cache || cache.key !== key || Date.now() - cache.at > LISTING_TTL) {
    const next = apiRequest(`${place}/files`).then(async (res) => {
      if (res.status === 401) throw new Error(SIGN_IN);
      if (!res.ok) throw new Error(`AgentArea file list failed (${res.status})`);
      const raw = await res.json();
      return { files: Array.isArray(raw?.files) ? raw.files : [], directories: Array.isArray(raw?.directories) ? raw.directories : [], truncated: raw?.truncated === true };
    });
    cache = { key, at: Date.now(), listing: next };
    // A failed list isn't cached.
    next.catch(() => {
      if (cache?.listing === next) cache = null;
    });
  }
  return cache.listing;
}

/** One folder level under `root`; entry paths are relative to `root`. */
export async function cloudList(root: string, prefix: string): Promise<CloudEntry[]> {
  const rel = cleanRel(prefix, true);
  const folder = (root + rel).replace(/\/+$/, '');
  return listLevel(await cloudListing(), folder).map((e) => ({ ...e, path: e.path.slice(root.length) }));
}

/** Projects keep their files under `projects/<id>`: their names by that path. */
export async function projectNames(place = HERE): Promise<Record<string, string>> {
  const res = await apiRequest(`${place}/projects/?limit=100`);
  if (!res.ok) throw new Error(`AgentArea projects failed (${res.status})`);
  const raw = await res.json();
  const list: { id: string; name: string }[] = Array.isArray(raw) ? raw : (raw?.items ?? []);
  return Object.fromEntries(list.map((p) => [`projects/${p.id}`, p.name]));
}

/** A text file under `root`, at most `max` bytes (1 MiB). */
export async function cloudRead(root: string, path: string, max = MAX_READ, place = HERE): Promise<string> {
  requireSignIn();
  const full = root + cleanRel(path, false);
  return textOf(await apiRequest(`${place}/files/download/${encodePath(full)}`), full, max);
}

async function textOf(res: Response, full: string, max: number): Promise<string> {
  if (res.status === 404) throw new Error(`Not found: ${full}`);
  if (res.status === 401) throw new Error(SIGN_IN);
  if (!res.ok) throw new Error(`Reading ${full} failed (${res.status})`);
  const type = res.headers.get('content-type');
  if (!isText(type, full)) throw new Error(`${full} is not a text file (${type ?? 'unknown type'})`);
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Error(`${full} is larger than ${max >> 20} MiB`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > max) throw new Error(`${full} is larger than ${max >> 20} MiB`);
  if (bytes.includes(0)) throw new Error(`${full} looks binary`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${full} is not UTF-8 text`);
  }
}

/* ── The files of one task ───────────────────────────────────────── */

/** What the agent works on now, or once its computer is gone, what it delivered. */
export async function taskListing(task: string): Promise<Listing & { delivered: boolean }> {
  requireSignIn();
  const live = await apiRequest(`${task}/sandbox/files`);
  // Not started, or gone since: a stage of its life.
  const delivered = live.status === 404 || live.status === 410;
  const res = delivered ? await apiRequest(`${task}/artifacts`) : live;
  if (!res.ok) throw new Error(`Reading the task’s files failed (${res.status})`);
  const raw = await res.json();
  const items: any[] = Array.isArray(raw) ? raw : (raw?.items ?? []);
  return { delivered, directories: [], files: items.filter((f) => typeof f?.path === 'string').map((f) => ({ path: f.path.replace(/^\/+/, ''), size: Number(f.size ?? 0), last_modified: f.created_at ?? null })) };
}

export async function taskRead(task: string, path: string, delivered: boolean, max = MAX_READ): Promise<string> {
  requireSignIn();
  const full = cleanRel(path, false);
  return textOf(await apiRequest(`${task}/${delivered ? 'artifacts' : 'sandbox'}/files/${encodePath(full)}`), full, max);
}

/** `agentarea://files/<full path>`: how a cloud file is referenced in a prompt. */
export function cloudRef(root: string, path: string): string {
  return `agentarea://files/${root}${cleanRel(path, false)}`;
}
