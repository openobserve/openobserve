// Copyright 2026 OpenObserve Inc.
// Settings › AI Toolsets with the flag on: the list, the form, the old-URL redirect and the OSS lock.
import { test, expect } from "@playwright/test";
import { BRAND } from "../../utils/brand.js";

// Playwright compiles a static import to require(), which would load the .mjs harness as CommonJS; import() keeps it ESM.
const loadHarness = () => import("./harness/setup.mjs");

test.describe("AI Toolsets settings", () => {
  let harness;
  let state;
  const url = (path, query = "") => `${harness.ENV.appUrl}${path}?org_identifier=${harness.ENV.org}${query}`;
  const control = (page, id) => page.locator(`[data-test="${id}"]`);
  const rows = (page, table) => page.locator(`[data-test="${table}"] tr[data-test^="o2-table-row-"]`);

  async function start(context, page, overrides = {}) {
    harness = await loadHarness();
    state = harness.createMockState(typeof overrides === "function" ? overrides() : overrides);
    await harness.installMocks(context, state);
    await harness.login(page);
  }

  async function openToolsets(page, query = "") {
    await page.goto(url("/settings/ai_toolsets", query), { waitUntil: "domcontentloaded" });
    await expect(control(page, "ai-toolsets-page")).toBeVisible({ timeout: 30_000 });
  }

  test("ADMIN-01 the old assistant settings URLs redirect, keeping the toolset form's query", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page);
    await page.goto(url("/settings/assistant/toolsets", "&action=edit&id=ts_2"), { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/settings\/ai_toolsets\?.*action=edit.*id=ts_2/, { timeout: 30_000 });
    await expect(control(page, "ai-toolset-form-title")).toHaveText("Edit toolset");
    await expect(control(page, "ai-toolset-name-input").locator("input")).toHaveValue("pagerduty");
    await page.goto(url("/settings/assistant/memory"), { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/settings\/ai_memory\?/, { timeout: 30_000 });
    await page.goto(url("/settings/assistant/access"), { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/settings\/general\?/, { timeout: 30_000 });
  });

  for (const width of [768, 1280]) {
    test(`ADMIN-08 at ${width} the toolsets refresh button shows its exact time on hover and on focus`, { tag: ["@mock"] }, async ({ context, page }) => {
      await start(context, page);
      await page.setViewportSize({ width, height: 900 });
      await openToolsets(page);
      await expect(rows(page, "settings-assistant-toolsets-table")).toHaveCount(2, { timeout: 10_000 });
      const refresh = control(page, "ai-toolsets-list-refresh-btn");
      const bubble = page.locator('[data-test="o-tooltip-content"]').filter({ hasText: "Last refreshed:" });
      // The exact time lives in the tooltip; the name leads with the action and carries the visible age.
      await expect(refresh).toHaveAttribute("aria-label", /^Refresh, last refreshed /);
      await refresh.hover();
      await expect(bubble).toBeVisible();
      await page.mouse.move(0, 0);
      await expect(bubble).toHaveCount(0);
      await refresh.focus();
      await expect(bubble).toBeVisible();
    });
  }

  test("ADMIN-08 the toolsets list loads without a hero flash, recovers from errors and filters", { tag: ["@mock"] }, async ({ context, page }) => {
    await start(context, page, { toolsetsDelayMs: 1500 });
    await page.goto(url("/settings/ai_toolsets"), { waitUntil: "domcontentloaded" });
    await expect(control(page, "settings-assistant-toolsets-table").locator('[data-test="o2-table"]')).toHaveAttribute(
      "data-test-loading",
      "true",
      { timeout: 30_000 },
    );
    await expect(control(page, "o2-empty-state")).toHaveCount(0);
    await expect(rows(page, "settings-assistant-toolsets-table")).toHaveCount(2, { timeout: 10_000 });

    state.toolsetsDelayMs = 0;
    state.toolsetsStatus = 500;
    await control(page, "ai-toolsets-list-refresh-btn").click();
    await expect(control(page, "ai-toolsets-load-error")).toBeVisible();
    state.toolsetsStatus = 200;
    await control(page, "ai-toolsets-retry").click();
    await expect(rows(page, "settings-assistant-toolsets-table")).toHaveCount(2);

    await control(page, "ai-toolsets-search").locator("input").fill("pager");
    await expect(rows(page, "settings-assistant-toolsets-table")).toHaveCount(1);
    await expect(rows(page, "settings-assistant-toolsets-table").first()).toContainText("pagerduty");
    await control(page, "ai-toolsets-search").locator("input").fill("");

    state.toolsetsStatus = 403;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(control(page, "o2-table-forbidden")).toBeVisible({ timeout: 30_000 });

    state.toolsetsStatus = 200;
    state.toolsets = [];
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(control(page, "settings-assistant-toolsets-table").locator('[data-test="o2-empty-state"]')).toBeVisible({
      timeout: 30_000,
    });
  });

  test("ADMIN-08 health columns, the enable toggle and Test show only with toolset health", { tag: ["@mock"] }, async ({ context, page }) => {
    await start(context, page, {
      toolsetHealthEnabled: true,
      toolsetTestResults: [{ ok: false, duration_ms: 90, error: { code: "unauthorized", message: "The MCP server refused the credentials." } }],
    });
    await openToolsets(page);
    await expect(control(page, "ai-toolset-pagerduty-status")).toContainText("Failing since");
    await expect(control(page, "ai-toolset-pagerduty-last-error")).toHaveText("The MCP server refused the credentials.");
    await expect(control(page, "ai-toolset-incident-triage-status")).toHaveText("OK");
    await control(page, "ai-toolset-incident-triage-enabled").click();
    await expect.poll(() => state.toolsetWrites.find((w) => w.method === "PATCH")?.body).toEqual({ enabled: false });
    // Test sits in the row's More menu, after Edit and the enable toggle.
    const pagerdutyRow = page.locator('[data-test^="o2-table-row-"]', { has: control(page, "ai-toolset-pagerduty-status") });
    await pagerdutyRow.locator('[data-test="ai-toolsets-row-more-actions"]').click();
    await control(page, "ai-toolset-pagerduty-test-menu").click();
    await expect(control(page, "ai-toolsets-announce")).toHaveText(
      "Test failed for pagerduty: The MCP server refused the credentials.",
    );
  });

  test("ADMIN-09 without secret merge every secret is retyped and the mask is never sent", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page);
    await openToolsets(page, "&action=edit&id=ts_2");
    await expect(control(page, "ai-toolset-retype-notice")).toBeVisible({ timeout: 30_000 });
    // Save stays off until the form changes.
    await control(page, "ai-toolset-description-input").locator("textarea").fill("Pages the on-call");
    await control(page, "ai-toolset-save-btn").click();
    await expect(control(page, "ai-toolset-form")).toContainText("Enter the value again");
    expect(state.toolsetWrites).toEqual([]);
    await control(page, "ai-toolset-header-0-input").locator("input").fill("Token fresh-secret");
    await control(page, "ai-toolset-save-btn").click();
    await expect.poll(() => state.toolsetWrites.length).toBe(1);
    const [write] = state.toolsetWrites;
    expect(write.method).toBe("PUT");
    expect(write.body.data.headers).toEqual({ Authorization: "Token fresh-secret" });
    expect(JSON.stringify(write.body)).not.toContain("***");
  });

  test("ADMIN-09 with secret merge an untouched secret is kept without sending it", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page, { capabilitiesEnabled: true, secretMergeEnabled: true });
    await openToolsets(page, "&action=edit&id=ts_2");
    await expect(control(page, "ai-toolset-header-0-unchanged")).toBeVisible({ timeout: 30_000 });
    await expect(control(page, "ai-toolset-retype-notice")).toHaveCount(0);
    await control(page, "ai-toolset-description-input").locator("textarea").fill("Pages the on-call");
    await control(page, "ai-toolset-save-btn").click();
    await expect.poll(() => state.toolsetWrites.length).toBe(1);
    expect(state.toolsetWrites[0].body.data.headers).toEqual({ Authorization: "***" });
  });

  test("ADMIN-09 with secret merge a changed URL asks for every secret again and never sends the mask", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page, { capabilitiesEnabled: true, secretMergeEnabled: true });
    await openToolsets(page, "&action=edit&id=ts_2");
    await expect(control(page, "ai-toolset-header-0-unchanged")).toBeVisible({ timeout: 30_000 });
    await control(page, "ai-toolset-mcp-url").locator("input").fill("https://mcp2.pagerduty.example/mcp");
    await expect(control(page, "ai-toolset-reenter-notice")).toContainText("Enter every secret again");
    await control(page, "ai-toolset-save-btn").click();
    const input = control(page, "ai-toolset-header-0-input").locator("input");
    await expect(input).toBeFocused();
    expect(state.toolsetWrites).toEqual([]);
    await input.fill("Token rotated");
    await control(page, "ai-toolset-save-btn").click();
    await expect.poll(() => state.toolsetWrites.length).toBe(1);
    expect(state.toolsetWrites[0].body.data).toMatchObject({
      url: "https://mcp2.pagerduty.example/mcp",
      headers: { Authorization: "Token rotated" },
    });
    expect(JSON.stringify(state.toolsetWrites[0].body)).not.toContain("***");
  });

  test("ADMIN-09 the key of a kept secret cannot be renamed and Cancel asks before discarding", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page, { capabilitiesEnabled: true, secretMergeEnabled: true });
    await openToolsets(page);
    await control(page, "ai-toolset-pagerduty-edit").click({ timeout: 30_000 });
    const key = control(page, "ai-toolset-header-0-key").locator("input");
    await expect(key).toHaveAttribute("readonly", "", { timeout: 30_000 });
    await control(page, "ai-toolset-description-input").locator("textarea").fill("Pages the on-call");
    await control(page, "ai-toolset-cancel-btn").click();
    const leave = control(page, "editor-draft-leave-dialog");
    await expect(leave).toBeVisible();
    // Closing the dialog is the stay choice; its "Keep draft" button leaves the form.
    await leave.locator('[data-test="o-dialog-close-btn"]').click();
    await expect(leave).toBeHidden();
    await expect(control(page, "ai-toolset-form")).toBeVisible();
    await expect(control(page, "ai-toolset-description-input").locator("textarea")).toHaveValue("Pages the on-call");
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("o2_draft:")))).toBe(true);
    await page.goBack();
    await expect(leave).toBeVisible();
    await leave.locator('[data-test="o-dialog-neutral-btn"]').click();
    await expect(control(page, "settings-assistant-toolsets-tab")).toBeVisible({ timeout: 30_000 });
    await expect(control(page, "ai-toolset-form")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("o2_draft:")))).toBe(false);
    expect(state.toolsetWrites).toEqual([]);
  });

  // OpenFGA is off on the local backend, so the role reads and the save are answered here.
  async function mockRoles(context, writes) {
    await context.route(/\/api\/[^/]+\/(roles|groups|service_accounts)(\/[^?]*)?(\?.*)?$/, (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const body = (value) => route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": request.headers()["origin"] || "*", "access-control-allow-credentials": "true" }, body: JSON.stringify(value) });
      if (request.method() === "OPTIONS") return body({});
      if (request.method() === "PUT") {
        writes.push({ path, body: request.postDataJSON() });
        return body({});
      }
      if (/\/roles$/.test(path)) return body(["sre-oncall"]);
      return body([]);
    });
  }

  const rbac = () => ({ configPatch: { ...harness.createMockState().configPatch, rbac_enabled: true } });

  test("ADMIN-13 the role editor groups Assistant and LLM observability with one line each", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page, rbac);
    await mockRoles(context, []);
    await page.goto(url("/iam/roles/edit/sre-oncall"), { waitUntil: "domcontentloaded" });
    const rail = page.locator('[data-test="edit-role-module-rail"]');
    await expect(rail).toContainText(BRAND.autobot, { timeout: 30_000 });
    await expect(rail).toContainText("LLM observability");
    await expect(page.locator("#module-desc-ai")).toContainText(`Chat with ${BRAND.autobot}`);
  });

  test("ADMIN-13 the MCP page links to AI Toolsets", { tag: ["@mock", "@stack-ee"] }, async ({ context, page }) => {
    await start(context, page);
    await page.goto(url("/iam/mcpServer"), { waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-test="mcp-server-assistant-parity"]')).toBeVisible({ timeout: 30_000 });
    await control(page, "mcp-server-assistant-toolsets-link").click();
    await expect(control(page, "ai-toolsets-page")).toBeVisible({ timeout: 30_000 });
  });

  test("ADMIN-14 AI Toolsets and AI Memory are locked on OSS @edition", { tag: ["@mock", "@stack-oss"] }, async ({ context, page }) => {
    await start(context, page);
    await harness.forceOssBuild(context);
    await page.goto(url("/settings/general"), { waitUntil: "domcontentloaded" });
    for (const id of ["ai-toolsets-tab", "ai-memory-tab"]) {
      await expect(page.locator(`[data-test="${id}-locked"]`)).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(`[data-test="${id}"]`)).toHaveCount(0);
    }
    await page.locator('[data-test="ai-toolsets-tab-locked"]').click();
    await expect(page).toHaveURL(/\/enterprise-features/);
    await page.goto(url("/settings/ai_toolsets"), { waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-test="enterprise-feature-locked"]')).toBeVisible({ timeout: 30_000 });
    await expect(control(page, "ai-toolsets-page")).toHaveCount(0);
  });
});
