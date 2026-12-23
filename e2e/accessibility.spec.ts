import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createGameViaUI, hostOpenFirstQuestion, loginAsHost, openBuzzer, openTv, phoneContext, pinFor } from "./helpers";

// Automated WCAG 2.1 A/AA scan of every screen a player, spectator or host
// sees. Serious and critical findings fail the test; the rest are printed.
async function scan(page: Page, label: string) {
  // Measure contrast on the settled screen: wait for every finite CSS/Web
  // animation and transition (fades, tab colour changes) to finish. Slow CI
  // runners, WebKit especially, can still be mid-transition after a fixed delay.
  await page.waitForTimeout(1000);
  // Live screens (timers, pulsing buzzers) restart short animations forever, so
  // only CSS transitions (state colour changes) are awaited, with a cap.
  await page
    .waitForFunction(
      () => document.getAnimations().filter((a) => a instanceof CSSTransition && a.playState === "running").length === 0,
      undefined,
      { timeout: 10_000, polling: 100 }
    )
    .catch(() => {});
  await page.waitForTimeout(300);
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  for (const v of result.violations) {
    console.log(`[a11y ${label}] ${v.impact} ${v.id}: ${v.help} (${v.nodes.length}) ${v.nodes.slice(0, 3).map((n) => `${n.target.join(" ")} ${n.any[0]?.message ?? ""} ${n.html.slice(0, 120)}`).join(" | ")}`);
  }
  expect.soft(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), label).toEqual([]);
}

test("public screens pass an automated accessibility scan", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByPlaceholder("Email")).toBeVisible();
  await scan(page, "login");

  await page.goto("/register");
  await scan(page, "register");

  await page.goto("/game");
  await expect(page.getByRole("heading", { name: "Join a Game" })).toBeVisible();
  await scan(page, "join");

  await page.goto("/no-such-page");
  await expect(page.getByText("Page not found")).toBeVisible();
  await scan(page, "not found");
});

test("host, TV, phone and spectator screens pass an automated accessibility scan", async ({ page: host, browser }) => {
  await loginAsHost(host);
  await scan(host, "setup");
  for (const tab of ["Create a Template", "Categories", "Questions", "Import / Export", "Use a Template"]) {
    await host.getByRole("tab", { name: tab }).click();
    await scan(host, `setup: ${tab}`);
  }
  const code = await createGameViaUI(host, ["Team 1", "Team 2"]);
  await scan(host, "host dashboard");

  const phoneCtx = await browser.newContext(phoneContext(browser));
  const joinScreen = await phoneCtx.newPage();
  await joinScreen.goto(`/game/${code}`);
  await expect(joinScreen.getByLabel("Team PIN")).toBeVisible();
  await scan(joinScreen, "phone PIN screen");
  await phoneCtx.close();

  const tv = await openTv(browser, code);
  const phone = await openBuzzer(browser, code, "Team 1");
  await scan(phone.page, "phone buzzer");

  await hostOpenFirstQuestion(host);
  await host.getByRole("button", { name: "Open buzzers" }).click();
  await expect(phone.page.getByRole("button", { name: "Buzz" })).toBeEnabled();
  await scan(host, "host with question");
  await scan(tv.page, "TV with question");
  await scan(phone.page, "phone buzzer open");

  const watch = await tv.ctx.newPage();
  await watch.goto(`/game/${code}/watch`);
  await scan(watch, "spectator");

  await Promise.all([tv.ctx.close(), phone.ctx.close()]);
});

test("a player can join and buzz with the keyboard alone", async ({ page: host, browser }) => {
  await loginAsHost(host);
  const code = await createGameViaUI(host, ["Team 1", "Team 2"]);
  const pin = await pinFor(code, "Team 1");

  const ctx = await browser.newContext();
  const phone = await ctx.newPage();
  await phone.goto("/game");
  await phone.keyboard.press("Tab");
  await phone.keyboard.type(code.toLowerCase());
  await phone.keyboard.press("Enter");
  await phone.waitForURL(new RegExp(`/game/${code}$`));

  await phone.getByLabel("Team PIN").focus();
  await phone.keyboard.type(pin);
  await phone.keyboard.press("Enter");
  await expect(phone.getByText("Team: Team 1")).toBeVisible();

  await hostOpenFirstQuestion(host);
  await host.getByRole("button", { name: "Open buzzers" }).click();
  const buzz = phone.getByRole("button", { name: "Buzz" });
  await expect(buzz).toBeEnabled();
  await buzz.focus();
  await expect(buzz).toBeFocused();
  await phone.keyboard.press("Space");
  await expect(host.getByText("Buzz #1")).toBeVisible();
  await ctx.close();
});
