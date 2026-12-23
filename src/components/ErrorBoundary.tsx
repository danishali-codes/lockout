import React from "react";

type FallbackProps = { title: string; message: string; showReload?: boolean };

/** Branded full-screen message used for crashes and unknown pages. */
export function StatusScreen({ title, message, showReload }: FallbackProps) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-background text-foreground p-4">
      <div
        role="alert"
        className="max-w-md w-full bg-card/60 p-8 rounded-2xl border border-border/50 shadow-2xl text-center"
      >
        <h1 className="text-3xl font-bold mb-4 text-accent">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        <div className="flex gap-3 justify-center">
          {showReload && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-11 px-5 rounded-md bg-accent text-accent-foreground font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Reload
            </button>
          )}
          <a
            href="/game"
            className="h-11 px-5 inline-flex items-center rounded-md border border-border font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            Join a game
          </a>
        </div>
      </div>
    </main>
  );
}

type State = { error: Error | null };

/**
 * Catches render errors anywhere below it so a bad record or a bug shows a
 * recoverable screen instead of a blank page. Game state lives on the
 * server, so a reload is always safe.
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Lockout crashed", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <StatusScreen
          title="Something went wrong"
          message="This screen hit an unexpected error. Your game is saved on the server, so reloading is safe."
          showReload
        />
      );
    }
    return this.props.children;
  }
}

export function NotFound() {
  return <StatusScreen title="Page not found" message="That link doesn't match any Lockout page." />;
}
