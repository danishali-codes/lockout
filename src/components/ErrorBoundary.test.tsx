import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary, NotFound, StatusScreen } from "./ErrorBoundary";

describe("ErrorBoundary", () => {
  it("switches to the fallback state when a child throws", () => {
    const err = new Error("boom");
    expect(ErrorBoundary.getDerivedStateFromError(err)).toEqual({ error: err });
  });

  it("renders children when nothing failed", () => {
    const html = renderToStaticMarkup(
      <ErrorBoundary>
        <p>fine</p>
      </ErrorBoundary>,
    );
    expect(html).toBe("<p>fine</p>");
  });

  it("fallback is an alert with a reload button and a way back", () => {
    const html = renderToStaticMarkup(<StatusScreen title="Oops" message="Try again" showReload />);
    expect(html).toContain('role="alert"');
    expect(html).toContain(">Reload</button>");
    expect(html).toContain('href="/game"');
    expect(html).not.toMatch(/boom|stack/i);
  });

  it("not-found page has no reload button", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain("Page not found");
    expect(html).not.toContain("Reload");
  });
});
