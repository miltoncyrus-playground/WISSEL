import { expect, test } from "@playwright/test";

// docs/SDD-first-users.md §3.2, §5, card F2: Setup > Checks lists the
// setup checks GET /setup/checks returns on the e2e server, where the
// stand-in `claude` is first on PATH (playwright.config.ts), and Run again
// asks for a fresh pass.

const IDS = ["bun", "git", "claude-cli", "claude-account", "manifest-harnesses", "gh", "sandbox", "tmux", "front-end", "supervisor", "exposure"];

test.describe("Setup > Checks", () => {
  test("lists the stand-in's checks; Run again refreshes them", async ({ page }) => {
    const first = page.waitForResponse((r) => r.url().endsWith("/setup/checks") && r.request().method() === "GET");
    await page.goto("/board#/setup/checks");
    await expect(page.locator("#checksPage .eyebrow")).toHaveText("Checks");
    expect((await first).status()).toBe(200);

    for (const id of IDS) await expect(page.locator(`[data-check-id="${id}"]`)).toHaveCount(1);
    // The stand-in claude is on PATH. The other states depend on the host
    // (and on ambient WISSEL_* settings, which Playwright's webServer.env
    // merges onto), so only this one is pinned.
    await expect(page.locator('[data-check-id="claude-cli"]')).toHaveAttribute("data-state", "ok");
    await expect(page.locator('[data-check-id="claude-cli"] .ck-detail')).toContainText("e2e stand-in");
    await expect(page.locator('[data-check-group="ok"]')).toBeVisible();
    await expect(page.locator("#checksSummary")).not.toBeEmpty();

    const at = page.locator("#checksAt");
    await expect(at).toHaveAttribute("data-checked-at", /\d+/);
    const before = await at.getAttribute("data-checked-at");
    const again = page.waitForResponse((r) => r.url().endsWith("/setup/checks") && r.request().method() === "GET");
    await page.getByRole("button", { name: "Run again" }).click();
    expect((await again).status()).toBe(200);
    await expect(at).not.toHaveAttribute("data-checked-at", before!);
    for (const id of IDS) await expect(page.locator(`[data-check-id="${id}"]`)).toHaveCount(1);
  });
});
