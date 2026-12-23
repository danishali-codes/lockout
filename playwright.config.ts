import { defineConfig, devices } from "@playwright/test";
import { requireLocalTestEndpoint } from "./src/lib/testEndpoint";

// Run through `npm run e2e`, which starts a throwaway local PocketBase
// (scripts/test-pb.mjs) and passes its URL in PB_URL / VITE_PB_URL.
const PB_URL = requireLocalTestEndpoint(process.env.PB_URL);

// Player-facing flows that must work on every engine.
const CROSS_BROWSER_SPECS = ["happy-path.spec.ts", "reconnect.spec.ts", "accessibility.spec.ts", "game-features.spec.ts"];

const PORT = Number(process.env.E2E_PORT || 5179);

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "off",
  },
  // Chromium runs everything. E2E_CROSS_BROWSER=1 adds WebKit (Safari, with
  // iPhone phones) and Firefox for the core host/TV/phone flows.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    ...(process.env.E2E_CROSS_BROWSER
      ? [
          { name: "webkit", use: { ...devices["Desktop Safari"] }, testMatch: CROSS_BROWSER_SPECS },
          { name: "firefox", use: { ...devices["Desktop Firefox"] }, testMatch: CROSS_BROWSER_SPECS },
        ]
      : []),
  ],
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    env: { VITE_PB_URL: PB_URL },
    timeout: 60_000,
  },
});
