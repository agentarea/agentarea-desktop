/** Something in it failed to draw: only that is replaced, and the rest of the app stays usable. */
import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useHistory } from '@/lib/history';

interface Props {
  children: ReactNode;
  /** drawn instead; must be plain enough not to fail itself */
  fallback: (retry: () => void) => ReactNode;
  /** tried again when it changes */
  of?: unknown;
}

export class ErrorBoundary extends Component<Props, { failed: boolean; of: unknown }> {
  state = { failed: false, of: this.props.of };
  static getDerivedStateFromError = () => ({ failed: true });
  static getDerivedStateFromProps = (p: Props, s: { of: unknown }) => (Object.is(p.of, s.of) ? null : { failed: false, of: p.of });
  componentDidCatch(error: unknown) {
    console.error('drawing failed:', error);
  }
  retry = () => this.setState({ failed: false });
  render() {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
  }
}

/** To the start of the inbox, by the shortest way: whatever failed may be what the usual one goes through. */
function toInbox() {
  try {
    // The view is remembered: the next launch must not come back to the one that fails.
    localStorage.setItem('aa.view', 'inbox');
  } catch {
    /* best-effort */
  }
  useHistory.setState((s) => ({ view: 'inbox', inside: { ...s.inside, inbox: null, events: null, 'workspace-events': null } }));
}

const Failed = ({ retry }: { retry: () => void }) => (
  <div role="alert" className="m-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center">
    <p className="text-control">This couldn’t be shown</p>
    <p className="text-caption text-muted-foreground">Something in it went wrong. Your threads and events are safe.</p>
    <div className="flex gap-2">
      <Button size="sm" variant="outline" onClick={retry}>
        Try again
      </Button>
      <Button
        size="sm"
        onClick={() => {
          toInbox();
          retry();
        }}
      >
        Go to Inbox
      </Button>
    </div>
  </div>
);

/** Around a view: the sidebar and the other views stay. */
export const ViewBoundary = ({ children, of }: { children: ReactNode; of: unknown }) => (
  <ErrorBoundary of={of} fallback={(retry) => <Failed retry={retry} />}>
    {children}
  </ErrorBoundary>
);

/** Around everything: whatever fails, the window never stays empty. */
export const AppBoundary = ({ children }: { children: ReactNode }) => (
  <ErrorBoundary
    fallback={(retry) => (
      <div className="flex h-full bg-background text-foreground">
        <Failed retry={retry} />
      </div>
    )}
  >
    {children}
  </ErrorBoundary>
);
