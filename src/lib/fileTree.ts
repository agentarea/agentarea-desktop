/**
 * A flat file listing as a tree, and the tree as the rows on screen. Pure: no
 * imports but types, so the same code runs in tests.
 */
import type { Listing, WorkspaceFile } from './cloudPaths';

export interface TreeNode {
  /** Unique in the tree: the path, with a trailing "/" for a folder. */
  id: string;
  name: string;
  /** without a trailing "/" */
  path: string;
  dir: boolean;
  file?: WorkspaceFile;
  /** git ignores it */
  dim?: boolean;
  /** a folder's last line, instead of "Empty" */
  note?: string;
  children: TreeNode[];
}

export interface TreeRow {
  node: TreeNode;
  depth: number;
  expanded: boolean;
  /** 1-based place among its siblings, for screen readers */
  at: number;
  of: number;
  /** the last line of an open folder that is empty or has a note, not an item */
  empty?: boolean;
}

const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** A folder may be called "constructor". */
export const own = (of: Record<string, string> | undefined, key: string) => (of && Object.prototype.hasOwnProperty.call(of, key) ? of[key] : undefined);

/** `names`: what to call a folder instead of its path segment, by folder path. */
export function buildTree(listing: Listing, names: Record<string, string> = {}): TreeNode[] {
  const top: TreeNode[] = [];
  const folders = new Map<string, TreeNode>();
  const folder = (path: string): TreeNode[] => {
    if (!path) return top;
    const known = folders.get(path);
    if (known) return known.children;
    const slash = path.lastIndexOf('/');
    const node: TreeNode = { id: `${path}/`, name: own(names, path) ?? path.slice(slash + 1), path, dir: true, dim: listing.ignored?.has(path), note: own(listing.notes, path), children: [] };
    folders.set(path, node);
    folder(slash < 0 ? '' : path.slice(0, slash)).push(node);
    return node.children;
  };
  for (const file of listing.files) {
    // Some stores mark a folder with an object named "folder/".
    if (file.path.endsWith('/')) {
      folder(file.path.replace(/\/+$/, ''));
      continue;
    }
    const slash = file.path.lastIndexOf('/');
    folder(slash < 0 ? '' : file.path.slice(0, slash)).push({
      id: file.path,
      name: file.path.slice(slash + 1),
      path: file.path,
      dir: false,
      file,
      dim: listing.ignored?.has(file.path),
      children: [],
    });
  }
  for (const d of listing.directories) folder(d.replace(/\/+$/, ''));
  const sort = (nodes: TreeNode[]) => nodes.sort((a, b) => Number(b.dir) - Number(a.dir) || natural.compare(a.name, b.name));
  sort(top);
  for (const f of folders.values()) sort(f.children);
  return top;
}

/** Ids of the folders a path lies in, outermost first. */
export function parentsOf(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => `${parts.slice(0, i + 1).join('/')}/`);
}

/** The rows of the open folders, top to bottom. */
export function openRows(tree: TreeNode[], open: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const add = (nodes: TreeNode[], depth: number) =>
    nodes.forEach((node, i) => {
      const expanded = node.dir && open.has(node.id);
      rows.push({ node, depth, expanded, at: i + 1, of: nodes.length });
      if (!expanded) return;
      if (node.children.length) add(node.children, depth + 1);
      if (node.note || !node.children.length) rows.push({ node, depth: depth + 1, expanded: false, at: 0, of: 0, empty: true });
    });
  add(tree, 0);
  return rows;
}

// macOS writes "й" and "ё" as two characters, a keyboard as one.
const plain = (s: string) => s.normalize('NFC').toLowerCase();

/**
 * The rows that match, with the folders they are in. A folder shows only its
 * matches; one that matches itself and holds none stays closed until it is
 * opened, then shows everything. `flipped` are the folders the user toggled.
 */
export function searchRows(tree: TreeNode[], query: string, flipped: ReadonlySet<string>): TreeRow[] {
  const q = plain(query.trim());
  const hit = (n: TreeNode) => plain(n.name).includes(q) || (q.includes('/') && plain(n.path).includes(q));
  const keep = new Map<TreeNode, TreeNode[]>();
  const visit = (nodes: TreeNode[]): TreeNode[] =>
    nodes.filter((n) => {
      const below = visit(n.children);
      if (below.length) keep.set(n, below);
      return below.length > 0 || hit(n);
    });
  const found = visit(tree);
  const rows: TreeRow[] = [];
  const add = (nodes: TreeNode[], depth: number, all: boolean) =>
    nodes.forEach((node, i) => {
      const matches = all ? undefined : keep.get(node);
      const expanded = node.dir && flipped.has(node.id) !== !!matches;
      rows.push({ node, depth, expanded, at: i + 1, of: nodes.length });
      if (!expanded) return;
      if (node.children.length) add(matches ?? node.children, depth + 1, !matches);
      else rows.push({ node, depth: depth + 1, expanded: false, at: 0, of: 0, empty: true });
    });
  add(found, 0, false);
  return rows;
}
