// The disposable PocketBase harness binds to a numeric loopback address.
export function requireLocalTestEndpoint(value: string | undefined): string {
  const error = "E2E tests require a local HTTP PocketBase URL. Run npm run e2e.";
  if (!value) throw new Error(error);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(error); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(error);
  }
  return url.origin;
}
