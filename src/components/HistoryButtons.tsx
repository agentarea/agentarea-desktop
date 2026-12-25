import { useEffect } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { travel, useCanTravel } from '@/lib/history';
import { usePanes } from '@/lib/panes';

const mac = /Mac/.test(navigator.platform);

/** `[` and `]` by their place on the keyboard: a Russian layout has letters there. */
export function bracket(e: KeyboardEvent): -1 | 1 | 0 {
  const latin = /^[\x21-\x7e]$/.test(e.key);
  if (latin ? e.key === '[' || e.key === '{' : e.code === 'BracketLeft') return -1;
  if (latin ? e.key === ']' || e.key === '}' : e.code === 'BracketRight') return 1;
  return 0;
}

function keyStep(e: KeyboardEvent): -1 | 1 | 0 {
  if (e.shiftKey || e.isComposing) return 0;
  if (mac) return e.metaKey && !e.ctrlKey && !e.altKey ? bracket(e) : 0;
  if (!e.altKey || e.ctrlKey || e.metaKey) return 0;
  return e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
}

/** An open dialog or menu, or something being dragged, comes first. */
const engaged = () => !!usePanes.getState().drag || !!document.querySelector('[role=dialog], [role=alertdialog], [role=menu]');

const go = (step: -1 | 1) => travel(step < 0 ? 'back' : 'forward');

const PAGE_STEP_MS = 300;
let lastPageStep = 0;
/**
 * Back or Forward pressed inside a page's frame. The page could also say so by
 * itself, so it counts only soon after the user really pressed something, and
 * not in a loop. Webviews without `userActivation` can't tell.
 */
export function stepFromPage(step: 'back' | 'forward') {
  const now = Date.now();
  if (navigator.userActivation?.isActive === false || now - lastPageStep < PAGE_STEP_MS || engaged()) return;
  lastPageStep = now;
  void travel(step);
}

/** Back and Forward: beside the sidebar toggle, whether the sidebar is open or not. */
export function HistoryButtons() {
  const can = useCanTravel();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = keyStep(e);
      if (!step || e.defaultPrevented) return;
      e.preventDefault();
      if (!engaged()) go(step);
    };
    // The side buttons of a mouse: 3 is back, 4 is forward.
    const side = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.type === 'mouseup' && !engaged()) go(e.button === 3 ? -1 : 1);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', side);
    window.addEventListener('mouseup', side);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', side);
      window.removeEventListener('mouseup', side);
    };
  }, []);

  const button = (label: string, keys: string, enabled: boolean, step: -1 | 1) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          // Not `disabled`: that would also take away its tooltip.
          aria-disabled={!enabled}
          aria-label={label}
          onClick={() => enabled && go(step)}
          className="flex size-[22px] items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
        >
          {step < 0 ? <ArrowLeft className="size-[15px]" /> : <ArrowRight className="size-[15px]" />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        <span className="ml-1.5 opacity-60">{keys}</span>
      </TooltipContent>
    </Tooltip>
  );
  return (
    <TooltipProvider>
      <div className="fixed top-[15px] left-[110px] z-40 flex gap-0.5">
        {button('Back', mac ? '⌘[' : 'Alt+←', can.back, -1)}
        {button('Forward', mac ? '⌘]' : 'Alt+→', can.forward, 1)}
      </div>
    </TooltipProvider>
  );
}
