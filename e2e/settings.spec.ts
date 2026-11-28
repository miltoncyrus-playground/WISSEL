import { expect, test } from "@playwright/test";

// docs/SDD-settings-tab.md §4.5, §5, card 6: Setup > Settings lists the
// board's settings by group under the theme; a change asks to confirm,
// Cancel changes nothing, Confirm changes it and a reload shows it with
// its source. playwright.config.ts sets WISSEL_PR_WATCH=0, so the PR
// watcher is read-only here.

interface SettingJson {
  key: string;
  label: string;
  value: unknown;
  source: string;
  readOnly: boolean;
}

// Switches whose change can't move a concurrent spec's run (a prompt
// hint; remote control, which the e2e runs never get an answer for
// anyway): the first one the server's own environment doesn't hold is
// the one changed, since Playwright's webServer.env merges onto the
// ambient one and a developer may have either exported.
const HARMLESS_SWITCHES = ["parallelHint", "remoteControl"];
let changedKey: string | undefined;

test.describe("Settings", () => {
  // Back to its default after the test, so later specs see the board as it started.
  test.afterEach(async ({ request }) => {
    if (changedKey) await request.delete(`/settings/${changedKey}`, { data: { confirm: true } });
    changedKey = undefined;
  });

  test("lists the groups under the theme; Cancel changes nothing; Confirm changes it and a reload shows it", async ({ page }) => {
    const before = ((await (await page.request.get("/settings")).json()) as { settings: SettingJson[] }).settings;
    const s = HARMLESS_SWITCHES.map((k) => before.find((x) => x.key === k)).find((x) => x && !x.readOnly && x.source === "default");
    test.skip(!s, "every harmless switch is held by an env var in this environment");
    changedKey = s!.key;
    const was = s!.value === true;
    const words = (on: boolean) => (on ? "on" : "off");

    await page.goto("/board#/setup/settings");
    await expect(page.locator("#settingsPage .eyebrow")).toHaveText("Settings");
    const groups = page.locator("#settingsGroups .panel-head h2");
    await expect(groups).toHaveText(["Running work", "Background jobs", "Coordinator", "Audio and voice", "Set at start-up"]);
    // Theme stays first.
    await expect(page.locator("#settingsPage .panel-head h2").first()).toHaveText("Theme");

    const row = page.locator(`[data-setting-row="${s!.key}"]`);
    const control = () => row.getByRole("switch", { name: s!.label, exact: true });
    await expect(control()).toBeChecked({ checked: was });
    await expect(row.locator("[data-source]")).toHaveText("default");

    await control().setChecked(!was);
    const confirmBox = row.locator(".st-confirm");
    await expect(confirmBox).toBeVisible();
    await expect(confirmBox).toContainText(`"${s!.label}" from ${words(was)} to ${words(!was)}`);
    await confirmBox.getByRole("button", { name: "Cancel" }).click();
    await expect(control()).toBeChecked({ checked: was });
    await expect(row.locator(".st-confirm")).toBeHidden();
    const afterCancel = ((await (await page.request.get("/settings")).json()) as { settings: SettingJson[] }).settings;
    expect(afterCancel.find((x) => x.key === s!.key)).toMatchObject({ value: was, source: "default" });

    await control().setChecked(!was);
    await row.locator(".st-confirm").getByRole("button", { name: "Confirm" }).click();
    await expect(row.locator("[data-source]")).toHaveText(/^changed by .+ on \d{1,2} [A-Z][a-z]{2}$/);
    await expect(control()).toBeChecked({ checked: !was });

    await page.reload();
    await expect(control()).toBeChecked({ checked: !was });
    await expect(row.locator("[data-source]")).toHaveText(/^changed by .+ on \d{1,2} [A-Z][a-z]{2}$/);
  });

  test("a setting held by its env var is read-only, and the start-up list shows its values", async ({ page }) => {
    await page.goto("/board#/setup/settings");
    const row = page.locator('[data-setting-row="prWatch"]');
    await expect(row.getByRole("switch", { name: "PR watcher" })).toBeDisabled();
    await expect(row.getByRole("switch", { name: "PR watcher" })).not.toBeChecked();
    await expect(row.locator("[data-source]")).toHaveText("set by WISSEL_PR_WATCH at start · read-only");

    const port = page.locator('[data-startup="WISSEL_PORT"]');
    await expect(port).toContainText("8790");
    await expect(port).toContainText("Guards the front door");
  });
});
