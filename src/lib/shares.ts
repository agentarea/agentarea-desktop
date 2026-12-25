/** Sessions teammates shared with the user, in every workspace, and the ones the user shared. */
import { create } from 'zustand';
import { tokenSubject, useAppStore } from '../store';
import { accountId, accountKey, onAccountChange, sameAccount } from './account';
import { config } from './config';
import { announce, sharedNoticeId } from './notify';
import { freshAccessToken } from './session';
import { findShares, listMembers, NotAShare, parseShareLink, readShare, statusOf, withdraw, writtenBy, type Found, type Member, type Person, type Place, type Share } from './share';

export interface SharedItem {
  key: string;
  /** workspace id */
  of: string;
  found: Found;
  /** null: the file can't be read as a shared session; `error` says why */
  share: Share | null;
  error: string | null;
  /** whether AgentArea's record names the same sender, whose name is then the workspace's, not the file's; null when it can't be told */
  confirmed: boolean | null;
}

/** One the user sent, to withdraw later. */
export interface Sent extends Place {
  id: string;
  path: string;
  sessionId: string;
  title: string;
  to: Person | null;
  at: number;
}

interface Kept {
  opened: string[];
  hidden: string[];
  sent: Sent[];
}

const NOTHING: Kept = { opened: [], hidden: [], sent: [] };
const storageKey = () => `aa.shares:${accountKey()}`;
/** What the account in use has here. */
function load(): Kept {
  if (!accountId()) return NOTHING;
  try {
    // Kept per server before: the first account that opens it takes it over.
    const shared = `aa.shares:${config.apiBaseUrl}`;
    const old = localStorage.getItem(shared);
    if (old) {
      if (!localStorage.getItem(storageKey())) localStorage.setItem(storageKey(), old);
      localStorage.removeItem(shared);
    }
    return { ...NOTHING, ...JSON.parse(localStorage.getItem(storageKey()) ?? '{}') };
  } catch {
    return NOTHING;
  }
}

/** Read per workspace; more than anyone has waiting. */
const NEWEST = 30;
const keyOf = (f: Found) => `${f.slug}/${f.project ?? ''}/${f.path}`;

/** Who sent it: the name, if AgentArea vouches for it. */
export const senderName = (item: SharedItem) => (item.confirmed ? item.share!.from.name : null);

type Members = (slug: string) => Promise<Member[] | null>;
/** Asked once for each workspace; null when the user may not see them. */
function membersOnce(): Members {
  const asked = new Map<string, Promise<Member[] | null>>();
  return (slug) => {
    if (!asked.has(slug)) asked.set(slug, listMembers(slug).catch(() => null));
    return asked.get(slug)!;
  };
}

/** Read it, and see who it is from: the file may say anything. */
async function readChecked(found: Found, members: Members): Promise<{ share: Share; confirmed: boolean | null }> {
  const share = await readShare(found);
  const by = await writtenBy(found);
  if (by === null) return { share, confirmed: null };
  if (by !== share.from.id) return { share, confirmed: false };
  const member = (await members(found.slug))?.find((m) => m.id === by);
  return member ? { share: { ...share, from: { id: member.id, name: member.name } }, confirmed: true } : { share, confirmed: null };
}

export const me = async () => tokenSubject(await freshAccessToken());

interface Shares extends Kept {
  user: string | null;
  items: SharedItem[];
  /** workspaces read at least once: what comes later is news */
  loaded: string[];
  /** a share link that waits to be opened (agentarea://share, src-tauri/src/share_link.rs) */
  link: string | null;
  /** what the last link led to: needn't be addressed to the user */
  linked: SharedItem | null;
  /** the inbox opens this one next */
  show: string | null;
  refresh: () => Promise<void>;
  openLink: () => Promise<void>;
  open: (key: string) => void;
  hide: (key: string) => void;
  addSent: (s: Sent) => void;
  withdraw: (s: Sent) => Promise<void>;
}

export const useShares = create<Shares>((set, get) => {
  const save = (part: Partial<Kept>) => {
    set(part);
    if (!accountId()) return;
    const { opened, hidden, sent } = get();
    try {
      localStorage.setItem(storageKey(), JSON.stringify({ opened, hidden, sent }));
    } catch {
      /* best-effort */
    }
  };
  let busy = false;
  let again = false;

  const readOne = async (of: string, found: Found, user: string, members: Members): Promise<SharedItem | null> => {
    const item = { key: keyOf(found), of, found };
    const known = get().items.find((i) => i.key === item.key);
    if (known?.found.version === found.version) return known;
    try {
      const read = await readChecked(found, members);
      if (read.share.from.id === user && !read.share.to && read.confirmed !== false) return null;
      return { ...item, ...read, error: null };
    } catch (e) {
      // Not reached this time: asked again with the next look.
      if (!(e instanceof NotAShare)) throw e;
      return { ...item, share: null, error: e.message, confirmed: null };
    }
  };

  return {
    ...load(),
    user: null,
    items: [],
    loaded: [],
    link: null,
    linked: null,
    show: null,
    refresh: async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      const still = sameAccount();
      try {
        const user = await me();
        if (!still()) return;
        set({ user });
        if (!user) return;
        const workspaces = useAppStore.getState().workspaces;
        set((s) => ({ items: s.items.filter((i) => workspaces.some((w) => w.id === i.of)) }));
        const members = membersOnce();
        for (const w of workspaces) {
          let items: SharedItem[];
          try {
            const found = (await findShares(w.slug, user)).slice(0, NEWEST);
            const hidden = new Set(get().hidden);
            const read = await Promise.allSettled(found.filter((f) => !hidden.has(keyOf(f))).map((f) => readOne(w.id, f, user, members)));
            items = read.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
          } catch (e) {
            if (!still()) return;
            console.warn(`reading what was shared in ${w.name} failed:`, e);
            continue;
          }
          if (!still()) return;
          const before = new Set(get().items.map((i) => i.key));
          const fresh = items.filter((i) => i.share && !before.has(i.key) && !get().opened.includes(i.key));
          if (get().loaded.includes(w.id) && !document.hasFocus())
            for (const i of fresh)
              announce({
                id: sharedNoticeId(i.key),
                kind: 'shared',
                of: w.id,
                who: senderName(i) ?? 'Someone',
                about: i.share!.title,
                where: workspaces.length > 1 ? w.name : null,
                text: i.share!.note,
                opens: { kind: 'shared', key: i.key, of: w.id },
              });
          set((s) => ({ items: [...s.items.filter((i) => i.of !== w.id), ...items], loaded: [...new Set([...s.loaded, w.id])] }));
        }
      } catch (e) {
        console.warn('looking for shared sessions failed:', e);
      } finally {
        busy = false;
        if (again || !still()) {
          again = false;
          void get().refresh();
        }
      }
    },
    openLink: async () => {
      const { link } = get();
      if (!link) return;
      set({ link: null });
      const show = (item: SharedItem) => set({ linked: item, show: item.key });
      const nothing: Found = { slug: '', project: null, path: '', size: 0, version: '' };
      const failed = (error: string) => show({ key: 'link', of: '', found: nothing, share: null, error, confirmed: null });
      const to = parseShareLink(link);
      if (!to) return failed('The link isn’t complete, or isn’t to a shared session.');
      if (!useAppStore.getState().auth.user) return failed('Sign in to AgentArea, then open the link again.');
      if (to.host !== new URL(config.apiBaseUrl).host) return failed(`It was shared on another server, ${to.host}. Sign in there to open it.`);
      const workspace = useAppStore.getState().workspaces.find((w) => w.slug === to.place.slug);
      if (!workspace) return failed('It was shared in a workspace you aren’t in.');
      const found: Found = { ...to.place, path: to.path, size: 0, version: 'link' };
      const item = { key: keyOf(found), of: workspace.id, found };
      const still = sameAccount();
      try {
        const read = await readChecked(found, membersOnce());
        if (still()) show({ ...item, ...read, error: null });
      } catch (e) {
        if (!still()) return;
        if (e instanceof NotAShare) failed(e.message);
        else if ([403, 404].includes(statusOf(e) ?? 0)) failed('It was withdrawn, or you can’t open the files it is in.');
        else failed(e instanceof Error ? e.message : String(e));
      }
    },
    open: (key) => {
      if (!get().opened.includes(key)) save({ opened: [...get().opened, key].slice(-500) });
    },
    hide: (key) => {
      save({ hidden: [...get().hidden, key].slice(-500) });
      set((s) => ({ items: s.items.filter((i) => i.key !== key), linked: s.linked?.key === key ? null : s.linked }));
    },
    addSent: (sent) => save({ sent: [sent, ...get().sent] }),
    withdraw: async (sent) => {
      const still = sameAccount();
      await withdraw(sent, sent.path);
      if (still()) save({ sent: get().sent.filter((s) => s.id !== sent.id) });
    },
  };
});

// The next account sees nothing of the last one's; a link that waits is opened as whoever signs in.
onAccountChange(() => useShares.setState({ ...load(), user: null, items: [], loaded: [], linked: null, show: null }));

const EVERY_MS = 120_000;
const AGAIN_MS = 20_000;

/** Look for new ones while signed in: now, every two minutes, and when the window comes back. Returns what stops it. */
export function watchShares(): () => void {
  let last = 0;
  const look = () => {
    if (Date.now() - last < AGAIN_MS) return;
    last = Date.now();
    void useShares.getState().refresh();
  };
  look();
  const t = setInterval(look, EVERY_MS);
  window.addEventListener('focus', look);
  return () => {
    clearInterval(t);
    window.removeEventListener('focus', look);
  };
}

/** Keep the share links the system hands to the app, the one that started it included. Returns what stops it. */
export function watchShareLinks(): () => void {
  const take = async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    const link = await invoke<string | null>('share_link_take');
    if (link) useShares.setState({ link });
  };
  const listening = import('@tauri-apps/api/event').then((e) => e.listen('share-link', () => void take()));
  listening.then(take).catch((e) => console.warn('share links aren’t heard:', e));
  return () => void listening.then((stop) => stop()).catch(() => {});
}
