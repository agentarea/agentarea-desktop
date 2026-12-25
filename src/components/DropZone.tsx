import { useEffect, useRef } from 'react';
import { Paperclip } from 'lucide-react';
import { create } from 'zustand';
import { threadById, useAppStore } from '@/store';

/** The thread files are being dragged over. */
export const useDropOver = create<{ over: string | null }>(() => ({ over: null }));

/**
 * Wires the Tauri webview's native drag & drop exactly once, and reports
 * which thread (if any) the pointer is currently dragging files over: the
 * pane under the cursor (hit-tested via `data-session-id`, or `data-beside` for
 * the one open beside the inbox), else the focused
 * thread. Local runners only. A plain `vite` browser has no Tauri webview,
 * so this is a silent no-op there.
 */
export function useDragDropTarget(activeSessionId: string | null): string | null {
  const attachFiles = useAppStore((s) => s.attachFiles);
  const overId = useDropOver((s) => s.over);
  const setOverId = (over: string | null) => useDropOver.setState({ over });
  const activeRef = useRef(activeSessionId);
  activeRef.current = activeSessionId;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const localTarget = (id: string | null) => {
      if (!id) return null;
      const session = threadById(useAppStore.getState(), id);
      return session && session.runner !== 'cloud' ? id : null;
    };

    const hitTest = (pos: { x: number; y: number }) => {
      const ratio = window.devicePixelRatio || 1;
      const el = document.elementFromPoint(pos.x / ratio, pos.y / ratio);
      const at = (el as HTMLElement | null)?.closest<HTMLElement>('[data-session-id], [data-beside]')?.dataset;
      return at?.sessionId ?? at?.beside ?? null;
    };

    const targetFor = (pos: { x: number; y: number }) => localTarget(hitTest(pos) ?? activeRef.current);

    void (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        const off = await getCurrentWebview().onDragDropEvent((event) => {
          const p = event.payload;
          if (p.type === 'over') setOverId(targetFor(p.position));
          else if (p.type === 'drop') {
            const target = targetFor(p.position);
            if (target) void attachFiles(target, p.paths);
            setOverId(null);
          } else if (p.type === 'leave') setOverId(null);
        });
        if (cancelled) off();
        else unlisten = off;
      } catch {
        // Not running inside Tauri (plain `vite` in a browser) — no drag & drop.
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [attachFiles]);

  return overId;
}

/** Overlay shown on the thread currently under a native file drag. */
export function DropOverlay() {
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex animate-in items-center justify-center rounded-[inherit] border-2 border-dashed border-foreground/30 bg-background/80 fade-in-0 duration-150 backdrop-blur-[1px]">
      <div className="flex items-center gap-2 rounded-md bg-foreground px-3.5 py-1.5 text-compact font-medium text-background shadow-lg">
        <Paperclip className="size-3.5" />
        Drop to attach
      </div>
    </div>
  );
}
