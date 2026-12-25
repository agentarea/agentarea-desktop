/**
 * Files as a tree: folders open in place, the open file is marked. One tab
 * stop, moved through with the arrow keys. Only the rows in view are drawn, so
 * a folder with thousands of files stays quick.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, File, FileCode, FileImage, FileSpreadsheet, FileText, Folder, FolderOpen, type LucideIcon } from 'lucide-react';
import { isText } from '@/lib/cloudPaths';
import type { TreeNode, TreeRow } from '@/lib/fileTree';
import { cn } from '@/lib/utils';

const ROW = 28;
const INDENT = 16;
/** rows drawn above and below the ones in view */
const SPARE = 10;

const ICONS: [RegExp, LucideIcon][] = [
  [/\.(png|jpe?g|gif|webp|svg|avif|heic|ico)$/i, FileImage],
  [/\.(csv|tsv|xlsx?|ods)$/i, FileSpreadsheet],
  [/\.(html?|css|jsx?|mjs|tsx?|py|rs|go|rb|java|sh|sql|json|jsonl|ya?ml|toml|xml)$/i, FileCode],
];
export const fileIcon = (path: string): LucideIcon => ICONS.find(([re]) => re.test(path))?.[1] ?? (isText(null, path) ? FileText : File);

export function FileTree({
  rows,
  label,
  selected,
  onOpen,
  onToggle,
}: {
  rows: TreeRow[];
  label: string;
  /** the open file's path */
  selected: string | null;
  onOpen: (path: string) => void;
  onToggle: (node: TreeNode) => void;
}) {
  const uid = useId();
  const box = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(selected);
  const [view, setView] = useState({ top: 0, height: 800 });
  const typed = useRef({ text: '', at: 0 });

  const items = rows.map((r, i) => ({ r, i })).filter((x) => !x.r.empty);
  const cursor = items.find((x) => x.r.node.id === active) ?? items[0];

  useLayoutEffect(() => {
    const el = box.current!;
    const read = () => setView({ top: el.scrollTop, height: el.clientHeight });
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const reveal = (i: number) => {
    const el = box.current!;
    // Not measured while the tree is hidden behind the file.
    if (!el.clientHeight) return;
    if (i * ROW < el.scrollTop) el.scrollTop = i * ROW;
    else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight;
  };
  // A file opened from the search is looked for again once the whole tree is back.
  const at = rows.findIndex((r) => !r.empty && r.node.id === selected);
  const shown = at >= 0;
  useEffect(() => {
    if (!shown) return;
    setActive(selected);
    reveal(at);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not on every shift of the row
  }, [selected, shown]);

  const move = (x: { r: TreeRow; i: number } | undefined) => {
    if (!x) return;
    setActive(x.r.node.id);
    reveal(x.i);
  };
  const press = (row: TreeRow) => {
    setActive(row.node.id);
    if (row.node.dir) onToggle(row.node);
    else onOpen(row.node.path);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!cursor || e.metaKey || e.ctrlKey || e.altKey) return;
    const n = items.indexOf(cursor);
    const { r } = cursor;
    if (e.key === 'ArrowDown') move(items[n + 1]);
    else if (e.key === 'ArrowUp') move(items[n - 1]);
    else if (e.key === 'Home') move(items[0]);
    else if (e.key === 'End') move(items[items.length - 1]);
    else if (e.key === 'ArrowRight') {
      if (r.node.dir && !r.expanded) onToggle(r.node);
      else if (items[n + 1]?.r.depth === r.depth + 1) move(items[n + 1]);
    } else if (e.key === 'ArrowLeft') {
      if (r.expanded) onToggle(r.node);
      else move(items.slice(0, n).reverse().find((x) => x.r.depth < r.depth));
    } else if (e.key === 'Enter' || e.key === ' ') press(r);
    else if (e.key.length === 1) {
      const now = Date.now();
      const text = (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase();
      typed.current = { text, at: now };
      const from = text.length > 1 ? n : n + 1;
      move([...items.slice(from), ...items.slice(0, from)].find((x) => x.r.node.name.toLowerCase().startsWith(text)));
    } else return;
    e.preventDefault();
  };

  const first = Math.max(0, Math.floor(view.top / ROW) - SPARE);
  const last = Math.min(rows.length, Math.ceil((view.top + view.height) / ROW) + SPARE);
  const drawn = rows.slice(first, last).map((r, k) => ({ r, i: first + k }));
  // The row the keyboard is on stays in the document: the tree points at it.
  if (cursor && (cursor.i < first || cursor.i >= last)) drawn.push(cursor);
  const rowId = (i: number) => `${uid}-${rows[i].node.id}`;

  return (
    <div
      ref={box}
      role="tree"
      aria-label={label}
      tabIndex={0}
      aria-activedescendant={cursor && rowId(cursor.i)}
      onKeyDown={onKeyDown}
      onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      data-scroll="files"
      className="group/tree min-h-0 flex-1 overflow-y-auto px-2 outline-none scrollbar-sleek"
    >
      <div role="none" className="relative" style={{ height: rows.length * ROW }}>
        {drawn.map(({ r, i }) => {
          const { node } = r;
          const place = { top: i * ROW, height: ROW, paddingLeft: r.depth * INDENT + 6 };
          const guides = Array.from({ length: r.depth }, (_, d) => (
            <span key={d} aria-hidden className="absolute inset-y-0 w-px bg-border" style={{ left: d * INDENT + 13 }} />
          ));
          if (r.empty)
            return (
              <div key={`${node.id}:empty`} role="none" className="absolute inset-x-0 flex items-center text-caption text-muted-foreground" style={place}>
                {guides}
                <span className="truncate pl-5">{node.note ?? 'Empty'}</span>
              </div>
            );
          const Icon = node.dir ? (r.expanded ? FolderOpen : Folder) : fileIcon(node.path);
          const on = !node.dir && node.path === selected;
          return (
            <div
              key={node.id}
              id={rowId(i)}
              role="treeitem"
              aria-level={r.depth + 1}
              aria-posinset={r.at}
              aria-setsize={r.of}
              aria-expanded={node.dir ? r.expanded : undefined}
              aria-selected={on}
              aria-label={node.name}
              title={node.dim ? `${node.path}\nIgnored by git` : node.path}
              onClick={() => press(r)}
              style={place}
              className={cn(
                'absolute inset-x-0 flex cursor-default items-center gap-1.5 rounded-sm pr-2 text-compact select-none',
                on ? 'bg-accent font-medium' : 'hover:bg-accent/60',
                node.dim && 'text-muted-foreground',
                r === cursor?.r && 'group-focus-visible/tree:ring-2 group-focus-visible/tree:ring-ring group-focus-visible/tree:ring-inset',
              )}
            >
              {guides}
              {node.dir ? (
                <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', r.expanded && 'rotate-90')} />
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
