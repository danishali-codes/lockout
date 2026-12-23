import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createGameViaUI, hostOpenFirstQuestion, loginAsHost, openBuzzer, openTv, phoneContext, pinFor } from "./helpers";

// Automated WCAG 2.1 A/AA scan of every screen a player, spectator or host
// sees. Serious and critical findings fail the test; the rest are printed.
// Scans run with the system "reduce motion" setting on, which the app honours
// by skipping fades and transitions, so contrast is measured on final colours.
test.use({ reducedMotion: "reduce" });

async function scan(page: Page, label: string) {
  // Pages from helper-made contexts don't inherit test.use; the app follows
  // the setting live.
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Measure contrast on the settled screen. Entrance fades are driven from
  // JavaScript (framer-motion) and CSS transitions change tab colours, and slow
  // CI runners (WebKit especially) can still be mid-fade after a fixed delay.
  // Wait until opacity and colours stop changing, ignoring elements that loop
  // forever on purpose (pulsing buzzers, timers).
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const w = window as unknown as { __a11yLast?: string; __a11ySame?: number };
    delete w.__a11yLast;
    delete w.__a11ySame;
  });
  await page
    .waitForFunction(
      () => {
        const w = window as unknown as { __a11yLast?: string };
        const looping = (el: Element) =>
          el.getAnimations().some((a) => a.effect?.getComputedTiming().iterations === Infinity);
        const sample = Array.from(document.querySelectorAll("body *"))
          .filter((el) => !looping(el))
          .map((el) => {
            const cs = getComputedStyle(el);
            return `${cs.opacity}|${cs.color}|${cs.backgroundColor}`;
          })
          .join(";");
        const w2 = w as unknown as { __a11yLast?: string; __a11ySame?: number };
        w2.__a11ySame = sample === w2.__a11yLast ? (w2.__a11ySame ?? 0) + 1 : 0;
        w2.__a11yLast = sample;
        return w2.__a11ySame >= 2;
      },
      undefined,
      { timeout: 10_000, polling: 250 }
    )
    .catch(() => {});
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
