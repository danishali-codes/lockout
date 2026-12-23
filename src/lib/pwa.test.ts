import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("PWA assets", () => {
  it("manifest has the fields needed to install", () => {
    const m = JSON.parse(readFileSync("public/manifest.webmanifest", "utf8"));
    expect(m.name).toBe("Lockout");
    expect(m.display).toBe("standalone");
    expect(m.start_url).toBe("/game");
    expect(m.icons.length).toBeGreaterThan(0);
  });
  it("service worker never caches the API", () => {
    const sw = readFileSync("public/sw.js", "utf8");
    expect(sw).toContain('startsWith("/api/")');
    expect(sw).toContain("skipWaiting");
    // Runtime caching is limited to hashed build assets and the shell.
    expect(sw).toContain('startsWith("/assets/")');
  });

  it("deploy config sends security headers", () => {
    const v = JSON.parse(readFileSync("vercel.json", "utf8"));
    const all = v.headers.find((h: { source: string }) => h.source === "/(.*)").headers as { key: string; value: string }[];
    const get = (k: string) => all.find((h) => h.key === k)?.value ?? "";
    expect(get("X-Content-Type-Options")).toBe("nosniff");
    expect(get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(get("Content-Security-Policy")).toContain("object-src 'none'");
  });
});
